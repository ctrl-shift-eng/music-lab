import json
import subprocess
import sys
import unittest
from dataclasses import asdict
from importlib.resources import files
from pathlib import Path

from music_lab.edit_log import FxSpan, NoteEvent
from music_lab.fx_spec import EFFECTS, SPEC
from music_lab.punch_fx import (
    GENERATED_TRACK,
    ControlEvent,
    default_track_group,
    evaluate_punch_fx,
    infer_track_groups,
    mulberry32,
    mulberry32_float,
)

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = json.loads(
    files("music_lab").joinpath("data", "punch_fx_golden.json").read_text(encoding="utf-8")
)


def drum(note_id, pitch, tick, length=60, velocity=100, track="Drums"):
    return NoteEvent(note_id, pitch, tick, length, velocity, 9, track)


def keys(note_id, pitch, tick, length=400, velocity=90, track="Keys"):
    return NoteEvent(note_id, pitch, tick, length, velocity, 0, track)


def span(effect, start, end, seed=1, fx_id="f", track=None):
    group = EFFECTS[effect]["group"]
    return FxSpan(fx_id, effect, group, "track" if track else "group", start, end, seed, track)


def bake(notes, spans, ppq=480, groups=None):
    return evaluate_punch_fx(notes, spans, groups, ppq)


def rows(baked):
    return [(n.note_id, n.pitch, n.start_tick, n.duration_tick, n.velocity) for n in baked.notes]


def curve(baked):
    return [(c.tick, c.value) for c in baked.controls]


class SpecTests(unittest.TestCase):
    def test_catalog_layout(self):
        effects = SPEC["effects"]
        self.assertEqual(len(effects), 24)
        for group, first_note in [("percussion", 53), ("melodic", 65)]:
            members = [e for e in effects if e["group"] == group]
            self.assertEqual([e["slot"] for e in members], list(range(1, 13)))
            self.assertEqual([e["midi_note"] for e in members], list(range(first_note, first_note + 12)))
        codes = [e["keyboard_code"] for e in effects]
        self.assertEqual(len(set(codes)), 24)
        reserved = {item["code"] for item in SPEC["keyboard"]["reserved"]}
        self.assertEqual(reserved & set(codes), set())
        self.assertEqual(
            [e["keyboard_code"] for e in effects if e["group"] == "melodic"],
            [f"Digit{n}" for n in [1, 2, 3, 4, 5, 6, 7, 8, 9, 0]] + ["Minus", "Equal"],
        )
        self.assertEqual(
            {e["id"] for e in effects if e["stem_midi_only"]},
            {"perc_follow", "mel_follow", "mel_random_leap"},
        )
        for effect in effects:
            self.assertIn(effect["stage"], SPEC["evaluation"]["stages"])


class PrngTests(unittest.TestCase):
    def test_reference_values(self):
        stream = mulberry32(42)
        self.assertEqual([next(stream) for _ in range(3)], [2581720956, 1925393290, 3661312704])
        self.assertEqual(mulberry32_float(2**31), 0.5)

    def test_golden_samples(self):
        for sample in GOLDEN["prng"]:
            with self.subTest(seed=sample["seed"]):
                stream = mulberry32(sample["seed"])
                values = [next(stream) for _ in sample["uint32"]]
                self.assertEqual(values, sample["uint32"])
                self.assertEqual([mulberry32_float(v) for v in values], sample["float"])

    def test_seed_wraps_to_32_bits(self):
        self.assertEqual(next(mulberry32(2**32 + 5)), next(mulberry32(5)))


class GoldenTests(unittest.TestCase):
    def test_vectors(self):
        self.assertGreaterEqual(len(GOLDEN["cases"]), 30)
        covered = set()
        for case in GOLDEN["cases"]:
            with self.subTest(case=case["name"]):
                notes = [NoteEvent(**n) for n in GOLDEN["fixtures"][case["fixture"]]]
                spans = [FxSpan.from_dict(s) for s in case["fx_spans"]]
                covered.update(s.effect for s in spans)
                baked = bake(notes, spans, case["ppq"], case["track_groups"])
                expected = case["expected"]
                self.assertEqual([asdict(n) for n in baked.notes], expected["notes"])
                self.assertEqual([c.to_dict() for c in baked.controls], expected["controls"])
                self.assertEqual(baked.digest, expected["digest"])
        self.assertEqual(covered, set(EFFECTS))

    def test_file_is_current(self):
        script = ROOT / "scripts" / "gen_punch_fx_golden.py"
        result = subprocess.run(
            [sys.executable, str(script), "--check"], check=False, capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 0, result.stderr or "golden vectors are stale")


class GroupTests(unittest.TestCase):
    def test_heuristic(self):
        self.assertEqual(default_track_group("Lead", [9]), "percussion")
        for name in ["Drums", "Hi Hat", "kick-1", "Perc Loop", "Snare", "Kit"]:
            with self.subTest(name=name):
                self.assertEqual(default_track_group(name), "percussion")
        for name in ["Keys", "Kitchen Sink", "Bass", "Hatching Pad"]:
            with self.subTest(name=name):
                self.assertEqual(default_track_group(name, [0]), "melodic")
        notes = [keys("a", 60, 0), drum("b", 36, 0), keys("c", 40, 0, track="Low")]
        self.assertEqual(
            infer_track_groups(notes), {"Drums": "percussion", "Keys": "melodic", "Low": "melodic"}
        )

    def test_explicit_groups_override(self):
        notes = [keys("a", 60, 0, track="Shaker")]
        muted = bake(notes, [span("perc_mute", 0, 480)], groups={"Shaker": "percussion"})
        self.assertEqual(muted.notes, ())
        self.assertEqual(len(bake(notes, [span("perc_mute", 0, 480)]).notes), 1)


class EffectTests(unittest.TestCase):
    """One behavior check per effect, on tiny synthetic inputs at 480 PPQ."""

    def test_no_spans_is_identity(self):
        notes = [keys("b", 62, 10), drum("a", 36, 0)]
        baked = bake(notes, [])
        self.assertEqual(list(baked.notes), [notes[1], notes[0]])
        self.assertEqual(baked.controls, ())
        self.assertRegex(baked.digest, r"^[0-9a-f]{64}$")

    def test_mute(self):
        for effect, other in [("perc_mute", keys("k", 60, 0)), ("mel_mute", drum("k", 36, 0))]:
            target = drum if effect == "perc_mute" else keys
            notes = [target("held", 50, 0, 300), target("in", 52, 240), target("after", 54, 480), other]
            with self.subTest(effect=effect):
                baked = bake(notes, [span(effect, 120, 480)])
                self.assertEqual(
                    {n.note_id: n.duration_tick for n in baked.notes},
                    {"held": 120, "after": notes[2].duration_tick, "k": other.duration_tick},
                )

    def test_perc_chop(self):
        notes = [drum("a", 36, 0), drum("b", 38, 480)]
        baked = bake(notes, [span("perc_chop", 0, 720)])
        self.assertEqual(
            rows(baked),
            [
                ("a", 36, 0, 60, 100),
                ("a~f~1", 36, 120, 60, 70),
                ("a~f~2", 36, 240, 60, 100),
                ("a~f~3", 36, 360, 60, 70),
                ("b", 38, 480, 60, 100),
                ("b~f~5", 38, 600, 60, 70),
            ],
        )

    def test_repeat(self):
        notes = [drum("a", 36, 0), drum("b", 42, 120), drum("c", 38, 240), drum("d", 42, 360)]
        two = bake(notes, [span("perc_repeat_2", 0, 600)])
        self.assertEqual(
            [(n.note_id, n.start_tick) for n in two.notes],
            [("a", 0), ("b", 120), ("a~f~1", 240), ("b~f~1", 360), ("a~f~2", 480)],
        )
        three = bake(notes, [span("perc_repeat_3", 0, 720)])
        self.assertEqual(
            [(n.note_id, n.start_tick) for n in three.notes],
            [("a", 0), ("b", 120), ("c", 240), ("a~f~1", 360), ("b~f~1", 480), ("c~f~1", 600)],
        )
        melodic = [keys("x", 60, 100, 900), keys("y", 64, 600)]
        looped = bake(melodic, [span("mel_repeat_2", 100, 900)])
        self.assertEqual(
            rows(looped),
            [("x", 60, 100, 240, 90), ("x~f~1", 60, 340, 240, 90), ("x~f~2", 60, 580, 240, 90),
             ("x~f~3", 60, 820, 80, 90)],
        )
        short = bake(melodic, [span("mel_repeat_3", 600, 700)])
        self.assertEqual(rows(short)[1], ("y", 64, 600, 100, 90))

    def test_pan(self):
        notes = [drum("a", 36, 0), keys("k", 60, 0)]
        alt = bake(notes, [span("perc_pan_alternate", 100, 500)])
        self.assertEqual(curve(alt), [(120, 108), (240, 20), (360, 108), (480, 20), (500, 64)])
        self.assertEqual({(c.track, c.channel, c.controller) for c in alt.controls}, {("Drums", 9, 10)})
        sweep = bake(notes, [span("mel_pan_sweep", 0, 16 * 120)])
        values = [value for _, value in curve(sweep)]
        self.assertEqual(values[:5], [64, 75, 86, 97, 108])
        self.assertEqual(values[12], 20)
        self.assertEqual(values[-1], 64)
        self.assertEqual({c.track for c in sweep.controls}, {"Keys"})

    def test_octave(self):
        notes = [drum("a", 120, 0), drum("b", 40, 480), keys("c", 5, 0), keys("d", 60, 480)]
        up = bake(notes, [span("perc_octave_up", 0, 480)])
        self.assertEqual([n.pitch for n in up.notes], [127, 5, 40, 60])
        down = bake(notes, [span("mel_octave_down", 0, 960)])
        self.assertEqual([n.pitch for n in down.notes], [120, 0, 40, 48])

    def test_perc_follow(self):
        notes = [keys("a", 60, 0, velocity=100), keys("b", 64, 0, velocity=50),
                 keys("c", 62, 240, velocity=70), keys("d", 65, 480, velocity=30), drum("x", 36, 0)]
        baked = bake(notes, [span("perc_follow", 0, 600)])
        generated = [r for r in rows(baked) if r[0].startswith("f~")]
        self.assertEqual(
            generated,
            [("f~follow~0", 36, 0, 60, 100), ("f~follow~240", 37, 240, 60, 70),
             ("f~follow~480", 42, 480, 60, 30)],
        )
        self.assertEqual({n.track for n in baked.notes if n.note_id.startswith("f~")}, {"Drums"})

    def test_kick_snare_fill(self):
        baked = bake([keys("k", 60, 0)], [span("perc_kick_snare_fill", 0, 960, seed=5)])
        hits = [n for n in baked.notes if n.track == GENERATED_TRACK]
        self.assertTrue(all(n.channel == 9 for n in hits))
        by_step = {n.start_tick // 120: n for n in hits}
        self.assertEqual(by_step[0].pitch, 36)
        self.assertEqual(by_step[2].pitch, 38)
        self.assertEqual([by_step[s].pitch for s in range(4, 8)], [38] * 4)
        self.assertEqual(by_step[7].velocity, 127)
        velocities = [n.velocity for n in sorted(hits, key=lambda n: n.start_tick)]
        self.assertEqual(velocities, sorted(velocities))
        again = bake([keys("k", 60, 0)], [span("perc_kick_snare_fill", 0, 960, seed=5)])
        self.assertEqual(baked, again)
        other = bake([keys("k", 60, 0)], [span("perc_kick_snare_fill", 0, 1920, seed=6)])
        self.assertNotEqual(baked.digest, other.digest)

    def test_short(self):
        for effect, maker in [("perc_short", drum), ("mel_short", keys)]:
            with self.subTest(effect=effect):
                baked = bake([maker("a", 40, 0, 400), maker("b", 41, 480, 10)], [span(effect, 0, 960)])
                self.assertEqual([n.duration_tick for n in baked.notes], [30, 10])

    def test_hat_groove(self):
        baked = bake([drum("a", 36, 0)], [span("perc_hat_groove", 0, 480, seed=3)])
        hats = [n for n in baked.notes if n.note_id.startswith("f~hat")]
        self.assertEqual([n.start_tick for n in hats], [0, 140, 240, 380])
        self.assertEqual([n.pitch for n in hats], [42, 42, 46, 42])
        self.assertEqual([n.duration_tick for n in hats], [60, 60, 120, 60])
        for hat, base in zip(hats, [100, 60, 90, 60]):
            self.assertTrue(base <= hat.velocity <= base + 15)
        self.assertEqual({n.track for n in hats}, {"Drums"})

    def test_soft_attack(self):
        for effect, maker, track in [("perc_soft_attack", drum, "Drums"), ("mel_soft_attack", keys, "Keys")]:
            with self.subTest(effect=effect):
                notes = [maker("a", 40, 0, velocity=100), maker("b", 41, 240, velocity=100)]
                baked = bake(notes, [span(effect, 0, 480)])
                self.assertEqual([n.velocity for n in baked.notes], [40, 70])
                self.assertEqual(curve(baked), [(0, 32), (120, 55), (240, 79), (360, 103), (480, 127)])
                self.assertEqual({(c.track, c.controller) for c in baked.controls}, {(track, 11)})

    def test_random_kit(self):
        kit = EFFECTS["perc_random_kit"]["params"]["kit"]
        notes = [drum(f"d{i}", 36 + i % 3, i * 120) for i in range(16)]
        baked = bake(notes, [span("perc_random_kit", 0, 1920, seed=11)])
        self.assertTrue(all(n.pitch in kit for n in baked.notes))
        self.assertEqual(baked, bake(notes, [span("perc_random_kit", 0, 1920, seed=11)]))
        self.assertNotEqual(baked, bake(notes, [span("perc_random_kit", 0, 1920, seed=12)]))
        first = next(mulberry32(11 ^ 0))
        self.assertEqual(baked.notes[0].pitch, kit[(first + 36) % len(kit)])

    def test_random_leap(self):
        notes = [keys(f"k{i}", 60, i * 240) for i in range(8)]
        baked = bake(notes, [span("mel_random_leap", 0, 1920, seed=9)])
        leaps = EFFECTS["mel_random_leap"]["params"]["intervals"]
        expected = [60 + leaps[next(mulberry32(9 ^ i)) % 7] for i in range(8)]
        self.assertEqual([n.pitch for n in baked.notes], expected)
        clamped = bake([keys("hi", 127, 0)], [span("mel_random_leap", 0, 10, seed=9)])
        self.assertLessEqual(clamped.notes[0].pitch, 127)

    def test_mel_stutter(self):
        baked = bake([keys("a", 60, 100, 500), drum("x", 36, 0)], [span("mel_stutter", 240, 480)])
        self.assertEqual(
            [r for r in rows(baked) if r[0] != "x"],
            [("a", 60, 100, 140, 90), ("a~f~240", 60, 240, 60, 90), ("a~f~360", 60, 360, 60, 90),
             ("a~f~tail", 60, 480, 120, 90)],
        )

    def test_mel_follow(self):
        notes = [keys("a", 60, 0, 960), drum("x", 42, 240), drum("y", 42, 600), keys("b", 67, 300)]
        baked = bake(notes, [span("mel_follow", 200, 960)])
        self.assertEqual(
            [r for r in rows(baked) if r[0] not in ("x", "y")],
            [("a", 60, 0, 200, 90), ("a~f~240", 60, 240, 360, 90), ("b~f~600", 67, 600, 360, 90)],
        )
        unchanged = bake([keys("a", 60, 0)], [span("mel_follow", 0, 480)])
        self.assertEqual(rows(unchanged), [("a", 60, 0, 400, 90)])

    def test_ramps(self):
        notes = [keys("a", 60, 0)]
        up = bake(notes, [span("mel_ramp_up", 0, 120)])
        self.assertEqual(curve(up), [(0, 0), (30, 2047), (60, 4095), (90, 6143), (120, 0)])
        down = bake(notes, [span("mel_ramp_down", 0, 120)])
        self.assertEqual(curve(down), [(0, 0), (30, -2048), (60, -4096), (90, -6144), (120, 0)])
        self.assertTrue(all(c.kind == "pitch_bend" and c.controller is None for c in down.controls))


class StackingTests(unittest.TestCase):
    def test_mute_beats_generated_and_copied_notes(self):
        notes = [drum("a", 36, 0, 300), drum("b", 42, 240)]
        spans = [
            span("perc_hat_groove", 0, 960, fx_id="h"),
            span("perc_repeat_2", 0, 960, fx_id="r"),
            span("perc_mute", 120, 960, fx_id="m"),
        ]
        baked = bake(notes, spans)
        self.assertTrue(all(n.start_tick < 120 for n in baked.notes))
        self.assertTrue(all(n.start_tick + n.duration_tick <= 120 for n in baked.notes))
        self.assertEqual(bake(notes, list(reversed(spans))), baked)

    def test_track_scope_mute_spares_other_tracks(self):
        notes = [keys("a", 60, 0), keys("b", 62, 0, track="Pad")]
        baked = bake(notes, [span("mel_mute", 0, 480, track="Pad")])
        self.assertEqual([n.note_id for n in baked.notes], ["a"])

    def test_stack_order_is_fixed(self):
        notes = [keys("a", 60, 0, 240)]
        spans = [span("mel_octave_down", 0, 960, fx_id="o"), span("mel_repeat_2", 0, 960, fx_id="r")]
        baked = bake(notes, spans)
        # Time effects run before transforms, so every repeat is an octave down.
        self.assertEqual([n.pitch for n in baked.notes], [48, 48, 48, 48])
        self.assertEqual(bake(notes, spans[::-1]), baked)

    def test_resets_come_before_new_values_at_the_same_tick(self):
        notes = [drum("a", 36, 0)]
        baked = bake(
            notes,
            [span("perc_pan_alternate", 0, 240, fx_id="p1"),
             span("perc_pan_alternate", 240, 480, fx_id="p2")],
        )
        self.assertEqual(curve(baked), [(0, 20), (120, 108), (240, 64), (240, 20), (360, 108), (480, 64)])

    def test_group_scope_targets_every_track_in_group(self):
        notes = [keys("a", 60, 0), keys("b", 40, 0, track="Bass")]
        baked = bake(notes, [span("mel_ramp_up", 0, 60)])
        self.assertEqual(sorted({c.track for c in baked.controls}), ["Bass", "Keys"])


class ValidationTests(unittest.TestCase):
    def test_rejects_bad_input(self):
        note = keys("a", 60, 0)
        with self.assertRaisesRegex(ValueError, "ppq"):
            bake([note], [], ppq=0)
        with self.assertRaisesRegex(ValueError, "group"):
            bake([note], [], groups={"Keys": "drums"})
        with self.assertRaisesRegex(ValueError, "duplicate note_id"):
            bake([note, note], [])
        with self.assertRaisesRegex(ValueError, "duplicate fx_id"):
            bake([note], [span("mel_mute", 0, 10), span("mel_short", 0, 10)])

    def test_control_event(self):
        ControlEvent(0, "Keys", 0, "cc", 127, 11)
        ControlEvent(0, "Keys", 0, "pitch_bend", -8192)
        for args in [
            (0, "Keys", 0, "cc", 128, 11),
            (0, "Keys", 0, "cc", 1, None),
            (0, "Keys", 0, "pitch_bend", 8192),
            (0, "Keys", 0, "pitch_bend", 0, 1),
            (0, "Keys", 16, "cc", 1, 1),
            (-1, "Keys", 0, "cc", 1, 1),
            (0, " ", 0, "cc", 1, 1),
            (0, "Keys", 0, "aftertouch", 1),
        ]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                ControlEvent(*args)


class TargetDisambiguationTests(unittest.TestCase):
    """C10 and C11: stem targets and mismatched single-track generators."""

    def notes(self):
        return [drum("k", 36, 0), drum("s", 38, 480), keys("b", 40, 0, track="Bass"), keys("p", 60, 960)]

    def test_percussion_generators_on_a_melodic_track_make_no_notes(self):
        base = rows(bake(self.notes(), []))
        for effect in ("perc_follow", "perc_kick_snare_fill", "perc_hat_groove"):
            with self.subTest(effect=effect):
                baked = bake(self.notes(), [span(effect, 0, 1920, seed=3, track="Bass")])
                self.assertEqual(rows(baked), base)
                self.assertFalse(any(n.channel == 0 and n.track == "Bass" and n.pitch in (36, 38, 42, 46) for n in baked.notes))
        # With a group Mute, no percussion note survives the window.
        baked = bake(
            self.notes(),
            [span("perc_hat_groove", 0, 1920, seed=3, track="Bass", fx_id="h"), span("perc_mute", 0, 1920, fx_id="m")],
        )
        self.assertEqual({n.track for n in baked.notes}, {"Bass", "Keys"})
        self.assertEqual(curve(bake(self.notes(), [span("perc_pan_alternate", 0, 960, track="Keys")])), [])
        # A new track name still becomes a generated percussion track.
        made = bake(self.notes(), [span("perc_hat_groove", 0, 480, seed=3, track="Perc 2")])
        self.assertTrue(any(n.track == "Perc 2" and n.channel == 9 for n in made.notes))

    def test_stem_targets_never_touch_midi(self):
        notes = self.notes()
        base = bake(notes, [])
        for effect in ("mel_mute", "mel_stutter", "mel_pan_sweep", "mel_octave_down"):
            with self.subTest(effect=effect):
                baked = bake(notes, [span(effect, 0, 1920, track="stem:bass")])
                self.assertEqual((baked.notes, baked.controls), (base.notes, base.controls))
        baked = bake(notes, [span("perc_hat_groove", 0, 960, track="stem:bass")])
        self.assertEqual(baked.notes, base.notes)
        # The MIDI track named Bass is still reachable by its own name.
        muted = bake(notes, [span("mel_mute", 0, 1920, track="Bass")])
        self.assertNotIn("b", [n.note_id for n in muted.notes])
