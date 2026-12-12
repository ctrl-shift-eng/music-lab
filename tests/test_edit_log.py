import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.edit_log import (
    EditOp,
    EditSession,
    NoteEvent,
    append_op,
    apply_ops,
    load_ops,
    save_ops,
    state_digest,
)

NOTE = NoteEvent("a", 60, 125, 96, 80, 0, "Keys")
ADD = EditOp("add_note", note=NOTE)
MOVE = EditOp("move_note", note_id="a", start_tick=0, pitch=0)
VELOCITY = EditOp("set_velocity", note_id="a", velocity=127)
GRID = EditOp("quantize", grid_tick=10)
DELETE = EditOp("delete_note", note_id="a")


class EditLogTests(unittest.TestCase):
    def test_replay(self):
        moved = replace(NOTE, start_tick=0, pitch=0)
        self.assertEqual(apply_ops([], [ADD, MOVE]), [moved])
        self.assertEqual(apply_ops([NOTE], [VELOCITY]), [replace(NOTE, velocity=127)])
        self.assertEqual(apply_ops([], [ADD, DELETE]), [])
        self.assertEqual(apply_ops([NOTE], [DELETE, ADD]), [NOTE])

    def test_quantize_rounds_half_forward_and_preserves_duration(self):
        other = replace(NOTE, note_id="b", start_tick=124)
        a = replace(NOTE, start_tick=130)
        b = replace(other, start_tick=120)
        self.assertEqual(apply_ops([NOTE, other], [GRID]), [b, a])
        one = replace(GRID, note_id="b")
        self.assertEqual(apply_ops([NOTE, other], [one]), [b, NOTE])
        self.assertEqual(
            apply_ops([NOTE], [replace(GRID, grid_tick=3)]), [replace(NOTE, start_tick=126)]
        )

    def test_order_and_digest(self):
        notes = [
            replace(NOTE, note_id="x", start_tick=1),
            NOTE,
            replace(NOTE, note_id="b"),
            replace(NOTE, note_id="y", pitch=61),
            replace(NOTE, note_id="z", channel=15),
            replace(NOTE, note_id="c", track="Strings"),
        ]
        self.assertEqual(apply_ops(reversed(notes), []), notes)
        self.assertEqual(state_digest(notes), state_digest(reversed(notes)))
        self.assertNotEqual(state_digest(notes), state_digest(notes[1:]))
        self.assertEqual(
            state_digest([NOTE]), "95079de03089194791c8c3b8c81bac3688be1e415858ce771c0751c5445606b0"
        )

    def test_undo_redo_and_branch(self):
        session = EditSession([NOTE])
        start = session.digest()
        self.assertFalse(session.undo())
        session.apply(GRID)
        session.apply(DELETE)
        self.assertEqual(session.notes(), [])
        self.assertTrue(session.undo())
        self.assertEqual(session.notes(), [replace(NOTE, start_tick=130)])
        self.assertTrue(session.undo())
        self.assertEqual(session.digest(), start)
        self.assertTrue(session.redo())
        self.assertTrue(session.redo())
        self.assertFalse(session.redo())
        session.undo()
        session.apply(MOVE)
        self.assertFalse(session.redo())
        self.assertEqual(session.digest(), state_digest(apply_ops([NOTE], [MOVE])))

    def test_duplicate_and_missing_ids_leave_session_unchanged(self):
        with self.assertRaisesRegex(ValueError, "duplicate"):
            EditSession([NOTE, NOTE])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            apply_ops([], [ADD, ADD])
        session = EditSession()
        session.apply(ADD)
        session.undo()
        for op in [MOVE, VELOCITY, DELETE, replace(GRID, note_id="a")]:
            with self.subTest(op=op), self.assertRaisesRegex(ValueError, "missing"):
                session.apply(op)
        self.assertEqual(session.notes(), [])
        self.assertTrue(session.redo())
        self.assertEqual(session.notes(), [NOTE])

    def test_note_constraints(self):
        for field, values in {
            "note_id": ("", " ", 1),
            "track": (" ", None),
            "pitch": (-1, 128, False),
            "velocity": (0, 128, 3.5),
            "channel": (-1, 16),
            "start_tick": (-1, "1"),
            "duration_tick": (0, -1),
        }.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    replace(NOTE, **{field: value})

    def test_invalid_operations(self):
        for data in [
            {},
            [],
            {"op": "unknown"},
            {"op": "add_note", "note": {}},
            {"op": "delete_note"},
            {"op": "move_note", "note_id": "a"},
            {"op": "move_note", "note_id": "a", "pitch": 128},
            {"op": "set_velocity", "note_id": "a", "velocity": 0},
            {"op": "quantize", "grid_tick": 0},
            {"op": "quantize", "grid_tick": True},
            {"op": "quantize", "grid_tick": 2, "note_id": None},
            {"op": "delete_note", "note_id": "a", "pitch": 1},
            {"op": "delete_note", "note_id": "a", "other": 1},
        ]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                EditOp.from_dict(data)

    def test_round_trip_and_no_overwrite(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "edits.jsonl"
            ops = [ADD, MOVE, VELOCITY, GRID, DELETE]
            save_ops(path, ops[:-1])
            prefix = path.read_bytes()
            with self.assertRaises(FileExistsError):
                save_ops(path, [])
            append_op(path, DELETE)
            self.assertTrue(path.read_bytes().startswith(prefix))
            self.assertEqual(load_ops(path), ops)
            path.write_bytes(prefix.rstrip())
            append_op(path, DELETE)
            self.assertEqual(load_ops(path), ops)

    def test_reports_bad_line(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "edits.jsonl"
            append_op(path, ADD)
            for bad in ["\n", "{", '{"op":"noop","op":"quantize","grid_tick":1}']:
                with self.subTest(bad=bad):
                    save = path.read_bytes()
                    path.write_bytes(save + bad.encode())
                    with self.assertRaisesRegex(ValueError, "line 2"):
                        load_ops(path)
                    path.write_bytes(save)
