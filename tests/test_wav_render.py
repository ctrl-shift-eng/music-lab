import math
import time
import unittest
import wave
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.edit_log import FxSpan, NoteEvent
from music_lab.fx_spec import EFFECTS
from music_lab.punch_fx import ControlEvent, evaluate_punch_fx
from synthetic_wav import wav_bytes
from music_lab.wav_render import (
    LIMIT_KNEE,
    StemAudio,
    Timing,
    apply_stem_fx,
    encode_wav_stereo_i16,
    read_wav_info,
    read_wav_stereo_f32,
    render_mix,
    render_wav,
    soft_limit,
    write_wav_stereo_i16,
)

RATE = 8000
TIMING = Timing(ppq=480, tempo_us=500_000, sample_rate=RATE)  # One tick = 1/960 s.


def sine(count, freq=220.0, level=0.5, rate=RATE):
    return [level * math.sin(2 * math.pi * freq * i / rate) for i in range(count)]


class WavIoTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, name, data):
        path = self.root / name
        path.write_bytes(data)
        return path

    def test_formats_decode_to_the_same_signal(self):
        signal = [0.0, 0.5, -0.5, 0.25, -0.999]
        cases = {
            "pcm8": dict(bits=8),
            "pcm16": dict(bits=16),
            "pcm24": dict(bits=24),
            "pcm32": dict(bits=32),
            "float32": dict(bits=32, code=3),
            "float64": dict(bits=64, code=3),
            "float32-extensible": dict(bits=32, code=3, extensible=True),
            "pcm24-extensible": dict(bits=24, extensible=True),
        }
        for name, options in cases.items():
            with self.subTest(name=name):
                path = self.write(f"{name}.wav", wav_bytes(signal, **options))
                info = read_wav_info(path)
                self.assertEqual((info.sample_rate, info.channels, info.frame_count), (RATE, 1, 5))
                self.assertEqual(info.bits_per_sample, options["bits"])
                self.assertEqual(info.sample_format, "float" if options.get("code") == 3 else "pcm")
                left, right = read_wav_stereo_f32(path, RATE)
                self.assertEqual(list(left), list(right))  # Mono copies to both sides.
                tolerance = 0.01 if options["bits"] == 8 else 1e-4
                for got, want in zip(left, signal):
                    self.assertAlmostEqual(got, want, delta=tolerance)

    def test_stereo_and_resampling(self):
        frames = []
        for i in range(100):
            frames += [i / 200, -i / 200]
        path = self.write("stereo.wav", wav_bytes(frames, channels=2, rate=8000))
        info = read_wav_info(path)
        self.assertEqual((info.channels, info.frame_count, info.duration_sec), (2, 100, 0.0125))
        left, right = read_wav_stereo_f32(path, 16000)
        self.assertEqual(len(left), 200)
        self.assertAlmostEqual(left[1], 0.0025, delta=1e-4)  # Halfway between frames.
        self.assertAlmostEqual(right[100], -0.25, delta=1e-4)
        left, _ = read_wav_stereo_f32(path, 8000)
        self.assertEqual(len(left), 100)

    def test_rejects_bad_files(self):
        stereo4 = wav_bytes([0.0] * 8, channels=4)
        alaw = wav_bytes([0.0] * 4, bits=8, code=6)
        for name, data in {
            "empty.wav": b"",
            "text.wav": b"RIFF\x04\x00\x00\x00TEXT",
            "four.wav": stereo4,
            "alaw.wav": alaw,
            "nodata.wav": wav_bytes([0.0])[:-6].replace(b"data", b"xxxx"),
        }.items():
            with self.subTest(name=name):
                path = self.write(name, data)
                with self.assertRaises(ValueError):
                    read_wav_stereo_f32(path)
        with self.assertRaises(ValueError):
            read_wav_stereo_f32(self.write("ok.wav", wav_bytes([0.0])), target_rate=100)

    def test_write_soft_limits_and_round_trips(self):
        path = self.root / "out.wav"
        left = [0.0, 0.5, -0.5, 1.5, -3.0, LIMIT_KNEE]
        write_wav_stereo_i16(path, left, [v / 2 for v in left], 8000)
        with wave.open(str(path), "rb") as reader:
            self.assertEqual(
                (reader.getnchannels(), reader.getsampwidth(), reader.getframerate(), reader.getnframes()),
                (2, 2, 8000, 6),
            )
        got_left, got_right = read_wav_stereo_f32(path, 8000)
        self.assertAlmostEqual(got_left[1], 0.5, delta=1e-4)
        self.assertAlmostEqual(got_right[2], -0.25, delta=1e-4)
        self.assertGreater(got_left[3], LIMIT_KNEE)  # Loud values bend but keep their sign.
        self.assertLess(got_left[3], 1.0)
        self.assertLess(got_left[4], -LIMIT_KNEE)
        self.assertEqual(soft_limit(0.3), 0.3)
        self.assertLessEqual(soft_limit(100.0), 1.0)
        with self.assertRaises(ValueError):
            encode_wav_stereo_i16([0.0], [], 8000)


def stem_of(group, samples, stem_id="loop", name="Loop"):
    return StemAudio(stem_id, name, group, samples, list(samples))


def span(effect, start=480, end=2400, scope="group", track=None, seed=7, fx_id="fx"):
    return FxSpan(fx_id, effect, EFFECTS[effect]["group"], scope, start, end, seed, track)


def energy(samples):
    return sum(v * v for v in samples) / max(1, len(samples))


class StemFxTests(unittest.TestCase):
    def setUp(self):
        self.signal = sine(TIMING.sample(3840), 220.0)
        self.a, self.b = TIMING.sample(480), TIMING.sample(2400)

    def run_fx(self, *spans, group=None, samples=None):
        group = group or spans[0].group
        return apply_stem_fx(stem_of(group, samples or self.signal), spans, TIMING)

    def test_mute_silences_the_window_with_ramps(self):
        for effect in ("perc_mute", "mel_mute"):
            with self.subTest(effect=effect):
                left, right = self.run_fx(span(effect))
                ramp = int(0.005 * RATE)
                self.assertEqual(left[: self.a], self.signal[: self.a])
                self.assertEqual(set(left[self.a + ramp : self.b]), {0.0})
                self.assertEqual(set(right[self.a + ramp : self.b]), {0.0})
                self.assertEqual(left[self.b + ramp :], self.signal[self.b + ramp :])
                self.assertLess(abs(left[self.b]), 0.05)  # Fades back in.

    def test_mute_wins_over_every_other_stem_effect(self):
        others = [e for e, spec in EFFECTS.items() if spec["group"] == "melodic" and e != "mel_mute"]
        spans = [span(e, fx_id=e) for e in others] + [span("mel_mute", fx_id="zz")]
        left, right = self.run_fx(*spans)
        ramp = int(0.005 * RATE)
        self.assertEqual(set(left[self.a + ramp : self.b] + right[self.a + ramp : self.b]), {0.0})

    def test_midi_only_and_overlay_effects_leave_audio_unchanged(self):
        for effect in ("perc_follow", "mel_follow", "mel_random_leap", "perc_kick_snare_fill", "perc_hat_groove"):
            with self.subTest(effect=effect):
                left, right = self.run_fx(span(effect))
                self.assertEqual(left, self.signal)
                self.assertEqual(right, self.signal)

    def test_targets_only_matching_group_or_track(self):
        mute = span("mel_mute")
        self.assertEqual(self.run_fx(mute, group="percussion")[0], self.signal)
        for track, changed in [("loop", True), ("Loop", True), ("Other", False)]:
            with self.subTest(track=track):
                left, _ = self.run_fx(span("mel_mute", scope="track", track=track))
                self.assertEqual(left != self.signal, changed)

    def test_every_dsp_effect_changes_only_its_window(self):
        for effect, spec in EFFECTS.items():
            if spec["stem_midi_only"] or "overlay" in spec["stem_dsp_mode"]:
                continue
            with self.subTest(effect=effect):
                left, right = self.run_fx(span(effect))
                self.assertEqual(len(left), len(self.signal))
                self.assertNotEqual(left[self.a : self.b], self.signal[self.a : self.b])
                self.assertEqual(left[: self.a], self.signal[: self.a])
                self.assertEqual(left[self.b + int(0.006 * RATE) :], self.signal[self.b + int(0.006 * RATE) :])
                self.assertEqual(self.run_fx(span(effect)), (left, right))  # Deterministic.

    def test_repeat_loops_the_captured_window(self):
        ramp = list(i / len(self.signal) for i in range(len(self.signal)))
        for effect, window in (("mel_repeat_2", 240), ("perc_repeat_3", 360)):
            with self.subTest(effect=effect):
                left, _ = self.run_fx(span(effect), samples=ramp)
                size = TIMING.sample(480 + window) - self.a
                middle = self.a + size + size // 2
                self.assertAlmostEqual(left[middle], ramp[middle - size], places=6)
                self.assertAlmostEqual(left[middle + size], ramp[middle - size], places=6)

    def test_pan_moves_energy_between_sides(self):
        left, right = self.run_fx(span("perc_pan_alternate"))
        cell = TIMING.sample(120)
        first = slice(self.a + cell // 2, self.a + cell)  # Step 4: value 20, left.
        second = slice(self.a + cell + cell // 2, self.a + 2 * cell)  # Step 5: right.
        self.assertGreater(energy(left[first]), 4 * energy(right[first]))
        self.assertGreater(energy(right[second]), 4 * energy(left[second]))
        left, right = self.run_fx(span("mel_pan_sweep"))
        self.assertNotEqual(left[self.a : self.b], right[self.a : self.b])

    def test_gates_silence_the_end_of_each_sixteenth(self):
        cell = TIMING.sample(120)
        for effect, open_ms in (("perc_short", 28), ("mel_stutter", 62.5)):
            with self.subTest(effect=effect):
                left, _ = self.run_fx(span(effect))
                gap_start = self.a + cell + int(open_ms * RATE / 1000) + 1
                self.assertEqual(set(left[gap_start : self.a + 2 * cell]), {0.0})
                self.assertGreater(energy(left[self.a + cell : self.a + cell + 40]), 0.01)

    def test_pitch_shift_changes_the_zero_crossing_rate(self):
        def crossings(samples):
            return sum(1 for x, y in zip(samples, samples[1:]) if x < 0 <= y)

        base = crossings(self.signal[self.a + 100 : self.b - 100])
        up = crossings(self.run_fx(span("perc_octave_up"))[0][self.a + 100 : self.b - 100])
        down = crossings(self.run_fx(span("mel_octave_down"))[0][self.a + 100 : self.b - 100])
        self.assertAlmostEqual(up / base, 2.0, delta=0.2)
        self.assertAlmostEqual(down / base, 0.5, delta=0.1)
        rise = self.run_fx(span("mel_ramp_up"))[0]
        fall = self.run_fx(span("mel_ramp_down"))[0]
        late = slice(self.b - 800, self.b - 100)
        self.assertGreater(crossings(rise[late]), crossings(self.signal[late]))
        self.assertLess(crossings(fall[late]), crossings(self.signal[late]))

    def test_soft_attack_swells_and_random_kit_shuffles_by_seed(self):
        left, _ = self.run_fx(span("perc_soft_attack"))
        early = energy(left[self.a + 50 : self.a + 450])
        late = energy(left[self.b - 450 : self.b - 50])
        self.assertLess(early, late * 0.5)
        ramp = [i / len(self.signal) for i in range(len(self.signal))]
        one = self.run_fx(span("perc_random_kit", seed=1), samples=ramp)[0]
        two = self.run_fx(span("perc_random_kit", seed=2), samples=ramp)[0]
        self.assertNotEqual(one, two)
        self.assertEqual(one, self.run_fx(span("perc_random_kit", seed=1), samples=ramp)[0])


class RenderMixTests(unittest.TestCase):
    def groove(self):
        notes = []
        for step in range(16):
            notes.append(NoteEvent(f"h{step}", 42, step * 120, 60, 90, 9, "Drums"))
        for beat in range(4):
            notes.append(NoteEvent(f"k{beat}", 36 if beat % 2 == 0 else 38, beat * 480, 60, 110, 9, "Drums"))
        notes.append(NoteEvent("bass", 36, 0, 900, 100, 0, "Bass"))
        notes.append(NoteEvent("lead", 72, 960, 900, 90, 1, "Lead"))
        return notes

    def render(self, spans=(), controls=(), stems=(), rate=RATE):
        notes = self.groove()
        baked = evaluate_punch_fx(notes, spans, None, 480)
        return render_mix(
            baked, tempo_us=500_000, fx_spans=spans, controls=controls, stems=stems,
            sample_rate=rate, min_ticks=1920,
        )

    def test_render_is_deterministic_and_audible(self):
        with TemporaryDirectory() as temp:
            first = render_wav(Path(temp) / "a.wav", self.render())
            second = render_wav(Path(temp) / "b.wav", self.render())
            self.assertEqual(first, second)
            self.assertEqual((Path(temp) / "a.wav").read_bytes(), (Path(temp) / "b.wav").read_bytes())
        self.assertEqual(first["channels"], 2)
        self.assertGreater(first["duration_sec"], 1.9)
        result = self.render()
        self.assertGreater(max(map(abs, result.left)), 0.1)
        self.assertLess(max(map(abs, result.left)), 1.0)

    def test_fx_controls_and_mute_shape_the_mix(self):
        plain = self.render()
        muted = self.render([span("perc_mute", 0, 1920), span("mel_mute", 0, 1920, fx_id="m")])
        self.assertLess(max(map(abs, muted.left[: TIMING.sample(1900)])), 1e-9)
        self.assertGreater(energy(plain.left[: TIMING.sample(1900)]), 1e-4)
        panned = self.render(controls=[ControlEvent(0, "Bass", 0, "cc", 0, 10)])
        window = slice(0, TIMING.sample(400))
        self.assertGreater(energy(panned.left[window]) - energy(panned.right[window]), 1e-4)
        bent = self.render([span("mel_ramp_up", 0, 1920)])
        self.assertNotEqual(bent.left, plain.left)
        filled = self.render([span("perc_kick_snare_fill", 0, 1920)])
        self.assertGreater(energy(filled.left), energy(plain.left))

    def test_stems_mix_in_with_their_fx(self):
        tone = sine(TIMING.sample(1920), 330.0, 0.3)
        stem = StemAudio("pad", "Pad", "melodic", tone, tone)
        mixed = self.render(stems=[stem])
        self.assertNotEqual(mixed.left, self.render().left)
        muted = self.render([span("mel_mute", 960, 1920, scope="track", track="pad")], stems=[stem])
        plain = self.render([span("mel_mute", 960, 1920, scope="track", track="pad")])
        quiet = slice(TIMING.sample(1000), TIMING.sample(1900))
        self.assertEqual(muted.left[quiet], plain.left[quiet])

    def test_four_bars_render_quickly(self):
        notes = []
        for bar in range(4):
            notes += [
                NoteEvent(f"{bar}-{i}", 42 if i % 2 else 36, bar * 1920 + i * 240, 120, 100, 9, "Drums")
                for i in range(8)
            ]
            notes += [
                NoteEvent(f"{bar}-c{p}", p, bar * 1920, 1880, 70, 1, "Keys") for p in (60, 64, 67)
            ]
        baked = evaluate_punch_fx(notes, [], None, 480)
        started = time.perf_counter()
        result = render_mix(baked, tempo_us=500_000, sample_rate=22050)
        self.assertLess(time.perf_counter() - started, 2.0)
        self.assertGreater(result.duration_sec, 7.9)



class CouncilRoundOneRenderTests(unittest.TestCase):
    """C10, C13, C17 and C18 regressions in the offline renderer."""

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_stem_target_names_are_unambiguous(self):  # C10
        bass = StemAudio("bass", "Bass", "melodic", [0.0], [0.0])
        other = StemAudio("bass-2", "Bass", "melodic", [0.0], [0.0])
        named = lambda track: span("mel_mute", scope="track", track=track)  # noqa: E731
        self.assertTrue(bass.targeted_by(named("stem:bass")))
        self.assertFalse(other.targeted_by(named("stem:bass")))
        self.assertTrue(other.targeted_by(named("stem:bass-2")))
        self.assertFalse(bass.targeted_by(named("stem:Bass")))
        # Bare names from older logs still reach the stem.
        self.assertTrue(bass.targeted_by(named("Bass")))
        self.assertTrue(bass.targeted_by(named("bass")))
        self.assertTrue(bass.targeted_by(span("mel_mute")))
        # A bare name that is also a MIDI track means the MIDI track only.
        self.assertFalse(bass.targeted_by(named("Bass"), {"Bass"}))
        self.assertTrue(bass.targeted_by(named("stem:bass"), {"Bass"}))

    def test_midi_bass_and_wav_bass_stay_apart(self):  # C10
        notes = [NoteEvent("b", 36, 0, 1800, 100, 0, "Bass")]
        tone = sine(TIMING.sample(1920), 330.0, 0.3)
        stem = StemAudio("bass", "Bass", "melodic", tone, tone)

        def mix(spans, stems=()):
            baked = evaluate_punch_fx(notes, spans, None, 480)
            return render_mix(
                baked, tempo_us=500_000, fx_spans=spans, stems=stems, sample_rate=RATE, min_ticks=1920
            )

        window = slice(TIMING.sample(1000), TIMING.sample(1700))
        midi_only, both = mix([]), mix([], [stem])
        on_stem = mix([span("mel_mute", 960, 1920, "track", "stem:bass")], [stem])
        self.assertEqual(on_stem.left[window], midi_only.left[window], "the stem is muted, MIDI Bass plays")
        on_midi = mix([span("mel_mute", 960, 1920, "track", "Bass")], [stem])
        stem_only = [a - b for a, b in zip(both.left[window], midi_only.left[window])]
        for got, want in zip(on_midi.left[window], stem_only):
            self.assertAlmostEqual(got, want, places=9)

    def test_melodic_release_never_rings_into_a_later_mute(self):  # C13
        notes = [NoteEvent("k", 60, 0, 900, 100, 0, "Keys")]
        spans = [span("mel_mute", 900, 1920, "track", "Keys")]
        baked = evaluate_punch_fx(notes, spans, None, 480)
        result = render_mix(baked, tempo_us=500_000, fx_spans=spans, sample_rate=RATE, min_ticks=1920)
        cut = TIMING.sample(900)
        self.assertGreater(max(map(abs, result.left[cut - 200 : cut - 40])), 1e-3, "audible before the Mute")
        self.assertEqual(max(map(abs, result.left[cut:])), 0.0, "silent from the Mute start")
        plain = render_mix(evaluate_punch_fx(notes, [], None, 480), tempo_us=500_000, sample_rate=RATE)
        self.assertGreater(max(map(abs, plain.left[cut : cut + 200])), 1e-3, "without Mute the release rings")
        # A Mute that starts before the note does not cut it (Mute removes it instead).
        early = [span("mel_mute", 0, 480, "track", "Keys")]
        late = [NoteEvent("k", 60, 600, 300, 100, 0, "Keys")]
        kept = render_mix(evaluate_punch_fx(late, early, None, 480), tempo_us=500_000, fx_spans=early, sample_rate=RATE)
        self.assertGreater(max(map(abs, kept.left)), 1e-3)

    def test_truncated_extensible_fmt_is_rejected(self):  # C17
        good = wav_bytes([0.1, 0.2], bits=32, code=3, extensible=True)
        size_at = good.index(b"fmt ") + 4
        # The fmt chunk claims 40 bytes but the file ends after 24 of them.
        truncated = good[: size_at + 4 + 24]
        path = self.root / "short.wav"
        path.write_bytes(truncated)
        with self.assertRaisesRegex(ValueError, "fmt"):
            read_wav_info(path)

    def test_infinite_float_samples_become_silence(self):  # C17
        for bits in (32, 64):
            with self.subTest(bits=bits):
                path = self.root / f"inf{bits}.wav"
                path.write_bytes(wav_bytes([0.5, math.inf, -math.inf, math.nan, -0.25], bits=bits, code=3))
                left, _ = read_wav_stereo_f32(path, RATE)
                self.assertEqual(list(left), [0.5, 0.0, 0.0, 0.0, -0.25])
                stem = StemAudio("s", "S", "melodic", left, left)
                mixed = render_mix(
                    evaluate_punch_fx([], [], None, 480), tempo_us=500_000, stems=[stem], sample_rate=RATE
                )
                self.assertTrue(all(math.isfinite(v) for v in mixed.left))

    def test_resampled_length_rounds_half_up(self):  # C18
        path = self.root / "five.wav"
        path.write_bytes(wav_bytes([0.0, 0.1, 0.2, 0.3, 0.4], rate=16000))
        left, right = read_wav_stereo_f32(path, 8000)
        self.assertEqual(len(left), 3)  # 2.5 frames round up, not to even.
        self.assertEqual(len(right), 3)


class CouncilRoundTwoRenderTests(unittest.TestCase):
    """C22 and C25: stem overlays and unambiguous MIDI targets in the WAV render."""

    def keys(self):
        return [NoteEvent("k", 60, 0, 1800, 100, 0, "Keys")]

    def mix(self, spans, stems, notes=None):
        notes = self.keys() if notes is None else notes
        baked = evaluate_punch_fx(notes, spans, None, 480)
        return baked, render_mix(
            baked, tempo_us=500_000, fx_spans=spans, stems=stems, sample_rate=RATE, min_ticks=1920
        )

    def test_fill_and_groove_on_a_drum_stem_play_beat_synced_hits(self):  # C22
        from music_lab.punch_fx import evaluate_stem_overlay_notes

        silence = [0.0] * TIMING.sample(1920)
        drums = StemAudio("drums", "Drums", "percussion", silence, silence)
        plain_baked, plain = self.mix([], [drums])
        for effect in ("perc_kick_snare_fill", "perc_hat_groove"):
            with self.subTest(effect=effect):
                fill = span(effect, 0, 1920, "track", "stem:drums")
                hits = evaluate_stem_overlay_notes([fill], {"drums": "percussion"}, 480)
                self.assertTrue(hits)
                self.assertTrue(all(hit.track == "stem:drums" and hit.channel == 9 for hit in hits))
                swing = 120 // EFFECTS[effect]["params"].get("swing_divisor", 10**9)
                self.assertTrue(all(hit.start_tick % 120 in (0, swing) for hit in hits), "on the sixteenth grid")
                baked, result = self.mix([fill], [drums])
                self.assertEqual(baked.notes, plain_baked.notes, "no MIDI track changes")
                extra = [a - b for a, b in zip(result.left, plain.left)]
                for hit in hits:
                    at = TIMING.sample(hit.start_tick)
                    self.assertGreater(max(map(abs, extra[at : at + 40])), 1e-3, f"hit at tick {hit.start_tick}")
                # Mute on the stem or the percussion group silences the hits.
                for mute in (
                    span("perc_mute", 0, 1920, "track", "stem:drums", fx_id="m"),
                    span("perc_mute", 0, 1920, fx_id="m"),
                ):
                    self.assertEqual(evaluate_stem_overlay_notes([fill, mute], {"drums": "percussion"}, 480), ())
                    _, muted = self.mix([fill, mute], [drums])
                    self.assertLess(
                        max(abs(a - b) for a, b in zip(muted.left, self.mix([mute], [drums])[1].left)), 1e-12
                    )
                # A later Mute cuts a hit's tail at its start.
                late = span("perc_mute", 960, 1920, "track", "stem:drums", fx_id="m")
                kept = evaluate_stem_overlay_notes([fill, late], {"drums": "percussion"}, 480)
                self.assertTrue(kept)
                self.assertTrue(all(hit.start_tick < 960 and hit.start_tick + hit.duration_tick <= 960 for hit in kept))
                _, cut = self.mix([fill, late], [drums])
                tail = [a - b for a, b in zip(cut.left, plain.left)][TIMING.sample(960) :]
                self.assertEqual(max(map(abs, tail)), 0.0)

    def test_overlays_need_a_percussion_stem(self):  # C22
        from music_lab.punch_fx import evaluate_stem_overlay_notes

        fill = span("perc_kick_snare_fill", 0, 1920, "track", "stem:pad")
        self.assertEqual(evaluate_stem_overlay_notes([fill], {"pad": "melodic"}, 480), ())
        self.assertEqual(evaluate_stem_overlay_notes([fill], {}, 480), ())
        group = span("perc_kick_snare_fill", 0, 1920)
        self.assertEqual(evaluate_stem_overlay_notes([group], {"pad": "percussion"}, 480), ())

    def test_midi_track_named_like_a_stem_is_reachable(self):  # C25
        from music_lab.punch_fx import decode_midi_target, encode_midi_target, is_midi_target

        self.assertEqual(encode_midi_target("stem:bass"), "midi:stem:bass")
        self.assertEqual(encode_midi_target("midi:x"), "midi:midi:x")
        self.assertEqual(encode_midi_target("Bass"), "Bass")
        self.assertEqual(decode_midi_target("midi:stem:bass"), "stem:bass")
        self.assertEqual(decode_midi_target("Bass"), "Bass")
        self.assertTrue(is_midi_target("midi:stem:bass"))
        self.assertFalse(is_midi_target("stem:bass"))
        notes = [NoteEvent("b", 36, 0, 1800, 100, 0, "stem:bass")]
        tone = sine(TIMING.sample(1920), 330.0, 0.3)
        wav = StemAudio("bass", "Bass", "melodic", tone, tone)
        on_midi = span("mel_mute", 960, 1920, "track", "midi:stem:bass")
        on_wav = span("mel_mute", 960, 1920, "track", "stem:bass")
        self.assertFalse(wav.targeted_by(on_midi, {"stem:bass"}))
        self.assertTrue(wav.targeted_by(on_wav, {"stem:bass"}))
        baked, _ = self.mix([on_midi], [wav], notes)
        self.assertEqual([(n.start_tick, n.duration_tick) for n in baked.notes], [(0, 960)])
        baked, _ = self.mix([on_wav], [wav], notes)
        self.assertEqual([(n.start_tick, n.duration_tick) for n in baked.notes], [(0, 1800)])
        window = slice(TIMING.sample(1000), TIMING.sample(1700))
        _, midi_only = self.mix([], [], notes)
        _, wav_muted = self.mix([on_wav], [wav], notes)
        self.assertEqual(wav_muted.left[window], midi_only.left[window], "the WAV is muted, MIDI stem:bass plays")
        # Controls and generators reach the MIDI track through its midi: target.
        pan = span("mel_pan_sweep", 0, 960, "track", "midi:stem:bass")
        baked = evaluate_punch_fx(notes, [pan], None, 480)
        self.assertTrue(baked.controls and all(c.track == "stem:bass" for c in baked.controls))
        fill = span("perc_hat_groove", 0, 960, "track", "midi:stem:drums")
        baked = evaluate_punch_fx(notes, [fill], None, 480)
        self.assertTrue(any(n.track == "stem:drums" for n in baked.notes))

    def test_legacy_bare_midi_prefixed_track_is_not_redirected(self):  # Round 3 C25
        from music_lab.punch_fx import decode_midi_target, encode_midi_target, is_midi_target
        from music_lab.wav_render import _targets

        for name in ("Lead", "stem:bass", "midi:Lead", "midi:stem:x"):
            with self.subTest(name=name):
                self.assertEqual(decode_midi_target(encode_midi_target(name)), name)
        self.assertEqual(encode_midi_target("midi:Lead"), "midi:midi:Lead")
        self.assertEqual(decode_midi_target("midi:Lead"), "midi:Lead")
        self.assertFalse(is_midi_target("midi:Lead"))
        self.assertTrue(is_midi_target("midi:midi:Lead"))
        notes = [
            NoteEvent("a", 60, 0, 1800, 100, 0, "midi:Lead"),
            NoteEvent("b", 64, 0, 1800, 100, 1, "Lead"),
        ]
        lengths = lambda baked: {n.track: n.duration_tick for n in baked.notes}  # noqa: E731
        for target in ("midi:Lead", "midi:midi:Lead"):
            with self.subTest(target=target):
                mute = span("mel_mute", 960, 1920, "track", target)
                self.assertEqual(lengths(evaluate_punch_fx(notes, [mute], None, 480)), {"midi:Lead": 960, "Lead": 1800})
                self.assertTrue(_targets(mute, "midi:Lead", "melodic"))
                self.assertFalse(_targets(mute, "Lead", "melodic"))
        mute = span("mel_mute", 960, 1920, "track", "Lead")
        self.assertEqual(lengths(evaluate_punch_fx(notes, [mute], None, 480)), {"midi:Lead": 1800, "Lead": 960})
        tone = sine(TIMING.sample(1920), 330.0, 0.3)
        wav = StemAudio("Lead", "Lead", "melodic", tone, tone)
        self.assertFalse(wav.targeted_by(span("mel_mute", 960, 1920, "track", "midi:Lead")))


if __name__ == "__main__":
    unittest.main()
