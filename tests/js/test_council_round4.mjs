// Council Round 4 regressions for the live engine (C9, C31, C32, C33).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { SynthVoices } from "../../src/music_lab/web/js/synth_voices.mjs";
import { MusicLabAudioEngine } from "../../src/music_lab/web/js/audio_engine.mjs";
import { FakeAudioContext, FakeMidiAccess, FakeWorkletNode, ManualTimers } from "./helpers/fake_audio.mjs";

const ROOT = new URL("../../", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("src/music_lab/data/punch_fx_spec.json", ROOT), "utf8"));
const EFFECTS = new Map(spec.effects.map((effect) => [effect.id, effect]));
const SPT = 0.5 / 480; // Seconds per tick at 120 BPM, ppq 480.
const START = 0.06; // START_DELAY_SEC.
const QUANTUM = 128 / 48000; // One AudioWorklet render quantum at 48 kHz.

const timeOf = (tick, from = 0) => START + (tick - from) * SPT;
const stampOf = (time) => 5000 + time * 1000;
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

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

function build({ sessionExtra = {}, realSynth = false } = {}) {
  const ctx = new FakeAudioContext({ sampleRate: 48000 });
  const timers = new ManualTimers();
  const stub = new StubSynth();
  let ids = 0;
  const engine = new MusicLabAudioEngine({
    env: { isSecureContext: true, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode, navigator: {} },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }) }),
    createContext: () => ctx,
    createWorkletNode: (c) => new FakeWorkletNode(c),
    createSynth: realSynth ? (c) => new SynthVoices(c) : () => stub,
    timers,
    performanceNow: () => 5000 + ctx.currentTime * 1000,
    seedFactory: () => 1234,
    idFactory: () => `rec-${(ids += 1)}`,
    workletUrl: "/js/dsp_worklet.js",
  });
  engine.persist = false;
  engine.setSession(spec, session(sessionExtra));
  return { engine, ctx, timers, synth: stub };
}

/** Engine with MIDI Out only (internal audio off) on a fake clearing port. */
async function midiEngine({ sessionExtra = {}, realSynth = false } = {}) {
  const built = build({ sessionExtra, realSynth });
  const access = new FakeMidiAccess();
  const out = access.addOutput("o", "Synth");
  out.clear = function () {
    this.sent.push({ clear: true });
  };
  await built.engine.startAudio();
  await built.engine.connectMidi({ requestMIDIAccess: async () => access });
  built.engine.midi.now = () => 5000 + built.ctx.currentTime * 1000;
  built.engine.midi.selectOutput("o");
  built.engine.setInternalAudio(false);
  built.engine.setMidiOut(true);
  return { ...built, out };
}

function advance({ ctx, timers }, until, step = 0.05) {
  while (ctx.currentTime + step <= until + 1e-12) {
    ctx.currentTime += step;
    timers.fire();
  }
  ctx.currentTime = until;
  timers.fire();
}

const isCc = (m, channel, controller, value) =>
  m.bytes?.[0] === (0xb0 | channel) && m.bytes[1] === controller && (value === undefined || m.bytes[2] === value);
const isNoteOff = (m, channel, pitch) => m.bytes?.[0] === (0x80 | channel) && m.bytes[1] === pitch;
const isNoteOn = (m, channel, pitch) => m.bytes?.[0] === (0x90 | channel) && m.bytes[1] === pitch;

const ctxTime = ({ ctx }) => ctx.currentTime;

const onChannel = (channel) => (m) => m.bytes && (m.bytes[0] & 0x0f) === channel;
const sustainOn = (midiControls, channel) =>
  midiControls.filter((c) => c.channel === channel && c.kind === "cc" && c.controller === 64).map((c) => [c.tick, c.value]);

describe("C9: a Mute on a control-only track with generated hits lifts its pedal", () => {
  const controlOnly = (fx_spans) => ({
    notes: [],
    controls: [{ tick: 0, track: "Drums", channel: 9, kind: "cc", controller: 64, value: 127 }],
    tracks: [{ name: "Drums" }],
    track_groups: { Drums: "percussion" },
    fx_spans,
  });
  const fill = fxSpan("f", "perc_kick_snare_fill", 0, 960, { scope: "track", track: "Drums" });
  const mute = fxSpan("m", "perc_mute", 384, 800, { scope: "track", track: "Drums" });

  test("the lap's MIDI controls hold CC64 off over the Mute", () => {
    const { engine } = build({ sessionExtra: controlOnly([fill, mute]) });
    const entry = engine.performanceForLap(0);
    assert.ok(entry.perf.notes.some((n) => n.track === "Drums" && n.channel === 9), "the fill hits Drums on channel 10");
    assert.deepEqual(sustainOn(entry.midiControls, 9), [[0, 127], [384, 0], [800, 127]]);
  });

  test("MIDI Out sends CC64 0 at tick 384 and 127 back at 800", async () => {
    const built = await midiEngine({ sessionExtra: controlOnly([fill, mute]) });
    const { engine, out } = built;
    engine.play();
    advance(built, timeOf(1000));
    const pedal = out.sent.filter((m) => isCc(m, 9, 64));
    assert.deepEqual(pedal.filter((m) => near(m.timestamp, stampOf(timeOf(384)))).map((m) => m.bytes[2]), [0]);
    assert.deepEqual(pedal.filter((m) => near(m.timestamp, stampOf(timeOf(800)))).map((m) => m.bytes[2]), [127]);
  });

  test("a live track Mute silences channel 10 when only generated hits use it", async () => {
    const built = await midiEngine({
      sessionExtra: { ...controlOnly([fill]), controls: [] },
    });
    const { engine, out } = built;
    engine.play();
    advance(built, timeOf(384));
    out.sent.length = 0;
    engine.pressPad("perc_mute", { scope: "track", track: "Drums" });
    const now = stampOf(timeOf(384));
    assert.ok(out.sent.some((m) => isCc(m, 9, 64, 0) && near(m.timestamp, now)), "the pedal lifts on channel 10");
    assert.ok(out.sent.some((m) => isCc(m, 9, 123) && near(m.timestamp, now)), "All Notes Off on channel 10");
  });

  test("channelsFor reaches channels of performed notes and controls only", () => {
    const { engine } = build({ sessionExtra: controlOnly([]) });
    const hold = { group: "percussion", scope: "track", track: "Drums" };
    const hits = [{ note_id: "live~1~fill~0", pitch: 36, start_tick: 0, duration_tick: 60, velocity: 100, channel: 9, track: "Drums" }];
    assert.deepEqual(engine.channelsFor(hold), []);
    assert.deepEqual(engine.channelsFor(hold, { perfNotes: hits }), [9]);
    assert.deepEqual(engine.channelsFor(hold, { controls: engine.sourceControls }), [9]);
    assert.deepEqual(engine.channelsFor({ ...hold, track: "Other" }, { perfNotes: hits, controls: engine.sourceControls }), []);
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "group", track: null }, { perfNotes: hits }), []);
  });
});

describe("C32: channel 10 stays silent in a melodic-only session", () => {
  const melodicOnly = (fx_spans = []) => ({
    notes: [{ note_id: "k", pitch: 60, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 0, track: "Keys" }],
    tracks: [{ name: "Keys" }],
    track_groups: { Keys: "melodic" },
    fx_spans,
  });

  test("a recorded percussion group Mute invents no channel 10 mask", async () => {
    const built = await midiEngine({ sessionExtra: melodicOnly([fxSpan("m", "perc_mute", 384, 800)]) });
    const { engine, out } = built;
    assert.deepEqual(sustainOn(engine.performanceForLap(0).midiControls, 9), []);
    engine.play();
    advance(built, 2.6);
    assert.ok(out.sent.some((m) => isNoteOn(m, 0, 60)), "Keys plays");
    assert.deepEqual(out.sent.filter(onChannel(9)), [], "nothing on channel 10");
  });

  test("a stopped Hat Groove leaves no channel 10 resets for the next play", async () => {
    const built = await midiEngine({ sessionExtra: melodicOnly() });
    const { engine, out } = built;
    engine.play();
    advance(built, 0.3);
    engine.pressPad("perc_hat_groove");
    advance(built, 0.8);
    engine.releasePad("perc_hat_groove");
    advance(built, 0.9);
    assert.ok(out.sent.some(onChannel(9)), "the groove played on channel 10");
    engine.stop();
    assert.equal(engine.usedMidiChannels.size, 0, "stop forgets the channels");
    out.sent.length = 0;
    engine.play();
    advance(built, ctxTime(built) + 2.6);
    assert.ok(out.sent.some((m) => isNoteOn(m, 0, 60)), "Keys plays again");
    assert.deepEqual(out.sent.filter(onChannel(9)), [], "nothing on channel 10 after the replay");
  });

  test("MIDI Out off, a new output and a new session forget the channels", async () => {
    const built = await midiEngine({ sessionExtra: melodicOnly() });
    const { engine } = built;
    engine.usedMidiChannels.add(9);
    engine.setMidiOut(false);
    assert.equal(engine.usedMidiChannels.size, 0);
    engine.setMidiOut(true);
    engine.usedMidiChannels.add(9);
    engine.midi.selectOutput(null);
    assert.equal(engine.usedMidiChannels.size, 0, "clearing the output forgets them");
    engine.usedMidiChannels.add(9);
    engine.midi.selectOutput("o");
    assert.equal(engine.usedMidiChannels.size, 0, "a new output forgets them");
    engine.usedMidiChannels.add(9);
    engine.setSession(spec, session(melodicOnly()));
    assert.equal(engine.usedMidiChannels.size, 0, "a new session forgets them");
  });
});

describe("C31: an unrelated pad never chokes a released generator's hits", () => {
  test("a ringing fill shot survives a Stutter press", async () => {
    const built = build({ realSynth: true });
    const { engine } = built;
    await engine.startAudio();
    engine.play();
    advance(built, timeOf(100), 0.02);
    engine.pressPad("perc_kick_snare_fill");
    advance(built, timeOf(400), 0.02);
    const now = ctxTime(built);
    const ringing = [...engine.synth.voices].filter(
      (v) => v.note.note_id.startsWith("live~1~fill~") && v.start <= now && v.stopAt > now + 0.06,
    );
    assert.ok(ringing.length, "a fill shot rings at the release");
    engine.releasePad("perc_kick_snare_fill");
    advance(built, now + 0.05, 0.02);
    assert.equal(engine.released.length, 1, "the released fill stays while its shot rings");
    const stops = ringing.map((v) => v.stopAt);
    engine.pressPad("mel_stutter");
    assert.deepEqual(ringing.map((v) => v.stopAt), stops, "no fill shot is choked");
  });
});

describe("C33: a late-started note under a Mute ends at the Mute", () => {
  test("the recovered Stutter retrigger stops at tick 400", async () => {
    const built = build({
      realSynth: true,
      sessionExtra: { fx_spans: [fxSpan("m", "mel_mute", 400, 800, { scope: "track", track: "Keys" })] },
    });
    const { engine, ctx } = built;
    await engine.startAudio();
    engine.play();
    advance(built, timeOf(384.96));
    engine.on("pads", ({ kind }) => {
      if (kind === "press") ctx.currentTime += QUANTUM;
    });
    engine.pressPad("mel_stutter");
    const retrigger = [...engine.synth.voices].filter((v) => v.note.note_id === "keys0~live~1~384");
    assert.equal(retrigger.length, 1, "the retrigger plays");
    assert.ok(near(retrigger[0].start, timeOf(384.96) + QUANTUM, 1e-9), "it starts late");
    assert.ok(retrigger[0].stopAt <= timeOf(400) + 1e-9, `it ends by the Mute: ${retrigger[0].stopAt} > ${timeOf(400)}`);
  });

  test("a late note whose Mute has already begun is not scheduled", () => {
    const { engine } = build({ sessionExtra: { fx_spans: [fxSpan("m", "mel_mute", 400, 800)] } });
    engine.timing = { sampleRate: 48000, sample: (tick) => Math.round(tick * SPT * 48000) };
    engine.synth = new StubSynth();
    const note = { note_id: "n", pitch: 60, start_tick: 384, duration_tick: 100, velocity: 90, channel: 0, track: "Keys" };
    engine.dispatchNote(note, 0, engine.performanceForLap(0).spans, "synth", 0, 80 * SPT);
    assert.equal(engine.synth.notes.length, 0, "20 ticks late passes the Mute at 16");
    engine.dispatchNote(note, 0, engine.performanceForLap(0).spans, "synth", 0, 90 * SPT);
    assert.equal(engine.synth.notes.length, 1);
    assert.ok(near(engine.synth.notes[0].cutSeconds, 6 * SPT, 1e-6), `cut after 6 ticks: ${engine.synth.notes[0].cutSeconds}`);
  });
});
