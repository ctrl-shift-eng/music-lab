"""Deterministic MIDI note edits. All times are integer ticks."""

import hashlib
import json
from collections.abc import Iterable
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Literal, Self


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


@dataclass(frozen=True)
class EditOp:
    op: Literal["add_note", "delete_note", "move_note", "set_velocity", "quantize"]
    note: NoteEvent | None = None
    note_id: str | None = None
    start_tick: int | None = None
    pitch: int | None = None
    velocity: int | None = None
    grid_tick: int | None = None

    def __post_init__(self) -> None:
        fields = set(self.to_dict()) - {"op"}
        if self.op == "add_note":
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
        return {key: value for key, value in asdict(self).items() if value is not None}

    @classmethod
    def from_dict(cls, data: object) -> Self:
        if not isinstance(data, dict) or None in data.values():
            raise ValueError("expected an edit object without null fields")
        fields = data.copy()
        try:
            if "note" in fields:
                fields["note"] = NoteEvent(**fields["note"])
            return cls(**fields)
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
    record = _record(op)
    with Path(path).open("a+b") as target:
        if target.tell():
            target.seek(-1, 2)
            if target.read(1) != b"\n":
                record = b"\n" + record
        target.write(record)


def _insert(notes: dict[str, NoteEvent], note: NoteEvent) -> None:
    if not isinstance(note, NoteEvent):
        raise TypeError("expected a note")
    if note.note_id in notes:
        raise ValueError(f"duplicate note_id: {note.note_id}")
    notes[note.note_id] = note


def _apply(notes: dict[str, NoteEvent], edit: EditOp) -> None:
    if not isinstance(edit, EditOp):
        raise TypeError("expected an edit operation")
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


def _ordered(notes: Iterable[NoteEvent]) -> list[NoteEvent]:
    return sorted(notes, key=lambda n: (n.start_tick, n.track, n.channel, n.pitch, n.note_id))


def apply_ops(base_notes: Iterable[NoteEvent], ops: Iterable[EditOp]) -> list[NoteEvent]:
    notes = _index(base_notes)
    for edit in ops:
        _apply(notes, edit)
    return _ordered(notes.values())


def state_digest(notes: Iterable[NoteEvent]) -> str:
    state = [asdict(note) for note in _ordered(_index(notes).values())]
    return hashlib.sha256(_canonical(state)).hexdigest()


class EditSession:
    """An in-memory cursor over edits to an immutable starting state."""

    def __init__(self, base_notes: Iterable[NoteEvent] = ()) -> None:
        self._base = _index(base_notes)
        self._notes = self._base.copy()
        self._past: list[EditOp] = []
        self._future: list[EditOp] = []

    def apply(self, op: EditOp) -> None:
        _apply(self._notes, op)
        self._past.append(op)
        self._future.clear()

    def undo(self) -> bool:
        if not self._past:
            return False
        self._future.append(self._past.pop())
        self._notes = self._base.copy()
        for edit in self._past:
            _apply(self._notes, edit)
        return True

    def redo(self) -> bool:
        if not self._future:
            return False
        edit = self._future.pop()
        _apply(self._notes, edit)
        self._past.append(edit)
        return True

    def notes(self) -> list[NoteEvent]:
        return _ordered(self._notes.values())

    def digest(self) -> str:
        return state_digest(self._notes.values())
