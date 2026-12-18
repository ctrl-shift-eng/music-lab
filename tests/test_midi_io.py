import struct
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.edit_log import NoteEvent
from music_lab.midi_io import MidiDocument, read_midi, tempo_from_bpm, write_midi
from music_lab.punch_fx import ControlEvent


def chunk(kind, body):
    return kind + struct.pack(">I", len(body)) + body


def header(smf_format, tracks, division=96):
    return chunk(b"MThd", struct.pack(">HHH", smf_format, tracks, division))


def shape(notes):
    return sorted((n.track, n.channel, n.pitch, n.start_tick, n.duration_tick, n.velocity) for n in notes)


class MidiIoTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def write_bytes(self, data):
        path = self.dir / "input.mid"
        path.write_bytes(data)
        return path

    def test_round_trip(self):
        notes = (
            NoteEvent("a", 36, 0, 60, 110, 9, "Drums"),
            NoteEvent("b", 42, 0, 30, 70, 9, "Drums"),
            NoteEvent("c", 60, 0, 480, 90, 0, "Piano"),
            NoteEvent("d", 64, 480, 2000, 1, 0, "Piano"),
            NoteEvent("e", 60, 480, 240, 127, 0, "Piano"),
            NoteEvent("f", 40, 200_000, 100, 64, 1, "Bass"),
        )
        controls = (
            ControlEvent(0, "Piano", 0, "cc", 20, 10),
            ControlEvent(240, "Piano", 0, "pitch_bend", -8192),
            ControlEvent(480, "Piano", 0, "pitch_bend", 8191),
            ControlEvent(600, "Piano", 0, "pitch_bend", 0),
            ControlEvent(960, "Bass", 1, "cc", 127, 11),
        )
        doc = MidiDocument(
            ppq=480, notes=notes, controls=controls, tempo_us=tempo_from_bpm(90),
            time_signature=(7, 8), tracks=("Piano", "Drums"),
        )
        path = self.dir / "out.mid"
        write_midi(path, doc)
        self.assertEqual(path.read_bytes()[:4], b"MThd")
        back = read_midi(path)
        self.assertEqual(back.format, 1)
        self.assertEqual(back.ppq, 480)
        self.assertEqual(back.tempo_us, 666_667)
        self.assertAlmostEqual(back.bpm, 90, places=3)
        self.assertEqual(back.time_signature, (7, 8))
        self.assertEqual(back.tracks, ("Piano", "Drums", "Bass"))
        self.assertEqual(shape(back.notes), shape(notes))
        self.assertEqual(
            sorted((c.track, c.tick, c.kind, c.value, c.controller) for c in back.controls),
            sorted((c.track, c.tick, c.kind, c.value, c.controller) for c in controls),
        )
        self.assertEqual(back.track_groups(), {"Bass": "melodic", "Drums": "percussion", "Piano": "melodic"})
        # IDs are stable, so edit logs can address notes from a source file.
        self.assertEqual(read_midi(path).notes, back.notes)
        write_midi(self.dir / "again.mid", back)
        self.assertEqual(shape(read_midi(self.dir / "again.mid").notes), shape(notes))

    def test_running_status_velocity_zero_and_meta(self):
        name = b"\x00\xff\x03\x05Synth"
        tempo = b"\x00\xff\x51\x03\x07\xa1\x20"  # 500000 us
        sig = b"\x00\xff\x58\x04\x03\x02\x18\x08"
        events = (
            name + tempo + sig
            + b"\x00\x91\x3c\x64"  # note on, channel 2
            + b"\x00\x3e\x50"  # running status note on
            + b"\x60\x3c\x00"  # running status, velocity 0 is note off
            + b"\x81\x00\x3e\x00"  # two-byte delta (128)
            + b"\x00\xc1\x05"  # program change, one data byte
            + b"\x00\xb1\x07\x64"
            + b"\x00\xe1\x00\x40"  # pitch bend center
            + b"\x00\xf0\x02\x01\xf7"  # sysex
            + b"\x10\x91\x40\x50"  # left open until end of track
            + b"\x20\xff\x2f\x00"
        )
        path = self.write_bytes(header(1, 1) + chunk(b"MTrk", events))
        doc = read_midi(path)
        self.assertEqual(doc.tempo_us, 500_000)
        self.assertEqual(doc.time_signature, (3, 4))
        self.assertEqual(
            shape(doc.notes),
            [("Synth", 1, 60, 0, 96, 100), ("Synth", 1, 62, 0, 224, 80), ("Synth", 1, 64, 240, 32, 80)],
        )
        self.assertEqual(
            [(c.tick, c.kind, c.value, c.controller) for c in doc.controls],
            [(224, "cc", 100, 7), (224, "pitch_bend", 0, None)],
        )

    def test_format_zero_splits_channels(self):
        events = (
            b"\x00\xff\x03\x04Song"
            + b"\x00\x99\x24\x64\x00\x90\x3c\x50"
            + b"\x30\x89\x24\x00\x00\x80\x3c\x00"
            + b"\x00\xff\x2f\x00"
        )
        doc = read_midi(self.write_bytes(header(0, 1) + chunk(b"MTrk", events)))
        self.assertEqual(doc.format, 0)
        self.assertEqual(doc.tracks, ("Channel 1", "Channel 10"))
        self.assertEqual(doc.track_groups(), {"Channel 1": "melodic", "Channel 10": "percussion"})
        single = b"\x00\xff\x03\x04Lead\x00\x90\x3c\x50\x30\x80\x3c\x00\x00\xff\x2f\x00"
        doc = read_midi(self.write_bytes(header(0, 1) + chunk(b"MTrk", single)))
        self.assertEqual(doc.tracks, ("Lead",))

    def test_duplicate_and_missing_names(self):
        track = b"\x00\xff\x03\x03Pad\x00\x90\x3c\x50\x30\x80\x3c\x00\x00\xff\x2f\x00"
        unnamed = b"\x00\x90\x3c\x50\x30\x80\x3c\x00\x00\xff\x2f\x00"
        conductor = b"\x00\xff\x2f\x00"
        data = header(1, 4) + b"".join(chunk(b"MTrk", t) for t in [conductor, track, track, unnamed])
        doc = read_midi(self.write_bytes(data))
        self.assertEqual(doc.tracks, ("Pad", "Pad (2)", "Track 4"))
        self.assertEqual(len({n.note_id for n in doc.notes}), 3)

    def test_rejects_bad_files(self):
        valid_track = chunk(b"MTrk", b"\x00\xff\x2f\x00")
        for data in [
            b"RIFF0000",
            header(2, 1) + valid_track,
            header(1, 1, 0xE250) + valid_track,
            header(1, 2) + valid_track,
            header(1, 1) + chunk(b"MTrk", b"\x00\x3c\x40"),
            header(1, 1) + chunk(b"MTrk", b"\x00\x90\x3c"),
            header(1, 1) + chunk(b"MTrk", b"\xff\xff\xff\xff\x00"),
            header(1, 1) + b"MTrk\x00\x00\x00\x10",
        ]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                read_midi(self.write_bytes(data))

    def test_document_validation(self):
        for kwargs in [{"ppq": 0}, {"ppq": 480, "tempo_us": 0}, {"ppq": 480, "time_signature": (4, 3)}]:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                MidiDocument(**kwargs)
        with self.assertRaises(ValueError):
            tempo_from_bpm(0)
