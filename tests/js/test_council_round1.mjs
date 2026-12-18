// Council Round 1 regressions for the live engine, synth, Web MIDI bridge
// and WAV decoder (C7 to C10, C12, C13, C15, C17 to C19).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { StemFxChain, Timing, decodeWavStereo, stemTargetedBy } from "../../src/music_lab/web/js/stem_dsp_kernel.mjs";
import { ADSR, SynthVoices, adsrLevel, muteCutSamples, panPosition } from "../../src/music_lab/web/js/synth_voices.mjs";
import { MusicLabAudioEngine, controlStateAt, mergeControls } from "../../src/music_lab/web/js/audio_engine.mjs";
import { WebMidiBridge } from "../../src/music_lab/web/js/midi_bridge.mjs";
import { FakeAudioContext, FakeMidiAccess, FakeWorkletNode, ManualTimers } from "./helpers/fake_audio.mjs";

const ROOT = new URL("../../", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("src/music_lab/data/punch_fx_spec.json", ROOT), "utf8"));
const EFFECTS = new Map(spec.effects.map((effect) => [effect.id, effect]));
const SPT = 0.5 / 480; // Seconds per tick at 120 BPM, ppq 480.
const START = 0.06; // START_DELAY_SEC.

function fxSpan(fx_id, effect, start_tick, end_tick, extra = {}) {
  return { fx_id, effect, group: EFFECTS.get(effect).group, scope: "group", start_tick, end_tick, seed: 7, ...extra };
}

// One bar of drums and keys at 120 BPM, ppq 480.
function session(extra = {}) {
  const notes = [];
  for (let beat = 0; beat < 4; beat += 1) {
    notes.push({ note_id: `kick${beat}`, pitch: 36, start_tick: beat * 480, duration_tick: 60, velocity: 100, channel: 9, track: "Drums" });
  }
  notes.push({ note_id: "keys0", pitch: 60, start_tick: 0, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  notes.push({ note_id: "keys1", pitch: 64, start_tick: 960, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" });
  return {
    ppq: 480,
    tempo_us: 500000,
    time_signature: [4, 4],
    total_ticks: 1920,
    notes,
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

const ok = (body) => ({ ok: true, status: 200, json: async () => body });

function build({ responses = {}, sessionExtra = {}, realSynth = false } = {}) {
  const ctx = new FakeAudioContext({ sampleRate: 48000 });
  const timers = new ManualTimers();
  const stub = new StubSynth();
  const fetchLog = [];
  let ids = 0;
  const fetch = async (url, init = {}) => {
    fetchLog.push({ url, init });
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
  return { engine, ctx, timers, synth: stub, fetchLog };
}

/** /api/ops that echoes the posted spans on top of the given ones. */
function echoOps(base = []) {
  let digest = 0;
  return async (init) => {
    const body = JSON.parse(init.body);
    for (const op of body.ops) if (op.op === "add_fx_span") base.push(op.fx_span);
    digest += 1;
    return ok({ notes: session().notes, fx_spans: [...base], state_digest: `digest-${digest}`, op_count: base.length });
  };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("C7: the start delay never yields negative ticks", () => {
  test("press, release and stop during the pre-roll record nothing stray", async () => {
    const { engine, ctx, timers } = build({ responses: { "/api/ops": echoOps() } });
    await engine.startAudio();
    const recorded = [];
    engine.on("span-recorded", (event) => recorded.push(event));
    engine.setRecordArmed(true);
    engine.play();
    assert.equal(engine.currentTick(), 0, "the transport waits at its start tick");
    const hold = engine.pressPad("mel_short");
    assert.equal(hold.pressTick, 0);
    ctx.currentTime = 0.03;
    engine.releasePad("mel_short");
    assert.deepEqual(recorded, [], "a zero-length hold records nothing");
    assert.deepEqual(engine.spansForLap(0), [], "no live sliver at the loop end");
    engine.pressPad("perc_chop");
    ctx.currentTime = 0.05;
    engine.stop();
    assert.deepEqual(recorded, [], "stop in the pre-roll records nothing");
    assert.ok(engine.worklet.posted("spans").every((m) => m.lap === null || m.lap >= 0), "lap -1 is never scheduled");

    engine.releasePad("perc_chop");
    engine.play(); // Starts at 0.11.
    engine.pressPad("mel_short");
    ctx.currentTime = 0.11 + 480 * SPT;
    timers.fire();
    engine.releasePad("mel_short");
    await engine.pending;
    assert.deepEqual(recorded[0].spans.map((s) => [s.start_tick, s.end_tick]), [[0, 480]]);
    const playhead = [];
    engine.on("playhead", (event) => playhead.push(event));
    engine.stop();
    engine.play();
    timers.fire();
    assert.ok(playhead.every((event) => event.tick >= 0 && (event.lap ?? 0) >= 0));
  });
});

describe("C12: source controls play live like the offline bake", () => {
  test("source CC7, CC10 and pitch bend merge under FX controls", async () => {
    const controls = [
      { tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 7, value: 40 },
      { tick: 0, track: "Drums", channel: 9, kind: "cc", controller: 10, value: 10 },
      { tick: 480, track: "Keys", channel: 0, kind: "pitch_bend", value: 4096 },
    ];
    const pan = fxSpan("pan", "perc_pan_alternate", 0, 960);
    const { engine, ctx, timers, synth } = build({ sessionExtra: { controls, fx_spans: [pan] } });
    const entry = engine.performanceForLap(0);
    const drumsPan = entry.controls.filter((c) => c.track === "Drums" && c.controller === 10 && c.tick === 0);
    assert.equal(drumsPan[0].value, 10, "the source control comes first on a tie");
    assert.notEqual(drumsPan[1].value, 10, "the FX control wins the tie");
    assert.deepEqual(mergeControls(controls, []), controls);
    assert.equal(controlStateAt(entry.controls, 0).get("Drums").pan, drumsPan[1].value);
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.7;
    timers.fire();
    const keys = synth.controls.filter((c) => c.control.track === "Keys");
    assert.ok(keys.some((c) => c.control.controller === 7 && c.control.value === 40 && Math.abs(c.time - START) < 1e-9));
    assert.ok(keys.some((c) => c.control.kind === "pitch_bend" && c.control.value === 4096 && Math.abs(c.time - (START + 480 * SPT)) < 1e-9));
    const lastDrumPanAtStart = synth.controls
      .filter((c) => c.control.track === "Drums" && c.control.controller === 10 && Math.abs(c.time - START) < 1e-9)
      .at(-1);
    assert.equal(lastDrumPanAtStart.control.value, drumsPan[1].value);
  });
});

describe("C8: momentary controls never stick", () => {
  test("strips cancel automation and reset to neutral", () => {
    const ctx = new FakeAudioContext();
    const synth = new SynthVoices(ctx);
    const strip = synth.strip("Keys", "melodic");
    const voice = synth.scheduleNote({ note_id: "n", pitch: 60, start_tick: 0, duration_tick: 480, velocity: 90, channel: 0, track: "Keys" }, 0.1, 0.5, "melodic");
    synth.scheduleControl({ kind: "cc", controller: 10, value: 0, track: "Keys", channel: 0 }, 0.4, "melodic");
    synth.scheduleControl({ kind: "pitch_bend", value: 8191, track: "Keys", channel: 0 }, 0.4, "melodic");
    synth.cancelAfter(0.3);
    assert.deepEqual(strip.panner.pan.events.at(-1), ["cancel", null, 0.3]);
    assert.deepEqual(strip.level.gain.events.at(-1), ["cancel", null, 0.3]);
    assert.deepEqual(voice.osc.detune.events.at(-1), ["cancel", null, 0.3]);
    ctx.currentTime = 0.35;
    synth.allNotesOff();
    assert.deepEqual(strip.panner.pan.events.slice(-2), [["cancel", null, 0.35], ["set", 0, 0.35]]);
    assert.deepEqual(strip.level.gain.events.slice(-2), [["cancel", null, 0.35], ["set", 1, 0.35]]);
    assert.deepEqual([strip.volume, strip.expression, strip.bend], [127, 127, 0]);
  });

  test("releasing a momentary pan sweep or ramp restores neutral at once", async () => {
    const { engine, ctx, timers } = build({ realSynth: true });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_pan_sweep");
    engine.pressPad("mel_ramp_up");
    ctx.currentTime = 0.6;
    timers.fire();
    const strip = engine.synth.strip("Keys", "melodic");
    assert.ok(strip.panner.pan.events.some(([kind, value, time]) => kind === "set" && time > 0.6 && Math.abs(value - panPosition(64)) > 0.05), "the sweep moves the pan ahead");
    const keys = [...engine.synth.voices].find((v) => v.note.note_id === "keys0");
    assert.ok(keys.osc.detune.events.some(([kind, value]) => kind === "set" && value > 0), "the ramp bends the sounding note");
    engine.releasePad("mel_pan_sweep");
    engine.releasePad("mel_ramp_up");
    const pan = strip.panner.pan.events;
    const cancelAt = pan.findLastIndex(([kind, , time]) => kind === "cancel" && time === 0.6);
    assert.ok(cancelAt >= 0, "future pan automation is cancelled");
    assert.ok(pan.slice(cancelAt).some(([kind, value, time]) => kind === "set" && time === 0.6 && Math.abs(value - panPosition(64)) < 1e-9), "pan returns to centre now");
    assert.equal(strip.bend, 0);
    const detune = keys.osc.detune.events;
    const lastCancel = detune.findLastIndex(([kind]) => kind === "cancel");
    assert.deepEqual(detune.slice(lastCancel + 1).filter(([, , time]) => time === 0.6).at(-1), ["set", 0, 0.6]);
  });

  test("stop mid-ramp leaves no bend or pan behind", async () => {
    const { engine, ctx, timers } = build({ realSynth: true });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_ramp_up");
    engine.pressPad("mel_pan_sweep");
    ctx.currentTime = 0.7;
    timers.fire();
    engine.stop();
    const strip = engine.synth.strip("Keys", "melodic");
    assert.deepEqual(strip.panner.pan.events.at(-1), ["set", 0, 0.7]);
    assert.deepEqual(strip.level.gain.events.at(-1), ["set", 1, 0.7]);
    assert.equal(strip.bend, 0);
  });

  test("a recorded ramp that ends at the loop end resets before the next lap", async () => {
    const ramp = fxSpan("ramp", "mel_ramp_up", 960, 1920);
    const { engine, ctx, timers, synth } = build({ sessionExtra: { fx_spans: [ramp] } });
    await engine.startAudio();
    engine.play();
    for (const time of [0.5, 1.0, 1.5, 1.9, 2.1]) {
      ctx.currentTime = time;
      timers.fire();
    }
    const end = START + 1920 * SPT;
    const bends = synth.controls.filter((c) => c.control.track === "Keys" && c.control.kind === "pitch_bend");
    const reset = bends.findIndex((c) => Math.abs(c.time - end) < 1e-9 && c.control.value === 0);
    assert.ok(reset >= 0, "bend 0 at the lap boundary");
    assert.ok(bends[reset - 1].control.value > 0, "the ramp was up before the boundary");
    const nextLap = synth.controls.findIndex((c) => c.time > end + 1e-9);
    assert.ok(nextLap === -1 || synth.controls.indexOf(bends[reset]) < nextLap);
    assert.ok(bends.filter((c) => c.time > end + 1e-9).every((c) => c.time >= START + (1920 + 960) * SPT - 1e-9), "no bend in lap 1 before the ramp");
  });
});

describe("C13: a melodic release never rings into a later Mute", () => {
  test("muteCutSamples finds the first later Mute on the note's track and group", () => {
    const timing = new Timing(480, 500000, 48000);
    const note = { note_id: "k", pitch: 60, start_tick: 0, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" };
    const mute = fxSpan("m", "mel_mute", 900, 1920, { scope: "track", track: "Keys" });
    assert.equal(muteCutSamples(note, "melodic", [mute], timing, EFFECTS), timing.sample(900));
    assert.equal(muteCutSamples(note, "melodic", [{ ...mute, track: "Bass" }], timing, EFFECTS), Infinity);
    assert.equal(muteCutSamples(note, "melodic", [{ ...mute, track: "stem:keys" }], timing, EFFECTS), Infinity);
    assert.equal(muteCutSamples(note, "melodic", [{ ...mute, start_tick: 0 }], timing, EFFECTS), Infinity);
    assert.equal(muteCutSamples(note, "melodic", [fxSpan("s", "mel_stutter", 900, 1920)], timing, EFFECTS), Infinity);
  });

  test("a cut melodic voice fades to zero at the cut and stops there", () => {
    const ctx = new FakeAudioContext({ sampleRate: 48000 });
    const synth = new SynthVoices(ctx);
    const note = { note_id: "k", pitch: 60, start_tick: 0, duration_tick: 480, velocity: 90, channel: 0, track: "Keys" };
    const voice = synth.scheduleNote(note, 1.0, 0.5, "melodic", { cutSeconds: 0.52 });
    const events = voice.env.gain.events;
    assert.deepEqual(events.at(-1), ["ramp", 0, 1.52]);
    const peak = (0.5 * 0.22 * 90) / 127;
    const fadeStart = events.at(-2);
    assert.ok(Math.abs(fadeStart[2] - 1.516) < 1e-9);
    assert.ok(Math.abs(fadeStart[1] - adsrLevel(0.516 * 48000, 0.5 * 48000, 48000) * peak) < 1e-12);
    assert.ok(events.every(([, , time]) => time <= 1.52 + 1e-12));
    assert.ok(Math.abs(voice.osc.stoppedAt - 1.52) < 1e-12);
    const full = synth.scheduleNote(note, 2.0, 0.5, "melodic");
    assert.ok(Math.abs(full.osc.stoppedAt - (2.5 + ADSR.release + 0.01)) < 1e-12);
    assert.equal(synth.scheduleNote(note, 3.0, 0.5, "melodic", { cutSeconds: 0 }), null);
  });

  test("the engine cuts a melodic note at a later recorded Mute", async () => {
    const mute = fxSpan("m", "mel_mute", 900, 1920, { scope: "track", track: "Keys" });
    const { engine, ctx, timers, synth } = build({ sessionExtra: { fx_spans: [mute] } });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    const keys = synth.notes.find((n) => n.note.note_id === "keys0");
    assert.ok(Math.abs(keys.cutSeconds - 900 * SPT) < 1e-9);
    assert.equal(keys.lap, 0);
  });
});

describe("C19: live retriggers choke the sustained original", () => {
  test("live Stutter chokes the sounding Keys voice at once", async () => {
    const { engine, ctx, timers } = build({ realSynth: true });
    await engine.startAudio();
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    const original = [...engine.synth.voices].find((v) => v.note.note_id === "keys0");
    assert.ok(original.stopAt > 0.9, "the original would ring to its end");
    engine.pressPad("mel_stutter");
    assert.ok(original.stopAt <= 0.5 + 0.006, `choked at once: ${original.stopAt}`);
    const drums = [...engine.synth.voices].filter((v) => v.group === "percussion" && v.start <= 0.5 && v.stopAt > 0.5);
    assert.ok(drums.every((v) => v.stopAt > 0.5 + 0.006), "other voices keep sounding");
    ctx.currentTime = 0.6;
    timers.fire();
    assert.ok([...engine.synth.voices].some((v) => v.note.note_id.startsWith("keys0~live~")), "retriggers play");
  });
});

describe("C15: client persistence and bake ordering", () => {
  test("a recorded hold plays once, never as both a live and a persisted span", async () => {
    const { engine, ctx, timers } = build({ responses: { "/api/ops": echoOps() } });
    await engine.startAudio();
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_short");
    ctx.currentTime = 0.9;
    timers.fire();
    engine.releasePad("mel_short");
    assert.equal(engine.released.length, 0);
    const spans = engine.spansForLap(0).filter((s) => s.effect === "mel_short");
    assert.deepEqual(spans.map((s) => s.fx_id), ["rec-1"]);
    await engine.pending;
    assert.deepEqual(engine.spansForLap(0).map((s) => s.fx_id), ["rec-1"]);
  });

  test("an earlier save keeps later optimistic spans until their own save lands", async () => {
    const replies = [];
    const responses = { "/api/ops": () => new Promise((resolve) => replies.push(resolve)) };
    const { engine, ctx, timers, fetchLog } = build({ responses });
    await engine.startAudio();
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.3;
    timers.fire();
    engine.pressPad("mel_short");
    ctx.currentTime = 0.5;
    engine.releasePad("mel_short");
    engine.pressPad("perc_short");
    ctx.currentTime = 0.7;
    engine.releasePad("perc_short");
    assert.deepEqual(engine.persistedSpans.map((s) => s.fx_id), ["rec-1", "rec-2"]);
    await flush();
    const first = JSON.parse(fetchLog.find((e) => e.url === "/api/ops").init.body).ops[0].fx_span;
    replies[0](ok({ notes: session().notes, fx_spans: [first], state_digest: "digest-1", op_count: 1 }));
    await flush();
    assert.deepEqual(engine.persistedSpans.map((s) => s.fx_id).sort(), ["rec-1", "rec-2"], "rec-2 survives rec-1's reply");
    assert.equal(engine.worklet.posted("spans").filter((m) => m.lap === null).at(-1).spans.length, 2);
    const second = JSON.parse(fetchLog.filter((e) => e.url === "/api/ops")[1].init.body);
    assert.equal(second.expected_digest, "digest-1");
    replies[1](ok({ notes: session().notes, fx_spans: [first, second.ops[0].fx_span], state_digest: "digest-2", op_count: 2 }));
    await engine.pending;
    assert.deepEqual(engine.persistedSpans.map((s) => s.fx_id), ["rec-1", "rec-2"]);
    assert.equal(engine.optimistic.size, 0);
  });

  test("a 409 reloads the session and the next recording saves", async () => {
    const other = fxSpan("elsewhere", "perc_chop", 0, 480);
    let conflict = true;
    const echo = echoOps([other]);
    const responses = {
      "/api/ops": async (init) =>
        conflict
          ? { ok: false, status: 409, json: async () => ({ error: "state digest mismatch", state_digest: "digest-9" }) }
          : echo(init),
      "/api/session": async () => ok(session({ fx_spans: [other], state_digest: "digest-9", op_count: 1 })),
    };
    const { engine, ctx, timers, fetchLog } = build({ responses });
    await engine.startAudio();
    const errors = [];
    const reloads = [];
    const failures = [];
    engine.on("error", (e) => errors.push(e));
    engine.on("reloaded", (e) => reloads.push(e));
    engine.on("persist-failed", (e) => failures.push(e));
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("mel_short");
    ctx.currentTime = 0.7;
    engine.releasePad("mel_short");
    await engine.pending;
    assert.equal(engine.playing, true, "playback carries on");
    assert.equal(engine.stateDigest, "digest-9");
    assert.deepEqual(engine.persistedSpans.map((s) => s.fx_id), ["elsewhere"]);
    assert.equal(errors.at(-1).message, "Session changed elsewhere; reloaded.");
    assert.equal(reloads.length, 1);
    assert.equal(failures[0].conflict, true);
    assert.deepEqual(engine.worklet.posted("spans").filter((m) => m.lap === null).at(-1).spans.map((s) => s.fx_id), ["elsewhere"]);
    assert.equal((await engine.settle()).ok, false);
    conflict = false;
    engine.pressPad("perc_short");
    ctx.currentTime = 0.9;
    engine.releasePad("perc_short");
    await engine.pending;
    const last = JSON.parse(fetchLog.filter((e) => e.url === "/api/ops").at(-1).init.body);
    assert.equal(last.expected_digest, "digest-9");
    assert.deepEqual(engine.persistedSpans.map((s) => s.fx_id), ["elsewhere", "rec-2"]);
    assert.deepEqual(await engine.settle(), { ok: true, error: null });
  });

  test("a failed save rolls the worklet and the UI back, and bakes wait for saves", async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const responses = { "/api/ops": async () => (await gate, { ok: false, status: 500, json: async () => ({ error: "boom" }) }) };
    const { engine, ctx, timers } = build({ responses });
    await engine.startAudio();
    const failed = [];
    engine.on("persist-failed", (e) => failed.push(e));
    engine.setRecordArmed(true);
    engine.play();
    ctx.currentTime = 0.5;
    timers.fire();
    engine.pressPad("perc_short");
    ctx.currentTime = 0.8;
    engine.releasePad("perc_short");
    let settled = null;
    engine.settle().then((result) => (settled = result));
    await flush();
    assert.equal(settled, null, "a bake waits while a save is pending");
    release();
    await flush();
    assert.equal(settled.ok, false);
    assert.match(settled.error.message, /boom/);
    assert.equal(failed.length, 1);
    assert.deepEqual(engine.persistedSpans, []);
    assert.deepEqual(engine.worklet.posted("spans").filter((m) => m.lap === null).at(-1).spans, []);
    assert.deepEqual(await engine.settle(), { ok: true, error: null }, "the failure is reported once");
  });
});

describe("C9: Web MIDI Out silences queued notes and MIDI In survives unplugging", () => {
  function bridgeWithPort({ clear = true } = {}) {
    const access = new FakeMidiAccess();
    const out = access.addOutput("o", "Synth");
    out.clears = 0;
    if (clear) {
      out.clear = function () {
        this.clears += 1;
        this.sent.push({ clear: true });
      };
    }
    let now = 1000;
    const bridge = new WebMidiBridge({ spec, requestMIDIAccess: async () => access, now: () => now });
    return { access, out, bridge, setNow: (value) => (now = value) };
  }

  test("allNotesOff silences sounding and queued notes, clears the port and resets controls", async () => {
    const { out, bridge } = bridgeWithPort();
    await bridge.connect();
    bridge.selectOutput("o");
    bridge.sendNoteOn(0, 60, 100, 1100); // Queued: starts later.
    bridge.sendNoteOff(0, 60, 1600);
    bridge.sendNoteOn(1, 62, 90, 900); // Sounding now.
    bridge.sendNoteOff(1, 62, 1500);
    bridge.sendNoteOn(2, 64, 90, 900); // Already over.
    bridge.sendNoteOff(2, 64, 950);
    out.sent.length = 0;
    bridge.allNotesOff(null, 1000);
    assert.deepEqual(out.sent[0], { clear: true });
    const offs = out.sent.filter((m) => m.bytes && (m.bytes[0] & 0xf0) === 0x80).map((m) => m.bytes);
    assert.deepEqual(offs, [[0x80, 60, 0], [0x81, 62, 0]]);
    assert.equal(out.sent.filter((m) => m.bytes?.[1] === 123).length, 16);
    assert.ok(out.sent.some((m) => m.bytes?.[0] === 0xe1 && m.bytes[1] === 0 && m.bytes[2] === 64));
    assert.deepEqual(bridge.sounding, []);
  });

  test("clearQueued keeps Note Offs of sounding notes and drops unstarted ones", async () => {
    const { out, bridge } = bridgeWithPort();
    await bridge.connect();
    bridge.selectOutput("o");
    bridge.sendNoteOn(0, 60, 100, 1100);
    bridge.sendNoteOff(0, 60, 1600);
    bridge.sendNoteOn(1, 62, 90, 900);
    bridge.sendNoteOff(1, 62, 1500);
    out.sent.length = 0;
    assert.equal(bridge.clearQueued(1000), true);
    assert.deepEqual(out.sent, [{ clear: true }, { bytes: [0x81, 62, 0], timestamp: 1500 }]);
    assert.deepEqual(bridge.sounding.map((e) => e.pitch), [62]);
    // Only some channels: the others keep their Note Offs, the given ones stop now.
    bridge.sendNoteOn(9, 36, 100, 990);
    bridge.sendNoteOff(9, 36, 1300);
    out.sent.length = 0;
    bridge.allNotesOff([9], 1000);
    assert.deepEqual(out.sent.slice(0, 4), [
      { clear: true },
      { bytes: [0x81, 62, 0], timestamp: 1500 },
      { bytes: [0xb9, 64, 0], timestamp: 1000 },
      { bytes: [0x89, 36, 0], timestamp: 1000 },
    ]);
    const plain = bridgeWithPort({ clear: false });
    await plain.bridge.connect();
    plain.bridge.selectOutput("o");
    assert.equal(plain.bridge.clearQueued(1000), false, "no clear(): nothing is dropped");
  });

  test("stop, panic, live Mute and live re-evaluation reach a clearing port", async () => {
    const { engine, ctx, timers } = build();
    const { access, out } = bridgeWithPort();
    await engine.startAudio();
    await engine.connectMidi({ requestMIDIAccess: async () => access });
    engine.midi.now = () => 5000 + ctx.currentTime * 1000;
    engine.midi.selectOutput("o");
    engine.setInternalAudio(false);
    engine.setMidiOut(true);
    engine.play();
    assert.ok(out.sent.some((m) => m.bytes?.[0] === 0x99 && m.bytes[1] === 36), "the first kick is queued");
    // Live re-evaluation: Octave down re-sends queued Keys notes an octave lower.
    ctx.currentTime = 0.97;
    timers.fire();
    assert.ok(out.sent.some((m) => m.bytes?.[0] === 0x90 && m.bytes[1] === 64), "keys1 queued at its pitch");
    engine.pressPad("mel_octave_down");
    const clearAt = out.sent.findLastIndex((m) => m.clear);
    assert.ok(clearAt >= 0, "the queue is cleared");
    const after = out.sent.slice(clearAt + 1);
    assert.ok(after.some((m) => m.bytes?.[0] === 0x90 && m.bytes[1] === 52), "keys1 re-sent an octave down");
    assert.ok(!after.some((m) => m.bytes?.[0] === 0x90 && m.bytes[1] === 64), "the old pitch is gone");
    engine.releasePad("mel_octave_down");
    // Live Mute: drums stop now, Keys keeps its Note Off.
    ctx.currentTime = 1.2;
    timers.fire();
    out.sent.length = 0;
    engine.pressPad("perc_mute");
    const stamp = 5000 + 1200;
    assert.ok(out.sent.some((m) => m.clear));
    assert.ok(!out.sent.some((m) => m.bytes?.[0] === 0x99 && m.timestamp >= stamp), "no drum Note On after the Mute");
    // Releasing Octave down put keys1 back at its own pitch; its Note Off is kept.
    assert.ok(out.sent.some((m) => m.bytes?.[0] === 0x80 && m.bytes[1] === 64 && m.timestamp > stamp), "Keys still ends on time");
    engine.releasePad("perc_mute");
    // Stop in the middle of the lookahead: everything queued is dropped and silenced.
    ctx.currentTime = 1.5;
    timers.fire();
    out.sent.length = 0;
    engine.stop();
    assert.deepEqual(out.sent[0], { clear: true });
    assert.ok(out.sent.some((m) => m.bytes?.[0] === 0xb9 && m.bytes[1] === 123));
    assert.deepEqual(engine.midi.sounding, []);
    out.sent.length = 0;
    engine.panic();
    assert.deepEqual(out.sent[0], { clear: true });
  });

  test("unplugging one of two inputs keeps a pad the other still holds", async () => {
    const access = new FakeMidiAccess();
    const a = access.addInput("a", "Pad A");
    const events = [];
    const bridge = new WebMidiBridge({
      spec,
      requestMIDIAccess: async () => access,
      onPadPress: (id) => events.push(["press", id]),
      onPadRelease: (id) => events.push(["release", id]),
    });
    await bridge.connect();
    const b = access.addInput("b", "Pad B");
    a.onmidimessage({ data: new Uint8Array([0x99, 53, 100]) });
    b.onmidimessage({ data: new Uint8Array([0x99, 53, 100]) });
    b.onmidimessage({ data: new Uint8Array([0x99, 54, 100]) });
    access.remove("a");
    assert.equal(a.onmidimessage, null, "the unplugged input loses its listener");
    assert.deepEqual(events.filter(([kind]) => kind === "release"), [], "b still holds both pads");
    access.remove("b");
    assert.deepEqual(events.filter(([kind]) => kind === "release").map(([, id]) => id).sort(), ["perc_chop", "perc_mute"]);
    assert.equal(bridge.held.size, 0);
  });
});

describe("C10: MIDI Bass and WAV Bass stay apart", () => {
  test("stem targets match one stem; bare MIDI names never reach a stem", () => {
    const bass = { stem_id: "bass", name: "Bass", group: "melodic" };
    const span = (track) => fxSpan("m", "mel_mute", 0, 480, { scope: "track", track });
    assert.equal(stemTargetedBy(bass, span("stem:bass")), true);
    assert.equal(stemTargetedBy({ ...bass, stem_id: "bass-2" }, span("stem:bass")), false);
    assert.equal(stemTargetedBy(bass, span("Bass")), true, "legacy bare names still work");
    assert.equal(stemTargetedBy(bass, span("Bass"), new Set(["Bass"])), false, "unless a MIDI track has that name");
    assert.equal(stemTargetedBy(bass, span("stem:bass"), new Set(["Bass"])), true);
    const left = new Float32Array(48000).fill(0.5);
    const timing = new Timing(480, 500000, 48000);
    const chain = (track) =>
      new StemFxChain({ ...bass, left, right: left }, spec.effects, timing, { midiTracks: ["Bass"] }).setSpans([span(track)]);
    assert.equal(chain("Bass").active.length, 0);
    assert.equal(chain("stem:bass").active.length, 1);
  });

  test("the engine sends MIDI track names to the worklet and stem spans skip MIDI", async () => {
    const notes = [...session().notes, { note_id: "b", pitch: 40, start_tick: 0, duration_tick: 400, velocity: 90, channel: 1, track: "Bass" }];
    const { engine } = build({
      sessionExtra: { notes, tracks: [{ name: "Drums" }, { name: "Keys" }, { name: "Bass" }], track_groups: { Drums: "percussion", Keys: "melodic", Bass: "melodic" } },
    });
    await engine.startAudio();
    assert.deepEqual(engine.worklet.posted("config").at(-1).midi_tracks, ["Bass", "Drums", "Keys"]);
    const base = engine.fx.evaluate(notes, [], engine.trackGroups, 480, { digest: false });
    const onStem = engine.fx.evaluate(notes, [fxSpan("m", "mel_mute", 0, 1920, { scope: "track", track: "stem:bass" })], engine.trackGroups, 480, { digest: false });
    assert.deepEqual(onStem.notes, base.notes);
    const onMidi = engine.fx.evaluate(notes, [fxSpan("m", "mel_mute", 0, 1920, { scope: "track", track: "Bass" })], engine.trackGroups, 480, { digest: false });
    assert.ok(!onMidi.notes.some((n) => n.track === "Bass"));
  });
});

const PYTHON_WAV = `
import base64, json, math, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from synthetic_wav import wav_bytes
from music_lab.wav_render import read_wav_stereo_f32
path = Path(tempfile.mkdtemp()) / "five.wav"
data = wav_bytes([0.0, 0.1, 0.2, 0.3, 0.4], rate=16000)
path.write_bytes(data)
left, _ = read_wav_stereo_f32(path, 8000)
inf = wav_bytes([0.5, math.inf, -math.inf, math.nan], bits=32, code=3)
json.dump({"five": base64.b64encode(data).decode(), "left": list(left), "inf": base64.b64encode(inf).decode()}, sys.stdout)
`;

describe("C17 and C18: WAV decoding edge cases match the renderer", () => {
  const buffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);

  test("half-frame resampling and infinite floats agree with Python", (t) => {
    const run = spawnSync("python3", ["-c", PYTHON_WAV, fileURLToPath(new URL("tests", ROOT))], {
      env: { ...process.env, PYTHONPATH: fileURLToPath(new URL("src", ROOT)) },
    });
    if (run.error) {
      t.skip("python3 is not available");
      return;
    }
    assert.equal(run.status, 0, run.stderr.toString());
    const expected = JSON.parse(run.stdout.toString());
    const five = decodeWavStereo(buffer(Buffer.from(expected.five, "base64")), 8000);
    assert.equal(expected.left.length, 3, "Python rounds 2.5 frames up");
    assert.equal(five.left.length, 3, "JS rounds 2.5 frames up");
    five.left.forEach((v, i) => assert.ok(Math.abs(v - expected.left[i]) < 1e-6));
    const inf = decodeWavStereo(buffer(Buffer.from(expected.inf, "base64")));
    assert.deepEqual(Array.from(inf.left), [0.5, 0, 0, 0]);
  });

  test("a truncated extensible fmt chunk is rejected", () => {
    const head = (tag) => Array.from(tag, (ch) => ch.charCodeAt(0));
    const u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
    const u16 = (v) => [v & 255, (v >> 8) & 255];
    // fmt claims 40 bytes but the file ends after 24 of them.
    const fmt = [...u16(0xfffe), ...u16(1), ...u32(8000), ...u32(32000), ...u16(4), ...u16(32), ...u16(22), ...u16(32), ...u32(0)];
    const body = [...head("WAVE"), ...head("fmt "), ...u32(40), ...fmt];
    const bytes = new Uint8Array([...head("RIFF"), ...u32(body.length), ...body]);
    assert.throws(() => decodeWavStereo(bytes.buffer), /extensible/);
  });
});
