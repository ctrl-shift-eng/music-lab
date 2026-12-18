// Pure workbench UI helpers: key map, readouts, badges, packing and span edits.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  TRANSPORT_KEYS,
  describeSpan,
  formatBytes,
  formatPosition,
  holdPieces,
  isTypingTarget,
  keyMap,
  meter,
  meterReadout,
  midiOnlyBadge,
  packSpans,
  padRows,
  scopeBadge,
  spanEditOp,
  strips,
} from "../../src/music_lab/web/js/workbench_model.mjs";

const spec = JSON.parse(readFileSync(new URL("../../src/music_lab/data/punch_fx_spec.json", import.meta.url), "utf8"));
const effects = new Map(spec.effects.map((effect) => [effect.id, effect]));

const session = {
  tracks: [
    { name: "Drums", group: "percussion", channel: 9, note_count: 48 },
    { name: "Bass", group: "melodic", channel: 0, note_count: 32 },
  ],
  stems: [
    { stem_id: "bass", name: "Bass", group: "melodic", channels: 1, duration_sec: 2, linked_midi_track: "Bass" },
    { stem_id: "pad-strings", name: "Pad Strings", group: "melodic", channels: 2, duration_sec: 2, linked_midi_track: null },
  ],
};

test("pad rows put 12 melodic pads over 12 percussion pads, in slot order", () => {
  const rows = padRows(spec);
  assert.deepEqual(rows.map((row) => row.group), ["melodic", "percussion"]);
  for (const row of rows) {
    assert.equal(row.pads.length, 12);
    assert.deepEqual(row.pads.map((pad) => pad.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  }
  assert.deepEqual(rows[0].pads.map((pad) => pad.midi_note), [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76]);
  assert.deepEqual(rows[1].pads.map((pad) => pad.midi_note), [53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]);
});

test("the key map covers both rows and never collides with transport keys", () => {
  const keys = keyMap(spec);
  assert.equal(keys.size, 24);
  assert.equal(keys.get("Digit1"), "mel_mute");
  assert.equal(keys.get("Equal"), "mel_random_leap");
  assert.equal(keys.get("KeyA"), "perc_mute");
  assert.equal(keys.get("Backslash"), "perc_random_kit");
  assert.equal(keys.get("KeyL"), "perc_short");
  for (const code of Object.keys(TRANSPORT_KEYS)) assert.equal(keys.has(code), false, code);
});

test("typing targets are text fields and selects, not buttons", () => {
  assert.equal(isTypingTarget({ tagName: "INPUT", type: "text" }), true);
  assert.equal(isTypingTarget({ tagName: "input", type: "number" }), true);
  assert.equal(isTypingTarget({ tagName: "SELECT" }), true);
  assert.equal(isTypingTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isTypingTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(isTypingTarget({ tagName: "BUTTON" }), false);
  assert.equal(isTypingTarget(null), false);
});

test("positions read Bar:Beat:16th from 1", () => {
  assert.equal(formatPosition(0, 480), "1:1:1");
  assert.equal(formatPosition(119, 480), "1:1:1");
  assert.equal(formatPosition(120, 480), "1:1:2");
  assert.equal(formatPosition(480, 480), "1:2:1");
  assert.equal(formatPosition(1920 + 960 + 360, 480), "2:3:4");
  assert.equal(formatPosition(1440, 480, [3, 4]), "2:1:1");
  assert.equal(formatPosition(240, 480, [6, 8]), "1:2:1");
  assert.deepEqual(meter(96), { bar: 384, beat: 96, sixteenth: 24, numerator: 4, denominator: 4 });
});

test("meter readouts pair the kit role with text", () => {
  assert.deepEqual(meterReadout(null), { state: "nominal", text: "-inf dB", label: "Nominal", percent: 0 });
  assert.deepEqual(meterReadout({ peak_dbfs: -30, state: "nominal" }), {
    state: "nominal",
    text: "-30.0 dB",
    label: "Nominal",
    percent: 50,
  });
  assert.equal(meterReadout({ peak_dbfs: -3, state: "hot" }).label, "Hot");
  const clip = meterReadout({ peak_dbfs: 1.5, state: "clip" });
  assert.equal(clip.label, "Clip");
  assert.equal(clip.percent, 100);
});

test("strips list MIDI tracks then WAV stems with their link state", () => {
  const list = strips(session);
  assert.deepEqual(list.map((s) => s.key), ["midi:Drums", "midi:Bass", "wav:bass", "wav:pad-strings"]);
  assert.equal(list[0].detail, "48 notes, ch 10");
  assert.equal(list[2].linked, "Bass");
  assert.equal(list[3].linked, null);
  assert.equal(list[3].target, "Pad Strings");
  assert.equal(list[3].detail, "2.0 s, stereo");
});

test("MIDI only badges follow the targeted bus or track", () => {
  const list = strips(session);
  const follow = effects.get("mel_follow");
  const leap = effects.get("mel_random_leap");
  const percFollow = effects.get("perc_follow");
  const stutter = effects.get("mel_stutter");
  const group = { scope: "group", target: null, stripList: list };
  assert.equal(midiOnlyBadge(follow, group), true);
  assert.equal(midiOnlyBadge(leap, group), true);
  assert.equal(midiOnlyBadge(percFollow, group), false);
  assert.equal(midiOnlyBadge(stutter, group), false);
  const onStem = { scope: "track", target: list[3], stripList: list };
  assert.equal(midiOnlyBadge(follow, onStem), true);
  const onLinked = { scope: "track", target: list[2], stripList: list };
  assert.equal(midiOnlyBadge(follow, onLinked), false);
  const onMidi = { scope: "track", target: list[1], stripList: list };
  assert.equal(midiOnlyBadge(follow, onMidi), false);
  const linkedOnly = strips({ ...session, stems: session.stems.slice(0, 1) });
  assert.equal(midiOnlyBadge(follow, { scope: "group", target: null, stripList: linkedOnly }), false);
});

test("packSpans keeps overlapping spans on separate rows", () => {
  const span = (fx_id, start_tick, end_tick) => ({ fx_id, start_tick, end_tick });
  const { placed, rows } = packSpans([span("c", 200, 300), span("a", 0, 100), span("b", 50, 250), span("d", 100, 150)]);
  assert.equal(rows, 2);
  assert.deepEqual(
    placed.map((p) => [p.span.fx_id, p.row]),
    [
      ["a", 0],
      ["b", 1],
      ["d", 0],
      ["c", 0],
    ],
  );
  assert.equal(packSpans([]).rows, 1);
});

test("holdPieces wraps a live hold around the loop", () => {
  assert.deepEqual(holdPieces(100, 100, 0, 1000), []);
  assert.deepEqual(holdPieces(100, 400, 0, 1000), [[100, 400]]);
  assert.deepEqual(holdPieces(900, 1200, 0, 1000), [
    [900, 1000],
    [0, 200],
  ]);
  assert.deepEqual(holdPieces(2100, 2300, 0, 1000), [[100, 300]]);
  assert.deepEqual(holdPieces(0, 5000, 0, 1000), [[0, 1000]]);
  assert.deepEqual(holdPieces(500, 700, 480, 960), [
    [500, 700],
  ]);
});

test("spanEditOp moves and resizes within the loop", () => {
  const span = { fx_id: "7", start_tick: 240, end_tick: 480 };
  assert.deepEqual(spanEditOp(span, "move", 120, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 360, end_tick: 600 });
  assert.deepEqual(spanEditOp(span, "move", -1000, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 0, end_tick: 240 });
  assert.deepEqual(spanEditOp(span, "move", 5000, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 1680, end_tick: 1920 });
  assert.deepEqual(spanEditOp(span, "start", -120, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 120, end_tick: 480 });
  assert.deepEqual(spanEditOp(span, "start", 1000, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 479, end_tick: 480 });
  assert.deepEqual(spanEditOp(span, "end", -1000, 1920), { op: "move_fx_span", fx_id: "7", start_tick: 240, end_tick: 241 });
  assert.equal(spanEditOp({ fx_id: "1", start_tick: 0, end_tick: 10 }, "move", -5, 100), null);
  assert.throws(() => spanEditOp(span, "stretch", 1, 1920), /unknown span edit/);
});

test("span descriptions name the effect, group, scope and position", () => {
  const span = { fx_id: "1", effect: "mel_stutter", group: "melodic", scope: "track", track: "Keys", start_tick: 1920, end_tick: 2400 };
  assert.equal(scopeBadge(span), "Track: Keys");
  assert.equal(scopeBadge({ scope: "group" }), "Group");
  assert.equal(describeSpan(span, effects, 480, [4, 4]), "Stutter, Melodic, Track: Keys, 2:1:1 to 2:2:1");
});

test("render sizes read in B, KB and MB", () => {
  assert.equal(formatBytes(914), "914 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(1468006), "1.4 MB");
  assert.equal(formatBytes(undefined), "");
});
