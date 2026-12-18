"""Deterministic MIDI note edits. All times are integer ticks."""

import hashlib
import json
from collections.abc import Iterable
from dataclasses import asdict, dataclass, replace
from dataclasses import fields as dataclass_fields
from pathlib import Path
from typing import Literal, Self

from .fx_spec import EFFECTS, GROUPS, SCOPES


def _integer(name: str, value: object, low: int, high: int | None = None) -> None:
    if type(value) is not int or value < low or (high is not None and value > high):
        raise ValueError(f"invalid {name}")


def _text(name: str, value: object) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"invalid {name}")
    value.encode("utf-8")  # Reject unpaired surrogates before persistence.


@dataclass(frozen=True)
class NoteEvent:
    note_id: str
    pitch: int
    start_tick: int
    duration_tick: int
    velocity: int
    channel: int
    track: str

    def __post_init__(self) -> None:
        _text("note_id", self.note_id)
        _text("track", self.track)
        _integer("pitch", self.pitch, 0, 127)
        _integer("start_tick", self.start_tick, 0)
        _integer("duration_tick", self.duration_tick, 1)
        _integer("velocity", self.velocity, 1, 127)
        _integer("channel", self.channel, 0, 15)


def _scope_track(scope: object, track: object) -> None:
    if scope not in SCOPES:
        raise ValueError("invalid scope")
    if scope == "track":
        _text("track", track)
    elif track is not None:
        raise ValueError("group scope takes no track")


@dataclass(frozen=True)
class FxSpan:
    """A non-destructive Punch-in FX hold over [start_tick, end_tick)."""

    fx_id: str
    effect: str
    group: Literal["percussion", "melodic"]
    scope: Literal["group", "track"]
    start_tick: int
    end_tick: int
    seed: int
    track: str | None = None

    def __post_init__(self) -> None:
        _text("fx_id", self.fx_id)
        if self.group not in GROUPS:
            raise ValueError("invalid group")
        if not isinstance(self.effect, str) or self.effect not in EFFECTS:
            raise ValueError("invalid effect")
        if EFFECTS[self.effect]["group"] != self.group:
            raise ValueError("effect does not match group")
        _scope_track(self.scope, self.track)
        _integer("start_tick", self.start_tick, 0)
        _integer("end_tick", self.end_tick, self.start_tick + 1)
        _integer("seed", self.seed, 0, 0xFFFFFFFF)

    def to_dict(self) -> dict[str, object]:
        return {key: value for key, value in asdict(self).items() if value is not None}

    @classmethod
    def from_dict(cls, data: object) -> Self:
        if not isinstance(data, dict) or None in data.values():
            raise ValueError("expected an FX span object without null fields")
        try:
            return cls(**data)
        except TypeError as exc:
            raise ValueError("invalid FX span fields") from exc


_FX_MOVE_FIELDS = {"fx_id", "start_tick", "end_tick", "scope", "track"}


@dataclass(frozen=True)
class EditOp:
    op: Literal[
        "add_note",
        "delete_note",
        "move_note",
        "set_velocity",
        "quantize",
        "add_fx_span",
        "delete_fx_span",
        "move_fx_span",
    ]
    note: NoteEvent | None = None
    note_id: str | None = None
    start_tick: int | None = None
    pitch: int | None = None
    velocity: int | None = None
    grid_tick: int | None = None
    fx_span: FxSpan | None = None
    fx_id: str | None = None
    end_tick: int | None = None
    scope: Literal["group", "track"] | None = None
    track: str | None = None

    def __post_init__(self) -> None:
        fields = set(self.to_dict()) - {"op"}
        if self.op == "add_fx_span":
            if fields != {"fx_span"} or not isinstance(self.fx_span, FxSpan):
                raise ValueError("add_fx_span requires an fx_span")
            return
        if self.op == "delete_fx_span":
            _text("fx_id", self.fx_id)
            if fields == {"fx_id"}:
                return
        elif self.op == "move_fx_span":
            _text("fx_id", self.fx_id)
            if self.start_tick is not None:
                _integer("start_tick", self.start_tick, 0)
            if self.end_tick is not None:
                _integer("end_tick", self.end_tick, 1)
            if self.start_tick is not None and self.end_tick is not None:
                _integer("end_tick", self.end_tick, self.start_tick + 1)
            if self.scope is not None:
                _scope_track(self.scope, self.track)
            elif self.track is not None:
                _text("track", self.track)
            if {"fx_id"} < fields <= _FX_MOVE_FIELDS:
                return
        elif self.op == "add_note":
            if fields != {"note"} or not isinstance(self.note, NoteEvent):
                raise ValueError("add_note requires a note")
            return
        if self.op == "quantize":
            _integer("grid_tick", self.grid_tick, 1)
            if self.note_id is not None:
                _text("note_id", self.note_id)
            if fields <= {"grid_tick", "note_id"}:
                return
        elif self.op == "delete_note":
            _text("note_id", self.note_id)
            if fields == {"note_id"}:
                return
        elif self.op == "move_note":
            _text("note_id", self.note_id)
            if self.pitch is not None:
                _integer("pitch", self.pitch, 0, 127)
            if self.start_tick is not None:
                _integer("start_tick", self.start_tick, 0)
            if {"note_id"} < fields <= {"note_id", "pitch", "start_tick"}:
                return
        elif self.op == "set_velocity":
            _text("note_id", self.note_id)
            _integer("velocity", self.velocity, 1, 127)
            if fields == {"note_id", "velocity"}:
                return
        raise ValueError("unknown operation or invalid fields")

    def to_dict(self) -> dict[str, object]:
        data: dict[str, object] = {}
        for field in dataclass_fields(self):
            value = getattr(self, field.name)
            if isinstance(value, NoteEvent):
                data[field.name] = asdict(value)
            elif isinstance(value, FxSpan):
                data[field.name] = value.to_dict()
            elif value is not None:
                data[field.name] = value
        return data

    @classmethod
    def from_dict(cls, data: object) -> Self:
        if not isinstance(data, dict) or None in data.values():
            raise ValueError("expected an edit object without null fields")
        values = data.copy()
        try:
            if "note" in values:
                values["note"] = NoteEvent(**values["note"])
            if "fx_span" in values:
                values["fx_span"] = FxSpan.from_dict(values["fx_span"])
            return cls(**values)
        except TypeError as exc:
            raise ValueError("invalid edit fields") from exc


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate JSON field")
    return data


def load_ops(path: str | Path) -> list[EditOp]:
    ops = []
    with Path(path).open(encoding="utf-8") as source:
        for number, line in enumerate(source, 1):
            try:
                ops.append(EditOp.from_dict(json.loads(line, object_pairs_hook=_unique_fields)))
            except ValueError as exc:
                raise ValueError(f"line {number}: {exc}") from exc
    return ops


def _canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _record(op: EditOp) -> bytes:
    if not isinstance(op, EditOp):
        raise TypeError("expected an edit operation")
    return _canonical(op.to_dict()) + b"\n"


def save_ops(path: str | Path, ops: Iterable[EditOp]) -> None:
    """Create a fresh log. Never replace existing edits."""
    data = b"".join(map(_record, ops))
    with Path(path).open("xb") as target:
        target.write(data)


def append_op(path: str | Path, op: EditOp) -> None:
    """Append one record to a single-writer log, validating only the op schema.

    Call EditSession.apply() first to validate the op against the current state.
    """
    append_ops(path, [op])


def append_ops(path: str | Path, ops: Iterable[EditOp]) -> None:
    """Append a batch of records with one write() call, so a batch lands whole.

    The payload is serialized before the file opens: a schema error writes
    nothing. Call apply_ops_full() first to validate the batch against the state.
    """
    payload = b"".join(map(_record, ops))
    if not payload:
        return
    with Path(path).open("a+b", buffering=0) as target:
        end = target.seek(0, 2)
        if end:
            target.seek(-1, 2)
            if target.read(1) != b"\n":
                payload = b"\n" + payload
        try:
            view = memoryview(payload)
            while view:
                view = view[target.write(view) :]
        except OSError:
            # Roll a partial batch back so the log never holds half of one.
            try:
                target.truncate(end)
            except OSError:
                pass
            raise


def _insert(notes: dict[str, NoteEvent], note: NoteEvent) -> None:
    if not isinstance(note, NoteEvent):
        raise TypeError("expected a note")
    if note.note_id in notes:
        raise ValueError(f"duplicate note_id: {note.note_id}")
    notes[note.note_id] = note


def _insert_span(spans: dict[str, FxSpan], span: FxSpan) -> None:
    if not isinstance(span, FxSpan):
        raise TypeError("expected an FX span")
    if span.fx_id in spans:
        raise ValueError(f"duplicate fx_id: {span.fx_id}")
    spans[span.fx_id] = span


def _apply_fx(spans: dict[str, FxSpan], edit: EditOp) -> None:
    if edit.fx_span is not None:
        _insert_span(spans, edit.fx_span)
        return
    key = edit.fx_id
    assert key is not None
    if key not in spans:
        raise ValueError(f"missing fx_id: {key}")
    if edit.op == "delete_fx_span":
        del spans[key]
        return
    span = spans[key]
    scope = span.scope if edit.scope is None else edit.scope
    track = edit.track
    if track is None and scope == "track":
        track = span.track
    # Building the span validates the result before the state changes.
    spans[key] = replace(
        span,
        start_tick=span.start_tick if edit.start_tick is None else edit.start_tick,
        end_tick=span.end_tick if edit.end_tick is None else edit.end_tick,
        scope=scope,
        track=track,
    )


def _apply(notes: dict[str, NoteEvent], spans: dict[str, FxSpan], edit: EditOp) -> None:
    if not isinstance(edit, EditOp):
        raise TypeError("expected an edit operation")
    if edit.op.endswith("_fx_span"):
        _apply_fx(spans, edit)
        return
    if edit.note is not None:
        _insert(notes, edit.note)
        return
    key = edit.note_id
    if key is not None and key not in notes:
        raise ValueError(f"missing note_id: {key}")
    grid = edit.grid_tick
    if grid is not None:
        for target in notes if key is None else [key]:
            note = notes[target]
            tick = (note.start_tick + grid // 2) // grid * grid
            notes[target] = replace(note, start_tick=tick)
        return

    assert key is not None
    if edit.op == "delete_note":
        del notes[key]
    elif edit.velocity is not None:
        notes[key] = replace(notes[key], velocity=edit.velocity)
    else:
        note = notes[key]
        notes[key] = replace(
            note,
            pitch=note.pitch if edit.pitch is None else edit.pitch,
            start_tick=note.start_tick if edit.start_tick is None else edit.start_tick,
        )


def _index(base_notes: Iterable[NoteEvent]) -> dict[str, NoteEvent]:
    notes: dict[str, NoteEvent] = {}
    for note in base_notes:
        _insert(notes, note)
    return notes


def _index_spans(base_spans: Iterable[FxSpan]) -> dict[str, FxSpan]:
    spans: dict[str, FxSpan] = {}
    for span in base_spans:
        _insert_span(spans, span)
    return spans


def _ordered(notes: Iterable[NoteEvent]) -> list[NoteEvent]:
    return sorted(notes, key=lambda n: (n.start_tick, n.track, n.channel, n.pitch, n.note_id))


def span_order_key(span: FxSpan) -> tuple[int, int, str, str, str, str, str]:
    """The deterministic FX span order shared with the browser engine."""
    return (
        span.start_tick,
        span.end_tick,
        span.group,
        span.effect,
        span.scope,
        span.track or "",
        span.fx_id,
    )


def ordered_spans(spans: Iterable[FxSpan]) -> list[FxSpan]:
    return sorted(spans, key=span_order_key)


def apply_ops_full(
    base_notes: Iterable[NoteEvent], ops: Iterable[EditOp], base_spans: Iterable[FxSpan] = ()
) -> tuple[list[NoteEvent], list[FxSpan]]:
    """Replay note and FX span edits. Returns ordered notes and spans."""
    notes = _index(base_notes)
    spans = _index_spans(base_spans)
    for edit in ops:
        _apply(notes, spans, edit)
    return _ordered(notes.values()), ordered_spans(spans.values())


def apply_ops(base_notes: Iterable[NoteEvent], ops: Iterable[EditOp]) -> list[NoteEvent]:
    """Replay edits and return the notes. FX span ops are still validated."""
    return apply_ops_full(base_notes, ops)[0]


def state_digest(notes: Iterable[NoteEvent], fx_spans: Iterable[FxSpan] = ()) -> str:
    """SHA-256 of the canonical state. Without FX spans it matches the v0.1 digest."""
    state: object = [asdict(note) for note in _ordered(_index(notes).values())]
    spans = ordered_spans(_index_spans(fx_spans).values())
    if spans:
        state = {"notes": state, "fx_spans": [span.to_dict() for span in spans]}
    return hashlib.sha256(_canonical(state)).hexdigest()


class EditSession:
    """An in-memory cursor over edits to an immutable starting state."""

    def __init__(
        self, base_notes: Iterable[NoteEvent] = (), base_spans: Iterable[FxSpan] = ()
    ) -> None:
        self._base = _index(base_notes)
        self._base_spans = _index_spans(base_spans)
        self._notes = self._base.copy()
        self._spans = self._base_spans.copy()
        self._past: list[EditOp] = []
        self._future: list[EditOp] = []

    def apply(self, op: EditOp) -> None:
        _apply(self._notes, self._spans, op)
        self._past.append(op)
        self._future.clear()

    def undo(self) -> bool:
        if not self._past:
            return False
        self._future.append(self._past.pop())
        self._notes = self._base.copy()
        self._spans = self._base_spans.copy()
        for edit in self._past:
            _apply(self._notes, self._spans, edit)
        return True

    def redo(self) -> bool:
        if not self._future:
            return False
        edit = self._future.pop()
        _apply(self._notes, self._spans, edit)
        self._past.append(edit)
        return True

    def notes(self) -> list[NoteEvent]:
        return _ordered(self._notes.values())

    def fx_spans(self) -> list[FxSpan]:
        return ordered_spans(self._spans.values())

    def digest(self) -> str:
        return state_digest(self._notes.values(), self._spans.values())
