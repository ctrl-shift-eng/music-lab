"""Deterministic Punch-in FX evaluation over MIDI notes.

The rules here mirror data/punch_fx_spec.json, which the browser engine also
reads. All math is integer math so both engines agree bit for bit.
"""

import hashlib
import json
import re
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import asdict, dataclass, replace
from typing import Literal

from .edit_log import FxSpan, NoteEvent, ordered_spans
from .fx_spec import EFFECTS, GROUPS, SPEC

Group = Literal["percussion", "melodic"]
_MASK = 0xFFFFFFFF
_TRACK_RULES = SPEC["track_groups"]
_NAME_TOKEN = re.compile(_TRACK_RULES["name_token_pattern"])
_PERCUSSION_TOKENS = frozenset(_TRACK_RULES["percussion_name_tokens"])
_PERCUSSION_CHANNEL = _TRACK_RULES["percussion_channel_index"]
GENERATED_TRACK = _TRACK_RULES["generated_percussion_track"]
# A single-track span aimed at a WAV stem names it "stem:<stem_id>", so a
# MIDI track and a stem that share a name ("Bass") stay apart. Such a span
# never touches MIDI notes and never generates MIDI notes.
STEM_TARGET_PREFIX = "stem:"
# A MIDI track whose own name starts with "stem:" or "midi:" is targeted as
# "midi:<name>", so it never reads as a stem. Other MIDI tracks keep their
# bare name, so older logs stay valid. Only those two escaped forms decode:
# a bare legacy target "midi:Lead" still names the MIDI track "midi:Lead".
MIDI_TARGET_PREFIX = "midi:"
_ESCAPED_MIDI_TARGETS = (MIDI_TARGET_PREFIX + STEM_TARGET_PREFIX, MIDI_TARGET_PREFIX + MIDI_TARGET_PREFIX)


def is_stem_target(track: str | None) -> bool:
    return isinstance(track, str) and track.startswith(STEM_TARGET_PREFIX)


def is_midi_target(track: str | None) -> bool:
    """True for an escaped "midi:stem:<x>" or "midi:midi:<x>" target (encode_midi_target)."""
    return isinstance(track, str) and track.startswith(_ESCAPED_MIDI_TARGETS)


def encode_midi_target(track: str) -> str:
    """The single-track span target for MIDI track name."""
    if track.startswith((STEM_TARGET_PREFIX, MIDI_TARGET_PREFIX)):
        return MIDI_TARGET_PREFIX + track
    return track


def decode_midi_target(target: str) -> str:
    """The MIDI track a non-stem target names."""
    return target[len(MIDI_TARGET_PREFIX) :] if is_midi_target(target) else target


_GENERATED_CHANNEL = _TRACK_RULES["generated_percussion_channel_index"]
_STAGES = tuple(SPEC["evaluation"]["stages"])


def mulberry32(seed: int) -> Iterator[int]:
    """Yield the mulberry32 sequence of unsigned 32-bit integers for a seed."""
    state = seed & _MASK
    while True:
        state = (state + 0x6D2B79F5) & _MASK
        t = ((state ^ (state >> 15)) * (state | 1)) & _MASK
        t = (t ^ ((t + ((t ^ (t >> 7)) * (t | 61))) & _MASK)) & _MASK
        yield (t ^ (t >> 14)) & _MASK


def mulberry32_float(value: int) -> float:
    return value / 4294967296


def _first(seed: int) -> int:
    return next(mulberry32(seed))


@dataclass(frozen=True)
class ControlEvent:
    """A MIDI control change ("cc") or pitch bend ("pitch_bend", -8192..8191)."""

    tick: int
    track: str
    channel: int
    kind: Literal["cc", "pitch_bend"]
    value: int
    controller: int | None = None

    def __post_init__(self) -> None:
        if type(self.tick) is not int or self.tick < 0:
            raise ValueError("invalid tick")
        if not isinstance(self.track, str) or not self.track.strip():
            raise ValueError("invalid track")
        if type(self.channel) is not int or not 0 <= self.channel <= 15:
            raise ValueError("invalid channel")
        if self.kind == "cc":
            low, high = 0, 127
            if type(self.controller) is not int or not 0 <= self.controller <= 127:
                raise ValueError("invalid controller")
        elif self.kind == "pitch_bend":
            low, high = -8192, 8191
            if self.controller is not None:
                raise ValueError("pitch bend takes no controller")
        else:
            raise ValueError("invalid control kind")
        if type(self.value) is not int or not low <= self.value <= high:
            raise ValueError("invalid control value")

    def to_dict(self) -> dict[str, object]:
        return {key: value for key, value in asdict(self).items() if value is not None}


@dataclass(frozen=True)
class BakedPerformance:
    notes: tuple[NoteEvent, ...]
    controls: tuple[ControlEvent, ...]
    ppq: int
    digest: str


def default_track_group(track: str, channels: Iterable[int] = ()) -> Group:
    """Percussion for channel 10 or drum-like names, else melodic."""
    if _PERCUSSION_CHANNEL in set(channels):
        return "percussion"
    if _PERCUSSION_TOKENS.intersection(_NAME_TOKEN.findall(track.casefold())):
        return "percussion"
    return _TRACK_RULES["default"]


def infer_track_groups(notes: Iterable[NoteEvent]) -> dict[str, Group]:
    channels: dict[str, set[int]] = {}
    for note in notes:
        channels.setdefault(note.track, set()).add(note.channel)
    return {track: default_track_group(track, used) for track, used in sorted(channels.items())}


def _note_key(note: NoteEvent) -> tuple[int, str, int, int, str]:
    return (note.start_tick, note.track, note.channel, note.pitch, note.note_id)


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def _end(note: NoteEvent) -> int:
    return note.start_tick + note.duration_tick


class _Context:
    def __init__(
        self, notes: list[NoteEvent], groups: Mapping[str, str], ppq: int
    ) -> None:
        self.ppq = ppq
        self.step = max(1, ppq // 4)
        self.groups: dict[str, str] = {**infer_track_groups(notes), **groups}
        self.channels: dict[str, int] = {}
        for note in sorted(notes, key=_note_key):
            self.channels.setdefault(note.track, note.channel)
        self.source = notes
        self.controls: list[tuple[int, int, int, ControlEvent]] = []

    def group(self, track: str) -> str:
        if track not in self.groups:
            self.groups[track] = default_track_group(track, [self.channel(track)])
        return self.groups[track]

    def channel(self, track: str) -> int:
        if track in self.channels:
            return self.channels[track]
        if self.groups.get(track) == "percussion" or track == GENERATED_TRACK:
            return _GENERATED_CHANNEL
        return 0

    def targets(self, span: FxSpan, note: NoteEvent) -> bool:
        if span.scope == "track" and (
            is_stem_target(span.track) or note.track != decode_midi_target(span.track)  # type: ignore[arg-type]
        ):
            return False
        return self.group(note.track) == span.group

    def _track_matches(self, span: FxSpan) -> bool:
        """A single-track span reaches its MIDI track only when the groups agree."""
        assert span.track is not None
        return not is_stem_target(span.track) and self.group(decode_midi_target(span.track)) == span.group

    def target_tracks(self, span: FxSpan) -> list[str]:
        if span.scope == "track":
            return [decode_midi_target(span.track)] if self._track_matches(span) else []  # type: ignore[arg-type]
        return sorted(track for track, group in self.groups.items() if group == span.group)

    def generator_track(self, span: FxSpan) -> str | None:
        """The track generated notes go to, or None when the span generates nothing."""
        if span.scope == "track":
            return decode_midi_target(span.track) if self._track_matches(span) else None  # type: ignore[arg-type]
        tracks = self.target_tracks(span)
        return tracks[0] if tracks else GENERATED_TRACK

    def grid(self, span: FxSpan) -> list[int]:
        first = -(-span.start_tick // self.step)
        return list(range(first, -(-span.end_tick // self.step)))

    def emit(self, tick: int, reset: bool, event_fields: dict[str, object]) -> None:
        event = ControlEvent(tick=tick, **event_fields)  # type: ignore[arg-type]
        self.controls.append((tick, 0 if reset else 1, len(self.controls), event))


def _copy(note: NoteEvent, span: FxSpan, suffix: object, **changes: int) -> NoteEvent:
    return replace(note, note_id=f"{note.note_id}~{span.fx_id}~{suffix}", **changes)


def _inside(span: FxSpan, tick: int) -> bool:
    return span.start_tick <= tick < span.end_tick


# Generate stage: new notes from patterns or other tracks.


def _perc_follow(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    params = EFFECTS[span.effect]["params"]
    track = ctx.generator_track(span)
    if track is None:
        return notes
    onsets: dict[int, int] = {}
    for note in ctx.source:
        if ctx.group(note.track) == "melodic" and _inside(span, note.start_tick):
            onsets[note.start_tick] = max(onsets.get(note.start_tick, 0), note.velocity)
    gate = max(1, ctx.step // params["gate_divisor"])
    for tick, velocity in sorted(onsets.items()):
        if velocity >= params["accent_velocity"]:
            pitch = params["accent_pitch"]
        elif velocity >= params["mid_velocity"]:
            pitch = params["mid_pitch"]
        else:
            pitch = params["light_pitch"]
        notes.append(
            NoteEvent(
                f"{span.fx_id}~follow~{tick}",
                pitch,
                tick,
                min(gate, span.end_tick - tick),
                velocity,
                ctx.channel(track),
                track,
            )
        )
    return notes


def _kick_snare_fill(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    params = EFFECTS[span.effect]["params"]
    track = ctx.generator_track(span)
    if track is None:
        return notes
    steps = ctx.grid(span)
    count = len(steps)
    rng = mulberry32(span.seed)
    low, high = params["velocity_floor"], params["velocity_ceiling"]
    gate = max(1, ctx.step // params["gate_divisor"])
    for index, step in enumerate(steps):
        bits = next(rng)
        if count - index <= params["roll_sixteenths"] or step % 4 == 2:
            pitch = params["snare_pitch"]
        elif step % 4 == 0:
            pitch = params["kick_pitch"]
        elif bits & 3 == 0:
            continue
        elif bits & 3 == 1:
            pitch = params["kick_pitch"]
        else:
            pitch = params["snare_pitch"]
        tick = step * ctx.step
        velocity = low + (high - low) * (index + 1) // count
        notes.append(
            NoteEvent(
                f"{span.fx_id}~fill~{step}",
                pitch,
                tick,
                min(gate, span.end_tick - tick),
                velocity,
                ctx.channel(track),
                track,
            )
        )
    return notes


def _hat_groove(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    params = EFFECTS[span.effect]["params"]
    track = ctx.generator_track(span)
    if track is None:
        return notes
    rng = mulberry32(span.seed)
    swing = ctx.step // params["swing_divisor"]
    for step in ctx.grid(span):
        bits = next(rng)
        tick = step * ctx.step + (swing if step % 2 else 0)
        if tick >= span.end_tick:
            continue
        if step % 4 == 2:
            pitch, velocity, length = params["open_pitch"], params["open_velocity"], ctx.step
        else:
            pitch = params["closed_pitch"]
            velocity = params["downbeat_velocity" if step % 4 == 0 else "offbeat_velocity"]
            length = max(1, ctx.step // params["closed_gate_divisor"])
        notes.append(
            NoteEvent(
                f"{span.fx_id}~hat~{step}",
                pitch,
                tick,
                min(length, span.end_tick - tick),
                min(127, velocity + (bits >> params["humanize_shift"])),
                ctx.channel(track),
                track,
            )
        )
    return notes


# Time stage: notes inside the span are replaced or retriggered.


def _repeat(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    window = min(
        EFFECTS[span.effect]["params"]["window_sixteenths"] * ctx.step,
        span.end_tick - span.start_tick,
    )
    loop_end = span.start_tick + window
    out: list[NoteEvent] = []
    captured: list[NoteEvent] = []
    for note in notes:
        if not ctx.targets(span, note) or not _inside(span, note.start_tick):
            out.append(note)
        elif note.start_tick < loop_end:
            note = replace(note, duration_tick=min(note.duration_tick, loop_end - note.start_tick))
            captured.append(note)
            out.append(note)
    for note in sorted(captured, key=_note_key):
        tick, lap = note.start_tick + window, 1
        while tick < span.end_tick:
            length = min(note.duration_tick, span.end_tick - tick)
            out.append(_copy(note, span, lap, start_tick=tick, duration_tick=length))
            tick, lap = tick + window, lap + 1
    return out


def _chop(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    params = EFFECTS[span.effect]["params"]
    accents = params["accent_percent"]
    longest = params["max_duration_sixteenths"] * ctx.step
    hits = [n for n in notes if ctx.targets(span, n) and _inside(span, n.start_tick)]
    onsets: dict[str, list[int]] = {}
    for note in hits:
        onsets.setdefault(note.track, []).append(note.start_tick)
    out = list(notes)
    for note in sorted(hits, key=_note_key):
        later = [tick for tick in onsets[note.track] if tick > note.start_tick]
        stop = min(later, default=span.end_tick)
        for step in ctx.grid(span):
            tick = step * ctx.step
            if not note.start_tick < tick < stop:
                continue
            percent = accents[step % len(accents)]
            out.append(
                _copy(
                    note,
                    span,
                    step,
                    start_tick=tick,
                    duration_tick=min(note.duration_tick, longest, span.end_tick - tick),
                    velocity=max(1, note.velocity * percent // 100),
                )
            )
    return out


def _stutter(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    gate = max(1, ctx.step // EFFECTS[span.effect]["params"]["gate_divisor"])
    out: list[NoteEvent] = []
    for note in sorted(notes, key=_note_key):
        end = _end(note)
        if not ctx.targets(span, note) or end <= span.start_tick or note.start_tick >= span.end_tick:
            out.append(note)
            continue
        first = max(note.start_tick, span.start_tick)
        stop = min(end, span.end_tick)
        if note.start_tick < span.start_tick:
            out.append(replace(note, duration_tick=span.start_tick - note.start_tick))
        ticks = [first] + [
            step * ctx.step for step in ctx.grid(span) if first < step * ctx.step < stop
        ]
        for tick in ticks:
            out.append(
                _copy(note, span, tick, start_tick=tick, duration_tick=min(gate, stop - tick))
            )
        if end > span.end_tick:
            out.append(
                _copy(
                    note,
                    span,
                    "tail",
                    start_tick=span.end_tick,
                    duration_tick=end - span.end_tick,
                )
            )
    return out


def _mel_follow(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    onsets = sorted(
        {
            n.start_tick
            for n in notes
            if ctx.group(n.track) == "percussion" and _inside(span, n.start_tick)
        }
    )
    if not onsets:
        return notes
    out: list[NoteEvent] = []
    sources: dict[str, list[NoteEvent]] = {}
    for note in notes:
        if not ctx.targets(span, note):
            out.append(note)
            continue
        sources.setdefault(note.track, []).append(note)
        if note.start_tick < span.start_tick < _end(note):
            # Held notes stop where the percussion-driven retriggers take over.
            out.append(replace(note, duration_tick=span.start_tick - note.start_tick))
        elif not _inside(span, note.start_tick):
            out.append(note)
    for track in sorted(sources):
        for index, tick in enumerate(onsets):
            heard = [n.start_tick for n in sources[track] if n.start_tick <= tick]
            if not heard:
                continue
            latest = max(heard)
            stop = onsets[index + 1] if index + 1 < len(onsets) else span.end_tick
            for note in sorted(sources[track], key=_note_key):
                if note.start_tick == latest:
                    out.append(_copy(note, span, tick, start_tick=tick, duration_tick=stop - tick))
    return out


# Transform stage: per-note changes for notes starting inside the span.


def _transform(
    change: Callable[[_Context, FxSpan, NoteEvent, int], NoteEvent],
) -> Callable[[_Context, FxSpan, list[NoteEvent]], list[NoteEvent]]:
    def run(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
        hits = sorted(
            (n for n in notes if ctx.targets(span, n) and _inside(span, n.start_tick)),
            key=_note_key,
        )
        index = {note.note_id: number for number, note in enumerate(hits)}
        return [
            change(ctx, span, note, index[note.note_id]) if note.note_id in index else note
            for note in notes
        ]

    return run


@_transform
def _octave(ctx: _Context, span: FxSpan, note: NoteEvent, index: int) -> NoteEvent:
    shift = EFFECTS[span.effect]["params"]["semitones"]
    return replace(note, pitch=_clamp(note.pitch + shift, 0, 127))


@_transform
def _short(ctx: _Context, span: FxSpan, note: NoteEvent, index: int) -> NoteEvent:
    length = max(1, ctx.ppq // EFFECTS[span.effect]["params"]["ppq_divisor"])
    return replace(note, duration_tick=min(note.duration_tick, length))


@_transform
def _soft_velocity(ctx: _Context, span: FxSpan, note: NoteEvent, index: int) -> NoteEvent:
    start = EFFECTS[span.effect]["params"]["velocity_start_percent"]
    percent = start + (100 - start) * (note.start_tick - span.start_tick) // (
        span.end_tick - span.start_tick
    )
    return replace(note, velocity=max(1, note.velocity * percent // 100))


@_transform
def _random_kit(ctx: _Context, span: FxSpan, note: NoteEvent, index: int) -> NoteEvent:
    kit = EFFECTS[span.effect]["params"]["kit"]
    bits = _first(span.seed ^ (note.start_tick // ctx.step))
    return replace(note, pitch=kit[(bits + note.pitch) % len(kit)])


@_transform
def _random_leap(ctx: _Context, span: FxSpan, note: NoteEvent, index: int) -> NoteEvent:
    leaps = EFFECTS[span.effect]["params"]["intervals"]
    bits = _first(span.seed ^ index)
    return replace(note, pitch=_clamp(note.pitch + leaps[bits % len(leaps)], 0, 127))


# Mute stage: runs after every note stage so mute always wins.


def _mute(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
    out = []
    for note in notes:
        if not ctx.targets(span, note) or note.start_tick >= span.end_tick:
            out.append(note)
        elif note.start_tick < span.start_tick:
            if _end(note) > span.start_tick:
                note = replace(note, duration_tick=span.start_tick - note.start_tick)
            out.append(note)
    return out


# Control stage: CC and pitch bend curves per target track.


def _controls(
    values: Callable[[_Context, FxSpan], list[tuple[int, int]]],
) -> Callable[[_Context, FxSpan, list[NoteEvent]], list[NoteEvent]]:
    def run(ctx: _Context, span: FxSpan, notes: list[NoteEvent]) -> list[NoteEvent]:
        params = EFFECTS[span.effect]["params"]
        controller = params.get("controller")
        kind = "pitch_bend" if controller is None else "cc"
        points = values(ctx, span)
        for track in ctx.target_tracks(span):
            base = {"track": track, "channel": ctx.channel(track), "kind": kind}
            if controller is not None:
                base["controller"] = controller
            for tick, value in points:
                ctx.emit(tick, False, {**base, "value": value})
            ctx.emit(span.end_tick, True, {**base, "value": params["reset"]})
        return notes

    return run


@_controls
def _pan_alternate(ctx: _Context, span: FxSpan) -> list[tuple[int, int]]:
    sides = EFFECTS[span.effect]["params"]["values"]
    return [(step * ctx.step, sides[step % len(sides)]) for step in ctx.grid(span)]


@_controls
def _pan_sweep(ctx: _Context, span: FxSpan) -> list[tuple[int, int]]:
    params = EFFECTS[span.effect]["params"]
    period = params["period_sixteenths"]
    half = period // 2
    points = []
    for step in ctx.grid(span):
        phase = (step + period // 4) % period
        height = phase if phase <= half else period - phase
        points.append((step * ctx.step, params["min"] + (params["max"] - params["min"]) * height // half))
    return points


@_controls
def _swell(ctx: _Context, span: FxSpan) -> list[tuple[int, int]]:
    start = EFFECTS[span.effect]["params"]["cc_start"]
    length = span.end_tick - span.start_tick
    return [
        (step * ctx.step, start + (127 - start) * (step * ctx.step - span.start_tick) // length)
        for step in ctx.grid(span)
    ]


@_controls
def _ramp(ctx: _Context, span: FxSpan) -> list[tuple[int, int]]:
    params = EFFECTS[span.effect]["params"]
    target = params["bend_target"]
    interval = max(1, ctx.ppq // params["ppq_divisor"])
    length = span.end_tick - span.start_tick
    sign = -1 if target < 0 else 1
    return [
        (tick, sign * (abs(target) * (tick - span.start_tick) // length))
        for tick in range(span.start_tick, span.end_tick, interval)
    ]


_Runner = Callable[[_Context, FxSpan, list[NoteEvent]], list[NoteEvent]]
_HANDLERS: dict[str, dict[str, _Runner]] = {
    "perc_mute": {"mute": _mute},
    "perc_chop": {"time": _chop},
    "perc_repeat_2": {"time": _repeat},
    "perc_pan_alternate": {"control": _pan_alternate},
    "perc_repeat_3": {"time": _repeat},
    "perc_octave_up": {"transform": _octave},
    "perc_follow": {"generate": _perc_follow},
    "perc_kick_snare_fill": {"generate": _kick_snare_fill},
    "perc_short": {"transform": _short},
    "perc_hat_groove": {"generate": _hat_groove},
    "perc_soft_attack": {"transform": _soft_velocity, "control": _swell},
    "perc_random_kit": {"transform": _random_kit},
    "mel_mute": {"mute": _mute},
    "mel_stutter": {"time": _stutter},
    "mel_repeat_2": {"time": _repeat},
    "mel_pan_sweep": {"control": _pan_sweep},
    "mel_repeat_3": {"time": _repeat},
    "mel_octave_down": {"transform": _octave},
    "mel_follow": {"time": _mel_follow},
    "mel_ramp_up": {"control": _ramp},
    "mel_short": {"transform": _short},
    "mel_ramp_down": {"control": _ramp},
    "mel_soft_attack": {"transform": _soft_velocity, "control": _swell},
    "mel_random_leap": {"transform": _random_leap},
}
assert set(_HANDLERS) == set(EFFECTS)
assert all(set(stages) <= set(_STAGES) for stages in _HANDLERS.values())


def performance_digest(
    notes: Iterable[NoteEvent], controls: Iterable[ControlEvent], ppq: int
) -> str:
    state = {
        "ppq": ppq,
        "notes": [asdict(note) for note in notes],
        "controls": [control.to_dict() for control in controls],
    }
    data = json.dumps(state, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(data.encode()).hexdigest()


STEM_OVERLAY_EFFECTS = frozenset({"perc_kick_snare_fill", "perc_hat_groove"})
_OVERLAY_TRACK = "stem overlay"


def evaluate_stem_overlay_notes(
    fx_spans: Iterable[FxSpan], stem_groups: Mapping[str, str], ppq: int = 480
) -> tuple[NoteEvent, ...]:
    """Drum hits that Kick-snare fill and Hat groove lay over a WAV stem.

    A single-track fill or groove aimed at a percussion stem ("stem:<id>")
    adds no MIDI notes. It plays these synthesized hits instead, made by the
    same generators as the MIDI notes. Each hit's track is the stem target,
    so the renderers can tell it from MIDI. A Mute on that stem or on the
    percussion group wins, with the MIDI Mute rule: hits that start inside
    it go, and a hit that crosses its start ends there.
    """
    spans = ordered_spans(fx_spans)
    out: list[NoteEvent] = []
    for span in spans:
        if span.effect not in STEM_OVERLAY_EFFECTS or span.scope != "track":
            continue
        target = span.track
        if not is_stem_target(target) or span.group != "percussion":
            continue
        if stem_groups.get(target[len(STEM_TARGET_PREFIX) :]) != "percussion":  # type: ignore[index]
            continue
        ctx = _Context([], {_OVERLAY_TRACK: "percussion"}, ppq)
        runner = _HANDLERS[span.effect]["generate"]
        hits = runner(ctx, replace(span, track=_OVERLAY_TRACK), [])
        out.extend(replace(hit, track=target) for hit in hits)  # type: ignore[arg-type]
    for span in spans:
        if "mute" not in _HANDLERS[span.effect] or span.group != "percussion":
            continue
        kept = []
        for note in out:
            if (span.scope == "track" and note.track != span.track) or note.start_tick >= span.end_tick:
                kept.append(note)
            elif note.start_tick < span.start_tick:
                if _end(note) > span.start_tick:
                    note = replace(note, duration_tick=span.start_tick - note.start_tick)
                kept.append(note)
        out = kept
    return tuple(sorted(out, key=_note_key))


def evaluate_punch_fx(
    notes: Iterable[NoteEvent],
    fx_spans: Iterable[FxSpan],
    track_groups: Mapping[str, str] | None = None,
    ppq: int = 480,
) -> BakedPerformance:
    """Apply every FX span to the notes and return the baked performance."""
    if type(ppq) is not int or not 1 <= ppq <= 0x7FFF:
        raise ValueError("invalid ppq")
    groups = dict(track_groups or {})
    if any(group not in GROUPS for group in groups.values()):
        raise ValueError("invalid track group")
    current = sorted(notes, key=_note_key)
    if len({note.note_id for note in current}) != len(current):
        raise ValueError("duplicate note_id")
    ctx = _Context(current, groups, ppq)
    spans = ordered_spans(fx_spans)
    if len({span.fx_id for span in spans}) != len(spans):
        raise ValueError("duplicate fx_id")
    for span in spans:
        if span.effect in ("perc_follow", "perc_kick_snare_fill", "perc_hat_groove"):
            # A new track name becomes a percussion track. An existing track
            # keeps its group, and a mismatched group or a stem gets no notes.
            if span.scope == "track":
                if not is_stem_target(span.track):
                    ctx.groups.setdefault(decode_midi_target(span.track), "percussion")  # type: ignore[arg-type]
            else:
                track = ctx.generator_track(span)
                if track is not None:
                    ctx.groups.setdefault(track, "percussion")
    for stage in _STAGES:
        for span in spans:
            runner = _HANDLERS[span.effect].get(stage)
            if runner is not None:
                current = runner(ctx, span, current)
    current = sorted(current, key=_note_key)
    controls = tuple(event for *_, event in sorted(ctx.controls, key=lambda item: item[:3]))
    return BakedPerformance(
        tuple(current), controls, ppq, performance_digest(current, controls, ppq)
    )
