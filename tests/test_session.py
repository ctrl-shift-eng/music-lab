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
