// Pure helpers for the Punch-in FX workbench UI.
//
// Nothing here touches the DOM or audio, so Node tests cover the key map,
// position readouts, MIDI-only badges, timeline packing and span edits.

import { decodeMidiTarget, encodeMidiTarget, isMidiTarget } from "./punch_fx_engine.mjs";

export const GROUP_ORDER = Object.freeze(["melodic", "percussion"]);
export const GROUP_LABEL = Object.freeze({ melodic: "Melodic", percussion: "Percussion" });

/** Pads in deck order: melodic row first, then percussion, each by slot. */
export function padRows(spec) {
  return GROUP_ORDER.map((group) => ({
    group,
    label: GROUP_LABEL[group],
    pads: spec.effects
      .filter((effect) => effect.group === group)
      .sort((a, b) => a.slot - b.slot),
  }));
}

/** KeyboardEvent.code to effect id, from the spec's keyboard_code fields. */
export function keyMap(spec) {
  const map = new Map();
  for (const effect of spec.effects) map.set(effect.keyboard_code, effect.id);
  return map;
}

/** Keys the workbench owns besides the pads. KeyL is a pad, so Latch is a button. */
export const TRANSPORT_KEYS = Object.freeze({ Space: "play_stop", KeyR: "arm_record" });

/** True when a key event belongs to a text field and must not drive the deck. */
export function isTypingTarget(target) {
  if (!target || typeof target !== "object") return false;
  const tag = String(target.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = String(target.type ?? "text").toLowerCase();
    return !["button", "checkbox", "radio", "range", "reset", "submit"].includes(type);
  }
  return Boolean(target.isContentEditable);
}

/** Ticks per bar, beat and sixteenth for a session. */
export function meter(ppq, timeSignature = [4, 4]) {
  const [numerator, denominator] = timeSignature;
  const beat = Math.max(1, Math.floor((ppq * 4) / denominator));
  return { bar: beat * numerator, beat, sixteenth: Math.max(1, Math.floor(ppq / 4)), numerator, denominator };
}

/** "Bar:Beat:16th", 1-based, for a tick. */
export function formatPosition(tick, ppq, timeSignature = [4, 4]) {
  const m = meter(ppq, timeSignature);
  const t = Math.max(0, Math.floor(tick));
  const bar = Math.floor(t / m.bar) + 1;
  const inBar = t % m.bar;
  const beat = Math.floor(inBar / m.beat) + 1;
  const sixteenth = Math.floor((inBar % m.beat) / m.sixteenth) + 1;
  return `${bar}:${beat}:${sixteenth}`;
}

/** A dBFS readout and the kit role name for a meter snapshot. */
export function meterReadout(snapshot) {
  const state = snapshot?.state ?? "nominal";
  const db = snapshot?.peak_dbfs;
  const text = Number.isFinite(db) ? `${db.toFixed(1)} dB` : "-inf dB";
  const label = state === "clip" ? "Clip" : state === "hot" ? "Hot" : "Nominal";
  // Map -60..0 dBFS to 0..100 percent.
  const percent = Number.isFinite(db) ? Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) : 0;
  return { state, text, label, percent };
}

/** The single-track span name for a WAV stem: "stem:<stem_id>". */
export function stemTarget(stemId) {
  return `stem:${stemId}`;
}

function stemName(stems, stemId) {
  if (!stems) return null;
  if (stems instanceof Map) return stems.get(stemId) ?? null;
  const found = (Array.isArray(stems) ? stems : Object.values(stems)).find((stem) => stem?.stem_id === stemId);
  return found?.name ?? null;
}

/**
 * A readable name for a span's track: MIDI tracks as they are, and
 * "stem:<stem_id>" as "<stem name> (WAV)". stems is the session's stem
 * list or a Map of stem id to name.
 */
export function targetLabel(track, stems = null) {
  if (typeof track === "string" && track.startsWith("stem:")) {
    const id = track.slice("stem:".length);
    return `${stemName(stems, id) ?? id} (WAV)`;
  }
  if (isMidiTarget(track)) return `${decodeMidiTarget(track)} (MIDI)`;
  return track;
}

/**
 * Strips for every MIDI track and WAV stem. kind is "midi" or "wav"; target
 * is the track name of a single-track span: the MIDI track name, or
 * "stem:<stem_id>" for a stem, so a stem and a track that share a name
 * ("Bass") never target each other. A MIDI track whose own name starts with
 * "stem:" or "midi:" is targeted as "midi:<name>" (encodeMidiTarget).
 */
export function strips(session) {
  const tracks = (session.tracks ?? []).map((track) => ({
    kind: "midi",
    key: `midi:${track.name}`,
    target: encodeMidiTarget(track.name),
    name: track.name,
    group: track.group,
    detail: `${track.note_count} notes, ch ${track.channel + 1}`,
    linked: null,
  }));
  const stems = (session.stems ?? []).map((stem) => ({
    kind: "wav",
    key: `wav:${stem.stem_id}`,
    target: stemTarget(stem.stem_id),
    stemId: stem.stem_id,
    name: stem.name,
    group: stem.group,
    detail: `${Number(stem.duration_sec).toFixed(1)} s, ${stem.channels === 1 ? "mono" : "stereo"}`,
    linked: stem.linked_midi_track ?? null,
  }));
  return [...tracks, ...stems];
}

/**
 * Whether a pad needs the "MIDI only" badge: the effect has no stem DSP, and
 * the targeted bus (group scope) or track (single-track scope) has a WAV stem
 * with no MIDI track attached.
 */
export function midiOnlyBadge(effect, { scope, target, stripList }) {
  if (!effect.stem_midi_only) return false;
  const unlinked = (strip) => strip.kind === "wav" && !strip.linked && strip.group === effect.group;
  if (scope === "track") return Boolean(target && unlinked(target));
  return stripList.some(unlinked);
}

/**
 * Lay spans of one group into rows so overlapping spans never share a row.
 * Returns [{ span, row }] and the row count (at least 1).
 */
export function packSpans(spans) {
  const sorted = [...spans].sort(
    (a, b) => a.start_tick - b.start_tick || a.end_tick - b.end_tick || String(a.fx_id).localeCompare(String(b.fx_id)),
  );
  const rowEnds = [];
  const placed = [];
  for (const span of sorted) {
    let row = rowEnds.findIndex((end) => end <= span.start_tick);
    if (row === -1) {
      row = rowEnds.length;
      rowEnds.push(span.end_tick);
    } else {
      rowEnds[row] = span.end_tick;
    }
    placed.push({ span, row });
  }
  return { placed, rows: Math.max(1, rowEnds.length) };
}

/**
 * Lay one lane out: recorded spans and live holds, each on a sub-row where
 * nothing else overlaps it. Recorded spans pack first, so their rows never
 * move while a hold grows; live holds take the rows below them, packed so
 * simultaneous holds never cover each other. Live holds are
 * { startTick, endTick, ... }. Returns { placed: [{ span, row }],
 * live: [{ hold, row }], rows } with rows at least 1.
 */
export function packLane(spans, live = []) {
  const recorded = packSpans(spans);
  const base = spans.length ? recorded.rows : 0;
  const order = live
    .map((hold, index) => ({ hold, index }))
    .sort((a, b) => a.hold.startTick - b.hold.startTick || a.index - b.index);
  const rows = [];
  const placedLive = [];
  for (const { hold } of order) {
    let row = rows.findIndex((items) => items.every((other) => other.endTick <= hold.startTick || other.startTick >= hold.endTick));
    if (row === -1) {
      row = rows.length;
      rows.push([]);
    }
    rows[row].push(hold);
    placedLive.push({ hold, row: base + row });
  }
  return { placed: recorded.placed, live: placedLive, rows: Math.max(1, base + rows.length) };
}

/** Short pad code for an effect: M2 for Melodic slot 2, P2 for Percussion slot 2. */
export function effectCode(effect) {
  if (!effect) return null;
  return `${effect.group === "percussion" ? "P" : "M"}${effect.slot}`;
}

/**
 * Label candidates for a timeline block, longest first: the full label with
 * its scope tag or live prefix, the effect label, the pad code, then #slot.
 */
export function blockLabels(item, effect, stems = null) {
  const name = effect ? effect.label : String(item.effect);
  const labels = [];
  if (item.live) labels.push(`${item.recording ? "Rec" : "Live"} · ${name}`);
  else labels.push(`${name} · ${item.scope === "track" ? targetLabel(item.track, stems) : "Grp"}`);
  labels.push(name);
  if (effect) labels.push(effectCode(effect), `#${effect.slot}`);
  return labels;
}

/**
 * The longest candidate whose measured width fits maxWidth, or "" when none
 * fits. Text is never cut, so a narrow block shows a code or nothing.
 */
export function fitLabel(candidates, maxWidth, measure) {
  if (!(maxWidth > 0)) return "";
  for (const text of candidates) if (text && measure(text) <= maxWidth) return text;
  return "";
}

/**
 * The visible parts of a hold on the loop: from its press to now, wrapped
 * into [loopStart, loopEnd). Ticks are the engine's unwrapped ticks.
 */
export function holdPieces(pressTick, nowTick, loopStart, loopEnd) {
  const length = loopEnd - loopStart;
  if (!(length > 0) || !(nowTick > pressTick)) return [];
  if (nowTick - pressTick >= length) return [[loopStart, loopEnd]];
  const wrap = (t) => loopStart + ((((t - loopStart) % length) + length) % length);
  const start = wrap(pressTick);
  const end = start + (nowTick - pressTick);
  if (end <= loopEnd) return [[start, end]];
  return [
    [start, loopEnd],
    [loopStart, loopStart + (end - loopEnd)],
  ];
}

/**
 * A move_fx_span op that shifts or resizes a span, clamped to [0, limit].
 * edit is "move", "start" or "end"; delta is in ticks. Returns null when the
 * edit would change nothing or leave an empty span.
 */
export function spanEditOp(span, edit, delta, limit) {
  let start = span.start_tick;
  let end = span.end_tick;
  if (edit === "move") {
    const shift = Math.max(-start, Math.min(delta, limit - end));
    start += shift;
    end += shift;
  } else if (edit === "start") {
    start = Math.max(0, Math.min(start + delta, end - 1));
  } else if (edit === "end") {
    end = Math.min(limit, Math.max(end + delta, start + 1));
  } else {
    throw new Error(`unknown span edit ${edit}`);
  }
  if (start === span.start_tick && end === span.end_tick) return null;
  return { op: "move_fx_span", fx_id: span.fx_id, start_tick: start, end_tick: end };
}

/** A short scope badge for a span: "Group", "Track: name" or "Track: name (WAV)". */
export function scopeBadge(span, stems = null) {
  return span.scope === "track" ? `Track: ${targetLabel(span.track, stems)}` : "Group";
}

/** One-line description of a span for lists and screen readers. */
export function describeSpan(span, effects, ppq, timeSignature, stems = null) {
  const effect = effects.get(span.effect);
  const label = effect ? effect.label : span.effect;
  const from = formatPosition(span.start_tick, ppq, timeSignature);
  const to = formatPosition(span.end_tick, ppq, timeSignature);
  return `${label}, ${GROUP_LABEL[span.group] ?? span.group}, ${scopeBadge(span, stems)}, ${from} to ${to}`;
}

/** Full detail for the selected-span bar: adds the pad slot and tick range. */
export function describeSpanDetail(span, effects, ppq, timeSignature, stems = null) {
  const effect = effects.get(span.effect);
  const name = effect ? `${effect.label} (${effectCode(effect)}, slot ${effect.slot})` : span.effect;
  const from = formatPosition(span.start_tick, ppq, timeSignature);
  const to = formatPosition(span.end_tick, ppq, timeSignature);
  const group = GROUP_LABEL[span.group] ?? span.group;
  return `${name}, ${group}, ${scopeBadge(span, stems)}, ${from} to ${to}, ticks ${span.start_tick} to ${span.end_tick}`;
}

/** File size for a render link. */
export function formatBytes(size) {
  if (!Number.isFinite(size)) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
