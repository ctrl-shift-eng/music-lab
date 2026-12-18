"""Standard MIDI File (SMF) reading and writing with the standard library.

Reads Format 0 and Format 1 files and writes Format 1 files. Notes become
NoteEvent values; CC and pitch bend become ControlEvent values.
"""

import struct
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from .atomic_io import replace_bytes
from .edit_log import NoteEvent
from .punch_fx import ControlEvent, Group, infer_track_groups

DEFAULT_TEMPO_US = 500_000  # 120 BPM


@dataclass(frozen=True)
class MidiDocument:
    ppq: int
    notes: tuple[NoteEvent, ...] = ()
    controls: tuple[ControlEvent, ...] = ()
    tempo_us: int = DEFAULT_TEMPO_US
    time_signature: tuple[int, int] = (4, 4)
    tracks: tuple[str, ...] = field(default=())
    format: int = 1

    def __post_init__(self) -> None:
        if type(self.ppq) is not int or not 1 <= self.ppq <= 0x7FFF:
            raise ValueError("invalid ppq")
        if type(self.tempo_us) is not int or not 1 <= self.tempo_us <= 0xFFFFFF:
            raise ValueError("invalid tempo")
        numerator, denominator = self.time_signature
        if not 1 <= numerator <= 255 or denominator not in [2**n for n in range(8)]:
            raise ValueError("invalid time signature")

    @property
    def bpm(self) -> float:
        return 60_000_000 / self.tempo_us

    def track_order(self) -> list[str]:
        """Declared tracks first, then any other track in name order."""
        used = {note.track for note in self.notes} | {c.track for c in self.controls}
        order = list(dict.fromkeys(self.tracks))
        return order + sorted(used - set(order))

    def track_groups(self) -> dict[str, Group]:
        return infer_track_groups(self.notes)


def tempo_from_bpm(bpm: float) -> int:
    if not 1 <= bpm <= 1000:
        raise ValueError("invalid bpm")
    return round(60_000_000 / bpm)


class _Reader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def take(self, size: int) -> bytes:
        if size < 0 or self.pos + size > len(self.data):
            raise ValueError("truncated MIDI data")
        chunk = self.data[self.pos : self.pos + size]
        self.pos += size
        return chunk

    def byte(self) -> int:
        return self.take(1)[0]

    def vlq(self) -> int:
        value = 0
        for _ in range(4):
            byte = self.byte()
            value = (value << 7) | (byte & 0x7F)
            if not byte & 0x80:
                return value
        raise ValueError("invalid variable-length quantity")

    def done(self) -> bool:
        return self.pos >= len(self.data)


@dataclass
class _Track:
    name: str | None = None
    notes: list[tuple[int, int, int, int, int]] = field(default_factory=list)
    controls: list[tuple[int, int, str, int, int | None]] = field(default_factory=list)


def _parse_track(data: bytes, meta: dict[str, object]) -> _Track:
    reader = _Reader(data)
    track = _Track()
    open_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}
    tick = 0
    status = 0
    while not reader.done():
        tick += reader.vlq()
        first = reader.byte()
        if first == 0xFF:
            kind = reader.byte()
            payload = reader.take(reader.vlq())
            if kind == 0x2F:
                break
            if kind == 0x03 and track.name is None:
                track.name = payload.decode("utf-8", errors="replace").strip() or None
            elif kind == 0x51 and len(payload) == 3 and "tempo_us" not in meta:
                meta["tempo_us"] = int.from_bytes(payload, "big") or DEFAULT_TEMPO_US
            elif kind == 0x58 and len(payload) >= 2 and "time_signature" not in meta:
                if payload[1] < 8:
                    meta["time_signature"] = (max(1, payload[0]), 2 ** payload[1])
            continue
        if first in (0xF0, 0xF7):
            reader.take(reader.vlq())
            status = 0
            continue
        if first & 0x80:
            status = first
            data1 = reader.byte()
        elif status:
            data1 = first  # Running status.
        else:
            raise ValueError("MIDI data byte without status")
        kind, channel = status & 0xF0, status & 0x0F
        if kind in (0xC0, 0xD0):
            continue
        data2 = reader.byte()
        if (data1 | data2) & 0x80:
            raise ValueError("invalid MIDI data byte")
        if kind == 0x90 and data2:
            open_notes.setdefault((channel, data1), []).append((tick, data2))
        elif kind in (0x80, 0x90):
            started = open_notes.get((channel, data1))
            if started:
                start, velocity = started.pop(0)
                track.notes.append((start, max(1, tick - start), data1, velocity, channel))
        elif kind == 0xB0:
            track.controls.append((tick, channel, "cc", data2, data1))
        elif kind == 0xE0:
            track.controls.append((tick, channel, "pitch_bend", ((data2 << 7) | data1) - 8192, None))
    for (channel, pitch), started in sorted(open_notes.items()):
        for start, velocity in started:
            track.notes.append((start, max(1, tick - start), pitch, velocity, channel))
    return track


def _unique(name: str, taken: set[str]) -> str:
    candidate, number = name, 2
    while candidate in taken:
        candidate, number = f"{name} ({number})", number + 1
    taken.add(candidate)
    return candidate


def read_midi(path: str | Path) -> MidiDocument:
    """Read a Format 0 or Format 1 SMF file. Note IDs are stable per file."""
    reader = _Reader(Path(path).read_bytes())
    if reader.take(4) != b"MThd":
        raise ValueError("not a Standard MIDI File")
    size = struct.unpack(">I", reader.take(4))[0]
    if size < 6:
        raise ValueError("invalid MIDI header")
    smf_format, count, division = struct.unpack(">HHH", reader.take(6))
    reader.take(size - 6)
    if smf_format not in (0, 1):
        raise ValueError("only Format 0 and Format 1 MIDI files are supported")
    if division & 0x8000 or not division:
        raise ValueError("SMPTE time division is not supported")
    meta: dict[str, object] = {}
    parsed: list[_Track] = []
    while not reader.done() and len(parsed) < count:
        kind = reader.take(4)
        chunk = reader.take(struct.unpack(">I", reader.take(4))[0])
        if kind == b"MTrk":
            parsed.append(_parse_track(chunk, meta))
    if len(parsed) != count:
        raise ValueError("missing MIDI track chunk")

    notes: list[NoteEvent] = []
    controls: list[ControlEvent] = []
    tracks: list[str] = []
    taken: set[str] = set()
    for index, track in enumerate(parsed):
        lanes: dict[int | None, str] = {}
        if smf_format == 0:
            channels = sorted({n[4] for n in track.notes} | {c[1] for c in track.controls})
            if len(channels) == 1 and track.name:
                lanes[channels[0]] = _unique(track.name, taken)
            else:
                for channel in channels:
                    lanes[channel] = _unique(f"Channel {channel + 1}", taken)
        elif track.notes or track.controls or track.name:
            lanes[None] = _unique(track.name or f"Track {index + 1}", taken)
        else:
            continue
        tracks.extend(lanes.values())
        for number, (start, length, pitch, velocity, channel) in enumerate(sorted(track.notes)):
            name = lanes.get(None) or lanes[channel]
            notes.append(
                NoteEvent(f"t{index}-n{number}", pitch, start, length, velocity, channel, name)
            )
        for tick, channel, kind, value, controller in track.controls:
            name = lanes.get(None) or lanes[channel]
            controls.append(ControlEvent(tick, name, channel, kind, value, controller))  # type: ignore[arg-type]
    return MidiDocument(
        ppq=division,
        notes=tuple(notes),
        controls=tuple(controls),
        tempo_us=meta.get("tempo_us", DEFAULT_TEMPO_US),  # type: ignore[arg-type]
        time_signature=meta.get("time_signature", (4, 4)),  # type: ignore[arg-type]
        tracks=tuple(tracks),
        format=smf_format,
    )


def _vlq(value: int) -> bytes:
    if value < 0 or value > 0x0FFFFFFF:
        raise ValueError("MIDI delta time out of range")
    out = [value & 0x7F]
    value >>= 7
    while value:
        out.append(0x80 | (value & 0x7F))
        value >>= 7
    return bytes(reversed(out))


def _meta(kind: int, payload: bytes) -> bytes:
    return bytes([0xFF, kind]) + _vlq(len(payload)) + payload


def _chunk(events: Iterable[tuple[int, bytes]]) -> bytes:
    body = bytearray()
    last = 0
    for tick, message in events:
        body += _vlq(tick - last) + message
        last = tick
    body += _vlq(0) + _meta(0x2F, b"")
    return b"MTrk" + struct.pack(">I", len(body)) + bytes(body)


def _track_events(
    notes: Iterable[NoteEvent], controls: Iterable[ControlEvent]
) -> list[tuple[int, bytes]]:
    # At equal ticks: note-offs, then controls, then note-ons. Ties keep input order.
    events: list[tuple[int, int, int, bytes]] = []
    for note in sorted(notes, key=lambda n: (n.start_tick, n.channel, n.pitch, n.note_id)):
        end = note.start_tick + note.duration_tick
        events.append((note.start_tick, 2, len(events), bytes([0x90 | note.channel, note.pitch, note.velocity])))
        events.append((end, 0, len(events), bytes([0x80 | note.channel, note.pitch, 0])))
    for control in controls:
        if control.kind == "cc":
            assert control.controller is not None
            message = bytes([0xB0 | control.channel, control.controller, control.value])
        else:
            value = control.value + 8192
            message = bytes([0xE0 | control.channel, value & 0x7F, value >> 7])
        events.append((control.tick, 1, len(events), message))
    return [(tick, message) for tick, _, _, message in sorted(events)]


def encode_midi(doc: MidiDocument) -> bytes:
    """The bytes of a Format 1 SMF file: a tempo track, then one track per name."""
    numerator, denominator = doc.time_signature
    conductor = [
        (0, _meta(0x51, doc.tempo_us.to_bytes(3, "big"))),
        (0, _meta(0x58, bytes([numerator, denominator.bit_length() - 1, 24, 8]))),
    ]
    chunks = [_chunk(conductor)]
    for name in doc.track_order():
        events = [(0, _meta(0x03, name.encode("utf-8")))] + _track_events(
            (n for n in doc.notes if n.track == name),
            (c for c in doc.controls if c.track == name),
        )
        chunks.append(_chunk(events))
    header = b"MThd" + struct.pack(">IHHH", 6, 1, len(chunks), doc.ppq)
    return header + b"".join(chunks)


def write_midi(path: str | Path, doc: MidiDocument) -> None:
    """Write a Format 1 SMF file atomically through an exclusive temporary file."""
    replace_bytes(path, encode_midi(doc))
