import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory


class CliTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.log = self.root / "edits.jsonl"

    def cli(self, *args, expected=0):
        result = subprocess.run(
            [sys.executable, "-m", "music_lab", *args], text=True, check=False, capture_output=True
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        return result

    def test_validate_and_replay(self):
        note = {
            "note_id": "a",
            "start_tick": 125,
            "pitch": 60,
            "duration_tick": 96,
            "velocity": 80,
            "track": "Keys",
            "channel": 0,
        }
        self.log.write_text(json.dumps({"op": "add_note", "note": note}), encoding="utf-8")
        self.assertIn("Valid log", self.cli("validate-log", self.log).stdout)
        data = json.loads(self.cli("replay", self.log).stdout)
        self.assertEqual(data["note_count"], 1)
        self.assertEqual(data["notes"], [note])
        self.assertRegex(data["state_digest"], r"^[0-9a-f]{64}$")

    def test_invalid_replay_and_missing_file(self):
        self.cli("replay", self.log, expected=1)
        self.log.write_text('{"op":"delete_note","note_id":"a"}', encoding="utf-8")
        for command in ["replay", "validate-log"]:
            result = self.cli(command, self.log, expected=1)
            self.assertIn("missing note_id", result.stderr)
            self.assertNotIn("Traceback", result.stderr)

    def test_provenance(self):
        args = ["check-provenance", "--root", self.root]
        self.assertIn("passed", self.cli(*args, "--self-test", "--no-commits").stdout)
        (self.root / "test.MID").touch()
        self.assertIn("test.MID", self.cli(*args, expected=1).stderr)

    def write_log(self, *records):
        self.log.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")

    def test_replay_with_fx_spans(self):
        span = {
            "fx_id": "fx1", "effect": "mel_stutter", "group": "melodic", "scope": "track",
            "track": "Keys", "start_tick": 0, "end_tick": 480, "seed": 3,
        }
        self.write_log(
            {"op": "add_fx_span", "fx_span": span},
            {"op": "move_fx_span", "fx_id": "fx1", "scope": "group"},
        )
        self.assertIn("Valid log (2 operations)", self.cli("validate-log", self.log).stdout)
        data = json.loads(self.cli("replay", self.log).stdout)
        del span["track"]
        span["scope"] = "group"
        self.assertEqual(data["fx_span_count"], 1)
        self.assertEqual(data["fx_spans"], [span])
        self.assertEqual(data["note_count"], 0)
        self.write_log({"op": "delete_fx_span", "fx_id": "fx1"})
        result = self.cli("validate-log", self.log, expected=1)
        self.assertIn("missing fx_id", result.stderr)

    def test_replay_keys_without_spans(self):
        self.write_log({"op": "quantize", "grid_tick": 10})
        self.assertEqual(
            sorted(json.loads(self.cli("replay", self.log).stdout)), ["note_count", "notes", "state_digest"]
        )

    def test_bake_midi(self):
        from music_lab.edit_log import NoteEvent
        from music_lab.midi_io import MidiDocument, read_midi, write_midi

        source = self.root / "source.mid"
        notes = tuple(NoteEvent(f"k{i}", 36, i * 120, 60, 100, 9, "Beat") for i in range(8))
        notes += (NoteEvent("p", 60, 0, 900, 80, 0, "Lead"),)
        write_midi(source, MidiDocument(ppq=480, notes=notes, tempo_us=600_000, tracks=("Lead", "Beat")))
        ids = [n.note_id for n in read_midi(source).notes if n.track == "Lead"]
        spans = [
            {"fx_id": "rep", "effect": "perc_repeat_2", "group": "percussion", "scope": "group",
             "start_tick": 0, "end_tick": 960, "seed": 1},
            {"fx_id": "bend", "effect": "mel_ramp_up", "group": "melodic", "scope": "track",
             "track": "Lead", "start_tick": 0, "end_tick": 480, "seed": 2},
        ]
        self.write_log(
            *({"op": "add_fx_span", "fx_span": s} for s in spans),
            {"op": "set_velocity", "note_id": ids[0], "velocity": 100},
        )
        output = self.root / "baked.mid"
        result = self.cli(
            "bake-midi", "--log", self.log, "--input", source, "--output", output,
            "--group", "Beat=percussion",
        )
        summary = json.loads(result.stdout)
        self.assertEqual(summary["input_notes"], 9)
        self.assertEqual(summary["output_notes"], 9)
        self.assertEqual(summary["fx_spans"], 2)
        self.assertEqual(summary["controls"], 17)
        self.assertEqual(summary["output"], str(output))
        self.assertRegex(summary["state_digest"], r"^[0-9a-f]{64}$")
        baked = read_midi(output)
        self.assertEqual(baked.tempo_us, 600_000)
        self.assertEqual(baked.tracks, ("Lead", "Beat"))
        self.assertEqual(sorted({n.start_tick for n in baked.notes if n.track == "Beat"}), [0, 120, 240, 360, 480, 600, 720, 840])
        self.assertEqual(len(baked.controls), 17)
        self.assertEqual([n.velocity for n in baked.notes if n.track == "Lead"], [100])

        # Without an input, notes come from the log; --bpm and --ppq set the file.
        note = {"note_id": "a", "pitch": 60, "start_tick": 0, "duration_tick": 96, "velocity": 80,
                "channel": 0, "track": "Keys"}
        self.write_log({"op": "add_note", "note": note})
        fresh = self.root / "fresh.mid"
        self.cli("bake-midi", "--log", self.log, "--output", fresh, "--ppq", "96", "--bpm", "100")
        doc = read_midi(fresh)
        self.assertEqual((doc.ppq, doc.tempo_us, len(doc.notes)), (96, 600_000, 1))

    def test_bake_midi_errors(self):
        self.write_log({"op": "quantize", "grid_tick": 10})
        source = self.root / "source.mid"
        from music_lab.midi_io import MidiDocument, write_midi

        write_midi(source, MidiDocument(ppq=96))
        for args in [
            ["--input", source, "--output", source],
            ["--input", source, "--output", self.root / "x.mid", "--ppq", "480"],
            ["--input", self.root / "missing.mid", "--output", self.root / "x.mid"],
            ["--output", self.root / "x.mid", "--ppq", "0"],
            ["--output", self.root / "x.mid", "--bpm", "0"],
        ]:
            with self.subTest(args=args):
                result = self.cli("bake-midi", "--log", self.log, *args, expected=1)
                self.assertNotIn("Traceback", result.stderr)
        self.cli("bake-midi", "--log", self.log, "--output", self.root / "x.mid", "--group", "Keys", expected=2)
