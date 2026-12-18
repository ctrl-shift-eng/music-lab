// Deterministic Punch-in FX evaluation over MIDI notes, in the browser.
//
// This module is a line-by-line port of src/music_lab/punch_fx.py. Both
// engines read data/punch_fx_spec.json and use integer tick math only, so
// they agree bit for bit. The shared golden vectors in
// data/punch_fx_golden.json prove it in tests/js/test_punch_fx_parity.mjs.
//
// Pass the parsed spec (from GET /api/spec or the JSON file) to
// createPunchFxEngine. The module has no DOM dependency.

const MASK = 0xffffffff;

// Integer helpers. Ticks, velocities and seeds stay far below 2^53.

/** Floor division that matches Python's // for safe integers. */
export function floorDiv(a, b) {
  let q = Math.floor(a / b);
  if (q * b > a) q -= 1;
  else if ((q + 1) * b <= a) q += 1;
  return q;
}

function ceilDiv(a, b) {
  return -floorDiv(-a, b);
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

/** Compare strings by code point, like Python's str ordering. */
export function compareText(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a.codePointAt(i);
    const y = b.codePointAt(i);
    if (x !== y) return x < y ? -1 : 1;
    if (x > 0xffff) i += 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === "string") return compareText(x, y);
    return x < y ? -1 : 1;
  }
  return 0;
}

function sortBy(items, key) {
  const keyed = items.map((item) => [key(item), item]);
  keyed.sort((p, q) => compareKeys(p[0], q[0]));
  return keyed.map((pair) => pair[1]);
}

// PRNG.

/** Return a function that yields the mulberry32 sequence as unsigned 32-bit integers. */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1) >>> 0;
    t = (t ^ ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0)) >>> 0;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

export function mulberry32Float(value) {
  return value / 4294967296;
}

/** The first mulberry32 output for a seed. */
export function mulberry32First(seed) {
  return mulberry32(seed)();
}

// Canonical JSON and SHA-256, so digests match Python's performance_digest.

/** JSON with sorted keys and no spaces, like json.dumps(sort_keys=True, separators=(",", ":")). */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isInteger(value)) {
      throw new Error("canonical JSON supports integers only");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort(compareText);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of a UTF-8 string as lowercase hex. Synchronous and dependency free. */
export function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const bitLength = data.length * 8;
  const padded = new Uint8Array((((data.length + 9 + 63) >> 6) << 6));
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 4294967296));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + SHA_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

// Validation, mirroring NoteEvent, FxSpan and ControlEvent.

function isInt(value, low = -Infinity, high = Infinity) {
  return Number.isInteger(value) && value >= low && value <= high;
}

function isText(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** Return a frozen, validated note object. Throws an Error on bad fields. */
export function makeNote(fields) {
  const note = {
    note_id: fields.note_id,
    pitch: fields.pitch,
    start_tick: fields.start_tick,
    duration_tick: fields.duration_tick,
    velocity: fields.velocity,
    channel: fields.channel,
    track: fields.track,
  };
  if (!isText(note.note_id)) throw new Error("invalid note_id");
  if (!isText(note.track)) throw new Error("invalid track");
  if (!isInt(note.pitch, 0, 127)) throw new Error("invalid pitch");
  if (!isInt(note.start_tick, 0)) throw new Error("invalid start_tick");
  if (!isInt(note.duration_tick, 1)) throw new Error("invalid duration_tick");
  if (!isInt(note.velocity, 1, 127)) throw new Error("invalid velocity");
  if (!isInt(note.channel, 0, 15)) throw new Error("invalid channel");
  return Object.freeze(note);
}

function makeControl(fields) {
  const { tick, track, channel, kind, value, controller } = fields;
  if (!isInt(tick, 0)) throw new Error("invalid tick");
  if (!isText(track)) throw new Error("invalid track");
  if (!isInt(channel, 0, 15)) throw new Error("invalid channel");
  const control = { tick, track, channel, kind, value };
  if (kind === "cc") {
    if (!isInt(controller, 0, 127)) throw new Error("invalid controller");
    if (!isInt(value, 0, 127)) throw new Error("invalid control value");
    control.controller = controller;
  } else if (kind === "pitch_bend") {
    if (controller !== undefined && controller !== null) throw new Error("pitch bend takes no controller");
    if (!isInt(value, -8192, 8191)) throw new Error("invalid control value");
  } else {
    throw new Error("invalid control kind");
  }
  return Object.freeze(control);
}

/** The deterministic FX span sort key shared with edit_log.span_order_key. */
export function spanOrderKey(span) {
  return [span.start_tick, span.end_tick, span.group, span.effect, span.scope, span.track ?? "", span.fx_id];
}

export function orderedSpans(spans) {
  return sortBy([...spans], spanOrderKey);
}

function noteKey(note) {
  return [note.start_tick, note.track, note.channel, note.pitch, note.note_id];
}

export function sortNotes(notes) {
  return sortBy([...notes], noteKey);
}

function noteEnd(note) {
  return note.start_tick + note.duration_tick;
}

function inside(span, tick) {
  return span.start_tick <= tick && tick < span.end_tick;
}

function withChanges(note, changes) {
  return makeNote({ ...note, ...changes });
}

function copyNote(note, span, suffix, changes) {
  return makeNote({ ...note, ...changes, note_id: `${note.note_id}~${span.fx_id}~${suffix}` });
}

/**
 * Build an engine bound to one spec. The engine exposes evaluate() plus the
 * track group and span helpers the live performance controller needs.
 */
/**
 * A single-track span aimed at a WAV stem names it "stem:<stem_id>", so a
 * MIDI track and a stem with the same name stay apart. Such a span never
 * touches MIDI notes or generates notes; see punch_fx.STEM_TARGET_PREFIX.
 */
export const STEM_TARGET_PREFIX = "stem:";

export function isStemTarget(track) {
  return typeof track === "string" && track.startsWith(STEM_TARGET_PREFIX);
}

/**
 * A MIDI track whose own name starts with "stem:" or "midi:" is targeted as
 * "midi:<name>", so it never reads as a stem; other MIDI tracks keep their
 * bare name. See punch_fx.MIDI_TARGET_PREFIX.
 */
export const MIDI_TARGET_PREFIX = "midi:";

const ESCAPED_MIDI_TARGETS = Object.freeze([MIDI_TARGET_PREFIX + STEM_TARGET_PREFIX, MIDI_TARGET_PREFIX + MIDI_TARGET_PREFIX]);

/**
 * True for an escaped "midi:stem:<x>" or "midi:midi:<x>" target only, so a
 * bare legacy target "midi:Lead" still names the MIDI track "midi:Lead".
 */
export function isMidiTarget(track) {
  return typeof track === "string" && ESCAPED_MIDI_TARGETS.some((prefix) => track.startsWith(prefix));
}

export function encodeMidiTarget(track) {
  return track.startsWith(STEM_TARGET_PREFIX) || track.startsWith(MIDI_TARGET_PREFIX) ? MIDI_TARGET_PREFIX + track : track;
}

export function decodeMidiTarget(target) {
  return isMidiTarget(target) ? target.slice(MIDI_TARGET_PREFIX.length) : target;
}

/** Kick-snare fill and Hat groove lay drum hits over a percussion WAV stem. */
export const STEM_OVERLAY_EFFECTS = Object.freeze(["perc_kick_snare_fill", "perc_hat_groove"]);
const OVERLAY_TRACK = "stem overlay";

export function createPunchFxEngine(spec) {
  if (!spec || spec.schema !== "music-lab.punch-fx-spec") throw new Error("not a Punch-in FX spec");
  const EFFECTS = new Map(spec.effects.map((effect) => [effect.id, effect]));
  const GROUPS = new Set(spec.groups);
  const SCOPES = new Set(spec.scopes);
  const STAGES = [...spec.evaluation.stages];
  const rules = spec.track_groups;
  const nameToken = new RegExp(rules.name_token_pattern, "g");
  const percussionTokens = new Set(rules.percussion_name_tokens);
  const PERCUSSION_CHANNEL = rules.percussion_channel_index;
  const GENERATED_TRACK = rules.generated_percussion_track;
  const GENERATED_CHANNEL = rules.generated_percussion_channel_index;
  const params = (span) => EFFECTS.get(span.effect).params;

  function makeSpan(fields) {
    const span = {
      fx_id: fields.fx_id,
      effect: fields.effect,
      group: fields.group,
      scope: fields.scope,
      start_tick: fields.start_tick,
      end_tick: fields.end_tick,
      seed: fields.seed,
    };
    if (!isText(span.fx_id)) throw new Error("invalid fx_id");
    if (!GROUPS.has(span.group)) throw new Error("invalid group");
    if (!EFFECTS.has(span.effect)) throw new Error("invalid effect");
    if (EFFECTS.get(span.effect).group !== span.group) throw new Error("effect does not match group");
    if (!SCOPES.has(span.scope)) throw new Error("invalid scope");
    const track = fields.track ?? null;
    if (span.scope === "track") {
      if (!isText(track)) throw new Error("invalid track");
      span.track = track;
    } else if (track !== null) {
      throw new Error("group scope takes no track");
    }
    if (!isInt(span.start_tick, 0)) throw new Error("invalid start_tick");
    if (!isInt(span.end_tick, span.start_tick + 1)) throw new Error("invalid end_tick");
    if (!isInt(span.seed, 0, MASK)) throw new Error("invalid seed");
    return Object.freeze(span);
  }

  /** Percussion for channel 10 or drum-like names, else melodic. */
  function defaultTrackGroup(track, channels = []) {
    if (new Set(channels).has(PERCUSSION_CHANNEL)) return "percussion";
    const tokens = track.toLowerCase().match(nameToken) || [];
    if (tokens.some((token) => percussionTokens.has(token))) return "percussion";
    return rules.default;
  }

  function inferTrackGroups(notes) {
    const channels = new Map();
    for (const note of notes) {
      if (!channels.has(note.track)) channels.set(note.track, new Set());
      channels.get(note.track).add(note.channel);
    }
    const out = {};
    for (const track of [...channels.keys()].sort(compareText)) {
      out[track] = defaultTrackGroup(track, [...channels.get(track)]);
    }
    return out;
  }

  class Context {
    constructor(notes, groups, ppq) {
      this.ppq = ppq;
      this.step = Math.max(1, floorDiv(ppq, 4));
      this.groups = new Map(Object.entries({ ...inferTrackGroups(notes), ...groups }));
      this.channels = new Map();
      for (const note of sortNotes(notes)) {
        if (!this.channels.has(note.track)) this.channels.set(note.track, note.channel);
      }
      this.source = notes;
      this.controls = [];
    }

    group(track) {
      if (!this.groups.has(track)) {
        this.groups.set(track, defaultTrackGroup(track, [this.channel(track)]));
      }
      return this.groups.get(track);
    }

    channel(track) {
      if (this.channels.has(track)) return this.channels.get(track);
      if (this.groups.get(track) === "percussion" || track === GENERATED_TRACK) return GENERATED_CHANNEL;
      return 0;
    }

    targets(span, note) {
      if (span.scope === "track" && (isStemTarget(span.track) || note.track !== decodeMidiTarget(span.track))) return false;
      return this.group(note.track) === span.group;
    }

    /** A single-track span reaches its MIDI track only when the groups agree. */
    trackMatches(span) {
      return !isStemTarget(span.track) && this.group(decodeMidiTarget(span.track)) === span.group;
    }

    targetTracks(span) {
      if (span.scope === "track") return this.trackMatches(span) ? [decodeMidiTarget(span.track)] : [];
      return [...this.groups.entries()]
        .filter(([, group]) => group === span.group)
        .map(([track]) => track)
        .sort(compareText);
    }

    /** The track generated notes go to, or null when the span generates nothing. */
    generatorTrack(span) {
      if (span.scope === "track") return this.trackMatches(span) ? decodeMidiTarget(span.track) : null;
      const tracks = this.targetTracks(span);
      return tracks.length ? tracks[0] : GENERATED_TRACK;
    }

    grid(span) {
      const first = ceilDiv(span.start_tick, this.step);
      const last = ceilDiv(span.end_tick, this.step);
      const steps = [];
      for (let k = first; k < last; k += 1) steps.push(k);
      return steps;
    }

    emit(tick, reset, fields) {
      const event = makeControl({ tick, ...fields });
      this.controls.push([tick, reset ? 0 : 1, this.controls.length, event]);
    }
  }

  function generated(span, tag, suffix, pitch, tick, duration, velocity, channel, track) {
    return makeNote({
      note_id: `${span.fx_id}~${tag}~${suffix}`,
      pitch,
      start_tick: tick,
      duration_tick: duration,
      velocity,
      channel,
      track,
    });
  }

  // Generate stage: new notes from patterns or other tracks.

  function percFollow(ctx, span, notes) {
    const p = params(span);
    const track = ctx.generatorTrack(span);
    if (track === null) return notes;
    const onsets = new Map();
    for (const note of ctx.source) {
      if (ctx.group(note.track) === "melodic" && inside(span, note.start_tick)) {
        onsets.set(note.start_tick, Math.max(onsets.get(note.start_tick) ?? 0, note.velocity));
      }
    }
    const gate = Math.max(1, floorDiv(ctx.step, p.gate_divisor));
    for (const tick of [...onsets.keys()].sort((a, b) => a - b)) {
      const velocity = onsets.get(tick);
      let pitch;
      if (velocity >= p.accent_velocity) pitch = p.accent_pitch;
      else if (velocity >= p.mid_velocity) pitch = p.mid_pitch;
      else pitch = p.light_pitch;
      notes.push(
        generated(span, "follow", tick, pitch, tick, Math.min(gate, span.end_tick - tick), velocity, ctx.channel(track), track),
      );
    }
    return notes;
  }

  function kickSnareFill(ctx, span, notes) {
    const p = params(span);
    const track = ctx.generatorTrack(span);
    if (track === null) return notes;
    const steps = ctx.grid(span);
    const count = steps.length;
    const rng = mulberry32(span.seed);
    const low = p.velocity_floor;
    const high = p.velocity_ceiling;
    const gate = Math.max(1, floorDiv(ctx.step, p.gate_divisor));
    steps.forEach((step, index) => {
      const bits = rng();
      let pitch;
      if (count - index <= p.roll_sixteenths || step % 4 === 2) pitch = p.snare_pitch;
      else if (step % 4 === 0) pitch = p.kick_pitch;
      else if ((bits & 3) === 0) return;
      else if ((bits & 3) === 1) pitch = p.kick_pitch;
      else pitch = p.snare_pitch;
      const tick = step * ctx.step;
      const velocity = low + floorDiv((high - low) * (index + 1), count);
      notes.push(
        generated(span, "fill", step, pitch, tick, Math.min(gate, span.end_tick - tick), velocity, ctx.channel(track), track),
      );
    });
    return notes;
  }

  function hatGroove(ctx, span, notes) {
    const p = params(span);
    const track = ctx.generatorTrack(span);
    if (track === null) return notes;
    const rng = mulberry32(span.seed);
    const swing = floorDiv(ctx.step, p.swing_divisor);
    for (const step of ctx.grid(span)) {
      const bits = rng();
      const tick = step * ctx.step + (step % 2 ? swing : 0);
      if (tick >= span.end_tick) continue;
      let pitch;
      let velocity;
      let length;
      if (step % 4 === 2) {
        pitch = p.open_pitch;
        velocity = p.open_velocity;
        length = ctx.step;
      } else {
        pitch = p.closed_pitch;
        velocity = step % 4 === 0 ? p.downbeat_velocity : p.offbeat_velocity;
        length = Math.max(1, floorDiv(ctx.step, p.closed_gate_divisor));
      }
      notes.push(
        generated(
          span, "hat", step, pitch, tick, Math.min(length, span.end_tick - tick),
          Math.min(127, velocity + (bits >>> p.humanize_shift)), ctx.channel(track), track,
        ),
      );
    }
    return notes;
  }

  // Time stage: notes inside the span are replaced or retriggered.

  function repeat(ctx, span, notes) {
    const window = Math.min(params(span).window_sixteenths * ctx.step, span.end_tick - span.start_tick);
    const loopEnd = span.start_tick + window;
    const out = [];
    const captured = [];
    for (let note of notes) {
      if (!ctx.targets(span, note) || !inside(span, note.start_tick)) {
        out.push(note);
      } else if (note.start_tick < loopEnd) {
        note = withChanges(note, { duration_tick: Math.min(note.duration_tick, loopEnd - note.start_tick) });
        captured.push(note);
        out.push(note);
      }
    }
    for (const note of sortNotes(captured)) {
      let tick = note.start_tick + window;
      let lap = 1;
      while (tick < span.end_tick) {
        const length = Math.min(note.duration_tick, span.end_tick - tick);
        out.push(copyNote(note, span, lap, { start_tick: tick, duration_tick: length }));
        tick += window;
        lap += 1;
      }
    }
    return out;
  }

  function chop(ctx, span, notes) {
    const p = params(span);
    const accents = p.accent_percent;
    const longest = p.max_duration_sixteenths * ctx.step;
    const hits = notes.filter((n) => ctx.targets(span, n) && inside(span, n.start_tick));
    const onsets = new Map();
    for (const note of hits) {
      if (!onsets.has(note.track)) onsets.set(note.track, []);
      onsets.get(note.track).push(note.start_tick);
    }
    const out = [...notes];
    const steps = ctx.grid(span);
    for (const note of sortNotes(hits)) {
      const later = onsets.get(note.track).filter((tick) => tick > note.start_tick);
      const stop = later.length ? Math.min(...later) : span.end_tick;
      for (const step of steps) {
        const tick = step * ctx.step;
        if (!(note.start_tick < tick && tick < stop)) continue;
        const percent = accents[step % accents.length];
        out.push(
          copyNote(note, span, step, {
            start_tick: tick,
            duration_tick: Math.min(note.duration_tick, longest, span.end_tick - tick),
            velocity: Math.max(1, floorDiv(note.velocity * percent, 100)),
          }),
        );
      }
    }
    return out;
  }

  function stutter(ctx, span, notes) {
    const gate = Math.max(1, floorDiv(ctx.step, params(span).gate_divisor));
    const steps = ctx.grid(span);
    const out = [];
    for (const note of sortNotes(notes)) {
      const end = noteEnd(note);
      if (!ctx.targets(span, note) || end <= span.start_tick || note.start_tick >= span.end_tick) {
        out.push(note);
        continue;
      }
      const first = Math.max(note.start_tick, span.start_tick);
      const stop = Math.min(end, span.end_tick);
      if (note.start_tick < span.start_tick) {
        out.push(withChanges(note, { duration_tick: span.start_tick - note.start_tick }));
      }
      const ticks = [first];
      for (const step of steps) {
        const tick = step * ctx.step;
        if (first < tick && tick < stop) ticks.push(tick);
      }
      for (const tick of ticks) {
        out.push(copyNote(note, span, tick, { start_tick: tick, duration_tick: Math.min(gate, stop - tick) }));
      }
      if (end > span.end_tick) {
        out.push(copyNote(note, span, "tail", { start_tick: span.end_tick, duration_tick: end - span.end_tick }));
      }
    }
    return out;
  }

  function melFollow(ctx, span, notes) {
    const onsetSet = new Set();
    for (const n of notes) {
      if (ctx.group(n.track) === "percussion" && inside(span, n.start_tick)) onsetSet.add(n.start_tick);
    }
    const onsets = [...onsetSet].sort((a, b) => a - b);
    if (!onsets.length) return notes;
    const out = [];
    const sources = new Map();
    for (const note of notes) {
      if (!ctx.targets(span, note)) {
        out.push(note);
        continue;
      }
      if (!sources.has(note.track)) sources.set(note.track, []);
      sources.get(note.track).push(note);
      if (note.start_tick < span.start_tick && span.start_tick < noteEnd(note)) {
        // Held notes stop where the percussion-driven retriggers take over.
        out.push(withChanges(note, { duration_tick: span.start_tick - note.start_tick }));
      } else if (!inside(span, note.start_tick)) {
        out.push(note);
      }
    }
    for (const track of [...sources.keys()].sort(compareText)) {
      const trackNotes = sources.get(track);
      const ordered = sortNotes(trackNotes);
      onsets.forEach((tick, index) => {
        const heard = trackNotes.filter((n) => n.start_tick <= tick).map((n) => n.start_tick);
        if (!heard.length) return;
        const latest = Math.max(...heard);
        const stop = index + 1 < onsets.length ? onsets[index + 1] : span.end_tick;
        for (const note of ordered) {
          if (note.start_tick === latest) {
            out.push(copyNote(note, span, tick, { start_tick: tick, duration_tick: stop - tick }));
          }
        }
      });
    }
    return out;
  }

  // Transform stage: per-note changes for notes starting inside the span.

  function transform(change) {
    return (ctx, span, notes) => {
      const hits = sortNotes(notes.filter((n) => ctx.targets(span, n) && inside(span, n.start_tick)));
      const index = new Map();
      hits.forEach((note, number) => index.set(note.note_id, number));
      return notes.map((note) => (index.has(note.note_id) ? change(ctx, span, note, index.get(note.note_id)) : note));
    };
  }

  const octave = transform((ctx, span, note) =>
    withChanges(note, { pitch: clamp(note.pitch + params(span).semitones, 0, 127) }),
  );

  const short = transform((ctx, span, note) => {
    const length = Math.max(1, floorDiv(ctx.ppq, params(span).ppq_divisor));
    return withChanges(note, { duration_tick: Math.min(note.duration_tick, length) });
  });

  const softVelocity = transform((ctx, span, note) => {
    const start = params(span).velocity_start_percent;
    const percent =
      start + floorDiv((100 - start) * (note.start_tick - span.start_tick), span.end_tick - span.start_tick);
    return withChanges(note, { velocity: Math.max(1, floorDiv(note.velocity * percent, 100)) });
  });

  const randomKit = transform((ctx, span, note) => {
    const kit = params(span).kit;
    const bits = mulberry32First((span.seed ^ floorDiv(note.start_tick, ctx.step)) >>> 0);
    return withChanges(note, { pitch: kit[(bits + note.pitch) % kit.length] });
  });

  const randomLeap = transform((ctx, span, note, index) => {
    const leaps = params(span).intervals;
    const bits = mulberry32First((span.seed ^ index) >>> 0);
    return withChanges(note, { pitch: clamp(note.pitch + leaps[bits % leaps.length], 0, 127) });
  });

  // Mute stage: runs after every note stage so mute always wins.

  function mute(ctx, span, notes) {
    const out = [];
    for (let note of notes) {
      if (!ctx.targets(span, note) || note.start_tick >= span.end_tick) {
        out.push(note);
      } else if (note.start_tick < span.start_tick) {
        if (noteEnd(note) > span.start_tick) {
          note = withChanges(note, { duration_tick: span.start_tick - note.start_tick });
        }
        out.push(note);
      }
    }
    return out;
  }

  // Control stage: CC and pitch bend curves per target track.

  function controls(values) {
    return (ctx, span, notes) => {
      const p = params(span);
      const controller = p.controller ?? null;
      const kind = controller === null ? "pitch_bend" : "cc";
      const points = values(ctx, span);
      for (const track of ctx.targetTracks(span)) {
        const base = { track, channel: ctx.channel(track), kind };
        if (controller !== null) base.controller = controller;
        for (const [tick, value] of points) ctx.emit(tick, false, { ...base, value });
        ctx.emit(span.end_tick, true, { ...base, value: p.reset });
      }
      return notes;
    };
  }

  const panAlternate = controls((ctx, span) => {
    const sides = params(span).values;
    return ctx.grid(span).map((step) => [step * ctx.step, sides[step % sides.length]]);
  });

  const panSweep = controls((ctx, span) => {
    const p = params(span);
    const period = p.period_sixteenths;
    const half = floorDiv(period, 2);
    return ctx.grid(span).map((step) => {
      const phase = (step + floorDiv(period, 4)) % period;
      const height = phase <= half ? phase : period - phase;
      return [step * ctx.step, p.min + floorDiv((p.max - p.min) * height, half)];
    });
  });

  const swell = controls((ctx, span) => {
    const start = params(span).cc_start;
    const length = span.end_tick - span.start_tick;
    return ctx.grid(span).map((step) => [
      step * ctx.step,
      start + floorDiv((127 - start) * (step * ctx.step - span.start_tick), length),
    ]);
  });

  const ramp = controls((ctx, span) => {
    const p = params(span);
    const target = p.bend_target;
    const interval = Math.max(1, floorDiv(ctx.ppq, p.ppq_divisor));
    const length = span.end_tick - span.start_tick;
    const sign = target < 0 ? -1 : 1;
    const points = [];
    for (let tick = span.start_tick; tick < span.end_tick; tick += interval) {
      points.push([tick, sign * floorDiv(Math.abs(target) * (tick - span.start_tick), length) || 0]);
    }
    return points;
  });

  const HANDLERS = {
    perc_mute: { mute },
    perc_chop: { time: chop },
    perc_repeat_2: { time: repeat },
    perc_pan_alternate: { control: panAlternate },
    perc_repeat_3: { time: repeat },
    perc_octave_up: { transform: octave },
    perc_follow: { generate: percFollow },
    perc_kick_snare_fill: { generate: kickSnareFill },
    perc_short: { transform: short },
    perc_hat_groove: { generate: hatGroove },
    perc_soft_attack: { transform: softVelocity, control: swell },
    perc_random_kit: { transform: randomKit },
    mel_mute: { mute },
    mel_stutter: { time: stutter },
    mel_repeat_2: { time: repeat },
    mel_pan_sweep: { control: panSweep },
    mel_repeat_3: { time: repeat },
    mel_octave_down: { transform: octave },
    mel_follow: { time: melFollow },
    mel_ramp_up: { control: ramp },
    mel_short: { transform: short },
    mel_ramp_down: { control: ramp },
    mel_soft_attack: { transform: softVelocity, control: swell },
    mel_random_leap: { transform: randomLeap },
  };
  for (const id of EFFECTS.keys()) {
    if (!HANDLERS[id]) throw new Error(`no handler for effect ${id}`);
  }
  const GENERATORS = new Set(["perc_follow", "perc_kick_snare_fill", "perc_hat_groove"]);

  function performanceDigest(notes, controlEvents, ppq) {
    return sha256Hex(canonicalJson({ ppq, notes: [...notes], controls: [...controlEvents] }));
  }

  /**
   * Apply every FX span to the notes and return the baked performance:
   * { notes, controls, ppq, digest }, the same shape as punch_fx.BakedPerformance.
   */
  function evaluate(notes, fxSpans = [], trackGroups = {}, ppq = 480, { digest = true } = {}) {
    if (!isInt(ppq, 1, 0x7fff)) throw new Error("invalid ppq");
    const groups = { ...(trackGroups || {}) };
    if (Object.values(groups).some((group) => !GROUPS.has(group))) throw new Error("invalid track group");
    let current = sortNotes([...notes].map(makeNote));
    if (new Set(current.map((n) => n.note_id)).size !== current.length) throw new Error("duplicate note_id");
    const ctx = new Context(current, groups, ppq);
    const spans = orderedSpans([...fxSpans].map(makeSpan));
    if (new Set(spans.map((s) => s.fx_id)).size !== spans.length) throw new Error("duplicate fx_id");
    for (const span of spans) {
      if (GENERATORS.has(span.effect)) {
        // A new track name becomes a percussion track. An existing track
        // keeps its group, and a mismatched group or a stem gets no notes.
        if (span.scope === "track") {
          const track = decodeMidiTarget(span.track);
          if (!isStemTarget(span.track) && !ctx.groups.has(track)) ctx.groups.set(track, "percussion");
        } else {
          const track = ctx.generatorTrack(span);
          if (track !== null && !ctx.groups.has(track)) ctx.groups.set(track, "percussion");
        }
      }
    }
    for (const stage of STAGES) {
      for (const span of spans) {
        const runner = HANDLERS[span.effect][stage];
        if (runner) current = runner(ctx, span, current);
      }
    }
    current = sortNotes(current);
    const controlEvents = sortBy(ctx.controls, (item) => item.slice(0, 3)).map((item) => item[3]);
    return {
      notes: current,
      controls: controlEvents,
      ppq,
      digest: digest ? performanceDigest(current, controlEvents, ppq) : null,
    };
  }

  /**
   * Drum hits that Kick-snare fill and Hat groove lay over a WAV stem, like
   * punch_fx.evaluate_stem_overlay_notes. A single-track fill or groove aimed
   * at a percussion stem ("stem:<id>") adds no MIDI notes; these hits play
   * on the synth instead. Each hit's track is the stem target and it carries
   * stem_target too. A Mute on that stem or the percussion group wins.
   * stemGroups maps stem id to group.
   */
  function evaluateStemOverlayNotes(fxSpans, stemGroups = {}, ppq = 480) {
    const spans = orderedSpans([...fxSpans].map(makeSpan));
    let out = [];
    for (const span of spans) {
      if (!STEM_OVERLAY_EFFECTS.includes(span.effect) || span.scope !== "track") continue;
      if (!isStemTarget(span.track) || span.group !== "percussion") continue;
      const stemId = span.track.slice(STEM_TARGET_PREFIX.length);
      const group = stemGroups instanceof Map ? stemGroups.get(stemId) : stemGroups?.[stemId];
      if (group !== "percussion") continue;
      const ctx = new Context([], { [OVERLAY_TRACK]: "percussion" }, ppq);
      const hits = HANDLERS[span.effect].generate(ctx, { ...span, track: OVERLAY_TRACK }, []);
      for (const hit of hits) out.push(makeNote({ ...hit, track: span.track }));
    }
    for (const span of spans) {
      if (!HANDLERS[span.effect].mute || span.group !== "percussion") continue;
      const kept = [];
      for (let note of out) {
        if ((span.scope === "track" && note.track !== span.track) || note.start_tick >= span.end_tick) {
          kept.push(note);
        } else if (note.start_tick < span.start_tick) {
          if (noteEnd(note) > span.start_tick) note = withChanges(note, { duration_tick: span.start_tick - note.start_tick });
          kept.push(note);
        }
      }
      out = kept;
    }
    return sortNotes(out).map((note) => Object.freeze({ ...note, stem_target: note.track }));
  }

  return Object.freeze({
    spec,
    effects: EFFECTS,
    evaluateStemOverlayNotes,
    stages: STAGES,
    generatedTrack: GENERATED_TRACK,
    makeSpan,
    defaultTrackGroup,
    inferTrackGroups,
    evaluate,
    performanceDigest,
    effectForMidiNote: (note) => spec.effects.find((effect) => effect.midi_note === note) ?? null,
  });
}

// Live performance helpers. A held pad is an FX span whose end is not known
// yet; these helpers turn holds into spans for live evaluation and recording.

/**
 * Split a hold that ran from pressTick to releaseTick (loop positions) into
 * spans inside the loop [loopStart, loopEnd). elapsedTicks is the transport
 * time the hold lasted, so holds longer than a lap cover the whole loop.
 * Returns [[start, end], ...] with end > start.
 */
export function splitLoopHold(pressTick, releaseTick, elapsedTicks, loopStart, loopEnd) {
  const length = loopEnd - loopStart;
  if (!(length > 0)) throw new Error("loop end must follow loop start");
  if (elapsedTicks >= length) return [[loopStart, loopEnd]];
  if (elapsedTicks <= 0) return [];
  const start = clamp(pressTick, loopStart, loopEnd - 1);
  const end = start + elapsedTicks;
  if (end <= loopEnd) return [[start, end]];
  const out = [[start, loopEnd]];
  const wrapped = loopStart + (end - loopEnd);
  if (wrapped > loopStart) out.push([loopStart, Math.min(wrapped, start)]);
  return out.filter(([a, b]) => b > a);
}

/**
 * Merge persisted spans with live holds. Each hold is
 * { effectId, group, scope, track, seed, startTick, endTick, fxId }.
 * Live spans get fx_id "live~<fxId>" so they never clash with persisted ids.
 */
export function mergeLiveSpans(persisted, holds) {
  const live = [];
  for (const hold of holds) {
    if (!(hold.endTick > hold.startTick)) continue;
    const span = {
      fx_id: `live~${hold.fxId}`,
      effect: hold.effectId,
      group: hold.group,
      scope: hold.scope,
      start_tick: hold.startTick,
      end_tick: hold.endTick,
      seed: hold.seed >>> 0,
    };
    if (hold.scope === "track") span.track = hold.track;
    live.push(span);
  }
  return orderedSpans([...persisted, ...live]);
}
