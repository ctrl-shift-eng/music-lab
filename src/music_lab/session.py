"""A local session directory, read only except for edits, groups and renders.

A session is a plain directory outside the checkout. Music Lab reads its
.mid, .midi and .wav files and never changes them. It appends edits to
edits.jsonl, keeps track and stem group choices in track_groups.json and
writes exports only into renders/.
"""

import hashlib
import json
import os
import re
import threading
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path

from .edit_log import (
    EditOp,
    EditSession,
    FxSpan,
    NoteEvent,
    append_ops,
    apply_ops_full,
    load_ops,
)
from .atomic_io import replace_bytes
from .fx_spec import GROUPS
from .midi_io import DEFAULT_TEMPO_US, MidiDocument, encode_midi, read_midi, write_midi
from .punch_fx import ControlEvent, Group, default_track_group, evaluate_punch_fx
from .wav_render import (
    DEFAULT_SAMPLE_RATE,
    RenderResult,
    StemAudio,
    WavInfo,
    check_sample_rate,
    read_wav_info,
    read_wav_stereo_f32,
    render_mix,
    render_wav,
)

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows has no flock.
    fcntl = None  # type: ignore[assignment]

EDITS_FILE = "edits.jsonl"
GROUPS_FILE = "track_groups.json"
RENDERS_DIR = "renders"
MIDI_SUFFIXES = (".mid", ".midi")
WAV_SUFFIXES = (".wav",)
RENDER_SUFFIXES = (".mid", ".wav")
MAX_RENDER_FILENAME = 96
_RENDER_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,%d}" % (MAX_RENDER_FILENAME - 1))
_STEM_PERCUSSION = re.compile(
    r"(?:^|[^a-z])(?:hi)?(?:drum|perc|kick|snare|hat|clap|tom|cymbal|beat|kit)"
)


class DigestConflict(Exception):
    """The client's expected digest is out of date."""

    def __init__(self, current: str) -> None:
        super().__init__("state digest mismatch")
        self.current = current


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.casefold()).strip("-") or "item"


def normalized_name(text: str) -> str:
    return "".join(re.findall(r"[a-z0-9]+", text.casefold()))


def default_stem_group(filename: str) -> Group:
    """Percussion for drum-like file names, else melodic."""
    return "percussion" if _STEM_PERCUSSION.search(filename.casefold()) else "melodic"


@dataclass(frozen=True)
class Stem:
    stem_id: str
    name: str
    filename: str
    sample_rate: int
    channels: int
    frame_count: int
    bits_per_sample: int
    sample_format: str
    default_group: Group
    linked_midi_track: str | None = None

    @property
    def duration_sec(self) -> float:
        return self.frame_count / self.sample_rate


@dataclass(frozen=True)
class SourceTrack:
    name: str
    source: str
    channel: int


def _regular_file(path: Path) -> bool:
    return not path.is_symlink() and path.is_file()


def _scan(root: Path) -> tuple[list[Path], list[Path]]:
    """Visible regular files directly in the session directory, by name."""
    midi, wav = [], []
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.name.startswith(".") or not _regular_file(entry):
            continue
        suffix = entry.suffix.casefold()
        if suffix in MIDI_SUFFIXES:
            midi.append(entry)
        elif suffix in WAV_SUFFIXES:
            wav.append(entry)
    return midi, wav


def _unique(name: str, taken: set[str]) -> str:
    candidate, number = name, 2
    while candidate in taken:
        candidate, number = f"{name} ({number})", number + 1
    taken.add(candidate)
    return candidate


def _unique_slug(text: str, taken: set[str]) -> str:
    base = _slug(text)
    candidate, number = base, 2
    while candidate in taken:
        candidate, number = f"{base}-{number}", number + 1
    taken.add(candidate)
    return candidate


def _rescale(tick: int, ppq: int, source_ppq: int) -> int:
    return tick if ppq == source_ppq else (tick * ppq + source_ppq // 2) // source_ppq


def _merge_midi(files: list[Path]) -> tuple[MidiDocument, list[SourceTrack]]:
    """Merge MIDI files into one document with unique track names.

    The first file sets the resolution, tempo and meter. Note IDs take the
    file name as a prefix so they stay stable when other files change.
    """
    if not files:
        return MidiDocument(ppq=480), []
    docs = [read_midi(path) for path in files]
    ppq = docs[0].ppq
    taken: set[str] = set()
    used_prefixes: set[str] = set()
    notes: list[NoteEvent] = []
    controls: list[ControlEvent] = []
    tracks: list[SourceTrack] = []
    for path, doc in zip(files, docs):
        prefix = _unique_slug(path.stem, used_prefixes)
        names: dict[str, str] = {}
        channels: dict[str, int] = {}
        for note in doc.notes:
            channels.setdefault(note.track, note.channel)
        for control in doc.controls:
            channels.setdefault(control.track, control.channel)
        for name in doc.track_order():
            wanted = name if name not in taken else f"{name} ({path.stem})"
            names[name] = _unique(wanted, taken)
            tracks.append(SourceTrack(names[name], path.name, channels.get(name, 0)))
        for note in doc.notes:
            start = _rescale(note.start_tick, ppq, doc.ppq)
            end = _rescale(note.start_tick + note.duration_tick, ppq, doc.ppq)
            notes.append(
                NoteEvent(
                    f"{prefix}:{note.note_id}",
                    note.pitch,
                    start,
                    max(1, end - start),
                    note.velocity,
                    note.channel,
                    names[note.track],
                )
            )
        for control in doc.controls:
            controls.append(
                ControlEvent(
                    _rescale(control.tick, ppq, doc.ppq),
                    names[control.track],
                    control.channel,
                    control.kind,
                    control.value,
                    control.controller,
                )
            )
    merged = MidiDocument(
        ppq=ppq,
        notes=tuple(notes),
        controls=tuple(controls),
        tempo_us=docs[0].tempo_us,
        time_signature=docs[0].time_signature,
        tracks=tuple(track.name for track in tracks),
    )
    return merged, tracks


def _scan_stems(files: list[Path], tracks: Iterable[str]) -> list[Stem]:
    by_name = {}
    for track in tracks:
        by_name.setdefault(normalized_name(track), track)
    stems: list[Stem] = []
    taken: set[str] = set()
    for path in files:
        info: WavInfo = read_wav_info(path)
        stems.append(
            Stem(
                stem_id=_unique_slug(path.stem, taken),
                name=path.stem,
                filename=path.name,
                sample_rate=info.sample_rate,
                channels=info.channels,
                frame_count=info.frame_count,
                bits_per_sample=info.bits_per_sample,
                sample_format=info.sample_format,
                default_group=default_stem_group(path.name),
                linked_midi_track=by_name.get(normalized_name(path.stem)),
            )
        )
    return stems


def _check_groups(name: str, value: object, known: Iterable[str] | None = None) -> dict[str, str]:
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be an object")
    allowed = None if known is None else set(known)
    for key, group in value.items():
        if not isinstance(key, str) or not key.strip():
            raise ValueError(f"invalid {name} key")
        if group not in GROUPS:
            raise ValueError(f"invalid group for {key}: use percussion or melodic")
        if allowed is not None and key not in allowed:
            raise ValueError(f"unknown stem: {key}")
    return dict(value)


def _is_valid_render_filename(filename: object) -> bool:
    """The one rule for a file in renders/, used to create, list and serve it.

    The whole name, suffix included, is at most 96 characters of letters,
    digits, '.', '_' and '-', starts with a letter or digit, ends in .mid or
    .wav, and has no '..'. The stem before the suffix must not end in '.'.
    """
    if not isinstance(filename, str) or not filename.endswith(RENDER_SUFFIXES):
        return False
    stem = filename[: -len(".mid")]
    return (
        bool(stem)
        and not stem.endswith(".")
        and ".." not in filename
        and _RENDER_NAME.fullmatch(filename) is not None
    )


def render_filename(name: str | None, suffix: str) -> str:
    """A safe file name in renders/. Defaults to bake-<UTC time><suffix>."""
    if suffix not in RENDER_SUFFIXES:
        raise ValueError("invalid render type")
    if name is None:
        name = "bake-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    if not isinstance(name, str):
        raise ValueError("render name must be a string")
    if name.casefold().endswith(suffix):
        name = name[: -len(suffix)]
    filename = name + suffix
    if not _is_valid_render_filename(filename):
        raise ValueError(
            "render name may use letters, digits, '.', '_' and '-' only, "
            f"at most {MAX_RENDER_FILENAME} characters with the suffix, and must not end in '.'"
        )
    return filename


class LocalSession:
    """One session directory. Methods are safe to call from many threads."""

    def __init__(self, root: str | Path, *, demo: bool = False) -> None:
        path = Path(root)
        if path.is_symlink():
            raise ValueError("session directory must not be a symbolic link")
        if not path.is_dir():
            raise ValueError(f"session directory not found: {path}")
        self.root = path.resolve()
        self.demo = demo
        self.lock = threading.RLock()
        midi_files, wav_files = _scan(self.root)
        self.midi_files = [p.name for p in midi_files]
        self.document, self.source_tracks = _merge_midi(midi_files)
        self.stems = _scan_stems(wav_files, (t.name for t in self.source_tracks))
        self._stems = {stem.stem_id: stem for stem in self.stems}
        self.base_notes = list(self.document.notes)
        self._groups_stat = self._groups_signature()
        self.track_overrides, self.stem_overrides = self._load_groups()
        self._edits_stat: tuple[int, int, int] | None = None
        self._edits, self.op_count = self._load_edits()

    # Paths.

    def _owned(self, name: str) -> Path:
        path = self.root / name
        if path.is_symlink():
            raise ValueError(f"{name} must not be a symbolic link")
        if path.exists() and not path.is_file():
            raise ValueError(f"{name} must be a regular file")
        return path

    @property
    def edits_path(self) -> Path:
        return self._owned(EDITS_FILE)

    @property
    def groups_path(self) -> Path:
        return self._owned(GROUPS_FILE)

    def renders_dir(self, create: bool = False) -> Path:
        path = self.root / RENDERS_DIR
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            raise ValueError("renders must be a plain directory")
        if create:
            path.mkdir(exist_ok=True)
        return path

    # Loading.

    def _groups_signature(self) -> tuple[int, int, int] | None:
        """(inode, size, mtime) of track_groups.json, or None when it is missing."""
        try:
            info = os.stat(self.root / GROUPS_FILE, follow_symlinks=False)
        except FileNotFoundError:
            return None
        return (info.st_ino, info.st_size, info.st_mtime_ns)

    def refresh_groups(self) -> bool:
        """Reload track_groups.json when another process changed it. True on reload."""
        with self.lock:
            signature = self._groups_signature()
            if signature == self._groups_stat:
                return False
            self.track_overrides, self.stem_overrides = self._load_groups()
            self._groups_stat = signature
            return True

    def _load_groups(self) -> tuple[dict[str, str], dict[str, str]]:
        path = self.groups_path
        if not path.exists():
            return {}, {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"{GROUPS_FILE}: invalid JSON") from exc
        if not isinstance(data, dict):
            raise ValueError(f"{GROUPS_FILE}: expected an object")
        tracks = _check_groups("track_groups", data.get("track_groups", {}))
        # Stems that left the directory keep their saved choice but stay hidden.
        stems = _check_groups("stem_groups", data.get("stem_groups", {}))
        return tracks, stems

    def _edits_signature(self) -> tuple[int, int, int] | None:
        """(inode, size, mtime) of edits.jsonl, or None when it is missing."""
        try:
            info = os.stat(self.root / EDITS_FILE, follow_symlinks=False)
        except FileNotFoundError:
            return None
        return (info.st_ino, info.st_size, info.st_mtime_ns)

    def _load_edits(self) -> tuple[EditSession, int]:
        """Replay edits.jsonl. Records the file signature the replay saw.

        The signature is taken before the read but stored only after the
        replay succeeds, so a failed read leaves the old signature in place
        and the next call reloads instead of trusting stale memory.
        """
        session = EditSession(self.base_notes)
        path = self.edits_path
        signature = self._edits_signature()
        if signature is None:
            self._edits_stat = None
            return session, 0
        ops = load_ops(path)
        for number, op in enumerate(ops, 1):
            try:
                session.apply(op)
            except ValueError as exc:
                raise ValueError(f"{EDITS_FILE} line {number}: {exc}") from exc
        self._edits_stat = signature
        return session, len(ops)

    # State.

    def notes(self) -> list[NoteEvent]:
        with self.lock:
            return self._edits.notes()

    def fx_spans(self) -> list[FxSpan]:
        with self.lock:
            return self._edits.fx_spans()

    def digest(self) -> str:
        with self.lock:
            return self._edits.digest()

    def track_names(self) -> list[str]:
        declared = [t.name for t in self.source_tracks]
        extra = {n.track for n in self.notes()} - set(declared)
        return declared + sorted(extra)

    def track_groups(self) -> dict[str, str]:
        """Group for every MIDI track: saved choice, else channel and name rules."""
        with self.lock:
            channels: dict[str, set[int]] = {t.name: {t.channel} for t in self.source_tracks}
            for note in self._edits.notes():
                channels.setdefault(note.track, set()).add(note.channel)
            return {
                track: self.track_overrides.get(track) or default_track_group(track, used)
                for track, used in sorted(channels.items())
            }

    def stem_groups(self) -> dict[str, str]:
        with self.lock:
            return {
                stem.stem_id: self.stem_overrides.get(stem.stem_id, stem.default_group)
                for stem in self.stems
            }

    @property
    def bpm(self) -> float:
        return self.document.bpm

    @property
    def ppq(self) -> int:
        return self.document.ppq

    def total_ticks(self) -> int:
        """The session length in ticks, rounded up to whole bars."""
        numerator, denominator = self.document.time_signature
        # A bar is never shorter than one tick, like the browser's meter().
        bar = max(1, self.ppq * 4 * numerator // denominator)
        end = max((n.start_tick + n.duration_tick for n in self.notes()), default=0)
        end = max([end, *(s.end_tick for s in self.fx_spans())])
        for stem in self.stems:
            seconds = stem.duration_sec
            end = max(end, int(seconds * 1_000_000 * self.ppq / self.document.tempo_us))
        return max(1, -(-end // bar)) * bar

    def stem(self, stem_id: str) -> Stem:
        try:
            return self._stems[stem_id]
        except (KeyError, TypeError):
            raise KeyError(stem_id) from None

    def stem_file(self, stem_id: str) -> Path:
        path = self.root / self.stem(stem_id).filename
        if not _regular_file(path) or path.resolve().parent != self.root:
            raise KeyError(stem_id)
        return path

    def manifest(self) -> dict[str, object]:
        with self.lock:
            self.refresh_edits()
            self.refresh_groups()
            groups = self.track_groups()
            stem_groups = self.stem_groups()
            notes = self.notes()
            counts: dict[str, int] = {}
            for note in notes:
                counts[note.track] = counts.get(note.track, 0) + 1
            sources = {t.name: t for t in self.source_tracks}
            tracks = []
            for name in self.track_names():
                source = sources.get(name)
                channel = source.channel if source else next(
                    (n.channel for n in notes if n.track == name), 0
                )
                tracks.append(
                    {
                        "name": name,
                        "group": groups.get(name, default_track_group(name, [channel])),
                        "channel": channel,
                        "note_count": counts.get(name, 0),
                        "source": source.source if source else None,
                    }
                )
            stems = [
                {
                    "stem_id": stem.stem_id,
                    "name": stem.name,
                    "filename": stem.filename,
                    "sample_rate": stem.sample_rate,
                    "channels": stem.channels,
                    "frame_count": stem.frame_count,
                    "duration_sec": round(stem.duration_sec, 6),
                    "bits_per_sample": stem.bits_per_sample,
                    "sample_format": stem.sample_format,
                    "default_group": stem.default_group,
                    "group": stem_groups[stem.stem_id],
                    "linked_midi_track": stem.linked_midi_track,
                    "url": f"/api/stems/{stem.stem_id}",
                }
                for stem in self.stems
            ]
            total = self.total_ticks()
            numerator, denominator = self.document.time_signature
            return {
                "session": "demo" if self.demo else self.root.name,
                "demo": self.demo,
                "bpm": round(self.bpm, 6),
                "tempo_us": self.document.tempo_us,
                "ppq": self.ppq,
                "time_signature": [numerator, denominator],
                "total_ticks": total,
                "duration_sec": round(total * self.document.tempo_us / (1_000_000 * self.ppq), 6),
                "midi_files": list(self.midi_files),
                "tracks": tracks,
                "stems": stems,
                "track_groups": groups,
                "stem_groups": stem_groups,
                "notes": [asdict(note) for note in notes],
                # Source CC7, CC10, CC11 and pitch bend, so live playback hears
                # what the offline MIDI and WAV bakes hear.
                "controls": [control.to_dict() for control in self.document.controls],
                "fx_spans": [span.to_dict() for span in self.fx_spans()],
                "state_digest": self.digest(),
                "op_count": self.op_count,
                "renders": self.renders(),
            }

    # Edits.

    @contextmanager
    def _file_lock(self, path: Path, *, shared: bool = False) -> Iterator[None]:
        """flock edits.jsonl: exclusive for writers, shared for readers."""
        with path.open("rb" if shared else "ab") as handle:
            if fcntl is not None:
                fcntl.flock(handle, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
            try:
                yield
            finally:
                if fcntl is not None:
                    fcntl.flock(handle, fcntl.LOCK_UN)

    @contextmanager
    def _directory_lock(self) -> Iterator[None]:
        """flock the session directory itself: exclusive, creates no file."""
        if fcntl is None:
            yield
            return
        descriptor = os.open(self.root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
        finally:
            os.close(descriptor)

    def refresh_edits(self) -> bool:
        """Reload edits.jsonl when another process changed it. True on reload."""
        with self.lock:
            if self._edits_signature() == self._edits_stat:
                return False
            path = self.edits_path
            try:
                with self._file_lock(path, shared=True):
                    self._edits, self.op_count = self._load_edits()
            except FileNotFoundError:
                self._edits, self.op_count = self._load_edits()
            return True

    def apply_ops(
        self, ops: Iterable[object], expected_digest: str | None = None
    ) -> dict[str, object]:
        """Validate every op, then apply and append them all, or none.

        Ops may be EditOp values or their JSON objects. The file lock is
        taken first, so another process serving the same directory cannot
        interleave: the state is reloaded when edits.jsonl changed on disk,
        then a stale expected_digest raises DigestConflict, then the batch
        is dry-run and written with one append. Memory changes only after
        the write succeeds.
        """
        parsed = [op if isinstance(op, EditOp) else EditOp.from_dict(op) for op in ops]
        if not parsed:
            raise ValueError("no operations")
        with self.lock:
            path = self.edits_path
            with self._file_lock(path):
                if self._edits_signature() != self._edits_stat:
                    self._edits, self.op_count = self._load_edits()
                current = self._edits.digest()
                if expected_digest is not None and expected_digest != current:
                    raise DigestConflict(current)
                apply_ops_full(self._edits.notes(), parsed, self._edits.fx_spans())  # Dry run.
                try:
                    append_ops(path, parsed)
                except OSError:
                    self._edits_stat = None  # Re-read the log before the next edit.
                    raise
                for op in parsed:
                    self._edits.apply(op)
                self.op_count += len(parsed)
                self._edits_stat = self._edits_signature()
            return self.edit_state()

    def edit_state(self) -> dict[str, object]:
        with self.lock:
            return {
                "notes": [asdict(note) for note in self._edits.notes()],
                "fx_spans": [span.to_dict() for span in self._edits.fx_spans()],
                "state_digest": self._edits.digest(),
                "op_count": self.op_count,
            }

    def set_groups(
        self,
        track_groups: Mapping[str, str] | None = None,
        stem_groups: Mapping[str, str] | None = None,
    ) -> dict[str, object]:
        """Save group choices to track_groups.json. No edit op is written.

        An exclusive lock on the session directory serialises writers
        across processes, and the saved choices are re-read under it, so
        two servers on the same directory merge their changes instead of
        losing one. Locking the directory creates no edits.jsonl.
        """
        tracks = _check_groups("track_groups", {} if track_groups is None else track_groups)
        stems = _check_groups("stem_groups", {} if stem_groups is None else stem_groups, self._stems)
        with self.lock:
            with self._directory_lock():
                disk_tracks, disk_stems = self._load_groups()
                new_tracks = {**disk_tracks, **tracks}
                new_stems = {**disk_stems, **stems}
                data = {"track_groups": new_tracks, "stem_groups": new_stems}
                text = json.dumps(data, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
                self._replace(self.groups_path, text.encode("utf-8"))
                self.track_overrides, self.stem_overrides = new_tracks, new_stems
                self._groups_stat = self._groups_signature()
            return {"track_groups": self.track_groups(), "stem_groups": self.stem_groups()}

    @staticmethod
    def _replace(path: Path, data: bytes) -> None:
        """Write an exclusive sibling temporary file, then rename it over the target."""
        replace_bytes(path, data)

    # Renders.

    def renders(self) -> list[dict[str, object]]:
        try:
            directory = self.renders_dir()
        except ValueError:
            return []  # A linked renders/ is never listed; bakes report the problem.
        if not directory.exists():
            return []
        out = []
        for entry in sorted(directory.iterdir(), key=lambda p: p.name):
            if _is_valid_render_filename(entry.name) and _regular_file(entry):
                out.append(
                    {
                        "filename": entry.name,
                        "kind": "midi" if entry.suffix == ".mid" else "wav",
                        "size": entry.stat().st_size,
                        "download_url": f"/api/renders/{entry.name}",
                    }
                )
        return out

    def render_file(self, filename: object) -> Path:
        """Find an existing render by bare file name. Raises KeyError."""
        if not _is_valid_render_filename(filename):
            raise KeyError(filename)
        try:
            directory = self.renders_dir()
        except ValueError:
            raise KeyError(filename) from None  # A linked renders/ is never served.
        path = directory / filename
        if not _regular_file(path) or path.resolve().parent != directory.resolve():
            raise KeyError(filename)
        return path

    def _render_target(self, name: str | None, suffix: str) -> Path:
        filename = render_filename(name, suffix)
        directory = self.renders_dir(create=True)
        path = directory / filename
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError(f"render target {filename} is not a regular file")
        return path

    def _snapshot(self) -> tuple[list[NoteEvent], list[FxSpan], dict[str, str], dict[str, str], int, str]:
        """Copy what a bake needs under the lock, so rendering runs without it."""
        with self.lock:
            self.refresh_edits()
            self.refresh_groups()
            return (
                self._edits.notes(),
                self._edits.fx_spans(),
                self.track_groups(),
                self.stem_groups(),
                self.total_ticks(),
                self._edits.digest(),
            )

    def bake_midi(self, name: str | None = None) -> dict[str, object]:
        """Write the baked Format 1 MIDI file to renders/."""
        path = self._render_target(name, ".mid")
        notes, spans, groups, _, _, digest = self._snapshot()
        baked = evaluate_punch_fx(notes, spans, groups, self.ppq)
        data = encode_midi(
            MidiDocument(
                ppq=self.ppq,
                notes=baked.notes,
                controls=self.document.controls + baked.controls,
                tempo_us=self.document.tempo_us,
                time_signature=self.document.time_signature,
                tracks=self.document.tracks,
            )
        )
        replace_bytes(path, data)
        return {
            "filename": path.name,
            "download_url": f"/api/renders/{path.name}",
            "input_notes": len(notes),
            "output_notes": len(baked.notes),
            "fx_spans": len(spans),
            "controls": len(baked.controls),
            "state_digest": digest,
            "baked_digest": baked.digest,
            "sha256": hashlib.sha256(data).hexdigest(),
        }

    def stem_audio(
        self, sample_rate: int = DEFAULT_SAMPLE_RATE, groups: Mapping[str, str] | None = None
    ) -> list[StemAudio]:
        groups = self.stem_groups() if groups is None else groups
        out = []
        for stem in self.stems:
            left, right = read_wav_stereo_f32(self.stem_file(stem.stem_id), sample_rate)
            out.append(StemAudio(stem.stem_id, stem.name, groups[stem.stem_id], left, right))
        return out

    def render(self, sample_rate: int = DEFAULT_SAMPLE_RATE) -> tuple[RenderResult, dict[str, object]]:
        """Render MIDI, stems and FX in memory. Returns the audio and digests.

        The state is copied under the lock; the render itself runs without
        it, so edits and other requests never wait for a long mix.
        """
        check_sample_rate(sample_rate)
        notes, spans, groups, stem_groups, total, digest = self._snapshot()
        baked = evaluate_punch_fx(notes, spans, groups, self.ppq)
        result = render_mix(
            baked,
            tempo_us=self.document.tempo_us,
            fx_spans=spans,
            track_groups=groups,
            controls=self.document.controls,
            stems=self.stem_audio(sample_rate, stem_groups),
            sample_rate=sample_rate,
            min_ticks=total,
        )
        return result, {
            "fx_spans": len(spans),
            "stems": len(self.stems),
            "state_digest": digest,
            "baked_digest": baked.digest,
        }

    def bake_wav(
        self, name: str | None = None, sample_rate: int = DEFAULT_SAMPLE_RATE
    ) -> dict[str, object]:
        """Render MIDI, stems and FX to a stereo WAV preview in renders/."""
        check_sample_rate(sample_rate)
        path = self._render_target(name, ".wav")
        result, info = self.render(sample_rate)
        summary = render_wav(path, result)  # An exclusive temporary file, then a rename.
        return {
            "filename": path.name,
            "download_url": f"/api/renders/{path.name}",
            **summary,
            **info,
        }

    def source_paths(self) -> list[Path]:
        """The read-only input files: MIDI files and WAV stems."""
        return [self.root / name for name in self.midi_files] + [
            self.root / stem.filename for stem in self.stems
        ]

    def protected_paths(self) -> list[Path]:
        """Files an export must never replace: the inputs, edits.jsonl and track_groups.json."""
        return [*self.source_paths(), self.root / EDITS_FILE, self.root / GROUPS_FILE]


def demo_document() -> MidiDocument:
    """A four-bar synthetic groove at 120 BPM: drums, bass and keys."""
    ppq = 480
    bar = ppq * 4
    eighth = ppq // 2
    notes: list[NoteEvent] = []

    def add(track: str, channel: int, pitch: int, start: int, length: int, velocity: int) -> None:
        number = sum(1 for n in notes if n.track == track)
        notes.append(NoteEvent(f"{track.lower()}-{number}", pitch, start, length, velocity, channel, track))

    chords = [(48, (60, 64, 67, 71)), (45, (57, 60, 64, 67)), (41, (57, 60, 64, 65)), (43, (55, 59, 62, 65))]
    for index, (root, chord) in enumerate(chords):
        start = index * bar
        for beat in range(4):
            tick = start + beat * ppq
            add("Drums", 9, 36 if beat % 2 == 0 else 38, tick, eighth // 2, 112 if beat % 2 == 0 else 104)
        for step in range(8):
            tick = start + step * eighth
            last = index == 3 and step == 7
            add("Drums", 9, 46 if last else 42, tick, eighth // 2, 92 if step % 2 == 0 else 68)
            add("Bass", 0, root + (12 if step % 4 == 3 else 0), tick, eighth - 20, 100 if step % 2 == 0 else 84)
        for pitch in chord:
            add("Keys", 1, pitch, start, bar - 40, 72)
    return MidiDocument(ppq=ppq, notes=tuple(notes), tempo_us=DEFAULT_TEMPO_US, tracks=("Drums", "Bass", "Keys"))


def create_demo_session(directory: str | Path) -> Path:
    """Write the synthetic demo groove into an empty or new directory."""
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True)
    write_midi(root / "demo-groove.mid", demo_document())
    return root
