// Stem DSP kernel, AudioWorklet, synth voices, live engine and Web MIDI tests.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import {
  LIMIT_KNEE,
  PeakMeter,
  StemFxChain,
  Timing,
  blockPositions,
  decodeWavStereo,
  frameTick,
  meterState,
  softLimit,
  softLimitCurve,
  toDbfs,
} from "../../src/music_lab/web/js/stem_dsp_kernel.mjs";
import {
  ADSR,
  SynthVoices,
  adsrLevel,
  adsrPoints,
  bendCents,
  drumCutSamples,
  drumKind,
  panGains,
  panPosition,
  renderDrumShot,
} from "../../src/music_lab/web/js/synth_voices.mjs";
import {
  MusicLabAudioEngine,
  TransportClock,
  detectCapabilities,
  loopLap,
  loopPosition,
  scheduleSegments,
  secondsPerTick,
} from "../../src/music_lab/web/js/audio_engine.mjs";
import {
  WebMidiBridge,
  encodeAllNotesOff,
  encodeControlChange,
  encodeNoteOff,
  encodeNoteOn,
  encodePitchBend,
  padNoteMap,
  parsePadMessage,
} from "../../src/music_lab/web/js/midi_bridge.mjs";
import {
  FakeAudioContext,
  FakeMidiAccess,
  FakeWorkletNode,
  ManualTimers,
} from "./helpers/fake_audio.mjs";

const ROOT = new URL("../../", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("src/music_lab/data/punch_fx_spec.json", ROOT), "utf8"));
const EFFECTS = new Map(spec.effects.map((effect) => [effect.id, effect]));

// Synthetic test signal: two sines on the left, one on the right.
const RATE = 8000;
const PPQ = 96;
const TEMPO = 500000; // 120 BPM: a sixteenth is 1000 samples at 8 kHz.
const LENGTH = 6000;
const LEFT = Array.from({ length: LENGTH }, (_, i) => 0.5 * Math.sin(i * 0.07) + 0.2 * Math.sin(i * 0.013));
const RIGHT = Array.from({ length: LENGTH }, (_, i) => 0.4 * Math.cos(i * 0.05));
const timing = new Timing(PPQ, TEMPO, RATE);

function span(effect, start, end, extra = {}) {
  return { fx_id: extra.fx_id ?? effect, effect, group: EFFECTS.get(effect).group, scope: "group", start_tick: start, end_tick: end, seed: 77, ...extra };
}

function stemFor(group, left = LEFT, right = RIGHT) {
  return { stem_id: "s1", name: "Loop", group, left, right };
}

function process(spans, group = spans[0]?.group ?? "melodic", left = LEFT, right = RIGHT) {
  return new StemFxChain(stemFor(group, left, right), spec.effects, timing).setSpans(spans).render();
}

function zeroCrossings(values, from, to) {
  let count = 0;
  for (let i = from + 1; i < to; i += 1) if ((values[i - 1] < 0) !== (values[i] < 0)) count += 1;
  return count;
}

function maxAbs(values, from = 0, to = values.length) {
  let peak = 0;
  for (let i = from; i < to; i += 1) peak = Math.max(peak, Math.abs(values[i]));
  return peak;
}

const PYTHON_REFERENCE = `
import json, sys
from music_lab.edit_log import FxSpan
from music_lab.wav_render import StemAudio, Timing, apply_stem_fx, _DrumKit, _adsr, soft_limit
req = json.load(sys.stdin)
timing = Timing(req["ppq"], req["tempo_us"], req["rate"])
stems = {}
for case in req["cases"]:
    stem = StemAudio(**case["stem"], left=req["left"], right=req["right"])
    stems[case["name"]] = apply_stem_fx(stem, [FxSpan(**s) for s in case["spans"]], timing)
kit = _DrumKit(req["rate"])
json.dump({
    "stems": stems,
    "shots": {str(p): kit.shot(p) for p in req["pitches"]},
    "adsr": [_adsr(n, off, req["rate"]) for n, off in req["adsr"]],
    "soft": [soft_limit(x) for x in req["soft"]],
}, sys.stdout)
`;

describe("stem DSP kernel", () => {
  test("matches wav_render.apply_stem_fx, drum shots, ADSR and limiter from Python", (t) => {
    const cases = spec.effects.map((effect) => ({
      name: effect.id,
      stem: { stem_id: "s1", name: "Loop", group: effect.group },
      spans: [span(effect.id, 30, 250)],
    }));
    cases.push({
      name: "stack_with_mute",
      stem: { stem_id: "s1", name: "Loop", group: "melodic" },
      spans: [
        span("mel_repeat_3", 20, 280, { fx_id: "a" }),
        span("mel_ramp_down", 48, 200, { fx_id: "b", scope: "track", track: "Loop" }),
        span("mel_pan_sweep", 0, 300, { fx_id: "c" }),
        span("mel_mute", 100, 130, { fx_id: "d" }),
        span("mel_short", 150, 290, { fx_id: "e" }),
      ],
    });
    cases.push({
      name: "percussion_stack",
      stem: { stem_id: "s1", name: "Loop", group: "percussion" },
      spans: [
        span("perc_random_kit", 0, 300, { fx_id: "a", seed: 4294967295 }),
        span("perc_octave_up", 60, 180, { fx_id: "b" }),
        span("perc_pan_alternate", 24, 240, { fx_id: "c" }),
        span("perc_chop", 200, 290, { fx_id: "d" }),
      ],
    });
    const pitches = [35, 36, 37, 38, 39, 41, 42, 46, 49, 51, 60];
    const adsr = [[0, 100], [20, 100], [500, 1000], [1200, 1000], [1300, 1000], [1900, 1000]];
    const soft = [0, 0.5, 0.92, 0.95, -1.2, 3, -40];
    const request = { ppq: PPQ, tempo_us: TEMPO, rate: RATE, left: LEFT, right: RIGHT, cases, pitches, adsr, soft };
    const run = spawnSync("python3", ["-c", PYTHON_REFERENCE], {
      input: JSON.stringify(request),
      env: { ...process.env, PYTHONPATH: fileURLToPath(new URL("src", ROOT)) },
      maxBuffer: 1 << 28,
    });
    if (run.error) {
      t.skip("python3 is not available");
      return;
    }
    assert.equal(run.status, 0, run.stderr.toString());
    const ref = JSON.parse(run.stdout.toString());
    for (const c of cases) {
      const out = new StemFxChain({ ...c.stem, left: LEFT, right: RIGHT }, spec.effects, timing).setSpans(c.spans).render();
      for (const [channel, values] of [[0, out.left], [1, out.right]]) {
        const expected = ref.stems[c.name][channel];
        assert.equal(values.length, expected.length);
        let worst = 0;
        for (let i = 0; i < expected.length; i += 1) worst = Math.max(worst, Math.abs(values[i] - expected[i]));
        assert.ok(worst < 1e-12, `${c.name} channel ${channel} differs by ${worst}`);
      }
    }
    for (const pitch of pitches) {
      const shot = renderDrumShot(pitch, RATE);
      const expected = ref.shots[String(pitch)];
      assert.equal(shot.length, expected.length, `shot ${pitch}`);
      for (let i = 0; i < shot.length; i += 1) assert.ok(Math.abs(shot[i] - expected[i]) < 1e-12, `shot ${pitch} at ${i}`);
    }
    adsr.forEach(([n, off], i) => assert.ok(Math.abs(adsrLevel(n, off, RATE) - ref.adsr[i]) < 1e-12));
    soft.forEach((x, i) => assert.ok(Math.abs(softLimit(x) - ref.soft[i]) < 1e-12));
  });

  test("Timing matches integer tick to sample math", () => {
    assert.equal(timing.step, 24);
    assert.equal(timing.sample(24), 1000);
    assert.equal(timing.sample(1), 41); // 41.67 floors.
    const big = new Timing(960, 600000, 48000);
    assert.equal(big.sample(10_000_000), Number((10_000_000n * 48000n * 600000n) / (1_000_000n * 960n)));
  });

  test("Mute wins over every stacked stem effect", () => {
    const out = process([
      span("perc_repeat_2", 0, 288, { fx_id: "a" }),
      span("perc_octave_up", 0, 288, { fx_id: "b" }),
      span("perc_pan_alternate", 0, 288, { fx_id: "c" }),
      span("perc_soft_attack", 0, 288, { fx_id: "d" }),
      span("perc_mute", 48, 96, { fx_id: "z" }),
    ]);
    const a = timing.sample(48);
    const b = timing.sample(96);
    const ramp = Math.trunc((5 * RATE) / 1000);
    assert.equal(maxAbs(out.left, a + ramp, b), 0);
    assert.equal(maxAbs(out.right, a + ramp, b), 0);
    assert.ok(maxAbs(out.left, b + ramp, b + 2000) > 0.1, "audio returns after the mute");
  });

  test("Repeat 2 and Repeat 3 loop the captured sixteenths", () => {
    for (const [effect, sixteenths] of [["mel_repeat_2", 2], ["mel_repeat_3", 3]]) {
      const out = process([span(effect, 24, 240)]);
      const a = timing.sample(24);
      const loop = timing.sample(24 + sixteenths * 24) - a;
      const fade = Math.trunc((1.5 * RATE) / 1000);
      for (let j = fade + 20; j < loop - fade && a + j + loop < LENGTH - 20; j += 97) {
        assert.ok(Math.abs(out.left[a + j] - out.left[a + j + loop]) < 1e-12, `${effect} lap 2 at ${j}`);
        assert.ok(Math.abs(out.left[a + j + loop] - LEFT[a + j]) < 1e-12, `${effect} plays the capture at ${j}`);
      }
    }
  });

  test("Chop slices each sixteenth and Stutter gates it", () => {
    const chop = process([span("perc_chop", 24, 120)]);
    const a = timing.sample(24);
    const step = 1000;
    // Inside each cell the slice decays to silence by the cell end.
    for (let cell = 1; cell < 3; cell += 1) {
      assert.ok(Math.abs(chop.left[a + cell * step - 3]) < 0.01);
      assert.ok(Math.abs(chop.left[a + cell * step + 10] - LEFT[a + 10] * (cell % 2 ? 1 : 0.7) * (1 - 10 / step) ** 2) < 0.02);
    }
    const stutter = process([span("mel_stutter", 24, 120)]);
    for (let cell = 0; cell < 3; cell += 1) {
      assert.equal(maxAbs(stutter.left, a + cell * step + step / 2 + 1, a + (cell + 1) * step - 20), 0);
      assert.ok(maxAbs(stutter.left, a + cell * step + 20, a + cell * step + step / 2 - 20) > 0.05);
    }
  });

  test("Pan alternate steps sides and Pan sweep moves smoothly", () => {
    const flat = Array(LENGTH).fill(0.5);
    const alt = process([span("perc_pan_alternate", 24, 120)], "percussion", flat, flat);
    const a = timing.sample(24);
    // Cell k = 1 (odd) pans right (108), cell 2 (even) pans left (20).
    assert.ok(alt.left[a + 500] < 0.25 && Math.abs(alt.right[a + 500] - 0.5) < 1e-12);
    assert.ok(Math.abs(alt.left[a + 1500] - 0.5) < 1e-12 && alt.right[a + 1500] < 0.25);
    const sweep = process([span("mel_pan_sweep", 0, 144)], "melodic", flat, flat);
    let jumps = 0;
    for (let i = 100; i < 5900; i += 1) jumps = Math.max(jumps, Math.abs(sweep.left[i] - sweep.left[i - 1]));
    assert.ok(jumps < 0.01, `sweep is smooth (${jumps})`);
    assert.ok(maxAbs(sweep.left) - Math.min(...sweep.left.slice(100, 5900)) > 0.3, "sweep moves");
  });

  test("Octave up doubles and Octave down halves the pitch", () => {
    const sine = Array.from({ length: LENGTH }, (_, i) => Math.sin((2 * Math.PI * 200 * i) / RATE));
    const base = zeroCrossings(sine, 1500, 4500);
    const up = process([span("perc_octave_up", 0, 144)], "percussion", sine, sine);
    const down = process([span("mel_octave_down", 0, 144)], "melodic", sine, sine);
    const ratioUp = zeroCrossings(up.left, 1500, 4500) / base;
    const ratioDown = zeroCrossings(down.left, 1500, 4500) / base;
    assert.ok(ratioUp > 1.8 && ratioUp < 2.2, `octave up ratio ${ratioUp}`);
    assert.ok(ratioDown > 0.4 && ratioDown < 0.6, `octave down ratio ${ratioDown}`);
  });

  test("Ramp up and Ramp down glide two semitones over the span", () => {
    const sine = Array.from({ length: LENGTH }, (_, i) => Math.sin((2 * Math.PI * 400 * i) / RATE));
    const up = process([span("mel_ramp_up", 0, 144)], "melodic", sine, sine);
    const down = process([span("mel_ramp_down", 0, 144, { fx_id: "d" })], "melodic", sine, sine);
    const early = zeroCrossings(up.left, 200, 1200);
    const late = zeroCrossings(up.left, 4800, 5800);
    assert.ok(late > early * 1.06, `ramp up rises (${early} to ${late})`);
    assert.ok(late < early * 1.2, "ramp up stays near two semitones");
    assert.ok(zeroCrossings(down.left, 4800, 5800) < zeroCrossings(down.left, 200, 1200) * 0.95, "ramp down falls");
  });

  test("Short gates each sixteenth to 25 ms and Soft attack swells", () => {
    const flat = Array(LENGTH).fill(0.5);
    const short = process([span("mel_short", 24, 120)], "melodic", flat, flat);
    const a = timing.sample(24);
    const open = Math.trunc((25 * RATE) / 1000) + Math.trunc((3 * RATE) / 1000);
    for (let cell = 0; cell < 3; cell += 1) {
      assert.ok(Math.abs(short.left[a + cell * 1000 + 50] - 0.5) < 1e-12);
      assert.equal(maxAbs(short.left, a + cell * 1000 + open, a + (cell + 1) * 1000 - 20), 0);
    }
    const swell = process([span("perc_soft_attack", 0, 144)], "percussion", flat, flat);
    assert.ok(swell.left[100] < 0.25 && swell.left[100] > 0.19);
    assert.ok(swell.left[5800] > 0.48);
    for (let i = 101; i < 5900; i += 1) assert.ok(swell.left[i] >= swell.left[i - 1] - 1e-12);
  });

  test("Random kit shuffles slices deterministically by seed", () => {
    const one = process([span("perc_random_kit", 0, 144, { seed: 5 })]);
    const again = process([span("perc_random_kit", 0, 144, { seed: 5 })]);
    const other = process([span("perc_random_kit", 0, 144, { seed: 6 })]);
    assert.deepEqual(Array.from(one.left), Array.from(again.left));
    assert.notDeepEqual(Array.from(one.left), Array.from(other.left));
  });

  test("MIDI-only and overlay effects leave stem audio unchanged", () => {
    for (const effect of ["perc_follow", "mel_follow", "mel_random_leap", "perc_kick_snare_fill", "perc_hat_groove"]) {
      const out = process([span(effect, 0, 200)]);
      assert.deepEqual(Array.from(out.left), LEFT, effect);
      assert.deepEqual(Array.from(out.right), RIGHT, effect);
    }
  });

  test("spans only touch stems of their group and track", () => {
    const other = process([span("perc_mute", 0, 200)], "melodic");
    assert.deepEqual(Array.from(other.left), LEFT);
    const wrongTrack = process([span("mel_mute", 0, 200, { scope: "track", track: "Bass" })]);
    assert.deepEqual(Array.from(wrongTrack.left), LEFT);
    const byId = process([span("mel_mute", 0, 200, { scope: "track", track: "s1" })]);
    assert.equal(maxAbs(byId.left, 1000, LENGTH), 0);
  });

  test("soft limiter, curve and peak meters", () => {
    assert.equal(softLimit(0.5), 0.5);
    assert.equal(softLimit(-LIMIT_KNEE), -LIMIT_KNEE);
    for (const x of [1, 2, 10, 1000]) {
      assert.ok(softLimit(x) <= 1 && softLimit(x) > LIMIT_KNEE);
      assert.equal(softLimit(-x), -softLimit(x));
    }
    assert.ok(softLimit(2) > softLimit(1.5));
    const curve = softLimitCurve(1025, 4);
    assert.equal(curve.length, 1025);
    assert.ok(Math.abs(curve[512]) < 1e-9);
    assert.ok(Math.abs(curve[1024] - softLimit(4)) < 1e-6);
    assert.equal(meterState(0.1), "nominal");
    assert.equal(meterState(0.6), "hot");
    assert.equal(meterState(1.2), "clip");
    assert.equal(toDbfs(0), -Infinity);
    assert.ok(Math.abs(toDbfs(0.5) + 6.0206) < 1e-3);
    const meter = new PeakMeter();
    meter.accumulate(new Float32Array([0.1, -0.7]), new Float32Array([0.2, 0.3]));
    meter.accumulate(new Float32Array([0.05]), new Float32Array([1.5]), 1);
    const snap = meter.snapshot();
    assert.ok(Math.abs(snap.peak_left - 0.7) < 1e-6);
    assert.equal(snap.peak_right, 1.5);
    assert.equal(snap.state, "clip");
    meter.reset();
    assert.equal(meter.snapshot().state, "nominal");
  });

  test("block positions wrap the loop without drift", () => {
    const t = new Timing(480, 500000, 48000); // 50 samples per tick; the loop is 96000 samples.
    const transport = { start_frame: 1000, start_tick: 960, loop_start_tick: 0, loop_end_tick: 1920 };
    const positions = new Float64Array(128);
    const laps = new Float64Array(128);
    blockPositions(t, transport, 0, 128, positions, laps);
    assert.equal(positions[0], -1);
    // 48000 frames after the start (tick 960) the loop wraps to tick 0.
    blockPositions(t, transport, 1000 + 48000, 128, positions, laps);
    assert.equal(positions[0], 0);
    assert.equal(laps[0], 1);
    // After 1000 laps the position is still exact.
    blockPositions(t, transport, 1000 + 48000 + 96000 * 1000 + 50, 1, positions, laps);
    assert.equal(positions[0], 50);
    assert.equal(laps[0], 1001);
    assert.equal(frameTick(t, transport, 1000 + 48000 + 2400), 48);
  });
});

const PYTHON_WAV = `
import base64, json, math, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from synthetic_wav import wav_bytes
from music_lab.wav_render import read_wav_stereo_f32
out = []
with tempfile.TemporaryDirectory() as temp:
    for number, case in enumerate(json.load(sys.stdin)):
        frames = [0.8 * math.sin(i * 0.3 + c) for i in range(case["frames"]) for c in range(case["channels"])]
        data = wav_bytes(frames, rate=case["rate"], channels=case["channels"], bits=case["bits"], code=case["code"], extensible=case["extensible"])
        path = Path(temp) / f"{number}.wav"
        path.write_bytes(data)
        left, right = read_wav_stereo_f32(path, case["target"])
        out.append({"wav": base64.b64encode(data).decode(), "left": list(left), "right": list(right)})
json.dump(out, sys.stdout)
`;

describe("WAV decoding", () => {
  test("decodeWavStereo matches wav_render.read_wav_stereo_f32 for every supported encoding", (t) => {
    const cases = [];
    for (const [bits, code] of [[8, 1], [16, 1], [24, 1], [32, 1], [32, 3], [64, 3]]) {
      for (const channels of [1, 2]) cases.push({ bits, code, channels, rate: 8000, target: 8000, frames: 301, extensible: false });
    }
    cases.push({ bits: 24, code: 1, channels: 2, rate: 8000, target: 8000, frames: 64, extensible: true });
    cases.push({ bits: 16, code: 1, channels: 2, rate: 8000, target: 11025, frames: 400, extensible: false });
    cases.push({ bits: 16, code: 1, channels: 1, rate: 48000, target: 44100, frames: 999, extensible: false });
    const run = spawnSync("python3", ["-c", PYTHON_WAV, fileURLToPath(new URL("tests", ROOT))], {
      input: JSON.stringify(cases),
      env: { ...process.env, PYTHONPATH: fileURLToPath(new URL("src", ROOT)) },
      maxBuffer: 1 << 26,
    });
    if (run.error) {
      t.skip("python3 is not available");
      return;
    }
    assert.equal(run.status, 0, run.stderr.toString());
    JSON.parse(run.stdout.toString()).forEach((expected, i) => {
      const bytes = Buffer.from(expected.wav, "base64");
      const decoded = decodeWavStereo(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), cases[i].target);
      const label = JSON.stringify(cases[i]);
      assert.equal(decoded.left.length, expected.left.length, label);
      assert.notEqual(decoded.left.buffer, decoded.right.buffer, "channels never share a buffer");
      for (let f = 0; f < expected.left.length; f += 1) {
        assert.ok(Math.abs(decoded.left[f] - expected.left[f]) < 1e-6, `${label} left ${f}`);
        assert.ok(Math.abs(decoded.right[f] - expected.right[f]) < 1e-6, `${label} right ${f}`);
      }
    });
  });

  test("decodeWavStereo rejects files the offline renderer rejects", () => {
    const bytes = (text) => new TextEncoder().encode(text).buffer;
    assert.throws(() => decodeWavStereo(bytes("not a wav file at all")), /not a RIFF/);
    assert.throws(() => decodeWavStereo(bytes("RIFF\u0004\u0000\u0000\u0000WAVE")), /no data chunk/);
  });
});

describe("AudioWorkletProcessor", () => {
  test("renders stems through FX chains into percussion and melodic buses", async () => {
    const posted = [];
    let Processor = null;
    globalThis.sampleRate = RATE;
    globalThis.currentFrame = 0;
    globalThis.AudioWorkletProcessor = class {
      constructor() {
        this.port = { postMessage: (message) => posted.push(message), onmessage: null };
      }
    };
    globalThis.registerProcessor = (name, cls) => {
      assert.equal(name, "music-lab-punch-fx-processor");
      Processor = cls;
    };
    await import("../../src/music_lab/web/js/dsp_worklet.js");
    assert.ok(Processor, "processor registered");
    const node = new Processor();
    assert.equal(posted[0].type, "ready");
    const send = (message) => node.port.onmessage({ data: message });
    const left = Float32Array.from(LEFT);
    const right = Float32Array.from(RIGHT);
    const drums = Float32Array.from(LEFT, (v) => v * 0.5);
    send({ type: "config", effects: spec.effects, ppq: PPQ, tempo_us: TEMPO });
    send({
      type: "stems",
      stems: [
        { stem_id: "m", name: "Pad", group: "melodic", left, right },
        { stem_id: "p", name: "Kit", group: "percussion", left: drums, right: drums },
      ],
    });
    const mute = span("mel_mute", 48, 96);
    send({ type: "spans", lap: null, spans: [] });
    send({ type: "spans", lap: 0, spans: [mute] });
    send({ type: "transport", playing: true, start_frame: 0, start_tick: 0, loop_start_tick: 0, loop_end_tick: 144 });
    const reference = new StemFxChain(stemFor("melodic", left, right), spec.effects, timing).setSpans([mute]);
    const block = () => [
      [new Float32Array(128), new Float32Array(128)],
      [new Float32Array(128), new Float32Array(128)],
    ];
    let melodic = [];
    let percussion = [];
    for (let b = 0; b < 70; b += 1) {
      const outputs = block();
      globalThis.currentFrame = b * 128;
      assert.equal(node.process([], outputs), true);
      melodic = melodic.concat(Array.from(outputs[1][0]));
      percussion = percussion.concat(Array.from(outputs[0][0]));
    }
    for (let i = 0; i < 6000; i += 1) {
      assert.ok(Math.abs(melodic[i] - Math.fround(reference.read(0, i))) < 1e-6, `melodic sample ${i}`);
      assert.ok(Math.abs(percussion[i] - drums[i]) < 1e-6, `percussion sample ${i}`);
    }
    // The loop is 144 ticks = 6000 samples, so lap 1 starts again at sample 0
    // and, with no lap-1 spans posted, uses the base spans: no mute.
    assert.ok(Math.abs(melodic[6000 + 2500] - left[2500]) < 1e-6);
    const meters = posted.filter((m) => m.type === "meter");
    assert.ok(meters.length >= 1);
    assert.ok(meters[0].buses.melodic.peak > 0.3);
    assert.ok(["nominal", "hot", "clip"].includes(meters[0].buses.percussion.state));
    send({ type: "transport", playing: false, start_frame: 0, start_tick: 0, loop_start_tick: 0, loop_end_tick: 144 });
    const silent = block();
    node.process([], silent);
    assert.equal(maxAbs(silent[1][0]), 0);
    send({ type: "nonsense" });
    assert.equal(posted.at(-1).type, "error");
  });
});

describe("synth voices", () => {
  test("drum kinds, envelopes, pan and bend helpers", () => {
    assert.equal(drumKind(36), "kick");
    assert.equal(drumKind(38), "snare");
    assert.equal(drumKind(42), "hat_closed");
    assert.equal(drumKind(46), "hat_open");
    assert.equal(drumKind(39), "clap");
    assert.equal(drumKind(45), "tom");
    assert.equal(drumKind(37), "rim");
    assert.equal(drumKind(49), "cymbal");
    assert.equal(drumKind(90), "blip");
    const points = adsrPoints(0.5, 1);
    assert.deepEqual(points[0], [0, 0]);
    assert.deepEqual(points[1], [ADSR.attack, 1]);
    assert.ok(Math.abs(points.at(-2)[1] - ADSR.sustain) < 1e-12);
    assert.ok(Math.abs(points.at(-1)[0] - (0.5 + ADSR.release)) < 1e-12);
    for (const [time, level] of points.slice(0, -1)) {
      assert.ok(Math.abs(adsrLevel(Math.round(time * 1e6), Math.round(0.5 * 1e6), 1e6) - level) < 1e-6);
    }
    const [l, r] = panGains(64);
    assert.ok(Math.abs(l - 1) < 0.02 && Math.abs(r - 1) < 0.02);
    assert.ok(panGains(0)[1] < 1e-12);
    assert.equal(panPosition(0), -1);
    assert.ok(Math.abs(panPosition(127) - 1) < 1e-12);
    assert.equal(bendCents(8192), 200);
    assert.equal(bendCents(-8192), -200);
  });

  test("Mute and Short choke drum tails like the offline renderer", () => {
    const t = new Timing(480, 500000, 48000);
    const note = { note_id: "k", pitch: 36, start_tick: 0, duration_tick: 60, velocity: 100, channel: 9, track: "Drums" };
    const shot = 16800;
    const mute = { fx_id: "m", effect: "perc_mute", group: "percussion", scope: "group", start_tick: 60, end_tick: 480, seed: 1 };
    assert.equal(drumCutSamples(note, "percussion", [mute], t, EFFECTS, shot), t.sample(60));
    const short = { ...mute, fx_id: "s", effect: "perc_short", start_tick: 0 };
    assert.equal(drumCutSamples(note, "percussion", [short], t, EFFECTS, shot), 1200);
    const otherTrack = { ...mute, scope: "track", track: "Perc" };
    assert.equal(drumCutSamples(note, "percussion", [otherTrack], t, EFFECTS, shot), shot);
  });

  test("SynthVoices builds buses, limiter, drum and melodic voices", () => {
    const ctx = new FakeAudioContext({ sampleRate: 48000 });
    const synth = new SynthVoices(ctx);
    assert.equal(ctx.of("analyser").length, 3);
    assert.equal(ctx.of("shaper")[0].curve.length, 4096);
    assert.ok(synth.busInput("percussion") !== synth.busInput("melodic"));
    const kick = synth.scheduleNote(
      { note_id: "k", pitch: 36, start_tick: 0, duration_tick: 60, velocity: 127, channel: 9, track: "Drums" },
      1.0, 0.0625, "percussion", { cutSeconds: 0.025 },
    );
    assert.equal(kick.source.startedAt, 1.0);
    assert.ok(Math.abs(kick.source.stoppedAt - 1.025) < 1e-9);
    assert.deepEqual(kick.env.gain.events.at(-1), ["ramp", 0, 1.025]);
    const choked = synth.scheduleNote(
      { note_id: "k2", pitch: 36, start_tick: 0, duration_tick: 60, velocity: 127, channel: 9, track: "Drums" },
      1.0, 0.0625, "percussion", { cutSeconds: 0 },
    );
    assert.equal(choked, null);
    synth.scheduleControl({ tick: 0, track: "Keys", channel: 0, kind: "pitch_bend", value: 8191 }, 0.9, "melodic");
    const keys = synth.scheduleNote(
      { note_id: "c", pitch: 69, start_tick: 0, duration_tick: 480, velocity: 100, channel: 0, track: "Keys" },
      1.0, 0.5, "melodic",
    );
    assert.equal(keys.osc.frequency.events[0][1], 440);
    assert.ok(Math.abs(keys.osc.detune.events[0][1] - bendCents(8191)) < 1e-9);
    assert.ok(Math.abs(keys.osc.stoppedAt - (1.5 + ADSR.release + 0.01)) < 1e-9);
    synth.scheduleControl({ tick: 0, track: "Keys", channel: 0, kind: "pitch_bend", value: 0 }, 1.2, "melodic");
    assert.deepEqual(keys.osc.detune.events.at(-1), ["set", 0, 1.2]);
    synth.scheduleControl({ tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 10, value: 0 }, 1.3, "melodic");
    synth.scheduleControl({ tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 11, value: 32 }, 1.3, "melodic");
    const strip = synth.strip("Keys", "melodic");
    assert.deepEqual(strip.panner.pan.events.at(-1), ["set", -1, 1.3]);
    assert.ok(Math.abs(strip.level.gain.events.at(-1)[1] - (127 * 32) / 16129) < 1e-12);
    const later = synth.scheduleNote(
      { note_id: "d", pitch: 62, start_tick: 960, duration_tick: 480, velocity: 100, channel: 0, track: "Keys" },
      3.0, 0.5, "melodic",
    );
    synth.cancelAfter(2.0);
    assert.ok(!synth.voices.has(later));
    assert.ok(synth.voices.has(keys));
    ctx.currentTime = 1.1;
    synth.chokeWhere({ group: "melodic", track: "Keys" }, 1.1);
    assert.ok(keys.osc.stoppedAt <= 1.106);
    ctx.currentTime = 1.01;
    synth.allNotesOff();
    assert.ok(kick.source.stoppedAt <= 1.025);
    ctx.analyserLevel = 0.7;
    const meters = synth.meters();
    assert.equal(meters.melodic.state, "hot");
    assert.equal(meters.master.state, "hot");
  });
});

// A small synthetic session: one bar of drums and keys at 120 BPM, ppq 480.
function session(extra = {}) {
  const notes = [];
  for (let beat = 0; beat < 4; beat += 1) {
    notes.push({ note_id: `kick${beat}`, pitch: 36, start_tick: beat * 480, duration_tick: 60, velocity: 100, channel: 9, track: "Drums" });
    notes.push({ note_id: `hat${beat}`, pitch: 42, start_tick: beat * 480 + 240, duration_tick: 30, velocity: 80, channel: 9, track: "Drums" });
  }
  notes.push({ note_id: "keys0", pitch: 60, start_tick: 0, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  notes.push({ note_id: "keys1", pitch: 64, start_tick: 960, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  return {
    ppq: 480,
    tempo_us: 500000,
    time_signature: [4, 4],
    total_ticks: 1920,
    notes,
    fx_spans: [],
    track_groups: { Drums: "percussion", Keys: "melodic" },
    stem_groups: {},
    stems: [],
    state_digest: "digest-0",
    ...extra,
  };
}

class StubSynth {
  constructor() {
    this.notes = [];
    this.controls = [];
    this.chokes = [];
    this.offs = 0;
  }

  scheduleNote(note, time, duration, group, options) {
    this.notes.push({ note, time, duration, group, ...options });
  }

  scheduleControl(control, time, group) {
    this.controls.push({ control, time, group });
  }

  shot() {
    return { length: 16800 };
  }

  chokeWhere(where, time) {
    this.chokes.push({ ...where, time });
  }

  cancelAfter(time) {
    this.notes = this.notes.filter((n) => n.time <= time);
  }

  allNotesOff() {
    this.offs += 1;
  }

  busInput(group) {
    return { group };
  }

  meters() {
    return null;
  }
}

function secureEnv() {
  return { isSecureContext: true, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode, navigator: {} };
}

function makeEngine({ fetchLog = [], responses = {}, sessionExtra = {} } = {}) {
  const ctx = new FakeAudioContext({ sampleRate: 48000 });
  const timers = new ManualTimers();
  const synth = new StubSynth();
  let worklet = null;
  let ids = 0;
  const fetch = async (url, init = {}) => {
    fetchLog.push({ url, init });
    const handler = responses[url];
    if (!handler) return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    return handler(init);
  };
  const engine = new MusicLabAudioEngine({
    env: secureEnv(),
    fetch,
    createContext: () => ctx,
    createWorkletNode: (c) => (worklet = new FakeWorkletNode(c)),
    createSynth: () => synth,
    timers,
    performanceNow: () => 5000 + ctx.currentTime * 1000,
    seedFactory: () => 1234,
    idFactory: () => `rec-${(ids += 1)}`,
    workletUrl: "/js/dsp_worklet.js",
  });
  engine.setSession(spec, session(sessionExtra));
  return { engine, ctx, timers, synth, fetchLog, worklet: () => worklet };
}

describe("audio engine", () => {
  test("capabilities explain insecure origins and missing features", () => {
    const insecure = detectCapabilities({
      isSecureContext: false,
      AudioContext: FakeAudioContext,
      location: { origin: "http://192.0.2.10:8765" },
      navigator: { requestMIDIAccess: () => {} },
    });
    assert.equal(insecure.canPlay, true);
    assert.equal(insecure.audioWorklet, false);
    assert.equal(insecure.webMidi, false);
    assert.match(insecure.banner, /insecure origin \(http:\/\/192\.0\.2\.10:8765\)/);
    assert.match(insecure.banner, /localhost/);
    const none = detectCapabilities({ isSecureContext: true, navigator: {} });
    assert.equal(none.canPlay, false);
    assert.match(none.banner, /no Web Audio/);
    const full = detectCapabilities({ ...secureEnv(), navigator: { requestMIDIAccess: () => {} } });
    assert.deepEqual([full.canPlay, full.canPlayStems, full.webMidi, full.banner], [true, true, true, null]);
  });

  test("an insecure origin still plays the synth without crashing", async () => {
    const errors = [];
    const engine = new MusicLabAudioEngine({
      env: { isSecureContext: false, AudioContext: FakeAudioContext, location: { origin: "http://192.0.2.10:8765" } },
      timers: new ManualTimers(),
      performanceNow: () => 0,
    });
    engine.on("error", (e) => errors.push(e));
    engine.setSession(spec, session());
    const state = await engine.startAudio();
    assert.equal(state.stems, false);
    assert.equal(state.audio, "running");
    assert.ok(engine.synth instanceof SynthVoices);
    assert.match(state.capabilities.banner, /insecure origin/);
    engine.play();
    assert.ok(engine.ctx.of("buffer-source").length > 0, "the kick at tick 0 is scheduled");
    engine.stop();
    assert.deepEqual(errors, []);
    const silent = new MusicLabAudioEngine({ env: { isSecureContext: true }, timers: new ManualTimers(), performanceNow: () => 0 });
    silent.on("error", (e) => errors.push(e));
    await silent.startAudio();
    assert.equal(silent.ctx, null);
    assert.match(errors[0].message, /no Web Audio/);
  });

  test("tick and time math across loop wraps", () => {
    assert.equal(secondsPerTick(500000, 480), 0.5 / 480);
    assert.equal(loopLap(1919, 0, 1920), 0);
    assert.equal(loopLap(1920, 0, 1920), 1);
    assert.equal(loopPosition(1920 * 3 + 5, 0, 1920), 5);
    assert.equal(loopPosition(1000, 960, 1920), 1000);
    assert.equal(loopPosition(1920, 960, 1920), 960);
    assert.deepEqual(scheduleSegments(1900, 1950, 0, 1920), [
      { lap: 0, fromTick: 1900, toTick: 1920, shift: 0 },
      { lap: 1, fromTick: 0, toTick: 30, shift: 1920 },
    ]);
    assert.deepEqual(scheduleSegments(10, 10, 0, 1920), []);
    assert.equal(scheduleSegments(0, 1920 * 3, 0, 1920).length, 3);
    const clock = new TransportClock(480, 500000);
    clock.start(2.0, 960);
    assert.equal(clock.unwrappedAt(2.5), 1440);
    assert.equal(clock.timeAt(1920 + 960), 4.0);
    assert.throws(() => scheduleSegments(0, 1, 5, 5));
  });

  test("the lookahead scheduler plays notes at exact times across the loop wrap", async () => {
    const { engine, ctx, timers, synth } = makeEngine();
    await engine.startAudio();
    engine.play();
    const start = 0.06;
    const spt = 0.5 / 480;
    ctx.currentTime = 1.0;
    timers.fire();
    ctx.currentTime = 2.0;
    timers.fire();
    const kicks = synth.notes.filter((n) => n.note.pitch === 36).map((n) => n.time);
    const expected = [0, 480, 960, 1440, 1920].map((tick) => start + tick * spt);
    assert.equal(kicks.length, expected.length);
    kicks.forEach((time, i) => assert.ok(Math.abs(time - expected[i]) < 1e-9, `kick ${i}`));
    assert.ok(synth.notes.every((n) => n.time < 2.0 + engine.lookahead + 1e-9), "nothing past the horizon");
    const keys = synth.notes.find((n) => n.note.note_id === "keys0");
    assert.equal(keys.group, "melodic");
    assert.ok(Math.abs(keys.duration - 900 * spt) < 1e-12);
    assert.equal(synth.notes.find((n) => n.note.pitch === 36).group, "percussion");
    assert.equal(synth.notes.find((n) => n.note.pitch === 36).cutSeconds, 16800 / 48000);
    const transport = engine.worklet.posted("transport").at(-1);
    assert.deepEqual(transport, {
      type: "transport", playing: true, start_frame: Math.round(start * 48000), start_tick: 0, loop_start_tick: 0, loop_end_tick: 1920,
    });
    engine.stop();
    assert.equal(synth.offs, 1);
    assert.equal(timers.active.size, 0);
    assert.equal(engine.worklet.posted("transport").at(-1).playing, false);
  });

  test("a live Mute hold drops drums at once and Mute wins over stacked holds", async () => {
    const { engine, ctx, timers, synth } = makeEngine();
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.5; // Tick 422.4.
    timers.fire();
    engine.pressPad("perc_repeat_2");
    engine.pressPad("perc_mute");
    assert.deepEqual(synth.chokes.map((c) => c.group), ["percussion"]);
    ctx.currentTime = 1.5; // Tick 1382.4.
    timers.fire();
    engine.releasePad("perc_mute");
    engine.releasePad("perc_repeat_2");
    ctx.currentTime = 2.0;
    timers.fire();
    const spt = 0.5 / 480;
    const drumTicks = synth.notes
      .filter((n) => n.group === "percussion")
      .map((n) => Math.round((n.time - 0.06) / spt));
    assert.ok(drumTicks.every((tick) => tick < 423 || tick >= 1382), `no drums under the mute: ${drumTicks}`);
    assert.ok(drumTicks.includes(1440) && drumTicks.includes(1680), "drums return after release");
    assert.ok(synth.notes.some((n) => n.note.note_id === "keys1"), "keys keep playing");
    const lapSpans = engine.worklet.posted("spans").filter((m) => m.lap === 0).map((m) => m.spans);
    assert.ok(lapSpans.some((spans) => spans.some((s) => s.effect === "perc_mute" && s.start_tick === 422 && s.end_tick === 1920)));
    assert.ok(lapSpans.some((spans) => spans.some((s) => s.effect === "perc_mute" && s.end_tick === 1382)));
  });

  test("latch mode toggles holds and scope targets one track", async () => {
    const { engine } = makeEngine();
    const pads = [];
    engine.on("pads", (event) => pads.push(event));
    engine.setLatchMode(true);
    engine.pressPad("mel_stutter");
    assert.equal(engine.releasePad("mel_stutter"), false);
    assert.equal(engine.activePads().length, 1);
    engine.pressPad("mel_stutter");
    assert.equal(engine.activePads().length, 0);
    engine.pressPad("mel_short");
    engine.setLatchMode(false);
    assert.equal(engine.activePads().length, 0, "turning latch off releases latched pads");
    assert.throws(() => engine.setScope("track"), /needs a track/);
    engine.setScope("track", "Keys");
    const hold = engine.pressPad("mel_short");
    assert.equal(hold.scope, "track");
    assert.equal(hold.track, "Keys");
    assert.equal(hold.seed, 1234);
    assert.throws(() => engine.pressPad("nope"), /unknown effect/);
    assert.ok(pads.length >= 5);
  });

  test("record arm captures holds as add_fx_span ops, split at the loop wrap, and persists them", async () => {
    const responses = {
      "/api/ops": async (init) => {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ notes: session().notes, fx_spans: body.ops.map((op) => op.fx_span), state_digest: "digest-1", op_count: 1 }),
        };
      },
    };
    const fetchLog = [];
    const { engine, ctx, timers } = makeEngine({ responses, fetchLog });
    await engine.startAudio();
    const recorded = [];
    engine.on("span-recorded", (event) => recorded.push(event));
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_short", { seed: 42 });
    ctx.currentTime = 1.0;
    timers.fire();
    engine.releasePad("mel_short");
    await engine.pending;
    assert.deepEqual(recorded[0].ops, [
      {
        op: "add_fx_span",
        fx_span: { fx_id: "rec-1", effect: "mel_short", group: "melodic", scope: "group", start_tick: 422, end_tick: 902, seed: 42 },
      },
    ]);
    const post = fetchLog.find((entry) => entry.url === "/api/ops");
    assert.equal(post.init.method, "POST");
    assert.deepEqual(JSON.parse(post.init.body).expected_digest, "digest-0");
    assert.equal(engine.state().stateDigest, "digest-1");
    assert.equal(engine.persistedSpans.length, 1);

    // A hold across the loop end becomes two spans.
    ctx.currentTime = 1.9; // Tick 1766.4.
    timers.fire();
    engine.setScope("track", "Drums");
    engine.pressPad("perc_chop", { seed: 9 });
    ctx.currentTime = 2.3; // Unwrapped tick 2150.4.
    timers.fire();
    engine.releasePad("perc_chop");
    await engine.pending;
    const wrapped = recorded[1].spans.map((s) => [s.start_tick, s.end_tick, s.track]);
    assert.deepEqual(wrapped, [[1766, 1920, "Drums"], [0, 230, "Drums"]]);

    // Stopping while a pad is held records it up to the stop.
    ctx.currentTime = 2.5; // Tick 2342.4, loop position 422.
    timers.fire();
    engine.setScope("group");
    engine.pressPad("mel_mute", { seed: 1 });
    ctx.currentTime = 3.0; // Tick 2822.4, loop position 902.
    engine.stop();
    await engine.pending;
    assert.deepEqual(recorded[2].spans.map((s) => [s.effect, s.start_tick, s.end_tick]), [["mel_mute", 422, 902]]);
    assert.equal(engine.activePads().length, 1, "the pad is still held after stop");
  });

  test("a failed save reverts the optimistic span and reports an error", async () => {
    const { engine, ctx, timers } = makeEngine();
    await engine.startAudio();
    const errors = [];
    engine.on("error", (event) => errors.push(event));
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("perc_short");
    ctx.currentTime = 0.8;
    engine.releasePad("perc_short");
    assert.equal(engine.persistedSpans.length, 1);
    await engine.pending;
    assert.equal(engine.persistedSpans.length, 0);
    assert.match(errors[0].message, /not saved/);
  });

  test("stems load into the worklet and MIDI Out gets timestamped events", async () => {
    const frames = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    const responses = {
      "/api/stems/s1": async () => ({ ok: true, status: 200, arrayBuffer: async () => frames.buffer.slice(0) }),
    };
    const { engine, ctx, timers } = makeEngine({
      responses,
      sessionExtra: { stems: [{ stem_id: "s1", name: "Loop", group: "melodic", url: "/api/stems/s1" }], stem_groups: { s1: "melodic" } },
    });
    await engine.startAudio();
    const worklet = engine.worklet;
    assert.deepEqual(ctx.modules, ["/js/dsp_worklet.js"]);
    assert.deepEqual(worklet.connections.map((c) => c.output), [0, 1]);
    assert.equal(worklet.posted("config")[0].ppq, 480);
    const stems = worklet.messages.find((m) => m.message.type === "stems");
    assert.deepEqual(Array.from(stems.message.stems[0].left), [Math.fround(0.1), Math.fround(0.3)]);
    assert.equal(stems.transfer.length, 2);
    engine.setStemGroups({ s1: "percussion" });
    assert.deepEqual(worklet.posted("groups")[0].stem_groups, { s1: "percussion" });

    const access = new FakeMidiAccess();
    const out = access.addOutput("out-1", "Synth");
    await engine.connectMidi({ requestMIDIAccess: async () => access });
    engine.midi.selectOutput("out-1");
    engine.setInternalAudio(false);
    engine.setMidiOut(true);
    engine.play();
    const first = out.sent.find((m) => m.bytes[0] === 0x99 && m.bytes[1] === 36);
    assert.deepEqual(first.bytes, [0x99, 36, 100]);
    assert.ok(Math.abs(first.timestamp - (5000 + 60)) < 1e-6);
    const off = out.sent.find((m) => m.bytes[0] === 0x89 && m.bytes[1] === 36);
    assert.ok(Math.abs(off.timestamp - (5000 + 60 + 62.5)) < 1e-6);
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_pan_sweep");
    ctx.currentTime = 0.9;
    timers.fire();
    assert.ok(out.sent.some((m) => m.bytes[0] === 0xb0 && m.bytes[1] === 10), "pan sweep sends CC10");
    engine.pressPad("mel_ramp_up");
    ctx.currentTime = 1.2;
    timers.fire();
    assert.ok(out.sent.some((m) => m.bytes[0] === 0xe0), "ramp sends pitch bend");
    engine.stop();
    assert.ok(out.sent.some((m) => m.bytes[0] === 0xb9 && m.bytes[1] === 123), "stop sends All Notes Off");

    // MIDI In presses pads through the bridge.
    const input = access.addInput("in-1", "Pads");
    input.onmidimessage({ data: new Uint8Array([0x99, 53, 100]) });
    assert.ok(engine.activePads().some((p) => p.effectId === "perc_mute"));
    input.onmidimessage({ data: new Uint8Array([0x89, 53, 0]) });
    assert.ok(!engine.activePads().some((p) => p.effectId === "perc_mute"));
  });
});

describe("engine stem loading", () => {
  test("decodes WAV stems like the renderer and skips stems that fail", async () => {
    // A 16-bit stereo WAV at 24 kHz with an odd-sized LIST chunk, built by hand.
    const frames = 6;
    const data = new DataView(new ArrayBuffer(frames * 4));
    for (let f = 0; f < frames; f += 1) {
      data.setInt16(f * 4, f * 1000, true);
      data.setInt16(f * 4 + 2, -f * 1000, true);
    }
    const header = (tag) => Array.from(tag, (ch) => ch.charCodeAt(0));
    const u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
    const u16 = (v) => [v & 255, (v >> 8) & 255];
    const fmt = [...u16(1), ...u16(2), ...u32(24000), ...u32(96000), ...u16(4), ...u16(16)];
    const body = [
      ...header("WAVE"), ...header("fmt "), ...u32(16), ...fmt,
      ...header("LIST"), ...u32(3), 97, 98, 99, 0,
      ...header("data"), ...u32(frames * 4), ...new Uint8Array(data.buffer),
    ];
    const wav = new Uint8Array([...header("RIFF"), ...u32(body.length), ...body]).buffer;
    const responses = {
      "/api/stems/good": async () => ({ ok: true, status: 200, arrayBuffer: async () => wav.slice(0) }),
      "/api/stems/gone": async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }),
    };
    const { engine } = makeEngine({
      responses,
      sessionExtra: {
        stems: [
          { stem_id: "gone", name: "Gone", group: "melodic", url: "/api/stems/gone" },
          { stem_id: "good", name: "Good", group: "percussion", url: "/api/stems/good" },
        ],
      },
    });
    const errors = [];
    engine.on("error", (e) => errors.push(e));
    await engine.startAudio();
    assert.equal(engine.state().stems, true, "one bad stem does not disable the worklet");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].stem_id, "gone");
    const posted = engine.worklet.posted("stems")[0].stems;
    assert.deepEqual(posted.map((s) => [s.stem_id, s.group]), [["good", "percussion"]]);
    // 24 kHz resampled to the 48 kHz context: every other sample interpolates.
    assert.equal(posted[0].left.length, 12);
    assert.ok(Math.abs(posted[0].left[2] - 1000 / 32768) < 1e-6);
    assert.ok(Math.abs(posted[0].left[3] - 1500 / 32768) < 1e-6);
    assert.ok(Math.abs(posted[0].right[2] + 1000 / 32768) < 1e-6);
  });
});

describe("Web MIDI bridge", () => {
  const noteMap = padNoteMap(spec);

  test("channel 10 notes 53 to 76 map to the 24 pads", () => {
    assert.equal(noteMap.size, 24);
    assert.equal(noteMap.get(53), "perc_mute");
    assert.equal(noteMap.get(64), "perc_random_kit");
    assert.equal(noteMap.get(65), "mel_mute");
    assert.equal(noteMap.get(76), "mel_random_leap");
    assert.deepEqual(parsePadMessage([0x99, 54, 90], noteMap), { kind: "press", effectId: "perc_chop", note: 54, velocity: 90 });
    assert.deepEqual(parsePadMessage([0x89, 54, 40], noteMap), { kind: "release", effectId: "perc_chop", note: 54 });
    assert.deepEqual(parsePadMessage([0x99, 54, 0], noteMap), { kind: "release", effectId: "perc_chop", note: 54 });
    assert.equal(parsePadMessage([0x90, 54, 90], noteMap), null, "channel 1 is ignored");
    assert.equal(parsePadMessage([0x9a, 54, 90], noteMap), null, "channel 11 is ignored");
    assert.equal(parsePadMessage([0x99, 52, 90], noteMap), null, "below the pad range");
    assert.equal(parsePadMessage([0x99, 77, 90], noteMap), null, "above the pad range");
    assert.equal(parsePadMessage([0xb9, 54, 90], noteMap), null, "control change is ignored");
    assert.equal(parsePadMessage([0x99, 54], noteMap), null, "short message");
  });

  test("MIDI Out byte encoding", () => {
    assert.deepEqual(encodeNoteOn(0, 60, 100), [0x90, 60, 100]);
    assert.deepEqual(encodeNoteOn(9, 36, 127), [0x99, 36, 127]);
    assert.deepEqual(encodeNoteOff(2, 61), [0x82, 61, 0]);
    assert.deepEqual(encodeControlChange(1, 10, 20), [0xb1, 10, 20]);
    assert.deepEqual(encodeControlChange(0, 11, 127), [0xb0, 11, 127]);
    assert.deepEqual(encodePitchBend(0, 0), [0xe0, 0x00, 0x40]);
    assert.deepEqual(encodePitchBend(3, -8192), [0xe3, 0x00, 0x00]);
    assert.deepEqual(encodePitchBend(15, 8191), [0xef, 0x7f, 0x7f]);
    assert.deepEqual(encodePitchBend(0, 1), [0xe0, 0x01, 0x40]);
    assert.deepEqual(encodeAllNotesOff(5), [0xb5, 123, 0]);
    assert.throws(() => encodeNoteOn(16, 60, 100));
    assert.throws(() => encodeNoteOn(0, 128, 100));
    assert.throws(() => encodePitchBend(0, 8192));
  });

  test("pads, hot-plug and output sends through a fake MIDIAccess", async () => {
    const access = new FakeMidiAccess();
    access.addInput("a", "Pad A");
    const events = [];
    const ports = [];
    const bridge = new WebMidiBridge({
      spec,
      requestMIDIAccess: async (options) => {
        assert.deepEqual(options, { sysex: false });
        return access;
      },
      onPadPress: (id, velocity) => events.push(["press", id, velocity]),
      onPadRelease: (id) => events.push(["release", id]),
      onPortsChange: (state) => ports.push(state),
    });
    assert.deepEqual(await bridge.connect(), { ok: true, status: "connected", reason: null });
    access.inputs.get("a").onmidimessage({ data: new Uint8Array([0x99, 70, 64]) });
    access.inputs.get("a").onmidimessage({ data: new Uint8Array([0x99, 70, 0]) });
    access.inputs.get("a").onmidimessage({ data: new Uint8Array([0x92, 70, 64]) });
    assert.deepEqual(events, [["press", "mel_octave_down", 64], ["release", "mel_octave_down"]]);
    // Hot-plug: a new input is listened to and a new output can be selected.
    const b = access.addInput("b", "Pad B");
    b.onmidimessage({ data: new Uint8Array([0x99, 53, 1]) });
    assert.deepEqual(events.at(-1), ["press", "perc_mute", 1]);
    const out = access.addOutput("o", "Synth");
    assert.deepEqual(ports.at(-1).outputs.map((p) => p.id), ["o"]);
    assert.equal(bridge.selectOutput("missing"), false);
    assert.equal(bridge.selectOutput("o"), true);
    bridge.sendNoteOn(0, 60, 100, 12.5);
    bridge.sendControlChange(0, 10, 20, 13);
    bridge.sendPitchBend(0, -8192, 14);
    bridge.allNotesOff([0]);
    assert.deepEqual(out.sent.map((m) => m.bytes), [
      [0x90, 60, 100],
      [0xb0, 10, 20],
      [0xe0, 0, 0],
      [0xb0, 64, 0],
      [0x80, 60, 0],
      [0xb0, 123, 0],
      [0xe0, 0, 64],
      [0xb0, 10, 64],
      [0xb0, 11, 127],
    ]);
    assert.equal(out.sent[0].timestamp, 12.5);
    access.remove("o");
    assert.equal(bridge.output(), null);
    assert.equal(bridge.sendNoteOn(0, 60, 100), false, "sends are no-ops without a port");
    bridge.releaseAll();
    assert.deepEqual(events.at(-1), ["release", "perc_mute"]);
  });

  test("falls back cleanly when Web MIDI is missing or refused", async () => {
    const missing = new WebMidiBridge({ spec, requestMIDIAccess: null });
    const original = globalThis.navigator;
    assert.equal(missing.state().status, original?.requestMIDIAccess ? "idle" : "unsupported");
    const unsupported = new WebMidiBridge({ spec, requestMIDIAccess: undefined });
    if (!globalThis.navigator?.requestMIDIAccess) {
      assert.deepEqual(await unsupported.connect(), {
        ok: false,
        status: "unsupported",
        reason: "Web MIDI is not available in this browser.",
      });
    }
    const denied = new WebMidiBridge({
      spec,
      requestMIDIAccess: async () => {
        throw new Error("SecurityError");
      },
    });
    const result = await denied.connect();
    assert.equal(result.ok, false);
    assert.equal(result.status, "denied");
    assert.match(result.reason, /SecurityError/);
    assert.equal(denied.sendNoteOn(0, 60, 100), false);
    denied.allNotesOff();
  });
});
