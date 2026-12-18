// Stereo stem DSP for Punch-in FX, shared by the AudioWorklet and Node tests.
//
// The kernel mirrors apply_stem_fx in src/music_lab/wav_render.py, but it is
// pull based: every FX span on a stem becomes a node that computes one output
// sample from the node before it. Live playback can then read any sample in
// any order, block by block, without rendering whole arrays. Building a chain
// allocates; reading samples from it does not.
//
// Stage order matches Python: time, pitch, gate, pan, then mute. Mute runs
// last with 5 ms ramps, so it wins over every other stem effect. Follow,
// Random leap and the generated drum overlays leave stem audio unchanged.
//
// The module has no DOM dependency, so it loads in AudioWorkletGlobalScope.

export const PITCH_BEND_RANGE = 2;
export const LIMIT_KNEE = 0.92;
export const LIMIT_HEADROOM = 4;
export const METER_HOT = 0.5; // -6 dBFS.
export const METER_CLIP = 1.0; // 0 dBFS before the limiter.

export const STEM_STAGES = Object.freeze({
  ring_buffer_loop: 0,
  transient_slice: 0,
  retrigger_gate: 0,
  beat_slice_shuffle: 0,
  resample_pitch_shift: 1,
  pitch_glide_up: 1,
  pitch_glide_down: 1,
  envelope_gate: 2,
  attack_swell: 2,
  step_pan: 3,
  lfo_pan_sweep: 3,
  gain_ramp_silence: 9,
});
export const STEM_NO_OP_MODES = Object.freeze(["midi_only", "synth_fill_overlay", "synth_hat_overlay"]);

// PRNG, duplicated from punch_fx_engine.mjs so the worklet needs one import.
function mulberry32First(seed) {
  let state = ((seed >>> 0) + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), state | 1) >>> 0;
  t = (t ^ ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0)) >>> 0;
  return (t ^ (t >>> 14)) >>> 0;
}

function compareSpans(p, q) {
  const a = [p.start_tick, p.end_tick, p.group, p.effect, p.scope, p.track ?? "", p.fx_id];
  const b = [q.start_tick, q.end_tick, q.group, q.effect, q.scope, q.track ?? "", q.fx_id];
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// Timing.

/** Constant-tempo tick to sample mapping, exact like wav_render.Timing. */
export class Timing {
  constructor(ppq, tempoUs, sampleRate) {
    if (!Number.isInteger(ppq) || ppq < 1) throw new Error("invalid ppq");
    if (!Number.isInteger(tempoUs) || tempoUs < 1) throw new Error("invalid tempo");
    if (!(sampleRate > 0)) throw new Error("invalid sample rate");
    this.ppq = ppq;
    this.tempoUs = tempoUs;
    this.sampleRate = sampleRate;
    this.step = Math.max(1, Math.floor(ppq / 4));
    this.samplesPerTick = (sampleRate * tempoUs) / (1_000_000 * ppq);
  }

  /** The first sample of a tick: tick * rate * tempo_us // (1e6 * ppq). */
  sample(tick) {
    if (Number.isInteger(this.sampleRate)) {
      return Number(
        (BigInt(tick) * BigInt(this.sampleRate) * BigInt(this.tempoUs)) / (1_000_000n * BigInt(this.ppq)),
      );
    }
    return Math.floor(tick * this.samplesPerTick);
  }

  tick(sample) {
    return Math.floor(sample / this.samplesPerTick);
  }

  seconds(tick) {
    return (tick * this.tempoUs) / (1_000_000 * this.ppq);
  }
}

// Limiter and meters.

/** Pass values up to the knee and bend louder ones smoothly below 1.0. */
export function softLimit(value) {
  const size = Math.abs(value);
  if (size <= LIMIT_KNEE) return value;
  const room = 1 - LIMIT_KNEE;
  const bent = LIMIT_KNEE + room * Math.tanh((size - LIMIT_KNEE) / room);
  return value > 0 ? bent : -bent;
}

/**
 * A WaveShaper curve for softLimit. WaveShaper clamps its input to [-1, 1],
 * so feed it the signal divided by headroom; the curve scales it back up.
 */
export function softLimitCurve(size = 4096, headroom = LIMIT_HEADROOM) {
  const curve = new Float32Array(size);
  for (let i = 0; i < size; i += 1) {
    const x = (i / (size - 1)) * 2 - 1;
    curve[i] = softLimit(x * headroom);
  }
  return curve;
}

export function toDbfs(linear) {
  return linear > 0 ? 20 * Math.log10(linear) : -Infinity;
}

/** "nominal" under -6 dBFS, "hot" from -6 dBFS, "clip" at 0 dBFS or more before the limiter. */
export function meterState(peak) {
  if (peak >= METER_CLIP) return "clip";
  if (peak >= METER_HOT) return "hot";
  return "nominal";
}

/** Peak of a sample array, without allocation. */
export function peakOf(samples, count = samples.length) {
  let peak = 0;
  for (let i = 0; i < count; i += 1) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/** A stereo peak meter that accumulates blocks and reports snapshots. */
export class PeakMeter {
  constructor() {
    this.left = 0;
    this.right = 0;
  }

  reset() {
    this.left = 0;
    this.right = 0;
  }

  accumulate(left, right, count = left.length) {
    const l = peakOf(left, count);
    const r = peakOf(right, count);
    if (l > this.left) this.left = l;
    if (r > this.right) this.right = r;
  }

  snapshot() {
    const peak = Math.max(this.left, this.right);
    return {
      peak_left: this.left,
      peak_right: this.right,
      peak,
      peak_dbfs: toDbfs(peak),
      state: meterState(peak),
    };
  }
}

// FX nodes.

function balance(value) {
  const position = Math.max(-1, Math.min(1, (value - 64) / 63));
  return [position <= 0 ? 1 : 1 - position, position >= 0 ? 1 : 1 + position];
}

/** Gain for sample i of n with fade samples ramped in and out, like _fade_edges. */
function edgeGain(i, n, fade) {
  const f = Math.min(fade, Math.floor(n / 2));
  if (i < f) return (i + 1) / (f + 1);
  const back = n - 1 - i;
  if (back < f) return (back + 1) / (f + 1);
  return 1;
}

/** Reads a decoded stem. Samples outside the stem are silent. */
class SourceNode {
  constructor(left, right) {
    this.left = left;
    this.right = right;
    this.length = Math.min(left.length, right.length);
  }

  read(channel, i) {
    if (i < 0 || i >= this.length) return 0;
    return channel === 0 ? this.left[i] : this.right[i];
  }
}

/** One FX span on a stem: sample bounds and sixteenth-note cells, like _Window. */
class SpanNode {
  constructor(prev, span, effect, timing, length) {
    this.prev = prev;
    this.span = span;
    this.mode = effect.stem_dsp_mode;
    this.params = effect.params;
    this.rate = timing.sampleRate;
    this.length = length;
    this.a = Math.min(length, timing.sample(span.start_tick));
    this.b = Math.min(length, timing.sample(span.end_tick));
    this.size = this.b - this.a;
    this.stepSamples = Math.max(1, timing.sample(span.start_tick + timing.step) - timing.sample(span.start_tick));
    const step = timing.step;
    const ticks = [span.start_tick];
    const first = Math.ceil(span.start_tick / step);
    const last = Math.ceil(span.end_tick / step);
    for (let k = first; k < last; k += 1) if (k * step > span.start_tick) ticks.push(k * step);
    ticks.push(span.end_tick);
    const index = [];
    const starts = [];
    const ends = [];
    for (let t = 0; t + 1 < ticks.length; t += 1) {
      const c0 = Math.min(length, timing.sample(ticks[t])) - this.a;
      const c1 = Math.min(length, timing.sample(ticks[t + 1])) - this.a;
      if (c1 > c0) {
        index.push(Math.floor(ticks[t] / step));
        starts.push(c0);
        ends.push(c1);
      }
    }
    this.cellK = Int32Array.from(index);
    this.cellStart = Int32Array.from(starts);
    this.cellEnd = Int32Array.from(ends);
    this.blendFade = Math.min(this.ms(2), Math.floor(this.size / 2));
    this.timing = timing;
    this.setup(timing);
  }

  ms(value) {
    return Math.max(1, Math.trunc((value * this.rate) / 1000));
  }

  cellAt(j) {
    let lo = 0;
    let hi = this.cellStart.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (j < this.cellStart[mid]) hi = mid - 1;
      else if (j >= this.cellEnd[mid]) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  setup(timing) {
    const p = this.params;
    const span = this.span;
    switch (this.mode) {
      case "ring_buffer_loop": {
        const windowTicks = Math.min(p.window_sixteenths * timing.step, span.end_tick - span.start_tick);
        const wanted = Math.max(1, Math.min(timing.sample(span.start_tick + windowTicks) - this.a, this.length - this.a));
        this.loopLength = Math.max(0, Math.min(wanted, this.length - this.a));
        this.loopFade = this.ms(1.5);
        break;
      }
      case "transient_slice":
        this.pieceLength = Math.max(0, Math.min(this.stepSamples, this.length - this.a));
        this.accents = Float64Array.from(p.accent_percent, (v) => v / 100);
        break;
      case "retrigger_gate":
        this.gate = Math.max(1, Math.floor(this.stepSamples / p.gate_divisor));
        this.fade = this.ms(1);
        break;
      case "beat_slice_shuffle": {
        const count = this.cellStart.length;
        this.pick = new Int32Array(count);
        for (let c = 0; c < count; c += 1) {
          this.pick[c] = this.cellStart[mulberry32First((span.seed ^ this.cellK[c]) >>> 0) % count];
        }
        this.fade = this.ms(1.5);
        break;
      }
      case "resample_pitch_shift":
      case "pitch_glide_up":
      case "pitch_glide_down": {
        const grain = Math.max(16, Math.floor(this.ms(40) / 2) * 2);
        this.grain = grain;
        this.hop = grain / 2;
        this.window = new Float64Array(grain);
        for (let k = 0; k < grain; k += 1) this.window[k] = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / grain);
        if (this.mode === "resample_pitch_shift") {
          this.ratio = 2 ** (p.semitones / 12);
        } else {
          this.sign = p.bend_target < 0 ? -1 : 1;
          this.glideSize = Math.max(1, this.size);
        }
        break;
      }
      case "envelope_gate":
        this.gate = this.ms(p.stem_gate_ms);
        this.fade = this.ms(3);
        break;
      case "attack_swell":
        this.swellStart = p.velocity_start_percent / 100;
        this.swellSize = Math.max(1, this.size);
        break;
      case "step_pan": {
        const count = this.cellStart.length;
        this.fromL = new Float64Array(count);
        this.fromR = new Float64Array(count);
        this.toL = new Float64Array(count);
        this.toR = new Float64Array(count);
        let previous = [1, 1];
        for (let c = 0; c < count; c += 1) {
          const target = balance(p.values[this.cellK[c] % p.values.length]);
          this.fromL[c] = previous[0];
          this.fromR[c] = previous[1];
          this.toL[c] = target[0];
          this.toR[c] = target[1];
          previous = target;
        }
        this.ramp = this.ms(3);
        break;
      }
      case "lfo_pan_sweep":
        this.period = p.period_sixteenths;
        this.half = this.period / 2;
        this.low = p.min;
        this.high = p.max;
        this.origin = span.start_tick / timing.step;
        break;
      case "gain_ramp_silence":
        this.ramp = this.ms(5);
        this.muteEnd = Math.min(this.length, this.b + this.ramp);
        break;
      default:
        throw new Error(`no stem DSP for mode ${this.mode}`);
    }
  }

  read(channel, i) {
    const prev = this.prev;
    if (this.mode === "gain_ramp_silence") {
      if (i < this.a || i >= this.muteEnd) return prev.read(channel, i);
      if (i < this.a + this.ramp && i < this.b) return prev.read(channel, i) * (1 - (i - this.a + 1) / this.ramp);
      if (i < this.b) return 0;
      return prev.read(channel, i) * ((i - this.b + 1) / (this.ramp + 1));
    }
    if (i < this.a || i >= this.b) return prev.read(channel, i);
    const j = i - this.a;
    const value = this.compute(channel, j);
    const edge = Math.min(j, this.size - 1 - j);
    if (edge < this.blendFade) {
      const old = prev.read(channel, i);
      return old + (value - old) * ((edge + 1) / (this.blendFade + 1));
    }
    return value;
  }

  compute(channel, j) {
    const prev = this.prev;
    const a = this.a;
    switch (this.mode) {
      case "ring_buffer_loop": {
        const n = this.loopLength;
        if (n <= 0) return 0;
        const m = j % n;
        return prev.read(channel, a + m) * edgeGain(m, n, this.loopFade);
      }
      case "transient_slice": {
        const c = this.cellAt(j);
        if (c < 0) return 0;
        const c0 = this.cellStart[c];
        const width = this.cellEnd[c] - c0;
        const i = j - c0;
        if (i >= Math.min(width, this.pieceLength)) return 0;
        const tail = 1 - i / width;
        return prev.read(channel, a + i) * this.accents[this.cellK[c] % this.accents.length] * tail * tail;
      }
      case "retrigger_gate": {
        const c = this.cellAt(j);
        if (c < 0) return 0;
        const c0 = this.cellStart[c];
        const n = Math.min(this.gate, this.cellEnd[c] - c0);
        const actual = Math.max(0, Math.min(n, this.length - (a + c0)));
        const i = j - c0;
        if (i >= actual) return 0;
        return prev.read(channel, a + c0 + i) * edgeGain(i, actual, this.fade);
      }
      case "beat_slice_shuffle": {
        const c = this.cellAt(j);
        if (c < 0) return 0;
        const c0 = this.cellStart[c];
        const from = this.pick[c];
        const actual = Math.max(0, Math.min(this.cellEnd[c] - c0, this.length - (a + from)));
        const i = j - c0;
        if (i >= actual) return 0;
        return prev.read(channel, a + from + i) * edgeGain(i, actual, this.fade);
      }
      case "resample_pitch_shift":
      case "pitch_glide_up":
      case "pitch_glide_down": {
        // Overlap-add Hann grains read at a pitch ratio. Sample j hears the
        // grain that started one hop earlier, then the one starting at its hop.
        const hop = this.hop;
        const last = this.length - 1;
        const g1 = Math.floor(j / hop) * hop;
        let sum = 0;
        for (let g = g1 - hop; g <= g1; g += hop) {
          const k = j - g;
          const ratio = this.ratioAt(Math.max(0, g + hop));
          const pos = a + g + k * ratio;
          const s = Math.trunc(pos);
          if (s < 0 || s >= last) continue;
          const x0 = prev.read(channel, s);
          const value = x0 + (prev.read(channel, s + 1) - x0) * (pos - s);
          sum += value * this.window[k];
        }
        return sum;
      }
      case "envelope_gate": {
        const c = this.cellAt(j);
        if (c < 0) return 0;
        const c0 = this.cellStart[c];
        const n = Math.min(this.gate + this.fade, this.cellEnd[c] - c0);
        const i = j - c0;
        if (i >= n) return 0;
        let value = prev.read(channel, a + c0 + i);
        if (i >= Math.max(0, n - this.fade)) value *= (n - i) / (this.fade + 1);
        return value;
      }
      case "attack_swell":
        return prev.read(channel, a + j) * (this.swellStart + ((1 - this.swellStart) * j) / this.swellSize);
      case "step_pan": {
        const c = this.cellAt(j);
        const x = Math.min(1, (j - this.cellStart[c] + 1) / this.ramp);
        const gain =
          channel === 0
            ? this.fromL[c] + (this.toL[c] - this.fromL[c]) * x
            : this.fromR[c] + (this.toR[c] - this.fromR[c]) * x;
        return prev.read(channel, a + j) * gain;
      }
      case "lfo_pan_sweep": {
        const position = (this.origin + j / this.stepSamples + this.period / 4) % this.period;
        const height = position <= this.half ? position : this.period - position;
        const value = this.low + ((this.high - this.low) * height) / this.half;
        const pos = Math.max(-1, Math.min(1, (value - 64) / 63));
        const gain = channel === 0 ? (pos <= 0 ? 1 : 1 - pos) : pos >= 0 ? 1 : 1 + pos;
        return prev.read(channel, a + j) * gain;
      }
      default:
        return prev.read(channel, a + j);
    }
  }

  ratioAt(i) {
    if (this.mode === "resample_pitch_shift") return this.ratio;
    return 2 ** ((this.sign * PITCH_BEND_RANGE * Math.min(i, this.glideSize)) / this.glideSize / 12);
  }
}

/**
 * True when an FX span targets a stem, like StemAudio.targeted_by. The
 * workbench names a stem "stem:<stem_id>". A bare stem id or name from older
 * logs still matches, unless midiTracks (a Set of MIDI track names) holds it:
 * then it means that MIDI track only.
 */
export function stemTargetedBy(stem, span, midiTracks = null) {
  if (span.group !== stem.group) return false;
  if (span.scope === "group") return true;
  // "midi:<name>" always means a MIDI track (punch_fx_engine.encodeMidiTarget).
  if (typeof span.track === "string" && span.track.startsWith("midi:")) return false;
  if (typeof span.track === "string" && span.track.startsWith("stem:")) return span.track === `stem:${stem.stem_id}`;
  if (midiTracks && midiTracks.has(span.track)) return false;
  return span.track === stem.stem_id || span.track === stem.name;
}

/**
 * A stem with its FX chain. stem is { stem_id, name, group, left, right };
 * left and right are Float32Array or any indexable sample arrays.
 */
export class StemFxChain {
  constructor(stem, effects, timing, { midiTracks = null } = {}) {
    this.stem = stem;
    this.midiTracks = midiTracks instanceof Set ? midiTracks : midiTracks ? new Set(midiTracks) : null;
    this.effects = effects instanceof Map ? effects : new Map(effects.map((e) => [e.id, e]));
    this.timing = timing;
    this.source = new SourceNode(stem.left, stem.right);
    this.length = this.source.length;
    this.head = this.source;
    this.active = [];
  }

  /** Rebuild the chain for a new span list. Allocates; call outside process(). */
  setSpans(spans) {
    const active = spans
      .filter((span) => {
        const effect = this.effects.get(span.effect);
        return effect && stemTargetedBy(this.stem, span, this.midiTracks) && effect.stem_dsp_mode in STEM_STAGES;
      })
      .sort((p, q) => {
        const sp = STEM_STAGES[this.effects.get(p.effect).stem_dsp_mode];
        const sq = STEM_STAGES[this.effects.get(q.effect).stem_dsp_mode];
        return sp !== sq ? sp - sq : compareSpans(p, q);
      });
    let head = this.source;
    const used = [];
    for (const span of active) {
      const node = new SpanNode(head, span, this.effects.get(span.effect), this.timing, this.length);
      if (node.size <= 0) continue;
      head = node;
      used.push(span);
    }
    this.head = head;
    this.active = used;
    return this;
  }

  read(channel, i) {
    return this.head.read(channel, i);
  }

  /** Add frames from stem sample positions to outL and outR (gain applied). */
  mixInto(outL, outR, positions, frames, gain = 1) {
    const head = this.head;
    for (let f = 0; f < frames; f += 1) {
      const i = positions[f];
      if (i < 0) continue;
      outL[f] += head.read(0, i) * gain;
      outR[f] += head.read(1, i) * gain;
    }
  }

  /** Render the whole processed stem; the offline equivalent of apply_stem_fx. */
  render() {
    const left = new Float64Array(this.length);
    const right = new Float64Array(this.length);
    for (let i = 0; i < this.length; i += 1) {
      left[i] = this.head.read(0, i);
      right[i] = this.head.read(1, i);
    }
    return { left, right };
  }
}

/**
 * Map the frames of one block to stem sample positions for a looping
 * transport. transport is { start_frame, start_tick, loop_start_tick,
 * loop_end_tick }. positions get -1 before the transport starts; laps, when
 * given, get the loop lap of each frame (0 holds start_tick). Positions come
 * from elapsed frames, so long loops never drift.
 */
export function blockPositions(timing, transport, blockStartFrame, frames, positions, laps = null) {
  const spt = timing.samplesPerTick;
  const loopStart = transport.loop_start_tick * spt;
  const loopLength = (transport.loop_end_tick - transport.loop_start_tick) * spt;
  const offset = (transport.start_tick - transport.loop_start_tick) * spt;
  for (let f = 0; f < frames; f += 1) {
    const elapsed = blockStartFrame + f - transport.start_frame;
    if (elapsed < 0 || !(loopLength > 0)) {
      positions[f] = -1;
      if (laps) laps[f] = -1;
      continue;
    }
    const unwrapped = offset + elapsed;
    const lap = Math.floor(unwrapped / loopLength);
    if (laps) laps[f] = lap;
    positions[f] = Math.floor(loopStart + (unwrapped - lap * loopLength));
  }
  return positions;
}

/** The loop position in ticks of a frame, for playhead reports. */
export function frameTick(timing, transport, frame) {
  const loopLength = transport.loop_end_tick - transport.loop_start_tick;
  const elapsedTicks = (frame - transport.start_frame) / timing.samplesPerTick;
  const offset = transport.start_tick - transport.loop_start_tick;
  let relative = (offset + elapsedTicks) % loopLength;
  if (relative < 0) relative += loopLength;
  return transport.loop_start_tick + relative;
}

// WAV decoding, the same rules as wav_render.read_wav_stereo_f32. Browsers'
// decodeAudioData refuses some valid files (odd-sized chunks with a pad
// byte), and this decoder also resamples exactly like the offline renderer.

function resampleLinear(samples, ratio) {
  const count = samples.length;
  if (count === 0) return new Float32Array(0);
  // Half-up rounding, the same as wav_render._resample.
  const size = Math.max(1, Math.floor(count / ratio + 0.5));
  const last = count - 1;
  const out = new Float32Array(size);
  for (let i = 0; i < size; i += 1) {
    const pos = i * ratio;
    const j = Math.trunc(pos);
    if (j >= last) out[i] = samples[last];
    else out[i] = samples[j] + (samples[j + 1] - samples[j]) * (pos - j);
  }
  return out;
}

/**
 * Decode a PCM (8, 16, 24 or 32 bit) or IEEE float (32 or 64 bit) mono or
 * stereo WAV file into { sampleRate, left, right } Float32Arrays at
 * targetRate (the file's own rate when omitted). Mono fills both channels.
 */
export function decodeWavStereo(arrayBuffer, targetRate = null) {
  const view = new DataView(arrayBuffer);
  const text = (offset) => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
  if (view.byteLength < 12 || text(0) !== "RIFF" || text(8) !== "WAVE") throw new Error("not a RIFF WAVE file");
  let offset = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= view.byteLength) {
    const kind = text(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (kind === "fmt ") {
      if (size < 16 || body + 16 > view.byteLength) throw new Error("invalid WAV fmt chunk");
      let code = view.getUint16(body, true);
      if (code === 0xfffe) {
        if (size < 40 || body + 40 > view.byteLength) throw new Error("invalid extensible WAV fmt chunk");
        code = view.getUint16(body + 24, true);
      }
      fmt = {
        code,
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        align: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (kind === "data") {
      if (!fmt) throw new Error("WAV data chunk before fmt chunk");
      dataOffset = body;
      dataSize = Math.min(size, view.byteLength - body);
      break;
    }
    offset = body + size + (size & 1);
  }
  if (dataOffset < 0) throw new Error("WAV file has no data chunk");
  const { code, channels, rate, align, bits } = fmt;
  const pcm = code === 1 && [8, 16, 24, 32].includes(bits);
  const float = code === 3 && (bits === 32 || bits === 64);
  if (!pcm && !float) throw new Error(`unsupported WAV encoding (format ${code}, ${bits} bits)`);
  if (channels !== 1 && channels !== 2) throw new Error(`unsupported WAV channel count: ${channels}`);
  if (rate < 1 || rate > 768000 || align !== (channels * bits) / 8) throw new Error("invalid WAV fmt chunk");
  const frames = Math.floor(dataSize / align);
  const width = bits / 8;
  const read = (at) => {
    if (float) {
      const v = bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      return Number.isFinite(v) ? v : 0; // NaN and +-Infinity become silence.
    }
    if (bits === 8) return (view.getUint8(at) - 128) / 128;
    if (bits === 16) return view.getInt16(at, true) / 32768;
    if (bits === 24) {
      const v = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16);
      return v / 8388608;
    }
    return view.getInt32(at, true) / 2147483648;
  };
  let left = new Float32Array(frames);
  let right = channels === 2 ? new Float32Array(frames) : left;
  for (let f = 0; f < frames; f += 1) {
    const at = dataOffset + f * align;
    left[f] = read(at);
    if (channels === 2) right[f] = read(at + width);
  }
  const target = targetRate ?? rate;
  if (target !== rate) {
    const ratio = rate / target;
    left = resampleLinear(left, ratio);
    right = channels === 2 ? resampleLinear(right, ratio) : left;
  }
  return { sampleRate: target, channels, left, right: channels === 2 ? right : new Float32Array(left) };
}
