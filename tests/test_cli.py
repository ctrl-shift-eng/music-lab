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
