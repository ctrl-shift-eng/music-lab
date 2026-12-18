// Council Round 3 regressions for the live engine, synth and target naming
// (C9, C13, C19, C22, C25, C31, C32).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { stemTargetedBy } from "../../src/music_lab/web/js/stem_dsp_kernel.mjs";
import { SynthVoices, spanTargetsNote } from "../../src/music_lab/web/js/synth_voices.mjs";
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

describe("C9: a recorded Mute lifts MIDI Out's sustain pedal", () => {
  const sustainSession = {
    notes: [{ note_id: "k", pitch: 60, start_tick: 150, duration_tick: 900, velocity: 90, channel: 0, track: "Keys" }],
    controls: [{ tick: 0, track: "Keys", channel: 0, kind: "cc", controller: 64, value: 127 }],
    tracks: [{ name: "Keys" }],
    track_groups: { Keys: "melodic" },
    fx_spans: [fxSpan("m", "mel_mute", 384, 800, { scope: "track", track: "Keys" })],
  };

  test("CC64 0 at the Mute start and the source pedal back at its end", async () => {
    const built = await midiEngine({ sessionExtra: sustainSession });
    const { engine, out } = built;
    engine.play({ fromTick: 120 });
    advance(built, timeOf(1000, 120));
    const pedal = out.sent.filter((m) => isCc(m, 0, 64));
    assert.ok(pedal.some((m) => m.bytes[2] === 127 && near(m.timestamp, stampOf(timeOf(120, 120)))), "play chases the pedal");
    assert.ok(out.sent.some((m) => isNoteOn(m, 0, 60) && near(m.timestamp, stampOf(timeOf(150, 120)))));
    assert.ok(out.sent.some((m) => isNoteOff(m, 0, 60) && near(m.timestamp, stampOf(timeOf(384, 120)))), "the Mute ends the note");
    const at384 = pedal.filter((m) => near(m.timestamp, stampOf(timeOf(384, 120))));
    assert.deepEqual(at384.map((m) => m.bytes[2]), [0], "the pedal lifts at the Mute start");
    const at800 = pedal.filter((m) => near(m.timestamp, stampOf(timeOf(800, 120))));
    assert.deepEqual(at800.map((m) => m.bytes[2]), [127], "the source pedal comes back at the Mute end");
  });

  test("play from inside the Mute and a lap wrap into it chase CC64 0", async () => {
    const inside = await midiEngine({ sessionExtra: sustainSession });
    inside.engine.play({ fromTick: 500 });
    const chased = inside.out.sent.filter((m) => isCc(m, 0, 64));
    assert.deepEqual(chased.map((m) => m.bytes[2]), [0], "play inside the Mute keeps the pedal up");

    const wrap = await midiEngine({
      sessionExtra: { ...sustainSession, fx_spans: [fxSpan("m", "mel_mute", 0, 400, { scope: "track", track: "Keys" })] },
    });
    wrap.engine.play({ fromTick: 1500 });
    advance(wrap, timeOf(1950, 1500));
    const atWrap = wrap.out.sent.filter((m) => isCc(m, 0, 64) && near(m.timestamp, stampOf(timeOf(1920, 1500))));
    assert.ok(atWrap.length && atWrap.every((m) => m.bytes[2] === 0), "the wrap into the Mute lifts the pedal");
    assert.ok(!wrap.out.sent.some((m) => isCc(m, 0, 64, 127) && m.timestamp >= stampOf(timeOf(1920, 1500)) - 1e-6), "and keeps it up");
  });

  test("the synth controls carry no sustain", () => {
    const { engine } = build({ sessionExtra: sustainSession });
    const entry = engine.performanceForLap(0);
    assert.ok(!entry.controls.some((c) => c.controller === 64 && c.track === null));
    assert.deepEqual(
      entry.midiControls.filter((c) => c.controller === 64).map((c) => [c.tick, c.value]),
      [[0, 127], [384, 0], [800, 127]],
    );
  });
});

describe("C13: cut spans are clipped to the loop before the lap shift", () => {
  const keys = (start, duration) => [{ note_id: "k", pitch: 67, start_tick: start, duration_tick: duration, velocity: 90, channel: 0, track: "Keys" }];

  test("a Mute outside the loop never cuts a note inside it", async () => {
    const built = build({
      sessionExtra: { fx_spans: [fxSpan("m", "mel_mute", 120, 240, { scope: "track", track: "Keys" })] },
    });
    built.engine.setLoop(960, 1920);
    await built.engine.startAudio();
    built.engine.play();
    advance(built, 0.5);
    const keys1 = built.synth.notes.find((n) => n.note.note_id === "keys1" && n.lap === 0);
    assert.ok(keys1, "keys1 plays");
    assert.equal(keys1.cutSeconds, Infinity, "no phantom cut at 1080");
  });

  test("a Mute running at the loop start cuts a release at the next lap's entry", async () => {
    const built = build({
      sessionExtra: {
        notes: keys(1800, 900),
        tracks: [{ name: "Keys" }],
        track_groups: { Keys: "melodic" },
        fx_spans: [fxSpan("m", "mel_mute", 240, 600, { scope: "track", track: "Keys" })],
      },
    });
    built.engine.setLoop(480, 1920);
    await built.engine.startAudio();
    built.engine.play();
    advance(built, timeOf(1850, 480));
    const note = built.synth.notes.find((n) => n.note.note_id === "k" && n.lap === 0);
    assert.ok(note, "the note plays in lap 0");
    assert.ok(near(note.cutSeconds, (1920 - 1800) * SPT, 1e-9), `cut at the loop end: ${note.cutSeconds}`);
  });

  test("cutSpansFor clips both laps", () => {
    const { engine } = build({ sessionExtra: { fx_spans: [fxSpan("m", "mel_mute", 240, 600)] } });
    engine.loop = { start: 480, end: 1920 };
    const entry = engine.performanceForLap(0);
    assert.deepEqual(
      engine.cutSpansFor(entry, 0).map((s) => [s.start_tick, s.end_tick]),
      [[480, 600], [1920, 2040]],
    );
    engine.loop = { start: 960, end: 1920 };
    const outside = build({ sessionExtra: { fx_spans: [fxSpan("m", "mel_mute", 120, 240)] } }).engine;
    outside.loop = { start: 960, end: 1920 };
    assert.deepEqual(outside.cutSpansFor(outside.performanceForLap(0), 0), []);
  });
});

describe("C19: a clock advance between press and refresh keeps the retrigger", () => {
  const PRESS = timeOf(384.96);

  test("the synth still plays the tick-384 Stutter retrigger", async () => {
    const built = build({ realSynth: true });
    const { engine, ctx } = built;
    await engine.startAudio();
    engine.play();
    advance(built, PRESS);
    engine.on("pads", ({ kind }) => {
      if (kind === "press") ctx.currentTime += QUANTUM;
    });
    engine.pressPad("mel_stutter");
    assert.ok(near(engine.currentTick(), 384.96 + QUANTUM / SPT), "the clock moved on by one quantum");
    const retrigger = [...engine.synth.voices].filter((v) => v.note.note_id === "keys0~live~1~384");
    assert.equal(retrigger.length, 1, "the retrigger at tick 384 plays once");
    assert.ok(near(retrigger[0].start, PRESS + QUANTUM, 1e-9), "it starts at the refresh");
    assert.ok(retrigger[0].stopAt > PRESS + QUANTUM + 0.01, "and it is not choked");
  });

  test("MIDI Out still retriggers it", async () => {
    const built = await midiEngine();
    const { engine, ctx, out } = built;
    engine.play();
    advance(built, PRESS);
    engine.on("pads", ({ kind }) => {
      if (kind === "press") ctx.currentTime += QUANTUM;
    });
    out.sent.length = 0;
    engine.pressPad("mel_stutter");
    const now = stampOf(PRESS + QUANTUM);
    const after = out.sent.slice(out.sent.findLastIndex((m) => m.clear) + 1);
    assert.ok(after.some((m) => isNoteOn(m, 0, 60) && near(m.timestamp, now)), "the retrigger starts at the refresh");
  });
});

describe("C22: stem overlay hits play on a neutral strip", () => {
  const collide = {
    notes: [0, 480, 960, 1440].map((tick, i) => ({
      note_id: `d${i}`, pitch: 36, start_tick: tick, duration_tick: 60, velocity: 100, channel: 9, track: "stem:drums",
    })),
    controls: [{ tick: 0, track: "stem:drums", channel: 9, kind: "cc", controller: 7, value: 0 }],
    tracks: [{ name: "stem:drums" }],
    track_groups: { "stem:drums": "percussion" },
    stems: [{ stem_id: "drums", name: "Drums loop", group: "percussion" }],
    stem_groups: { drums: "percussion" },
    fx_spans: [fxSpan("f", "perc_kick_snare_fill", 0, 1920, { scope: "track", track: "stem:drums" })],
  };

  test("CC7 0 on a MIDI track named stem:drums never silences the overlay", async () => {
    const built = build({ sessionExtra: collide, realSynth: true });
    const { engine } = built;
    await engine.startAudio();
    engine.play();
    advance(built, 1.5);
    const voices = [...engine.synth.voices];
    const overlay = voices.filter((v) => v.note.stem_target === "stem:drums");
    const midi = voices.filter((v) => !v.note.stem_target);
    assert.ok(overlay.length >= 4 && midi.length >= 2, `${overlay.length} overlay, ${midi.length} MIDI`);
    const midiStrip = engine.synth.strips.get("percussion\u0000stem:drums");
    assert.ok(midi.every((v) => v.strip === midiStrip), "MIDI hits use the track strip");
    assert.ok(midiStrip.level.gain.events.some(([kind, value]) => kind === "set" && value === 0), "CC7 0 silences the MIDI track");
    const neutral = engine.synth.overlayStrip("percussion");
    assert.ok(overlay.every((v) => v.strip === neutral), "overlay hits use the neutral strip");
    assert.notEqual(neutral, midiStrip);
    assert.deepEqual(neutral.level.gain.events, [], "no automation reaches the overlay strip");
    assert.equal(neutral.level.gain.value, 1);
    assert.ok(![...engine.synth.strips.values()].includes(neutral), "controlTracks never lists it");
    assert.ok(neutral.makeup.connections.some((c) => c.destination === engine.synth.busInput("percussion")));
  });
});

describe("C25: only escaped midi: targets decode", () => {
  const tracks = {
    notes: [
      { note_id: "a", pitch: 60, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 2, track: "midi:Lead" },
      { note_id: "b", pitch: 64, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 3, track: "Lead" },
    ],
    tracks: [{ name: "midi:Lead", group: "melodic", channel: 2, note_count: 1 }, { name: "Lead", group: "melodic", channel: 3, note_count: 1 }],
    track_groups: { "midi:Lead": "melodic", Lead: "melodic" },
  };

  test("encode and decode round trip and a legacy midi:Lead stays midi:Lead", () => {
    for (const name of ["Lead", "stem:bass", "midi:Lead", "midi:stem:x"]) assert.equal(decodeMidiTarget(encodeMidiTarget(name)), name);
    assert.equal(encodeMidiTarget("midi:Lead"), "midi:midi:Lead");
    assert.equal(decodeMidiTarget("midi:Lead"), "midi:Lead");
    assert.equal(decodeMidiTarget("midi:stem:bass"), "stem:bass");
    assert.equal(isMidiTarget("midi:Lead"), false);
    assert.equal(isMidiTarget("midi:midi:Lead"), true);
    assert.equal(targetLabel("midi:Lead"), "midi:Lead");
    assert.equal(targetLabel("midi:midi:Lead"), "midi:Lead (MIDI)");
    assert.deepEqual(strips(session(tracks)).map((s) => s.target), ["midi:midi:Lead", "Lead"]);
  });

  test("a legacy bare midi:Lead span reaches the MIDI track midi:Lead only", () => {
    const fx = createPunchFxEngine(spec);
    const lengths = (target) =>
      Object.fromEntries(
        fx
          .evaluate(tracks.notes, [fxSpan("m", "mel_mute", 960, 1920, { scope: "track", track: target })], tracks.track_groups, 480)
          .notes.map((n) => [n.track, n.duration_tick]),
      );
    assert.deepEqual(lengths("midi:Lead"), { "midi:Lead": 960, Lead: 1800 });
    assert.deepEqual(lengths("midi:midi:Lead"), { "midi:Lead": 960, Lead: 1800 });
    assert.deepEqual(lengths("Lead"), { "midi:Lead": 1800, Lead: 960 });
    const legacy = fxSpan("m", "mel_mute", 960, 1920, { scope: "track", track: "midi:Lead" });
    assert.equal(spanTargetsNote(legacy, tracks.notes[0], "melodic"), true);
    assert.equal(spanTargetsNote(legacy, tracks.notes[1], "melodic"), false);
    assert.equal(stemTargetedBy({ stem_id: "Lead", name: "Lead", group: "melodic" }, legacy), false);
    const { engine } = build({ sessionExtra: tracks });
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "midi:Lead" }), [2]);
    assert.deepEqual(engine.channelsFor({ group: "melodic", scope: "track", track: "Lead" }), [3]);
  });
});

describe("C31: an unrelated pad never chokes a released Stutter's tail", () => {
  const RELEASE = timeOf(580.4);
  const MUTE = timeOf(600.4);

  test("the synth tail rings on", async () => {
    const built = build({ realSynth: true });
    const { engine } = built;
    await engine.startAudio();
    engine.play();
    advance(built, timeOf(384.96));
    engine.pressPad("mel_stutter");
    advance(built, RELEASE, 0.02);
    engine.releasePad("mel_stutter");
    advance(built, timeOf(595), 0.02);
    const tail = [...engine.synth.voices].find((v) => v.note.note_id === "keys0~live~1~tail" && v.start <= MUTE && v.stopAt > MUTE);
    assert.ok(tail, "a Stutter tail sounds at the Mute press");
    assert.ok(tail.note.start_tick + tail.note.duration_tick === 900, "the tail runs to the original end");
    const stopAt = tail.stopAt;
    advance(built, MUTE, 0.02);
    engine.pressPad("perc_mute");
    assert.equal(tail.stopAt, stopAt, "the tail is not choked");
    assert.ok(tail.stopAt > timeOf(900), "it ends after tick 900");
    assert.equal(engine.released.length, 1, "the released hold stays while its tail sounds");
    advance(built, timeOf(1000), 0.02);
    assert.equal(engine.released.length, 0, "and goes once the tail ends");
  });

  test("the MIDI Out tail keeps its Note Off", async () => {
    const built = await midiEngine();
    const { engine, out } = built;
    engine.play();
    advance(built, timeOf(384.96));
    engine.pressPad("mel_stutter");
    advance(built, RELEASE, 0.02);
    engine.releasePad("mel_stutter");
    advance(built, MUTE, 0.02);
    const tail = engine.midi.sounding.find((e) => e.noteId === "keys0~live~1~tail" && e.offTime > stampOf(MUTE));
    assert.ok(tail, "a MIDI tail sounds at the Mute press");
    assert.ok(near(tail.offTime, stampOf(timeOf(900))), "it ends at tick 900");
    out.sent.length = 0;
    engine.pressPad("perc_mute");
    assert.ok(!out.sent.some((m) => isNoteOff(m, 0, tail.pitch) && near(m.timestamp, stampOf(MUTE))), "no early Note Off");
    assert.ok(near(tail.offTime, stampOf(timeOf(900))), "the tail still ends at 900");
    assert.ok(out.sent.some((m) => isNoteOff(m, 0, tail.pitch) && near(m.timestamp, stampOf(timeOf(900)))), "its Note Off is re-queued");
  });
});

describe("C32: a melodic-only session sends nothing on channel 10", () => {
  test("play, a lap wrap and melodic pads never touch channel index 9", async () => {
    const built = await midiEngine({
      sessionExtra: {
        notes: [{ note_id: "k", pitch: 60, start_tick: 0, duration_tick: 1800, velocity: 90, channel: 0, track: "Keys" }],
        tracks: [{ name: "Keys" }],
        track_groups: { Keys: "melodic" },
      },
    });
    const { engine, out } = built;
    engine.play();
    advance(built, 0.6);
    engine.pressPad("mel_pan_sweep");
    advance(built, 0.9);
    engine.pressPad("mel_mute");
    advance(built, 1.1);
    engine.releasePad("mel_mute");
    engine.releasePad("mel_pan_sweep");
    advance(built, 2.6);
    assert.ok(out.sent.some((m) => isCc(m, 0, 10)), "channel 1 gets its resets");
    assert.deepEqual(out.sent.filter((m) => m.bytes && (m.bytes[0] & 0x0f) === 9), [], "nothing on channel 10");
    assert.deepEqual(engine.midiChannels(engine.performanceForLap(1)), [0]);
  });
});
