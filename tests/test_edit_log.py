import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.edit_log import (
    EditOp,
    EditSession,
    FxSpan,
    NoteEvent,
    append_op,
    apply_ops,
    apply_ops_full,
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


SPAN = FxSpan("fx1", "perc_chop", "percussion", "group", 0, 480, 7)
TRACK_SPAN = FxSpan("fx2", "mel_stutter", "melodic", "track", 240, 960, 0xFFFFFFFF, "Keys")
ADD_SPAN = EditOp("add_fx_span", fx_span=SPAN)


class FxSpanTests(unittest.TestCase):
    def test_constraints(self):
        for changes in [
            {"fx_id": " "},
            {"effect": "unknown"},
            {"effect": "mel_chop"},
            {"effect": "mel_mute"},
            {"group": "drums"},
            {"scope": "lane"},
            {"track": "Keys"},
            {"start_tick": -1},
            {"end_tick": 0},
            {"seed": -1},
            {"seed": 2**32},
            {"seed": True},
            {"start_tick": 1.0},
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                replace(SPAN, **changes)
        for changes in [{"track": None}, {"track": " "}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                replace(TRACK_SPAN, **changes)
        with self.assertRaises(ValueError):
            replace(SPAN, start_tick=480)

    def test_serialization_omits_group_track(self):
        self.assertNotIn("track", SPAN.to_dict())
        self.assertEqual(FxSpan.from_dict(TRACK_SPAN.to_dict()), TRACK_SPAN)
        op = EditOp("add_fx_span", fx_span=TRACK_SPAN)
        self.assertEqual(EditOp.from_dict(op.to_dict()), op)
        for data in [
            {"op": "add_fx_span"},
            {"op": "add_fx_span", "fx_span": {**SPAN.to_dict(), "track": None}},
            {"op": "add_fx_span", "fx_span": {**SPAN.to_dict(), "extra": 1}},
            {"op": "add_fx_span", "fx_span": [], "note_id": "a"},
            {"op": "add_fx_span", "fx_span": SPAN.to_dict(), "fx_id": "fx1"},
            {"op": "delete_fx_span"},
            {"op": "delete_fx_span", "fx_id": "fx1", "start_tick": 1},
            {"op": "move_fx_span", "fx_id": "fx1"},
            {"op": "move_fx_span", "fx_id": "fx1", "start_tick": 5, "end_tick": 5},
            {"op": "move_fx_span", "fx_id": "fx1", "scope": "group", "track": "Keys"},
            {"op": "move_fx_span", "fx_id": "fx1", "scope": "all"},
            {"op": "move_fx_span", "fx_id": "fx1", "pitch": 1},
            {"op": "move_note", "note_id": "a", "end_tick": 4},
            {"op": "add_note", "note": NOTE.__dict__, "fx_id": "x"},
        ]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                EditOp.from_dict(data)

    def test_replay_and_ordering(self):
        later = replace(SPAN, fx_id="a", start_tick=10, end_tick=20)
        ops = [ADD, ADD_SPAN, EditOp("add_fx_span", fx_span=later), EditOp("add_fx_span", fx_span=TRACK_SPAN)]
        notes, spans = apply_ops_full([], ops)
        self.assertEqual(notes, [NOTE])
        self.assertEqual(spans, [SPAN, later, TRACK_SPAN])
        self.assertEqual(apply_ops([], ops), [NOTE])
        _, base = apply_ops_full([], [], [TRACK_SPAN, SPAN])
        self.assertEqual(base, [SPAN, TRACK_SPAN])

    def test_duplicate_and_missing_fx_ids(self):
        with self.assertRaisesRegex(ValueError, "duplicate fx_id"):
            apply_ops([], [ADD_SPAN, ADD_SPAN])
        with self.assertRaisesRegex(ValueError, "duplicate fx_id"):
            apply_ops_full([], [ADD_SPAN], [SPAN])
        for op in [
            EditOp("delete_fx_span", fx_id="nope"),
            EditOp("move_fx_span", fx_id="nope", start_tick=1),
        ]:
            with self.subTest(op=op), self.assertRaisesRegex(ValueError, "missing fx_id"):
                apply_ops([], [op])

    def test_move(self):
        def moved(span, **fields):
            return apply_ops_full([], [EditOp("move_fx_span", fx_id=span.fx_id, **fields)], [span])[1][0]

        self.assertEqual(moved(SPAN, start_tick=100, end_tick=200), replace(SPAN, start_tick=100, end_tick=200))
        self.assertEqual(moved(SPAN, end_tick=1), replace(SPAN, end_tick=1))
        self.assertEqual(
            moved(SPAN, scope="track", track="Drums"), replace(SPAN, scope="track", track="Drums")
        )
        self.assertEqual(moved(TRACK_SPAN, scope="group"), replace(TRACK_SPAN, scope="group", track=None))
        self.assertEqual(moved(TRACK_SPAN, track="Pad"), replace(TRACK_SPAN, track="Pad"))
        for span, fields in [
            (SPAN, {"start_tick": 480}),
            (TRACK_SPAN, {"end_tick": 240}),
            (SPAN, {"scope": "track"}),
            (SPAN, {"track": "Drums"}),
        ]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                moved(span, **fields)

    def test_digest_is_backwards_compatible(self):
        self.assertEqual(
            state_digest([NOTE], []), "95079de03089194791c8c3b8c81bac3688be1e415858ce771c0751c5445606b0"
        )
        with_span = state_digest([NOTE], [SPAN])
        self.assertNotEqual(with_span, state_digest([NOTE]))
        self.assertEqual(state_digest([NOTE], [TRACK_SPAN, SPAN]), state_digest([NOTE], [SPAN, TRACK_SPAN]))
        self.assertNotEqual(state_digest([], [SPAN]), state_digest([]))

    def test_session_undo_redo_with_spans(self):
        session = EditSession([NOTE])
        start = session.digest()
        self.assertEqual(start, state_digest([NOTE]))
        session.apply(ADD_SPAN)
        session.apply(EditOp("move_fx_span", fx_id="fx1", end_tick=960))
        session.apply(VELOCITY)
        self.assertEqual(session.fx_spans(), [replace(SPAN, end_tick=960)])
        self.assertEqual(
            session.digest(), state_digest([replace(NOTE, velocity=127)], [replace(SPAN, end_tick=960)])
        )
        with self.assertRaises(ValueError):
            session.apply(EditOp("move_fx_span", fx_id="fx1", start_tick=960))
        self.assertEqual(session.fx_spans(), [replace(SPAN, end_tick=960)])
        self.assertTrue(session.undo())
        self.assertTrue(session.undo())
        self.assertEqual(session.fx_spans(), [SPAN])
        self.assertTrue(session.undo())
        self.assertEqual(session.fx_spans(), [])
        self.assertEqual(session.digest(), start)
        self.assertTrue(session.redo())
        session.apply(EditOp("delete_fx_span", fx_id="fx1"))
        self.assertFalse(session.redo())
        self.assertEqual(session.fx_spans(), [])
        based = EditSession([], [SPAN])
        based.apply(EditOp("delete_fx_span", fx_id="fx1"))
        based.undo()
        self.assertEqual(based.fx_spans(), [SPAN])

    def test_log_round_trip(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "edits.jsonl"
            ops = [
                ADD,
                ADD_SPAN,
                EditOp("add_fx_span", fx_span=TRACK_SPAN),
                EditOp("move_fx_span", fx_id="fx2", scope="group"),
                EditOp("delete_fx_span", fx_id="fx1"),
            ]
            save_ops(path, ops)
            self.assertEqual(load_ops(path), ops)
            self.assertNotIn(b"null", path.read_bytes())


class AppendBatchTests(unittest.TestCase):
    """C3: a batch lands with one write, and a failed write rolls it back."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "edits.jsonl"

    def test_batch_appends_whole_and_adds_a_missing_newline(self):
        from music_lab.edit_log import append_ops

        self.path.write_bytes(b'{"note":{"channel":0,"duration_tick":96,"note_id":"a","pitch":60,'
                              b'"start_tick":125,"track":"Keys","velocity":80},"op":"add_note"}')
        append_ops(self.path, [MOVE, VELOCITY])
        self.assertEqual(load_ops(self.path), [ADD, MOVE, VELOCITY])
        append_ops(self.path, [])
        self.assertEqual(len(load_ops(self.path)), 3)
        with self.assertRaises(TypeError):
            append_ops(self.path, [GRID, "not an op"])
        self.assertEqual(len(load_ops(self.path)), 3)

    def test_a_failed_write_truncates_the_partial_batch(self):
        from unittest import mock

        from music_lab.edit_log import append_ops

        save_ops(self.path, [ADD])
        before = self.path.read_bytes()
        real_open = Path.open

        class Flaky:
            def __init__(self, handle):
                self.handle = handle
                self.calls = 0

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self.handle.close()

            def write(self, data):
                self.calls += 1
                if self.calls > 1:
                    raise OSError("disk full")
                return self.handle.write(bytes(data[:7]))

            def __getattr__(self, name):
                return getattr(self.handle, name)

        def flaky_open(path, *args, **kwargs):
            return Flaky(real_open(path, *args, **kwargs))

        with mock.patch.object(Path, "open", flaky_open), self.assertRaises(OSError):
            append_ops(self.path, [MOVE, VELOCITY, GRID])
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(load_ops(self.path), [ADD])
