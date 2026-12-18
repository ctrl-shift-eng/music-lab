import hashlib
import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.edit_log import NoteEvent, load_ops
from music_lab.midi_io import MidiDocument, read_midi, write_midi
from music_lab.session import (
    DigestConflict,
    LocalSession,
    create_demo_session,
    default_stem_group,
    render_filename,
)
from music_lab.wav_render import write_wav_stereo_i16

from synthetic_wav import wav_bytes


def span_op(fx_id="fx1", effect="perc_repeat_2", group="percussion", start=0, end=960, **extra):
    span = {
        "fx_id": fx_id, "effect": effect, "group": group, "scope": "group",
        "start_tick": start, "end_tick": end, "seed": 5, **extra,
    }
    return {"op": "add_fx_span", "fx_span": span}


def digests(root):
    return {
        p.name: hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(root.iterdir())
        if p.is_file() and p.suffix in (".mid", ".midi", ".wav")
    }


class SessionTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "session"
        self.root.mkdir()

    def demo(self):
        create_demo_session(self.root)
        return LocalSession(self.root, demo=True)

    def test_demo_session_loads_with_groups_and_stable_ids(self):
        session = self.demo()
        manifest = session.manifest()
        self.assertTrue(manifest["demo"])
        self.assertEqual(manifest["session"], "demo")
        self.assertEqual((manifest["bpm"], manifest["ppq"], manifest["time_signature"]), (120.0, 480, [4, 4]))
        self.assertEqual([t["name"] for t in manifest["tracks"]], ["Drums", "Bass", "Keys"])
        self.assertEqual(manifest["track_groups"], {"Bass": "melodic", "Drums": "percussion", "Keys": "melodic"})
        self.assertEqual((manifest["total_ticks"], manifest["duration_sec"]), (7680, 8.0))
        self.assertEqual(manifest["stems"], [])
        self.assertEqual(manifest["renders"], [])
        self.assertEqual(manifest["op_count"], 0)
        self.assertGreater(len(manifest["notes"]), 50)
        again = LocalSession(self.root).manifest()
        self.assertEqual(again["notes"], manifest["notes"])
        self.assertEqual(again["state_digest"], manifest["state_digest"])
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["demo-groove.mid"])

    def test_merges_midi_files_with_unique_tracks(self):
        write_midi(
            self.root / "a.mid",
            MidiDocument(ppq=480, notes=(NoteEvent("x", 60, 480, 240, 90, 0, "Keys"),), tempo_us=600_000),
        )
        write_midi(
            self.root / "b.MIDI",
            MidiDocument(ppq=96, notes=(NoteEvent("x", 62, 96, 48, 90, 0, "Keys"),), time_signature=(3, 4)),
        )
        (self.root / ".hidden.mid").write_bytes(b"not midi")
        (self.root / "renders").mkdir()
        (self.root / "renders" / "old.mid").write_bytes(b"not midi")
        (self.root / "notes.txt").write_text("ignored", encoding="utf-8")
        session = LocalSession(self.root)
        self.assertEqual(session.midi_files, ["a.mid", "b.MIDI"])
        self.assertEqual([t.name for t in session.source_tracks], ["Keys", "Keys (b)"])
        notes = session.notes()
        self.assertEqual([(n.note_id, n.track, n.start_tick, n.duration_tick) for n in notes], [
            ("a:t1-n0", "Keys", 480, 240),
            ("b:t1-n0", "Keys (b)", 480, 240),
        ])
        self.assertEqual(session.ppq, 480)
        self.assertEqual(round(session.bpm), 100)
        self.assertEqual(session.document.time_signature, (4, 4))

    def test_scans_wav_stems_read_only(self):
        write_midi(self.root / "song.mid", MidiDocument(
            ppq=480, notes=(NoteEvent("b", 40, 0, 480, 90, 0, "Bass Line"),), tracks=("Bass Line",)
        ))
        (self.root / "01 Kick Loop.wav").write_bytes(wav_bytes([0.1] * 800, rate=8000))
        (self.root / "bass_line.wav").write_bytes(wav_bytes([0.1, -0.1] * 400, channels=2, bits=24, rate=16000))
        (self.root / "Pad.WAV").write_bytes(wav_bytes([0.2] * 80, bits=32, code=3, rate=8000))
        (self.root / "pad.wav").write_bytes(wav_bytes([0.2] * 80, rate=8000))
        os.symlink(self.root / "pad.wav", self.root / "link.wav")
        before = digests(self.root)
        session = LocalSession(self.root)
        stems = {s.stem_id: s for s in session.stems}
        self.assertEqual(sorted(stems), ["01-kick-loop", "bass-line", "pad", "pad-2"])
        kick, bass = stems["01-kick-loop"], stems["bass-line"]
        self.assertEqual((kick.default_group, kick.channels, kick.frame_count, kick.duration_sec), ("percussion", 1, 800, 0.1))
        self.assertEqual((bass.default_group, bass.channels, bass.bits_per_sample, bass.sample_rate), ("melodic", 2, 24, 16000))
        self.assertEqual(bass.linked_midi_track, "Bass Line")
        self.assertIsNone(kick.linked_midi_track)
        self.assertEqual(stems["pad"].sample_format, "float")
        manifest = session.manifest()
        self.assertEqual(manifest["stem_groups"]["01-kick-loop"], "percussion")
        self.assertEqual(manifest["stems"][0]["url"], "/api/stems/01-kick-loop")
        self.assertEqual(session.stem_file("pad-2").name, "pad.wav")
        with self.assertRaises(KeyError):
            session.stem_file("link")
        result = session.bake_wav("mix", 8000)
        self.assertEqual(result["stems"], 4)
        self.assertEqual(digests(self.root), before)

    def test_stem_group_names(self):
        cases = {
            "Drums.wav": "percussion", "hihat_01.wav": "percussion", "Perc-Bus.wav": "percussion",
            "808 kick.wav": "percussion", "Beat.wav": "percussion", "Lead.wav": "melodic",
            "Bass.wav": "melodic", "Strings.wav": "melodic",
        }
        for name, group in cases.items():
            with self.subTest(name=name):
                self.assertEqual(default_stem_group(name), group)

    def test_ops_append_atomically_and_replay(self):
        session = self.demo()
        first = session.digest()
        note_id = session.notes()[0].note_id
        state = session.apply_ops(
            [span_op(), {"op": "set_velocity", "note_id": note_id, "velocity": 50}], expected_digest=first
        )
        self.assertEqual(state["op_count"], 2)
        self.assertEqual(len(state["fx_spans"]), 1)
        self.assertEqual(len(load_ops(self.root / "edits.jsonl")), 2)
        with self.assertRaises(DigestConflict) as caught:
            session.apply_ops([span_op("fx2")], expected_digest=first)
        self.assertEqual(caught.exception.current, state["state_digest"])
        log = (self.root / "edits.jsonl").read_bytes()
        for bad in (
            [span_op("fx2"), {"op": "delete_note", "note_id": "missing"}],
            [span_op("fx1")],
            [{"op": "explode"}],
            [],
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                session.apply_ops(bad)
        self.assertEqual((self.root / "edits.jsonl").read_bytes(), log)
        self.assertEqual(session.digest(), state["state_digest"])
        reloaded = LocalSession(self.root)
        self.assertEqual(reloaded.digest(), state["state_digest"])
        self.assertEqual(reloaded.op_count, 2)

    def test_failed_reload_retries_instead_of_using_stale_state(self):  # C4
        from unittest import mock

        import music_lab.session as session_module

        first = self.demo()
        other = LocalSession(self.root, demo=True)
        other.apply_ops([span_op("fx-other")])
        real = session_module.load_ops
        with mock.patch.object(session_module, "load_ops", side_effect=OSError("transient read")):
            with self.assertRaises(OSError):
                first.apply_ops([span_op("fx-mine", start=960, end=1920)])
        with mock.patch.object(session_module, "load_ops", side_effect=ValueError("torn line")):
            with self.assertRaises(ValueError):
                first.refresh_edits()
        self.assertIs(session_module.load_ops, real)
        state = first.apply_ops([span_op("fx-mine", start=960, end=1920)])
        self.assertEqual(sorted(span["fx_id"] for span in state["fx_spans"]), ["fx-mine", "fx-other"])
        self.assertEqual(state["op_count"], 2)
        self.assertEqual(LocalSession(self.root).digest(), state["state_digest"])

    def test_two_sessions_merge_group_changes(self):  # C30
        (self.root / "Lead.wav").write_bytes(wav_bytes([0.0] * 10))
        first = self.demo()
        second = LocalSession(self.root, demo=True)
        first.set_groups({"Keys": "percussion"})
        second.set_groups({"Bass": "percussion"}, {"lead": "percussion"})
        saved = json.loads((self.root / "track_groups.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["track_groups"], {"Bass": "percussion", "Keys": "percussion"})
        self.assertEqual(saved["stem_groups"], {"lead": "percussion"})
        # The first process sees the second's choices without a restart.
        manifest = first.manifest()
        self.assertEqual(manifest["track_groups"]["Bass"], "percussion")
        self.assertEqual(manifest["stem_groups"], {"lead": "percussion"})
        first.set_groups({"Keys": "melodic"})
        saved = json.loads((self.root / "track_groups.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["track_groups"], {"Bass": "percussion", "Keys": "melodic"})
        self.assertEqual(saved["stem_groups"], {"lead": "percussion"})
        self.assertFalse((self.root / "edits.jsonl").exists())
        self.assertEqual(second._snapshot()[2]["Keys"], "melodic")

    def test_broken_edit_log_reports_the_line(self):
        create_demo_session(self.root)
        (self.root / "edits.jsonl").write_text('{"op":"delete_note","note_id":"nope"}\n', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "edits.jsonl line 1: missing note_id"):
            LocalSession(self.root)

    def test_groups_persist_beside_the_edit_log(self):
        (self.root / "Lead.wav").write_bytes(wav_bytes([0.0] * 10))
        session = self.demo()
        result = session.set_groups({"Keys": "percussion"}, {"lead": "percussion"})
        self.assertEqual(result["track_groups"]["Keys"], "percussion")
        self.assertEqual(result["stem_groups"], {"lead": "percussion"})
        self.assertFalse((self.root / "edits.jsonl").exists())
        saved = json.loads((self.root / "track_groups.json").read_text(encoding="utf-8"))
        self.assertEqual(saved, {"stem_groups": {"lead": "percussion"}, "track_groups": {"Keys": "percussion"}})
        reloaded = LocalSession(self.root)
        self.assertEqual(reloaded.track_groups()["Keys"], "percussion")
        self.assertEqual(reloaded.stem_groups(), {"lead": "percussion"})
        for tracks, stems in [({"Keys": "drums"}, {}), ({}, {"nope": "melodic"}), ({"": "melodic"}, {}), ([], {})]:
            with self.subTest(tracks=tracks, stems=stems), self.assertRaises(ValueError):
                session.set_groups(tracks, stems)
        self.assertEqual(json.loads((self.root / "track_groups.json").read_text(encoding="utf-8")), saved)

    def test_bakes_write_only_into_renders(self):
        session = self.demo()
        session.apply_ops([span_op(), span_op("fx2", "mel_stutter", "melodic", 960, 1920)])
        before = digests(self.root)
        midi = session.bake_midi("take-1")
        self.assertEqual(midi["filename"], "take-1.mid")
        self.assertEqual(midi["download_url"], "/api/renders/take-1.mid")
        self.assertEqual(midi["fx_spans"], 2)
        baked = read_midi(self.root / "renders" / "take-1.mid")
        self.assertEqual(len(baked.notes), midi["output_notes"])
        wav = session.bake_wav("take-1.wav", 8000)
        self.assertEqual((wav["filename"], wav["sample_rate"], wav["channels"]), ("take-1.wav", 8000, 2))
        data = (self.root / "renders" / "take-1.wav").read_bytes()
        self.assertEqual(hashlib.sha256(data).hexdigest(), wav["sha256"])
        self.assertEqual(wav["baked_digest"], midi["baked_digest"])
        self.assertGreaterEqual(wav["duration_sec"], 8.0)
        default = session.bake_midi()
        self.assertRegex(default["filename"], r"^bake-\d{8}T\d{12}Z\.mid$")
        self.assertEqual(digests(self.root), before)
        self.assertEqual(
            [r["filename"] for r in session.renders()], sorted(["take-1.mid", "take-1.wav", default["filename"]])
        )
        self.assertEqual(sorted(p.name for p in (self.root / "renders").iterdir()), sorted(
            ["take-1.mid", "take-1.wav", default["filename"]]
        ))
        for bad in ("../x", "a/b", "..", ".hidden", "a\\b", "", "x" * 120, "café"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                session.bake_midi(bad)
        with self.assertRaises(ValueError):
            session.bake_wav("x", 1000)

    def test_render_lookup_rejects_traversal_and_links(self):
        session = self.demo()
        session.bake_midi("ok")
        self.assertEqual(session.render_file("ok.mid").name, "ok.mid")
        os.symlink(self.root / "demo-groove.mid", self.root / "renders" / "link.mid")
        for bad in ("../demo-groove.mid", "link.mid", "missing.mid", "ok.txt", "renders/ok.mid", None, ".ok.mid"):
            with self.subTest(bad=bad), self.assertRaises(KeyError):
                session.render_file(bad)
        self.assertNotIn("link.mid", [r["filename"] for r in session.renders()])

    def test_rejects_linked_session_files(self):
        create_demo_session(self.root)
        outside = self.root.parent / "elsewhere"
        outside.mkdir()
        os.symlink(outside, self.root / "renders")
        session = LocalSession(self.root)
        with self.assertRaises(ValueError):
            session.bake_midi("x")
        self.assertEqual(list(outside.iterdir()), [])
        os.symlink(outside / "edits.jsonl", self.root / "edits.jsonl")
        with self.assertRaises(ValueError):
            LocalSession(self.root)
        link = self.root.parent / "link"
        os.symlink(self.root, link)
        with self.assertRaises(ValueError):
            LocalSession(link)
        with self.assertRaises(ValueError):
            LocalSession(self.root / "missing")

    def test_render_filename(self):
        self.assertEqual(render_filename("mix", ".wav"), "mix.wav")
        self.assertEqual(render_filename("mix.WAV", ".wav"), "mix.wav")
        self.assertEqual(render_filename("v1.2_final-b", ".mid"), "v1.2_final-b.mid")
        with self.assertRaises(ValueError):
            render_filename("mix", ".txt")

    def test_stem_only_session_renders(self):
        tone = [0.25] * 4000
        write_wav_stereo_i16(self.root / "Hats.wav", tone, tone, 8000)
        session = LocalSession(self.root)
        self.assertEqual((session.ppq, session.bpm), (480, 120.0))
        self.assertEqual(session.manifest()["total_ticks"], 1920)
        session.apply_ops([span_op("m", "perc_mute", start=480, end=960)])
        result = session.bake_wav("m", 8000)
        self.assertEqual(result["stems"], 1)
        self.assertEqual(result["duration_sec"], 2.0)


if __name__ == "__main__":
    unittest.main()


class CouncilRoundOneSessionTests(unittest.TestCase):
    """Regressions for Council Round 1: atomic exports, batches, locking and names."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.root = self.base / "session"
        self.root.mkdir()
        create_demo_session(self.root)

    def test_bakes_never_follow_a_planted_temporary_symlink(self):  # C1
        renders = self.root / "renders"
        renders.mkdir()
        outside = self.base / "outside.bin"
        outside.write_bytes(b"keep")
        for name in (".foo.mid.tmp", ".foo.wav.tmp"):
            os.symlink(outside, renders / name)
        session = LocalSession(self.root)
        midi = session.bake_midi("foo")
        wav = session.bake_wav("foo", 8000)
        self.assertEqual(outside.read_bytes(), b"keep")
        self.assertTrue((renders / ".foo.mid.tmp").is_symlink())
        self.assertEqual(
            sorted(p.name for p in renders.iterdir()), [".foo.mid.tmp", ".foo.wav.tmp", "foo.mid", "foo.wav"]
        )
        self.assertTrue((renders / "foo.mid").read_bytes().startswith(b"MThd"))
        self.assertTrue((renders / "foo.wav").read_bytes().startswith(b"RIFF"))
        self.assertEqual(midi["sha256"], hashlib.sha256((renders / "foo.mid").read_bytes()).hexdigest())
        self.assertEqual(wav["sha256"], hashlib.sha256((renders / "foo.wav").read_bytes()).hexdigest())
        from music_lab.atomic_io import current_umask

        self.assertEqual((renders / "foo.mid").stat().st_mode & 0o777, 0o666 & ~current_umask())

    def test_failed_batch_write_changes_neither_the_log_nor_memory(self):  # C3
        from unittest import mock

        session = LocalSession(self.root)
        session.apply_ops([span_op("fx1")])
        before = session.edits_path.read_bytes()
        state = session.edit_state()
        with mock.patch("music_lab.session.append_ops", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                session.apply_ops([span_op("fx2", start=960, end=1920), span_op("fx3", start=0, end=480)])
        self.assertEqual(session.edits_path.read_bytes(), before)
        self.assertEqual(session.edit_state(), state)
        session.apply_ops([span_op("fx2", start=960, end=1920)])
        self.assertEqual([s.fx_id for s in LocalSession(self.root).fx_spans()], ["fx1", "fx2"])

    def test_two_sessions_on_one_directory_never_corrupt_the_log(self):  # C4
        import threading

        first, second = LocalSession(self.root), LocalSession(self.root)
        stale = second.digest()
        first.apply_ops([span_op("fx1")], stale)
        with self.assertRaises(DigestConflict) as caught:
            second.apply_ops([span_op("fx2", start=960, end=1920)], stale)
        self.assertEqual(caught.exception.current, first.digest())
        with self.assertRaises(ValueError):
            second.apply_ops([span_op("fx1", start=960, end=1920)])  # A duplicate fx_id is never written.
        second.apply_ops([span_op("fx2", start=960, end=1920)], first.digest())
        self.assertEqual(second.op_count, 2)
        self.assertEqual([s["fx_id"] for s in first.manifest()["fx_spans"]], ["fx1", "fx2"])
        self.assertEqual(first.op_count, 2)

        errors = []

        def record(session, index):
            try:
                session.apply_ops([span_op(f"t{index}", start=index * 10, end=index * 10 + 5)])
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [
            threading.Thread(target=record, args=((first, second)[i % 2], i)) for i in range(12)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(errors, [])
        ops = load_ops(self.root / "edits.jsonl")
        self.assertEqual(len(ops), 14)
        ids = [op.fx_span.fx_id for op in ops]
        self.assertEqual(len(set(ids)), 14)
        fresh = LocalSession(self.root)
        self.assertEqual(fresh.op_count, 14)
        self.assertEqual(first.manifest()["state_digest"], fresh.digest())
        self.assertEqual(second.manifest()["state_digest"], fresh.digest())

    def test_render_names_share_one_rule(self):  # C16
        session = LocalSession(self.root)
        longest = "a" * 92
        for suffix in (".mid", ".wav"):
            self.assertEqual(render_filename(longest, suffix), longest + suffix)
            for bad in ("a" * 93, "a" * 96, "foo.", "foo..bar", ".foo", "a/b"):
                with self.subTest(name=bad, suffix=suffix), self.assertRaises(ValueError):
                    render_filename(bad, suffix)
        result = session.bake_midi(longest)
        self.assertEqual(len(result["filename"]), 96)
        self.assertEqual(session.render_file(result["filename"]).name, result["filename"])
        self.assertIn(result["filename"], [r["filename"] for r in session.renders()])
        renders = self.root / "renders"
        for name in ("a" * 93 + ".mid", "foo..mid", "x.MID"):
            (renders / name).write_bytes(b"MThd")
            with self.subTest(name=name), self.assertRaises(KeyError):
                session.render_file(name)
            self.assertNotIn(name, [r["filename"] for r in session.renders()])

    def test_one_tick_bar_never_divides_by_zero(self):  # C20
        root = self.base / "tiny"
        root.mkdir()
        write_midi(
            root / "tiny.mid",
            MidiDocument(ppq=1, notes=(NoteEvent("n", 60, 0, 3, 90, 0, "Keys"),), time_signature=(1, 8)),
        )
        session = LocalSession(root)
        self.assertEqual(session.total_ticks(), 3)
        self.assertEqual(session.manifest()["total_ticks"], 3)

    def test_linked_renders_directory_is_not_found(self):  # C21
        target = self.base / "elsewhere"
        target.mkdir()
        (target / "x.mid").write_bytes(b"MThd")
        os.symlink(target, self.root / "renders")
        session = LocalSession(self.root)
        with self.assertRaises(KeyError):
            session.render_file("x.mid")
        self.assertEqual(session.renders(), [])

    def test_manifest_carries_source_controls(self):  # C12
        from music_lab.punch_fx import ControlEvent

        controls = (
            ControlEvent(0, "Keys", 0, "cc", 40, 7),
            ControlEvent(0, "Keys", 0, "cc", 20, 10),
            ControlEvent(240, "Keys", 0, "pitch_bend", 4096),
        )
        root = self.base / "controls"
        root.mkdir()
        write_midi(
            root / "song.mid",
            MidiDocument(ppq=480, notes=(NoteEvent("k", 60, 0, 960, 90, 0, "Keys"),), controls=controls),
        )
        manifest = LocalSession(root).manifest()
        self.assertEqual(
            [(c["tick"], c["kind"], c.get("controller"), c["value"]) for c in manifest["controls"]],
            [(0, "cc", 7, 40), (0, "cc", 10, 20), (240, "pitch_bend", None, 4096)],
        )
        self.assertEqual(LocalSession(self.root).manifest()["controls"], [])

    def test_wav_bake_renders_outside_the_session_lock(self):  # C21
        import threading
        from unittest import mock

        from music_lab import session as session_module

        session = LocalSession(self.root)
        free = []
        real = session_module.render_mix

        def probe(*args, **kwargs):
            def other():
                got = session.lock.acquire(timeout=2)
                free.append(got)
                if got:
                    session.lock.release()

            thread = threading.Thread(target=other)
            thread.start()
            thread.join(5)
            return real(*args, **kwargs)

        with mock.patch.object(session_module, "render_mix", probe):
            session.bake_wav("free", 8000)
        self.assertEqual(free, [True])


class AtomicModeTests(unittest.TestCase):
    """C26: replacement keeps the old file's mode; new files follow the umask."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_replacement_keeps_a_private_mode(self):
        from music_lab.atomic_io import replace_bytes

        target = self.root / "private.json"
        target.write_bytes(b"old")
        os.chmod(target, 0o600)
        replace_bytes(target, b"new")
        self.assertEqual(target.read_bytes(), b"new")
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        os.chmod(target, 0o640)
        replace_bytes(target, b"newer")
        self.assertEqual(target.stat().st_mode & 0o777, 0o640)

    def test_new_file_respects_the_umask(self):
        from music_lab.atomic_io import current_umask, replace_bytes

        previous = os.umask(0o077)
        try:
            self.assertEqual(current_umask(), 0o077)
            replace_bytes(self.root / "strict.bin", b"x")
            os.umask(0o027)
            replace_bytes(self.root / "group.bin", b"x")
        finally:
            os.umask(previous)
        self.assertEqual((self.root / "strict.bin").stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.root / "group.bin").stat().st_mode & 0o777, 0o640)
        self.assertEqual(current_umask(), previous)

    def test_a_link_target_gets_the_default_mode(self):
        from music_lab.atomic_io import current_umask, replace_bytes

        outside = self.root / "outside"
        outside.write_bytes(b"keep")
        os.chmod(outside, 0o600)
        link = self.root / "link"
        os.symlink(outside, link)
        replace_bytes(link, b"new")
        self.assertFalse(link.is_symlink())
        self.assertEqual(outside.read_bytes(), b"keep")
        self.assertEqual(link.stat().st_mode & 0o777, 0o666 & ~current_umask())
