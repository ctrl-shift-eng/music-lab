// Bit-for-bit parity between punch_fx_engine.mjs and the Python golden vectors.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  canonicalJson,
  compareText,
  createPunchFxEngine,
  floorDiv,
  mergeLiveSpans,
  mulberry32,
  mulberry32Float,
  orderedSpans,
  sha256Hex,
  splitLoopHold,
} from "../../src/music_lab/web/js/punch_fx_engine.mjs";

const DATA = new URL("../../src/music_lab/data/", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("punch_fx_spec.json", DATA), "utf8"));
const golden = JSON.parse(readFileSync(new URL("punch_fx_golden.json", DATA), "utf8"));
const engine = createPunchFxEngine(spec);

test("golden file covers the spec version and every effect", () => {
  assert.equal(golden.schema, "music-lab.punch-fx-golden");
  assert.equal(golden.spec_version, spec.version);
  assert.equal(golden.prng.length, 6);
  assert.equal(golden.cases.length, 36);
  const covered = new Set(golden.cases.flatMap((c) => c.fx_spans.map((s) => s.effect)));
  for (const effect of spec.effects) assert.ok(covered.has(effect.id), effect.id);
});

test("mulberry32 matches every golden PRNG sample", () => {
  for (const sample of golden.prng) {
    const next = mulberry32(sample.seed);
    const values = sample.uint32.map(() => next());
    assert.deepEqual(values, sample.uint32, `seed ${sample.seed}`);
    assert.deepEqual(values.map(mulberry32Float), sample.float, `seed ${sample.seed} floats`);
  }
});

test("mulberry32 matches the spec reference implementation", () => {
  // The reference_js string from the spec, as a plain function.
  function reference(a) {
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
  }
  for (const seed of [0, 1, 1234, 0x7fffffff, 0x80000000, 0xffffffff]) {
    const ours = mulberry32(seed);
    const theirs = reference(seed);
    for (let i = 0; i < 64; i += 1) assert.equal(ours(), theirs());
  }
});

for (const testCase of golden.cases) {
  test(`golden case ${testCase.name}`, () => {
    const notes = golden.fixtures[testCase.fixture];
    const result = engine.evaluate(notes, testCase.fx_spans, testCase.track_groups, testCase.ppq);
    assert.deepEqual(
      result.notes.map((n) => ({ ...n })),
      testCase.expected.notes,
    );
    assert.deepEqual(
      result.controls.map((c) => ({ ...c })),
      testCase.expected.controls,
    );
    assert.equal(result.digest, testCase.expected.digest);
  });
}

test("span input order does not change the result", () => {
  const testCase = golden.cases.find((c) => c.name === "stack_percussion");
  const notes = golden.fixtures[testCase.fixture];
  const reversed = [...testCase.fx_spans].reverse();
  const result = engine.evaluate([...notes].reverse(), reversed, {}, testCase.ppq);
  assert.equal(result.digest, testCase.expected.digest);
});

test("sha256Hex matches node:crypto", () => {
  for (const text of ["", "abc", "x".repeat(55), "y".repeat(56), "z".repeat(64), "Grüße ~ 音"]) {
    assert.equal(sha256Hex(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
});

test("canonicalJson sorts keys by code point and rejects floats", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: "x", c: null }] }), '{"a":[2,{"c":null,"d":"x"}],"b":1}');
  assert.throws(() => canonicalJson({ a: 0.5 }));
  assert.ok(compareText("Z", "a") < 0);
  assert.ok(compareText("\uffff", "\u{1F600}") < 0);
});

test("floorDiv matches Python floor division", () => {
  assert.equal(floorDiv(7, 2), 3);
  assert.equal(floorDiv(-7, 2), -4);
  assert.equal(floorDiv(-8, 2), -4);
  assert.equal(floorDiv(0, 5), 0);
});

test("evaluate validates input like the Python engine", () => {
  const note = { note_id: "n", pitch: 60, start_tick: 0, duration_tick: 10, velocity: 90, channel: 0, track: "Keys" };
  assert.throws(() => engine.evaluate([note, note], []), /duplicate note_id/);
  assert.throws(() => engine.evaluate([note], [], {}, 0), /invalid ppq/);
  assert.throws(() => engine.evaluate([note], [], { Keys: "brass" }), /invalid track group/);
  const span = { fx_id: "a", effect: "mel_mute", group: "melodic", scope: "group", start_tick: 0, end_tick: 10, seed: 1 };
  assert.throws(() => engine.evaluate([note], [span, span]), /duplicate fx_id/);
  assert.throws(() => engine.evaluate([note], [{ ...span, group: "percussion" }]), /does not match/);
  assert.throws(() => engine.evaluate([note], [{ ...span, end_tick: 0 }]), /end_tick/);
  assert.throws(() => engine.evaluate([note], [{ ...span, scope: "track" }]), /invalid track/);
  assert.throws(() => engine.evaluate([{ ...note, velocity: 0 }], []), /velocity/);
});

test("track group heuristics follow the spec", () => {
  assert.equal(engine.defaultTrackGroup("Lead Synth"), "melodic");
  assert.equal(engine.defaultTrackGroup("Drum Loop"), "percussion");
  assert.equal(engine.defaultTrackGroup("hihats-2"), "percussion");
  assert.equal(engine.defaultTrackGroup("Keys", [9]), "percussion");
  assert.equal(engine.effectForMidiNote(53).id, "perc_mute");
  assert.equal(engine.effectForMidiNote(76).id, "mel_random_leap");
  assert.equal(engine.effectForMidiNote(52), null);
});

test("splitLoopHold handles plain, wrapped and full-lap holds", () => {
  assert.deepEqual(splitLoopHold(480, 960, 480, 0, 3840), [[480, 960]]);
  assert.deepEqual(splitLoopHold(3600, 240, 480, 0, 3840), [[3600, 3840], [0, 240]]);
  assert.deepEqual(splitLoopHold(3600, 3840, 240, 0, 3840), [[3600, 3840]]);
  assert.deepEqual(splitLoopHold(100, 100, 3840, 0, 3840), [[0, 3840]]);
  assert.deepEqual(splitLoopHold(100, 100, 0, 0, 3840), []);
  // A hold just short of a full lap never overlaps its own start.
  assert.deepEqual(splitLoopHold(2000, 1999, 3839, 0, 3840), [[2000, 3840], [0, 1999]]);
});

test("mergeLiveSpans adds live holds in canonical order with Mute priority intact", () => {
  const persisted = [
    { fx_id: "p", effect: "mel_repeat_3", group: "melodic", scope: "group", start_tick: 900, end_tick: 3000, seed: 1 },
  ];
  const merged = mergeLiveSpans(persisted, [
    { fxId: "1", effectId: "mel_mute", group: "melodic", scope: "group", seed: 5, startTick: 1500, endTick: 2100 },
    { fxId: "2", effectId: "mel_short", group: "melodic", scope: "track", track: "Keys", seed: 6, startTick: 0, endTick: 0 },
  ]);
  assert.deepEqual(merged.map((s) => s.fx_id), ["p", "live~1"]);
  assert.deepEqual(merged, orderedSpans(merged));
  const notes = golden.fixtures.two_bars_480;
  const result = engine.evaluate(notes, merged, {}, 480);
  for (const note of result.notes) {
    if (engine.defaultTrackGroup(note.track) === "melodic" && note.channel !== 9) {
      assert.ok(note.start_tick < 1500 || note.start_tick >= 2100, note.note_id);
    }
  }
});
