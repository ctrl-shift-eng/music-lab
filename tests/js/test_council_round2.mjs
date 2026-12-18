// Council Round 2 regressions for the live engine, synth, Web MIDI bridge,
// stem overlays and target naming (C9, C10, C13, C15, C19, C22 to C25, C27).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { stemTargetedBy } from "../../src/music_lab/web/js/stem_dsp_kernel.mjs";
import { SynthVoices, bendCents } from "../../src/music_lab/web/js/synth_voices.mjs";
import { MusicLabAudioEngine } from "../../src/music_lab/web/js/audio_engine.mjs";
import {
  createPunchFxEngine,
  decodeMidiTarget,
  encodeMidiTarget,
  isMidiTarget,
} from "../../src/music_lab/web/js/punch_fx_engine.mjs";
import { strips, targetLabel } from "../../src/music_lab/web/js/workbench_model.mjs";
import { FakeAudioContext, FakeMidiAccess, FakeWorkletNode, ManualTimers } from "./helpers/fake_audio.mjs";

const ROOT = new URL("../../", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("src/music_lab/data/punch_fx_spec.json", ROOT), "utf8"));
const EFFECTS = new Map(spec.effects.map((effect) => [effect.id, effect]));
const SPT = 0.5 / 480; // Seconds per tick at 120 BPM, ppq 480.
const START = 0.06; // START_DELAY_SEC.
const GENERATED = spec.track_groups.generated_percussion_track;

const timeOf = (tick) => START + tick * SPT;
const stampOf = (time) => 5000 + time * 1000;

function fxSpan(fx_id, effect, start_tick, end_tick, extra = {}) {
  return { fx_id, effect, group: EFFECTS.get(effect).group, scope: "group", start_tick, end_tick, seed: 7, ...extra };
}

function drumsAndKeys() {
  const notes = [];
  for (let beat = 0; beat < 4; beat += 1) {
    notes.push({ note_id: `kick${beat}`, pitch: 36, start_tick: beat * 480, duration_tick: 60, velocity: 100, channel: 9, track: "Drums" });
  }
  notes.push({ note_id: "keys0", pitch: 60, start_tick: 0, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  notes.push({ note_id: "keys1", pitch: 64, start_tick: 960, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  return notes;
}

function session(extra = {}) {
  return {
    ppq: 480,
    tempo_us: 500000,
    time_signature: [4, 4],
    total_ticks: 1920,
    notes: drumsAndKeys(),
    controls: [],
    fx_spans: [],
    tracks: [{ name: "Drums" }, { name: "Keys" }],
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

  allNotesOff() {}

  busInput(group) {
    return { group };
  }

  meters() {
    return null;
  }
}

const ok = (body) => ({ ok: true, status: 200, json: async () => body });

function build({ responses = {}, sessionExtra = {}, realSynth = false } = {}) {
  const ctx = new FakeAudioContext({ sampleRate: 48000 });
  const timers = new ManualTimers();
  const stub = new StubSynth();
  let ids = 0;
  const fetch = async (url, init = {}) => {
    const handler = responses[url];
    if (!handler) return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    return handler(init);
  };
  const engine = new MusicLabAudioEngine({
    env: { isSecureContext: true, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode, navigator: {} },
    fetch,
    createContext: () => ctx,
    createWorkletNode: (c) => new FakeWorkletNode(c),
    createSynth: realSynth ? (c) => new SynthVoices(c) : () => stub,
    timers,
    performanceNow: () => 5000 + ctx.currentTime * 1000,
    seedFactory: () => 1234,
    idFactory: () => `rec-${(ids += 1)}`,
    workletUrl: "/js/dsp_worklet.js",
  });
  engine.setSession(spec, session(sessionExtra));
  return { engine, ctx, timers, synth: stub };
}

/** A fake MIDI output, with or without MIDIOutput.clear(). */
function midiPort({ clear = true } = {}) {
  const access = new FakeMidiAccess();
  const out = access.addOutput("o", "Synth");
  if (clear) {
    out.clear = function () {
      this.sent.push({ clear: true });
    };
  }
  return { access, out };
}

/** Engine with MIDI Out only (internal audio off) on a fake port. */
async function midiEngine({ clear = true, sessionExtra = {}, realSynth = false } = {}) {
  const built = build({ sessionExtra, realSynth });
  const { access, out } = midiPort({ clear });
  await built.engine.startAudio();
  await built.engine.connectMidi({ requestMIDIAccess: async () => access });
  built.engine.midi.now = () => 5000 + built.ctx.currentTime * 1000;
  built.engine.midi.selectOutput("o");
  built.engine.setInternalAudio(false);
  built.engine.setMidiOut(true);
  return { ...built, out };
}

const isCc = (m, channel, controller, value) =>
  m.bytes?.[0] === (0xb0 | channel) && m.bytes[1] === controller && (value === undefined || m.bytes[2] === value);
const isNoteOff = (m, channel, pitch) => m.bytes?.[0] === (0x80 | channel) && m.bytes[1] === pitch;
const isNoteOn = (m, channel, pitch) => m.bytes?.[0] === (0x90 | channel) && m.bytes[1] === pitch;

async function flush() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("C9: MIDI Out releases sustain and a live Mute clears the port once", () => {
  const sustain = [{ tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 64, value: 127 }];

  test("source CC64 127 gets CC64 0 on stop, panic and Mute and comes back on play", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ sessionExtra: { controls: sustain } });
    engine.play();
    assert.ok(out.sent.some((m) => isCc(m, 0, 64, 127)), "the source pedal goes down");
    ctx.currentTime = 0.3;
    timers.fire();
    out.sent.length = 0;
    engine.stop();
    const stopClear = out.sent.findLastIndex((m) => m.clear);
    assert.ok(out.sent.slice(stopClear + 1).some((m) => isCc(m, 0, 64, 0)), "stop lifts the pedal");
    out.sent.length = 0;
    engine.play({ fromTick: 480 });
    assert.ok(out.sent.some((m) => isCc(m, 0, 64, 127)), "play chases the pedal in force");
    out.sent.length = 0;
    engine.panic();
    assert.ok(out.sent.some((m) => isCc(m, 0, 64, 0)), "panic lifts the pedal");
    out.sent.length = 0;
    ctx.currentTime = 0.5;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("mel_mute");
    const lastClear = out.sent.findLastIndex((m) => m.clear);
    const after = out.sent.slice(lastClear + 1);
    const pedal = after.findIndex((m) => isCc(m, 0, 64, 0));
    const off = after.findIndex((m) => isCc(m, 0, 123));
    assert.ok(pedal >= 0 && off > pedal, "Mute lifts the pedal before All Notes Off");
  });

  test("on a clearing port a live Mute's Note Off, CC64 0 and CC123 follow the only clear", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ sessionExtra: { controls: sustain } });
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("mel_mute");
    const now = stampOf(0.5);
    assert.equal(out.sent.filter((m) => m.clear).length, 1, "the port is cleared once");
    const clearAt = out.sent.findIndex((m) => m.clear);
    const pedal = out.sent.findIndex((m) => isCc(m, 0, 64, 0) && m.timestamp === now);
    const noteOff = out.sent.findIndex((m) => isNoteOff(m, 0, 60) && m.timestamp === now);
    const allOff = out.sent.findIndex((m) => isCc(m, 0, 123) && m.timestamp === now);
    assert.ok(clearAt < pedal && pedal < noteOff && noteOff < allOff, JSON.stringify({ clearAt, pedal, noteOff, allOff }));
    assert.ok(!out.sent.some((m) => isNoteOff(m, 0, 60) && m.timestamp > now), "no stale Keys Note Off is re-queued");
  });

  test("allNotesOff with clear: false never clears the port", async () => {
    const { engine, out } = await midiEngine();
    out.sent.length = 0;
    engine.midi.allNotesOff([3], 6000, { clear: false });
    assert.ok(!out.sent.some((m) => m.clear));
    assert.deepEqual(out.sent[0], { bytes: [0xb3, 64, 0], timestamp: 6000 });
  });
});

describe("C10: a single-track percussion Mute on a WAV stem leaves MIDI drums alone", () => {
  const stemSession = {
    stems: [{ stem_id: "drums", name: "Drums loop", group: "percussion" }],
    stem_groups: { drums: "percussion" },
  };

  test("channelsFor gives no MIDI channel for a stem target", () => {
    const { engine } = build({ sessionExtra: stemSession });
    assert.deepEqual(engine.channelsFor({ group: "percussion", scope: "track", track: "stem:drums" }), []);
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "stem:pad" }), []);
    assert.deepEqual(engine.channelsFor({ group: "percussion", scope: "track", track: "Drums" }), [9]);
    // Round 4 C32: the generated track reaches channel 10 only when it has hits there.
    assert.deepEqual(engine.channelsFor({ group: "percussion", scope: "track", track: GENERATED }), []);
    const hits = [{ note_id: "live~1~hat~0", pitch: 42, start_tick: 0, duration_tick: 60, velocity: 90, channel: 9, track: GENERATED }];
    assert.deepEqual(engine.channelsFor({ group: "percussion", scope: "track", track: GENERATED }, { perfNotes: hits }), [9]);
    assert.deepEqual(engine.channelsFor({ group: "percussion", scope: "group", track: null }), [9]);
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "Keys" }), [0]);
  });

  test("perc_mute on stem:drums sends nothing to channel 10", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ clear: false, sessionExtra: stemSession });
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("perc_mute", { scope: "track", track: "stem:drums" });
    assert.deepEqual(out.sent.filter((m) => (m.bytes?.[0] & 0x0f) === 9), []);
    engine.pressPad("mel_mute", { scope: "track", track: "stem:pad" });
    assert.ok(!out.sent.some((m) => m.bytes?.[1] === 123), "no All Notes Off for a stem Mute");
  });

  test("on a clearing port drums keep playing after a stem Mute", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ sessionExtra: stemSession });
    engine.play();
    ctx.currentTime = 0.47;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("perc_mute", { scope: "track", track: "stem:drums" });
    assert.ok(!out.sent.some((m) => isCc(m, 9, 123)));
    assert.ok(out.sent.some((m) => isNoteOn(m, 9, 36) && m.timestamp === stampOf(timeOf(480))), "the next kick is re-queued");
  });
});

describe("C13: a Mute at the next lap's start chokes a release over the loop end", () => {
  test("keys1 ends at the loop end when lap 1 opens with a Keys Mute", async () => {
    const mute = fxSpan("m", "mel_mute", 0, 480, { scope: "track", track: "Keys" });
    const { engine, ctx, timers, synth } = build({ sessionExtra: { fx_spans: [mute] } });
    await engine.startAudio();
    engine.play();
    for (const time of [0.5, 0.9, 1.05]) {
      ctx.currentTime = time;
      timers.fire();
    }
    const keys1 = synth.notes.find((n) => n.note.note_id === "keys1" && n.lap === 0);
    assert.ok(keys1, "keys1 plays in lap 0");
    assert.ok(Math.abs(keys1.cutSeconds - (1920 - 960) * SPT) < 1e-9, `cut at the loop end: ${keys1.cutSeconds}`);
    assert.ok(keys1.time + keys1.cutSeconds <= timeOf(1920) + 1e-9, "no bleed into lap 1");
  });

  test("a real synth voice fades to zero by the loop end", async () => {
    const mute = fxSpan("m", "mel_mute", 0, 480, { scope: "track", track: "Keys" });
    const { engine, ctx, timers } = build({ sessionExtra: { fx_spans: [mute] }, realSynth: true });
    await engine.startAudio();
    engine.play();
    for (const time of [0.5, 0.9, 1.05]) {
      ctx.currentTime = time;
      timers.fire();
    }
    const voice = [...engine.synth.voices].find((v) => v.note.note_id === "keys1" && v.lap === 0);
    assert.ok(Math.abs(voice.stopAt - timeOf(1920)) < 1e-9);
    assert.deepEqual(voice.env.gain.events.at(-1).slice(0, 2), ["ramp", 0]);
  });
});

describe("C15: save errors survive later successes and settle waits for late saves", () => {
  test("fail then succeed before settle still reports the failure once", async () => {
    let calls = 0;
    const responses = {
      "/api/ops": async (init) => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 500, json: async () => ({ error: "disk full" }) };
        const body = JSON.parse(init.body);
        return ok({ notes: session().notes, fx_spans: body.ops.map((op) => op.fx_span), state_digest: "d2", op_count: 1 });
      },
    };
    const { engine } = build({ responses });
    engine.persist = true;
    const span = (id) => ({ ...fxSpan(id, "perc_mute", 0, 480) });
    engine.pending = engine.pending.then(() => engine.persistOps([{ op: "add_fx_span", fx_span: span("a") }], [span("a")]));
    engine.pending = engine.pending.then(() => engine.persistOps([{ op: "add_fx_span", fx_span: span("b") }], [span("b")]));
    const first = await engine.settle();
    assert.equal(first.ok, false);
    assert.match(first.error.message, /disk full/);
    assert.deepEqual(await engine.settle(), { ok: true, error: null });
  });

  test("a save queued while settle waits is awaited too", async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const order = [];
    const { engine } = build();
    engine.pending = gate.then(() => order.push("first"));
    const settled = engine.settle().then((result) => {
      order.push("settled");
      return result;
    });
    await flush();
    engine.pending = engine.pending
      .then(() => flush())
      .then(() => {
        order.push("late");
        engine.saveError = new Error("late failure");
      });
    release();
    const result = await settled;
    assert.deepEqual(order, ["first", "late", "settled"]);
    assert.equal(result.ok, false);
  });
});

describe("C19: live Stutter at a fractional tick", () => {
  const PRESS = timeOf(384.96);

  test("the synth plays the retrigger at the press tick at once", async () => {
    const { engine, ctx, timers } = build({ realSynth: true });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.3;
    timers.fire();
    ctx.currentTime = PRESS;
    timers.fire();
    assert.ok(Math.abs(engine.currentTick() - 384.96) < 1e-6);
    const original = [...engine.synth.voices].find((v) => v.note.note_id === "keys0");
    engine.pressPad("mel_stutter");
    assert.ok(original.stopAt <= PRESS + 0.006, "the sustained original is choked");
    const retrigger = [...engine.synth.voices].find((v) => v.note.note_id === "keys0~live~1~384");
    assert.ok(retrigger, "the retrigger at tick 384 plays");
    assert.ok(Math.abs(retrigger.start - PRESS) < 1e-9, "it starts at the press");
    assert.ok(retrigger.stopAt > PRESS + 0.01, "and it is not choked");
    ctx.currentTime = PRESS + 0.01;
    timers.fire();
    engine.refreshLive();
    assert.equal([...engine.synth.voices].filter((v) => v.note.note_id === "keys0~live~1~384").length, 1, "never twice");
  });

  test("MIDI Out ends the original at the press and retriggers it", async () => {
    const { engine, ctx, timers, out } = await midiEngine();
    engine.play();
    ctx.currentTime = 0.3;
    timers.fire();
    ctx.currentTime = PRESS;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("mel_stutter");
    const now = stampOf(PRESS);
    const lastClear = out.sent.findLastIndex((m) => m.clear);
    const after = out.sent.slice(lastClear + 1);
    const off = after.findIndex((m) => isNoteOff(m, 0, 60) && Math.abs(m.timestamp - now) < 1e-6);
    const on = after.findIndex((m) => isNoteOn(m, 0, 60) && Math.abs(m.timestamp - now) < 1e-6);
    assert.ok(off >= 0, "the original's Note Off moves to the press");
    assert.ok(on > off, "the retrigger starts right after it");
    assert.ok(!after.some((m) => isNoteOff(m, 0, 60) && Math.abs(m.timestamp - stampOf(timeOf(900))) < 1e-6), "the old Note Off is gone");
  });

  test("without clear() MIDI Out still ends the original at the press", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ clear: false });
    engine.play();
    ctx.currentTime = PRESS;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("mel_stutter");
    assert.ok(out.sent.some((m) => isNoteOff(m, 0, 60) && Math.abs(m.timestamp - stampOf(PRESS)) < 1e-6));
  });
});

const PYTHON_OVERLAY = `
import json, sys
sys.path.insert(0, sys.argv[1])
from music_lab.edit_log import FxSpan
from music_lab.punch_fx import evaluate_stem_overlay_notes
from dataclasses import asdict
cases = json.loads(sys.argv[2])
out = []
for case in cases:
    spans = [FxSpan(**s) for s in case["spans"]]
    out.append([asdict(n) for n in evaluate_stem_overlay_notes(spans, case["stem_groups"], 480)])
json.dump(out, sys.stdout)
`;

describe("C22: fill and groove on a percussion WAV stem", () => {
  const stemSession = {
    stems: [{ stem_id: "drums", name: "Drums loop", group: "percussion" }],
    stem_groups: { drums: "percussion" },
  };
  const fill = (effect, extra = {}) => fxSpan("f", effect, 0, 1920, { scope: "track", track: "stem:drums", ...extra });

  test("overlay hits match Python exactly", (t) => {
    const fx = createPunchFxEngine(spec);
    const cases = [
      { spans: [fill("perc_kick_snare_fill")], stem_groups: { drums: "percussion" } },
      { spans: [fill("perc_hat_groove", { seed: 99 })], stem_groups: { drums: "percussion" } },
      { spans: [fill("perc_hat_groove"), fxSpan("m", "perc_mute", 700, 1300)], stem_groups: { drums: "percussion" } },
      { spans: [fill("perc_kick_snare_fill"), fxSpan("m", "perc_mute", 960, 1920, { scope: "track", track: "stem:drums" })], stem_groups: { drums: "percussion" } },
      { spans: [fill("perc_kick_snare_fill")], stem_groups: { drums: "melodic" } },
    ];
    const python = cases.map((c) => ({
      stem_groups: c.stem_groups,
      spans: c.spans.map((s) => ({ track: null, ...s })),
    }));
    const run = spawnSync("python3", ["-c", PYTHON_OVERLAY, fileURLToPath(new URL("src", ROOT)), JSON.stringify(python)]);
    if (run.error) {
      t.skip("python3 is not available");
      return;
    }
    assert.equal(run.status, 0, run.stderr.toString());
    const expected = JSON.parse(run.stdout.toString());
    cases.forEach((c, i) => {
      const got = fx.evaluateStemOverlayNotes(c.spans, c.stem_groups, 480).map(({ stem_target, ...note }) => note);
      assert.deepEqual(got, expected[i], `case ${i}`);
    });
    assert.ok(expected[0].length > 0 && expected[1].length > 0);
    assert.deepEqual(expected[4], [], "a melodic stem gets no hits");
  });

  test("the synth plays the hits, MIDI Out never sends them", async () => {
    const plain = await midiEngine({ sessionExtra: stemSession });
    const withFill = await midiEngine({ sessionExtra: { ...stemSession, fx_spans: [fill("perc_kick_snare_fill")] } });
    for (const { engine, ctx, timers } of [plain, withFill]) {
      engine.setInternalAudio(true);
      engine.play();
      for (const time of [0.4, 0.8, 1.2]) {
        ctx.currentTime = time;
        timers.fire();
      }
    }
    const noteOns = ({ out }) => out.sent.filter((m) => m.bytes && (m.bytes[0] & 0xf0) === 0x90).map((m) => [m.bytes, m.timestamp]);
    assert.deepEqual(noteOns(withFill), noteOns(plain), "MIDI Out is unchanged");
    const hits = withFill.synth.notes.filter((n) => n.note.stem_target === "stem:drums");
    assert.ok(hits.length >= 8, `hits play on the synth: ${hits.length}`);
    assert.ok(hits.every((n) => n.group === "percussion" && n.lap === 0));
    assert.ok(hits.every((n) => Math.abs(n.time - timeOf(n.note.start_tick)) < 1e-9), "beat synced");
    const midiNotes = withFill.synth.notes.filter((n) => !n.note.stem_target).map((n) => n.note.note_id);
    assert.deepEqual(midiNotes, plain.synth.notes.map((n) => n.note.note_id), "MIDI tracks are untouched");
  });

  test("a Mute on the stem or the percussion group silences the hits", async () => {
    for (const mute of [
      fxSpan("m", "perc_mute", 0, 1920, { scope: "track", track: "stem:drums" }),
      fxSpan("m", "perc_mute", 0, 1920),
    ]) {
      const { engine, ctx, timers, synth } = build({ sessionExtra: { ...stemSession, fx_spans: [fill("perc_hat_groove"), mute] } });
      await engine.startAudio();
      engine.play();
      ctx.currentTime = 1.2;
      timers.fire();
      assert.ok(!synth.notes.some((n) => n.note.stem_target), `${mute.scope} Mute wins`);
    }
  });

  test("a live stem Mute chokes only the overlay voices", async () => {
    const { engine, ctx, timers } = build({
      sessionExtra: { ...stemSession, fx_spans: [fill("perc_kick_snare_fill")] },
      realSynth: true,
    });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.55;
    timers.fire();
    ctx.currentTime = 0.6;
    timers.fire();
    const sounding = () => [...engine.synth.voices].filter((v) => v.start <= 0.6 && v.stopAt > 0.6);
    const overlay = sounding().filter((v) => v.note.stem_target);
    const midi = sounding().filter((v) => !v.note.stem_target && v.group === "percussion");
    assert.ok(overlay.length && midi.length, "both play before the Mute");
    engine.pressPad("perc_mute", { scope: "track", track: "stem:drums" });
    assert.ok(overlay.every((v) => v.stopAt <= 0.6 + 0.006), "overlay hits are choked");
    assert.ok(midi.every((v) => v.stopAt > 0.6 + 0.006), "MIDI drums ring on");
  });
});

describe("C23: notes and controls go out in tick order", () => {
  test("a bend at tick 15 reaches a note at tick 30 in the same lookahead", async () => {
    const notes = [{ note_id: "b", pitch: 60, start_tick: 30, duration_tick: 400, velocity: 90, channel: 0, track: "Keys" }];
    const controls = [{ tick: 15, track: "Keys", channel: 0, kind: "pitch_bend", value: 4096 }];
    const { engine } = build({ sessionExtra: { notes, controls, tracks: [{ name: "Keys" }], track_groups: { Keys: "melodic" } }, realSynth: true });
    await engine.startAudio();
    engine.play();
    const voice = [...engine.synth.voices].find((v) => v.note.note_id === "b");
    const sets = voice.osc.detune.events.filter(([kind]) => kind === "set");
    assert.deepEqual(sets.at(-1), ["set", bendCents(4096), timeOf(30)]);
    assert.equal(bendCents(4096), 100);
  });
});

describe("C24: MIDI Out chases controls per channel", () => {
  const shared = {
    notes: [
      { note_id: "k", pitch: 60, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 0, track: "Keys" },
      { note_id: "p", pitch: 48, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 0, track: "Pad" },
    ],
    controls: [{ tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 10, value: 10 }],
    tracks: [{ name: "Keys" }, { name: "Pad" }],
    track_groups: { Keys: "melodic", Pad: "melodic" },
  };
  const lastPan = (sent) => sent.filter((m) => isCc(m, 0, 10)).at(-1)?.bytes[2];

  test("an untouched track never resets another track's pan on the same channel", async () => {
    const { engine, ctx, timers, out } = await midiEngine({ sessionExtra: shared });
    engine.play({ fromTick: 480 });
    assert.equal(lastPan(out.sent), 10, "play chases Keys' pan on channel 1");
    ctx.currentTime = 0.4;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("mel_octave_down");
    const lastClear = out.sent.findLastIndex((m) => m.clear);
    assert.equal(lastPan(out.sent.slice(lastClear + 1)), 10, "a live refresh keeps it");
  });

  test("the synth still keeps one strip per track", async () => {
    const { engine, synth } = build({ sessionExtra: shared });
    await engine.startAudio();
    engine.play({ fromTick: 480 });
    const pans = (track) => synth.controls.filter((c) => c.control.track === track && c.control.controller === 10);
    assert.equal(pans("Keys").at(-1).control.value, 10);
    assert.equal(pans("Pad").at(-1).control.value, 64);
  });
});

describe("C25: a MIDI track named like a stem stays reachable", () => {
  const stemSession = {
    notes: [{ note_id: "b", pitch: 40, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 1, track: "stem:bass" }],
    tracks: [{ name: "stem:bass", group: "melodic", channel: 1, note_count: 1 }],
    track_groups: { "stem:bass": "melodic" },
    stems: [{ stem_id: "bass", name: "Bass", group: "melodic", duration_sec: 2, channels: 2 }],
    stem_groups: { bass: "melodic" },
  };

  test("targets encode and decode without ambiguity", () => {
    assert.equal(encodeMidiTarget("stem:bass"), "midi:stem:bass");
    assert.equal(encodeMidiTarget("midi:x"), "midi:midi:x");
    assert.equal(encodeMidiTarget("Bass"), "Bass");
    assert.equal(decodeMidiTarget("midi:stem:bass"), "stem:bass");
    assert.equal(decodeMidiTarget("Bass"), "Bass");
    assert.equal(isMidiTarget("midi:stem:bass"), true);
    assert.equal(isMidiTarget("stem:bass"), false);
    const list = strips(session(stemSession));
    assert.deepEqual(list.map((s) => s.target), ["midi:stem:bass", "stem:bass"]);
    assert.equal(targetLabel("midi:stem:bass"), "stem:bass (MIDI)");
    assert.equal(targetLabel("stem:bass", [{ stem_id: "bass", name: "Bass" }]), "Bass (WAV)");
  });

  test("midi:stem:bass reaches the MIDI track only; stem:bass the WAV only", () => {
    const fx = createPunchFxEngine(spec);
    const notes = stemSession.notes;
    const groups = stemSession.track_groups;
    const mute = (track) => [fxSpan("m", "mel_mute", 960, 1920, { scope: "track", track })];
    assert.deepEqual(fx.evaluate(notes, mute("midi:stem:bass"), groups, 480).notes.map((n) => n.duration_tick), [960]);
    assert.deepEqual(fx.evaluate(notes, mute("stem:bass"), groups, 480).notes.map((n) => n.duration_tick), [1800]);
    const sweep = fx.evaluate(notes, [fxSpan("s", "mel_pan_sweep", 0, 960, { scope: "track", track: "midi:stem:bass" })], groups, 480);
    assert.ok(sweep.controls.length && sweep.controls.every((c) => c.track === "stem:bass" && c.channel === 1));
    const wav = { stem_id: "bass", name: "Bass", group: "melodic" };
    assert.equal(stemTargetedBy(wav, mute("midi:stem:bass")[0], new Set(["stem:bass"])), false);
    assert.equal(stemTargetedBy(wav, mute("stem:bass")[0], new Set(["stem:bass"])), true);
  });

  test("a live Mute on midi:stem:bass silences the MIDI channel, not the stem", async () => {
    const { engine, ctx, timers, synth } = build({ sessionExtra: stemSession });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.3;
    timers.fire();
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "midi:stem:bass" }), [1]);
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "stem:bass" }), []);
    engine.pressPad("mel_mute", { scope: "track", track: "midi:stem:bass" });
    assert.deepEqual(synth.chokes.at(-1), { group: "melodic", track: "stem:bass", time: 0.3 });
    engine.releasePad("mel_mute");
    engine.pressPad("mel_mute", { scope: "track", track: "stem:bass" });
    assert.deepEqual(synth.chokes.at(-1), { group: "melodic", stemTarget: "stem:bass", time: 0.3 });
  });
});

describe("C27: released momentary FX reset the generated drum strip", () => {
  test("pan alternate lets go of Punch FX Drums in a melodic-only session", async () => {
    const notes = [{ note_id: "k", pitch: 60, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 0, track: "Keys" }];
    const { engine, ctx, timers, synth } = build({ sessionExtra: { notes, tracks: [{ name: "Keys" }], track_groups: { Keys: "melodic" } } });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.2;
    timers.fire();
    engine.pressPad("perc_hat_groove");
    engine.pressPad("perc_pan_alternate");
    ctx.currentTime = 0.5;
    timers.fire();
    assert.ok(synth.controls.some((c) => c.control.track === GENERATED && c.control.controller === 10 && c.control.value !== 64), "the drums pan");
    for (const effect of ["perc_pan_alternate", "perc_hat_groove"]) {
      ctx.currentTime += 0.1;
      synth.controls.length = 0;
      engine.releasePad(effect);
      const reset = synth.controls.filter((c) => c.control.track === GENERATED && c.control.controller === 10 && c.time === ctx.currentTime);
      assert.deepEqual(reset.map((c) => c.control.value), [64], `release ${effect} centres the drums`);
    }
  });
});
