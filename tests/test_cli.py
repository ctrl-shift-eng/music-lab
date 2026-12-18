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


class ServeAndBakeWavTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def cli(self, *args, expected=0):
        result = subprocess.run(
            [sys.executable, "-m", "music_lab", *map(str, args)],
            text=True, check=False, capture_output=True, timeout=60,
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result

    def serve(self, *args):
        """Start the server, return its process and first five output lines."""
        process = subprocess.Popen(
            [sys.executable, "-m", "music_lab", "serve", "--port", "0", "--quiet", *map(str, args)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(process.wait, 10)
        self.addCleanup(process.terminate)
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.stdout.close)
        lines = [process.stdout.readline() for _ in range(5)]
        self.assertIn("serving http://", lines[0], process.stderr.read() if process.poll() else "")
        return process, lines

    def test_serve_demo(self):
        import urllib.request

        process, lines = self.serve("--demo")
        url = lines[0].split("serving ", 1)[1].strip()
        self.assertTrue(url.startswith("http://127.0.0.1:"))
        self.assertIn("demo", lines[1])
        self.assertEqual(lines[2:4], ["MIDI tracks: 3\n", "WAV stems: 0\n"])
        self.assertEqual(lines[4], "Press Ctrl+C to stop.\n")
        with urllib.request.urlopen(url + "api/health", timeout=10) as response:
            self.assertEqual(json.loads(response.read()), {"ok": True, "version": "0.2.0-dev", "demo": True})
        process.terminate()
        self.assertEqual(process.wait(10), 0)

    def test_serve_session_and_host_note(self):
        from music_lab.cli import serve_summary
        from music_lab.session import LocalSession, create_demo_session

        create_demo_session(self.root)
        process, lines = self.serve("--session", self.root)
        self.assertIn(str(self.root.resolve()), lines[1])
        process.terminate()
        session = LocalSession(self.root)
        for host, noted in (("127.0.0.1", False), ("localhost", False), ("::1", False), ("0.0.0.0", True)):
            with self.subTest(host=host):
                summary = serve_summary("http://x/", session, host)
                self.assertEqual(any("HTTPS" in line for line in summary), noted)
        from music_lab.server import KIT_ROOT

        self.assertFalse(any("CSE Kit" in line for line in serve_summary("http://x/", session, "127.0.0.1", KIT_ROOT)))
        missing = serve_summary("http://x/", session, "127.0.0.1", self.root / "no-kit")
        self.assertTrue(any("MUSIC_LAB_KIT_DIR" in line for line in missing))

    def test_serve_arguments(self):
        for args in (["--demo", "--session", self.root], [], ["--demo", "--port", "70000"], ["--demo", "--port", "x"]):
            with self.subTest(args=args):
                self.cli("serve", *args, expected=2)
        self.cli("serve", "--session", self.root / "missing", expected=1)
        self.assertIn("--kit-dir", self.cli("serve", "--help").stdout)

    def test_bake_wav_from_session(self):
        from music_lab.session import create_demo_session

        create_demo_session(self.root)
        summary = json.loads(self.cli("bake-wav", "--session", self.root, "--sample-rate", "8000").stdout)
        self.assertTrue((self.root / "renders" / summary["filename"]).is_file())
        self.assertEqual((summary["sample_rate"], summary["channels"]), (8000, 2))
        output = self.root / "out" / "mix.wav"
        output.parent.mkdir()
        summary = json.loads(
            self.cli("bake-wav", "--session", self.root, "--output", output, "--sample-rate", "8000").stdout
        )
        self.assertEqual(summary["output"], str(output))
        self.assertRegex(summary["sha256"], r"^[0-9a-f]{64}$")
        self.assertTrue(output.read_bytes().startswith(b"RIFF"))
        (self.root / "Pad.wav").write_bytes(output.read_bytes())
        for args in (
            ["--output", self.root / "Pad.wav"],
            ["--output", self.root / "x.mid"],
            ["--log", self.root / "edits.jsonl"],
        ):
            with self.subTest(args=args):
                self.cli("bake-wav", "--session", self.root, *args, expected=1)
        self.cli("bake-wav", "--session", self.root, "--sample-rate", "100", expected=2)

    def test_bake_wav_from_input_and_log(self):
        from music_lab.edit_log import NoteEvent
        from music_lab.midi_io import MidiDocument, write_midi

        source = self.root / "source.mid"
        write_midi(source, MidiDocument(ppq=480, notes=(NoteEvent("a", 60, 0, 480, 90, 0, "Keys"),)))
        log = self.root / "edits.jsonl"
        span = {"fx_id": "s", "effect": "mel_stutter", "group": "melodic", "scope": "group",
                "start_tick": 0, "end_tick": 480, "seed": 1}
        log.write_text(json.dumps({"op": "add_fx_span", "fx_span": span}) + "\n", encoding="utf-8")
        output = self.root / "mix.wav"
        args = ["bake-wav", "--input", source, "--log", log, "--output", output, "--sample-rate", "8000"]
        first = json.loads(self.cli(*args).stdout)
        second = json.loads(self.cli(*args).stdout)
        self.assertEqual(first, second)
        self.assertEqual(first["fx_spans"], 1)
        self.assertEqual(json.loads(self.cli("bake-wav", "--log", log, "--output", output, "--sample-rate", "8000").stdout)["fx_spans"], 1)
        for extra in (
            ["--input", source, "--output", source],
            ["--output", output],
            ["--input", source],
        ):
            with self.subTest(extra=extra):
                self.cli("bake-wav", *extra, expected=1)


class OutputGuardAndAllowHostTests(ServeAndBakeWavTests):
    """C2: --output never replaces inputs, logs or session metadata. C14: --allow-host."""

    def write_inputs(self):
        from music_lab.edit_log import NoteEvent
        from music_lab.midi_io import MidiDocument, write_midi

        source = self.root / "source.mid"
        write_midi(source, MidiDocument(ppq=480, notes=(NoteEvent("a", 60, 0, 480, 90, 0, "Keys"),)))
        log = self.root / "edits.jsonl"
        span = {"fx_id": "s", "effect": "mel_stutter", "group": "melodic", "scope": "group",
                "start_tick": 0, "end_tick": 480, "seed": 1}
        log.write_text(json.dumps({"op": "add_fx_span", "fx_span": span}) + "\n", encoding="utf-8")
        return source, log

    def test_output_never_aliases_the_input_or_the_log(self):
        import os

        source, log = self.write_inputs()
        before = {path: path.read_bytes() for path in (source, log)}
        source_link = self.root / "alias.mid"
        os.link(source, source_link)
        log_link = self.root / "alias.jsonl"
        os.link(log, log_link)
        symlink = self.root / "symlink.mid"
        os.symlink(source, symlink)
        # bake-wav insists on a .wav name, so its aliases are .wav hard links.
        source_wav = self.root / "source-alias.wav"
        os.link(source, source_wav)
        log_wav = self.root / "log-alias.wav"
        os.link(log, log_wav)
        for command, extra in (
            ("bake-midi", ["--log", log, "--input", source, "--output", log]),
            ("bake-midi", ["--log", log, "--input", source, "--output", source_link]),
            ("bake-midi", ["--log", log, "--input", source, "--output", symlink]),
            ("bake-midi", ["--log", log, "--output", log_link]),
            ("bake-wav", ["--log", log, "--input", source, "--output", log_wav, "--sample-rate", "8000"]),
            ("bake-wav", ["--log", log, "--output", log_wav, "--sample-rate", "8000"]),
            ("bake-wav", ["--input", source, "--output", source_wav, "--sample-rate", "8000"]),
        ):
            with self.subTest(command=command, output=extra[extra.index("--output") + 1].name):
                result = self.cli(command, *extra, expected=1)
                self.assertIn("output must not replace", result.stderr)
        self.assertEqual({path: path.read_bytes() for path in (source, log)}, before)
        # A fresh output still works and leaves no temporary file behind.
        out = self.root / "out.mid"
        self.cli("bake-midi", "--log", log, "--input", source, "--output", out)
        self.assertTrue(out.read_bytes().startswith(b"MThd"))
        self.assertFalse([p.name for p in self.root.iterdir() if p.name.endswith(".tmp")])

    def test_session_output_never_replaces_session_metadata(self):
        import os

        from music_lab.session import LocalSession, create_demo_session

        create_demo_session(self.root)
        session = LocalSession(self.root)
        session.apply_ops([{"op": "add_fx_span", "fx_span": {
            "fx_id": "s", "effect": "perc_chop", "group": "percussion", "scope": "group",
            "start_tick": 0, "end_tick": 480, "seed": 1}}])
        session.set_groups({"Keys": "melodic"})
        edits, groups = self.root / "edits.jsonl", self.root / "track_groups.json"
        before = {path: path.read_bytes() for path in (edits, groups)}
        elsewhere = self.root.parent / f"{self.root.name}-elsewhere"
        elsewhere.mkdir()
        self.addCleanup(__import__("shutil").rmtree, elsewhere, True)
        os.link(edits, elsewhere / "edits.wav")
        os.link(groups, elsewhere / "groups.wav")
        os.link(self.root / "demo-groove.mid", elsewhere / "demo.wav")
        for target in (elsewhere / "edits.wav", elsewhere / "groups.wav", elsewhere / "demo.wav"):
            with self.subTest(target=target.name):
                result = self.cli("bake-wav", "--session", self.root, "--output", target, "--sample-rate", "8000", expected=1)
                self.assertIn("must not replace a session source file", result.stderr)
        self.assertEqual({path: path.read_bytes() for path in (edits, groups)}, before)

    def test_allow_host(self):
        import urllib.request

        self.assertIn("--allow-host", self.cli("serve", "--help").stdout)
        result = self.cli("serve", "--demo", "--port", "0", "--allow-host", "0.0.0.0", expected=1)
        self.assertIn("invalid allowed host", result.stderr)
        process, lines = self.serve("--demo", "--allow-host", "music.example")
        url = lines[0].split("serving ", 1)[1].strip()
        request = urllib.request.Request(url + "api/health", headers={"Host": "music.example"})
        with urllib.request.urlopen(request, timeout=10) as response:
            self.assertEqual(response.status, 200)
        request = urllib.request.Request(url + "api/health", headers={"Host": "other.example"})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request, timeout=10)
        self.assertEqual(caught.exception.code, 403)
        caught.exception.close()
        process.terminate()

    def test_serve_summary_warns_about_authentication(self):
        from music_lab.cli import serve_summary
        from music_lab.session import LocalSession, create_demo_session

        create_demo_session(self.root)
        session = LocalSession(self.root)
        self.assertTrue(any("no authentication" in line for line in serve_summary("http://x/", session, "0.0.0.0")))
        self.assertFalse(any("no authentication" in line for line in serve_summary("http://x/", session, "127.0.0.1")))

    def test_serve_wildcard_prints_reachable_loopback_url(self):
        """C28: --host 0.0.0.0 prints a loopback URL that answers, plus an --allow-host note."""
        import urllib.request

        process = subprocess.Popen(
            [sys.executable, "-m", "music_lab", "serve", "--demo", "--host", "0.0.0.0", "--port", "0", "--quiet"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(process.wait, 10)
        self.addCleanup(process.terminate)
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.stdout.close)
        lines = []
        while not any(line.startswith("Press Ctrl+C") for line in lines):
            line = process.stdout.readline()
            self.assertTrue(line, process.stderr.read() if process.poll() is not None else "no output")
            lines.append(line)
        url = lines[0].split("serving ", 1)[1].strip()
        self.assertTrue(url.startswith("http://127.0.0.1:"), url)
        self.assertNotIn("0.0.0.0:", lines[0])
        self.assertTrue(any("every interface (0.0.0.0)" in line and "--allow-host" in line for line in lines))
        with urllib.request.urlopen(url + "api/health", timeout=10) as response:
            self.assertEqual(response.status, 200)
        process.terminate()
