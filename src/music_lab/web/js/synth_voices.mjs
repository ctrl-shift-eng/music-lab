// Built-in Web Audio synth and drum kit for live Punch-in FX playback.
//
// The voices mirror the offline renderer in src/music_lab/wav_render.py:
// the same synthesized drum one-shots (seeded mulberry32 noise), the same
// six-partial harmonic oscillator with its ADSR envelope, the same
// equal-power pan, CC7/CC11 levels and +-2 semitone pitch bend. No
// soundfonts or samples are involved.
//
// The pure helpers (drum shots, envelopes, pan and drum cut math) have no
// Web Audio dependency and are unit tested in Node. SynthVoices builds the
// node graph on any AudioContext-like object.

import { decodeMidiTarget } from "./punch_fx_engine.mjs";
import { LIMIT_HEADROOM, meterState, peakOf, softLimitCurve, toDbfs } from "./stem_dsp_kernel.mjs";

export const MIDI_BUS_GAIN = 0.5;
export const PITCH_BEND_RANGE = 2;
export const PERCUSSION_CHANNEL = 9;
export const PARTIALS = Object.freeze([1.0, 0.42, 0.24, 0.13, 0.07, 0.04]);
export const ADSR = Object.freeze({ attack: 0.005, decay: 0.12, sustain: 0.6, release: 0.08 });
const DRUM_FADE_SECONDS = 0.004;
/** The fade that chokes a melodic release at a later Mute start, like wav_render.MUTE_FADE_SEC. */
export const MUTE_FADE_SECONDS = 0.004;
/** Neutral strip values: CC7, CC11, CC10 and pitch bend. */
export const CONTROL_DEFAULTS = Object.freeze({ volume: 127, expression: 127, pan: 64, bend: 0 });

// Pure helpers.

function noise(seed, count) {
  let state = seed >>> 0;
  const out = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1) >>> 0;
    t = (t ^ ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0)) >>> 0;
    out[i] = ((t ^ (t >>> 14)) >>> 0) / 2147483648.0 - 1.0;
  }
  return out;
}

function highpass(samples) {
  const out = new Float64Array(samples.length);
  let previous = 0;
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = samples[i] - previous;
    previous = samples[i];
  }
  return out;
}

/** The drum voice for a General MIDI percussion pitch, like wav_render._drum_kind. */
export function drumKind(pitch) {
  if (pitch === 35 || pitch === 36) return "kick";
  if (pitch === 38 || pitch === 40) return "snare";
  if (pitch === 39) return "clap";
  if (pitch === 42 || pitch === 44 || pitch === 54) return "hat_closed";
  if (pitch === 46) return "hat_open";
  if ([41, 43, 45, 47, 48, 50].includes(pitch)) return "tom";
  if ([49, 52, 55, 57].includes(pitch)) return "cymbal";
  if ([51, 53, 59].includes(pitch)) return "ride";
  if (pitch === 37 || pitch === 56) return "rim";
  return "blip";
}

const NOISE_VOICES = {
  hat_closed: [0.018, 0.08, 0x4a7c, 0.45],
  hat_open: [0.14, 0.45, 0x4a7d, 0.4],
  cymbal: [0.45, 1.2, 0xc7b1, 0.35],
  ride: [0.3, 0.8, 0x91de, 0.3],
  rim: [0.012, 0.05, 0x217a, 0.5],
  blip: [0.05, 0.15, 0xb119, 0.4],
};

/** Render one drum one-shot as samples, exactly like wav_render._DrumKit._make. */
export function renderDrumShot(pitch, rate) {
  const kind = drumKind(pitch);
  const length = (seconds) => Math.max(1, Math.trunc(seconds * rate));
  const { exp, sin } = Math;
  const tau = 2 * Math.PI;
  if (kind === "kick") {
    const n = length(0.35);
    const out = new Float64Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / rate;
      phase += (tau * (45 + 105 * exp(-t / 0.03))) / rate;
      out[i] = 0.95 * sin(phase) * exp(-t / 0.12) + 0.2 * exp(-t / 0.002);
    }
    return out;
  }
  if (kind === "tom") {
    const n = length(0.35);
    const base = 70 * 2 ** ((pitch - 41) / 12);
    const out = new Float64Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / rate;
      phase += (tau * base * (1 + 0.4 * exp(-t / 0.04))) / rate;
      out[i] = 0.8 * sin(phase) * exp(-t / 0.16);
    }
    return out;
  }
  if (kind === "snare" || kind === "clap") {
    const n = length(0.25);
    const hiss = highpass(noise(kind === "snare" ? 0x5a3e : 0xc1a9, n));
    const out = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const t = i / rate;
      if (kind === "snare") {
        const body = 0.45 * sin(tau * 185 * t) * exp(-t / 0.05);
        out[i] = body + 0.55 * hiss[i] * exp(-t / 0.07);
      } else {
        const burst = Math.max(...[0.0, 0.011, 0.022].map((d) => exp(-(((t - d) / 0.004) ** 2))));
        out[i] = 0.8 * hiss[i] * Math.max(burst, exp(-t / 0.06) * (t > 0.022 ? 1 : 0));
      }
    }
    return out;
  }
  const [decay, seconds, seed, gain] = NOISE_VOICES[kind];
  const n = length(seconds);
  const hiss = highpass(highpass(noise(seed, n)));
  const tone = { ride: 3100.0, rim: 1700.0, blip: 440 * 2 ** ((pitch - 69) / 12) }[kind];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const value = tone === undefined ? hiss[i] : 0.5 * hiss[i] + 0.6 * sin(tau * tone * t);
    out[i] = gain * value * exp(-t / decay);
  }
  return out;
}

/** The ADSR level n samples after note on, with note off at off; wav_render._adsr. */
export function adsrLevel(n, off, rate) {
  const attack = ADSR.attack * rate;
  const decay = ADSR.decay * rate;
  const held = (m) => {
    if (m < attack) return m / attack;
    if (m < attack + decay) return 1 - ((1 - ADSR.sustain) * (m - attack)) / decay;
    return ADSR.sustain;
  };
  if (n < off) return held(n);
  return held(off) * Math.max(0, 1 - (n - off) / (ADSR.release * rate));
}

/**
 * Envelope breakpoints [[seconds after start, level], ...] for a note held
 * for durationSec, as linear ramps that trace adsrLevel.
 */
export function adsrPoints(durationSec, peak = 1) {
  const { attack, decay, sustain, release } = ADSR;
  const points = [[0, 0]];
  const heldAt = (t) => {
    if (t < attack) return t / attack;
    if (t < attack + decay) return 1 - ((1 - sustain) * (t - attack)) / decay;
    return sustain;
  };
  if (durationSec > attack) points.push([attack, peak]);
  if (durationSec > attack + decay) points.push([attack + decay, sustain * peak]);
  points.push([durationSec, heldAt(durationSec) * peak]);
  points.push([durationSec + release, 0]);
  return points;
}

/** Equal-power gains for a CC10 pan value, unity at centre; wav_render._Curves.gains. */
export function panGains(pan, volume = 127, expression = 127) {
  const level = (volume * expression) / 16129;
  const angle = ((pan / 127) * Math.PI) / 2;
  return [level * Math.cos(angle) * Math.SQRT2, level * Math.sin(angle) * Math.SQRT2];
}

/** StereoPannerNode position for a CC10 value: the same equal-power curve. */
export function panPosition(pan) {
  return Math.max(-1, Math.min(1, (2 * pan) / 127 - 1));
}

/** Pitch bend (-8192..8191) to cents at the +-2 semitone range. */
export function bendCents(value) {
  return (value / 8192) * PITCH_BEND_RANGE * 100;
}

export function midiFrequency(pitch) {
  return 440 * 2 ** ((pitch - 69) / 12);
}

/**
 * Whether span reaches a note's sound, like wav_render._targets. A stem
 * overlay hit (note.stem_target set) answers to its own stem target and the
 * group; a MIDI note to its track, named bare or escaped (decodeMidiTarget).
 */
export function spanTargetsNote(span, note, group) {
  if (span.group !== group) return false;
  if (span.scope === "group") return true;
  const track = String(span.track);
  if (note.stem_target) return track === note.stem_target;
  if (track.startsWith("stem:")) return false;
  return decodeMidiTarget(track) === note.track;
}

/**
 * Samples from a note's start to the first later Mute that targets it, or
 * Infinity; wav_render._Synth.mute_cut. A drum tail or a melodic release
 * never rings into a Mute that starts after the note.
 */
export function muteCutSamples(note, group, spans, timing, effects) {
  const start = timing.sample(note.start_tick);
  let cut = Infinity;
  for (const span of spans) {
    if (!spanTargetsNote(span, note, group)) continue;
    if (effects.get(span.effect)?.stem_dsp_mode !== "gain_ramp_silence") continue;
    if (note.start_tick < span.start_tick) cut = Math.min(cut, timing.sample(span.start_tick) - start);
  }
  return cut;
}

/**
 * Samples a drum hit may ring before Mute or Short chokes it, like the cut
 * in wav_render._Synth._drum. Returns shotLength when nothing chokes it.
 * effects maps effect id to its spec entry; timing is a stem_dsp_kernel Timing.
 */
export function drumCutSamples(note, group, spans, timing, effects, shotLength) {
  const rate = timing.sampleRate;
  const start = timing.sample(note.start_tick);
  let cut = shotLength;
  for (const span of spans) {
    if (!spanTargetsNote(span, note, group)) continue;
    const effect = effects.get(span.effect);
    const mode = effect.stem_dsp_mode;
    if (mode === "gain_ramp_silence" && note.start_tick < span.start_tick) {
      cut = Math.min(cut, timing.sample(span.start_tick) - start);
    } else if (mode === "envelope_gate" && span.start_tick <= note.start_tick && note.start_tick < span.end_tick) {
      cut = Math.min(cut, Math.trunc((effect.params.stem_gate_ms * rate) / 1000));
    }
  }
  return cut;
}

// Web Audio graph.

/** A bus: gain, analyser and a peak meter readout. */
class Bus {
  constructor(ctx, name, destination) {
    this.name = name;
    this.input = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.input.connect(this.analyser);
    this.input.connect(destination);
    this.scratch = new Float32Array(this.analyser.fftSize);
  }

  meter() {
    this.analyser.getFloatTimeDomainData(this.scratch);
    const peak = peakOf(this.scratch);
    return { peak, peak_dbfs: toDbfs(peak), state: meterState(peak) };
  }
}

function cancelParam(param, when) {
  param.cancelScheduledValues(when);
}

/** One track's strip: level (CC7 x CC11), equal-power pan and pitch bend. */
export class TrackStrip {
  constructor(ctx, bus) {
    this.level = ctx.createGain();
    this.panner = ctx.createStereoPanner();
    this.makeup = ctx.createGain();
    this.makeup.gain.value = Math.SQRT2; // StereoPanner centre is -3 dB; Python's is unity.
    this.level.connect(this.panner);
    this.panner.connect(this.makeup);
    this.makeup.connect(bus.input);
    this.volume = 127;
    this.expression = 127;
    this.bend = 0;
    this.voices = new Set();
  }

  control(control, when) {
    if (control.kind === "pitch_bend") {
      this.bend = control.value;
      const cents = bendCents(control.value);
      for (const voice of this.voices) voice.osc?.detune.setValueAtTime(cents, when);
      return;
    }
    if (control.controller === 10) this.panner.pan.setValueAtTime(panPosition(control.value), when);
    else if (control.controller === 7 || control.controller === 11) {
      if (control.controller === 7) this.volume = control.value;
      else this.expression = control.value;
      this.level.gain.setValueAtTime((this.volume * this.expression) / 16129, when);
    }
  }

  /** Drop level, pan and bend automation scheduled at or after when. */
  cancelAfter(when) {
    cancelParam(this.level.gain, when);
    cancelParam(this.panner.pan, when);
    for (const voice of this.voices) if (voice.osc) cancelParam(voice.osc.detune, when);
  }

  /** Return to neutral at when: full volume and expression, centre pan, no bend. */
  reset(when) {
    this.volume = CONTROL_DEFAULTS.volume;
    this.expression = CONTROL_DEFAULTS.expression;
    this.bend = CONTROL_DEFAULTS.bend;
    this.level.gain.setValueAtTime(1, when);
    this.panner.pan.setValueAtTime(0, when);
    for (const voice of this.voices) voice.osc?.detune.setValueAtTime(0, when);
  }
}

/**
 * The live synth: percussion and melodic buses with analysers, a soft
 * limiter on the master, per-track strips and scheduled voices.
 */
export class SynthVoices {
  constructor(ctx, { destination = ctx.destination, headroom = LIMIT_HEADROOM } = {}) {
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 2048;
    this.trim = ctx.createGain();
    this.trim.gain.value = 1 / headroom;
    this.limiter = ctx.createWaveShaper();
    this.limiter.curve = softLimitCurve(4096, headroom);
    this.limiter.oversample = "2x";
    this.master.connect(this.masterAnalyser);
    this.master.connect(this.trim);
    this.trim.connect(this.limiter);
    this.limiter.connect(destination);
    this.buses = {
      percussion: new Bus(ctx, "percussion", this.master),
      melodic: new Bus(ctx, "melodic", this.master),
    };
    this.strips = new Map();
    // Stem overlay hits get a neutral strip per bus, kept apart from the
    // MIDI track strips: no MIDI automation reaches them, as offline.
    this.overlayStrips = new Map();
    this.voices = new Set();
    this.shots = new Map();
    const real = new Float32Array(PARTIALS.length + 1);
    const imag = new Float32Array(PARTIALS.length + 1);
    PARTIALS.forEach((level, index) => {
      imag[index + 1] = level;
    });
    this.wave = ctx.createPeriodicWave(real, imag);
    this.masterScratch = new Float32Array(this.masterAnalyser.fftSize);
  }

  /** The bus input node for a group, for the stem worklet outputs. */
  busInput(group) {
    return this.buses[group === "percussion" ? "percussion" : "melodic"].input;
  }

  strip(track, group) {
    const key = `${group}\u0000${track}`;
    if (!this.strips.has(key)) this.strips.set(key, new TrackStrip(this.ctx, this.buses[group]));
    return this.strips.get(key);
  }

  /**
   * The neutral strip stem overlay hits (note.stem_target) play through:
   * unity level, centre pan, no bend, like wav_render's neutral curves. It
   * is not in this.strips, so a MIDI track named "stem:<id>" never shares
   * it and controlTracks() never lists it.
   */
  overlayStrip(group) {
    if (!this.overlayStrips.has(group)) this.overlayStrips.set(group, new TrackStrip(this.ctx, this.buses[group]));
    return this.overlayStrips.get(group);
  }

  shot(pitch) {
    if (!this.shots.has(pitch)) {
      const rate = this.ctx.sampleRate;
      const samples = renderDrumShot(pitch, rate);
      const buffer = this.ctx.createBuffer(1, samples.length, rate);
      buffer.getChannelData(0).set(samples);
      this.shots.set(pitch, buffer);
    }
    return this.shots.get(pitch);
  }

  /**
   * Schedule a note. group is "percussion" or "melodic". cutSeconds chokes
   * the sound: a drum shot under Mute or Short, or a melodic release that
   * would ring into a later Mute (a 4 ms fade ends at the cut). Melodic
   * notes otherwise play durationSec plus the release tail. lap tags the
   * voice with the loop lap it belongs to, for live re-evaluation.
   */
  scheduleNote(note, when, durationSec, group, { cutSeconds = Infinity, lap = null } = {}) {
    const strip = note.stem_target ? this.overlayStrip(group) : this.strip(note.track, group);
    const drum = note.channel === PERCUSSION_CHANNEL || group === "percussion";
    if (!drum && !(cutSeconds > 0)) return null;
    const env = this.ctx.createGain();
    env.connect(strip.level);
    const voice = { note, group, lap, start: when, endAt: when + durationSec, env, osc: null, source: null, strip, stopAt: when };
    if (drum) {
      const buffer = this.shot(note.pitch);
      const length = buffer.duration;
      const cut = Math.min(length, cutSeconds);
      if (!(cut > 0)) {
        env.disconnect();
        return null;
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(env);
      const level = (MIDI_BUS_GAIN * note.velocity) / 127;
      env.gain.setValueAtTime(level, when);
      if (cut < length) {
        const fade = Math.min(cut, DRUM_FADE_SECONDS);
        env.gain.setValueAtTime(level, when + cut - fade);
        env.gain.linearRampToValueAtTime(0, when + cut);
      }
      source.start(when);
      source.stop(when + cut);
      voice.source = source;
      voice.stopAt = when + cut;
    } else {
      const osc = this.ctx.createOscillator();
      osc.setPeriodicWave(this.wave);
      const frequency = midiFrequency(note.pitch);
      osc.frequency.setValueAtTime(frequency, when);
      osc.detune.setValueAtTime(bendCents(strip.bend), when);
      const filter = this.ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(Math.min(this.ctx.sampleRate / 2 - 1, frequency * 8), when);
      osc.connect(filter);
      filter.connect(env);
      const peak = (MIDI_BUS_GAIN * 0.22 * note.velocity) / 127;
      const held = Math.max(1 / this.ctx.sampleRate, durationSec);
      const natural = held + ADSR.release;
      env.gain.setValueAtTime(0, when);
      let stopAt = when + durationSec + ADSR.release + 0.01;
      if (cutSeconds < natural) {
        // Trace the envelope up to the fade start, then fade to zero at the cut.
        const rate = this.ctx.sampleRate;
        const fadeStart = Math.max(0, cutSeconds - MUTE_FADE_SECONDS);
        for (const [offset, level] of adsrPoints(held, peak).slice(1)) {
          if (offset >= fadeStart) break;
          env.gain.linearRampToValueAtTime(level, when + offset);
        }
        const level = adsrLevel(fadeStart * rate, held * rate, rate) * peak;
        env.gain.linearRampToValueAtTime(level, when + fadeStart);
        env.gain.linearRampToValueAtTime(0, when + cutSeconds);
        stopAt = when + cutSeconds;
      } else {
        for (const [offset, level] of adsrPoints(held, peak).slice(1)) {
          env.gain.linearRampToValueAtTime(level, when + offset);
        }
      }
      osc.start(when);
      osc.stop(stopAt);
      voice.osc = osc;
      voice.filter = filter;
      voice.source = osc;
      voice.stopAt = stopAt;
    }
    this.voices.add(voice);
    strip.voices.add(voice);
    voice.source.onended = () => this.release(voice);
    return voice;
  }

  release(voice) {
    this.voices.delete(voice);
    voice.strip.voices.delete(voice);
    try {
      voice.env.disconnect();
    } catch {
      // Already disconnected.
    }
  }

  scheduleControl(control, when, group) {
    this.strip(control.track, group).control(control, when);
  }

  /** Stop a voice at when with a short fade. */
  choke(voice, when) {
    const fade = 0.005;
    const at = Math.max(when, voice.start);
    const gain = voice.env.gain;
    if (typeof gain.cancelAndHoldAtTime === "function") {
      gain.cancelAndHoldAtTime(at);
    } else {
      gain.cancelScheduledValues(at);
      gain.setValueAtTime(gain.value, at);
    }
    gain.linearRampToValueAtTime(0, at + fade);
    try {
      voice.source.stop(at + fade);
    } catch {
      // Already stopped.
    }
    voice.stopAt = Math.min(voice.stopAt, at + fade);
  }

  /** Voices sounding at when: started and not yet stopped. */
  activeVoices(when) {
    return [...this.voices].filter((voice) => voice.start <= when && voice.stopAt > when);
  }

  /**
   * Choke sounding voices that a new Mute targets: the group, and either a
   * MIDI track name or a stem target ("stem:<id>", its overlay hits only).
   */
  chokeWhere({ group, track = null, stemTarget = null }, when) {
    for (const voice of [...this.voices]) {
      if (voice.group !== group) continue;
      if (stemTarget !== null && voice.note.stem_target !== stemTarget) continue;
      if (track !== null && (voice.note.track !== track || voice.note.stem_target)) continue;
      if (voice.start <= when && voice.stopAt > when) this.choke(voice, when);
    }
  }

  /**
   * Drop voices scheduled to start after when, and strip automation
   * (level, pan, bend) scheduled at or after when (live re-evaluation).
   */
  cancelAfter(when) {
    for (const strip of this.strips.values()) strip.cancelAfter(when);
    for (const voice of [...this.voices]) {
      if (voice.start > when) {
        try {
          voice.source.stop();
        } catch {
          // Not started.
        }
        this.release(voice);
      }
    }
  }

  /** Stop and drop every voice now, and return every strip to neutral. */
  allNotesOff() {
    const now = this.ctx.currentTime;
    for (const strip of this.strips.values()) {
      strip.cancelAfter(now);
      strip.reset(now);
    }
    for (const voice of [...this.voices]) {
      if (voice.start > now) {
        try {
          voice.source.stop();
        } catch {
          // Not started.
        }
        this.release(voice);
      } else {
        this.choke(voice, now);
      }
    }
  }

  /** Bus and master meters from the analysers. */
  meters() {
    this.masterAnalyser.getFloatTimeDomainData(this.masterScratch);
    const peak = peakOf(this.masterScratch);
    return {
      percussion: this.buses.percussion.meter(),
      melodic: this.buses.melodic.meter(),
      master: { peak, peak_dbfs: toDbfs(peak), state: meterState(peak) },
    };
  }

  disconnect() {
    this.allNotesOff();
    this.master.disconnect();
    this.limiter.disconnect();
  }
}

