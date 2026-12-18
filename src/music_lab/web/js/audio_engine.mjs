// The live Punch-in FX transport and performance engine.
//
// MusicLabAudioEngine loads a session from the local server, plays its loop
// with a lookahead scheduler, turns pad holds into live FX spans, and drives
// the built-in synth (synth_voices.mjs), the stem AudioWorklet
// (dsp_worklet.js) and Web MIDI Out (midi_bridge.mjs). The UI binds to its
// methods and events; the engine never touches the DOM.
//
// Ticks: the transport counts "unwrapped" ticks that grow forever from the
// start tick. Lap n of the loop [loopStart, loopEnd) covers unwrapped ticks
// loopStart + n * L to loopStart + (n + 1) * L, and lap 0 holds the start
// tick. A held pad covers the unwrapped ticks from its press to its release,
// so each lap gets its own span list: the persisted fx_spans plus the part
// of every hold inside that lap.
//
// Every dependency (fetch, AudioContext, worklet node, timers, clocks, ids
// and seeds) is injectable, so Node tests run the engine headless.

import {
  canonicalJson,
  createPunchFxEngine,
  decodeMidiTarget,
  isStemTarget,
  mergeLiveSpans,
  sortNotes,
  splitLoopHold,
} from "./punch_fx_engine.mjs";
import { Timing, decodeWavStereo } from "./stem_dsp_kernel.mjs";
import { CONTROL_DEFAULTS, SynthVoices, drumCutSamples, muteCutSamples } from "./synth_voices.mjs";
import { WebMidiBridge } from "./midi_bridge.mjs";

export const PROCESSOR_NAME = "music-lab-punch-fx-processor";
export const DEFAULT_LOOKAHEAD_SEC = 0.1;
export const DEFAULT_TICK_MS = 25;
export const START_DELAY_SEC = 0.06;
const CACHE_LIMIT = 16;
const CONTROL_KEYS = Object.freeze(["volume", "expression", "pan", "bend"]);
// MIDI Out also chases CC64 sustain, so a stop, panic or Mute never leaves
// an external synth holding notes, and play resumes the pedal in force.
const MIDI_KEYS = Object.freeze([...CONTROL_KEYS, "sustain"]);
const MIDI_DEFAULTS = Object.freeze({ ...CONTROL_DEFAULTS, sustain: 0 });
const CC_KEYS = Object.freeze({ 7: "volume", 10: "pan", 11: "expression", 64: "sustain" });
const KEY_CC = Object.freeze({ volume: 7, pan: 10, expression: 11, sustain: 64 });

function controlKey(control) {
  return control.kind === "pitch_bend" ? "bend" : CC_KEYS[control.controller] ?? null;
}

/**
 * Merge source controls with a performance's FX controls in the order the
 * offline renderer and MIDI writer use: by tick, source controls first on
 * a tie, so FX controls win (wav_render._Curves, midi_io._track_events).
 */
export function mergeControls(sourceControls, fxControls) {
  const merged = [...sourceControls.map((c, i) => [c, 0, i]), ...fxControls.map((c, i) => [c, 1, i])];
  merged.sort((a, b) => a[0].tick - b[0].tick || a[1] - b[1] || a[2] - b[2]);
  return merged.map(([control]) => control);
}

/**
 * The control state per track after the controls at or before tick
 * (inclusive) or strictly before it: Map track -> { channel, volume?, pan?,
 * expression?, bend? }. Keys no control set are absent.
 */
export function controlStateAt(controls, tick, { inclusive = true } = {}) {
  const state = new Map();
  for (const control of controls) {
    if (inclusive ? control.tick > tick : control.tick >= tick) break;
    const key = controlKey(control);
    if (!key) continue;
    if (!state.has(control.track)) state.set(control.track, { channel: control.channel });
    state.get(control.track)[key] = control.value;
  }
  return state;
}

/**
 * The control state per MIDI channel after the controls at or before tick
 * (inclusive) or strictly before it, in event order across every track on
 * the channel: Map channel -> { volume?, pan?, expression?, bend?, sustain? }.
 */
export function channelStateAt(controls, tick, { inclusive = true } = {}) {
  const state = new Map();
  for (const control of controls) {
    if (inclusive ? control.tick > tick : control.tick >= tick) break;
    const key = controlKey(control);
    if (!key) continue;
    if (!state.has(control.channel)) state.set(control.channel, {});
    state.get(control.channel)[key] = control.value;
  }
  return state;
}

function makeControl(key, tick, track, channel, value) {
  return key === "bend"
    ? { tick, track, channel, kind: "pitch_bend", value }
    : { tick, track, channel, kind: "cc", controller: KEY_CC[key], value };
}

// Capabilities.

/**
 * What this page can do. AudioWorklet and Web MIDI need a secure context
 * (HTTPS, localhost or 127.0.0.1). On an insecure origin the synth still
 * plays, stems and MIDI do not, and banner explains how to fix it.
 */
export function detectCapabilities(env = globalThis) {
  const secureContext = env.isSecureContext === true;
  const AudioContextClass = env.AudioContext || env.webkitAudioContext || null;
  const audioContext = typeof AudioContextClass === "function";
  // AudioWorkletNode is only exposed in secure contexts.
  const audioWorklet = audioContext && secureContext && typeof env.AudioWorkletNode === "function";
  const webMidi = secureContext && typeof env.navigator?.requestMIDIAccess === "function";
  const warnings = [];
  let banner = null;
  if (!secureContext) {
    const origin = env.location?.origin ?? "this origin";
    banner =
      `Music Lab is open on an insecure origin (${origin}). Browsers turn off AudioWorklet stems and Web MIDI there. ` +
      "Open it on http://localhost or http://127.0.0.1, or behind an HTTPS reverse proxy.";
    warnings.push("insecure-context");
  }
  if (!audioContext) {
    banner = banner ?? "This browser has no Web Audio support, so Music Lab cannot play audio.";
    warnings.push("no-web-audio");
  } else if (!audioWorklet) {
    warnings.push("no-audio-worklet");
    banner = banner ?? "This browser has no AudioWorklet, so WAV stems will not play. MIDI tracks still play.";
  }
  if (!webMidi) warnings.push("no-web-midi");
  return {
    secureContext,
    audioContext,
    audioWorklet,
    webMidi,
    canPlay: audioContext,
    canPlayStems: audioWorklet,
    warnings,
    banner,
  };
}

// Tick and time math.

export function secondsPerTick(tempoUs, ppq) {
  return tempoUs / 1_000_000 / ppq;
}

/** The lap of an unwrapped tick; lap 0 holds the loop start. */
export function loopLap(unwrapped, loopStart, loopEnd) {
  return Math.floor((unwrapped - loopStart) / (loopEnd - loopStart));
}

/** The loop position of an unwrapped tick. */
export function loopPosition(unwrapped, loopStart, loopEnd) {
  const length = loopEnd - loopStart;
  return unwrapped - loopLap(unwrapped, loopStart, loopEnd) * length;
}

/**
 * Split the unwrapped range [from, to) at loop boundaries. Each segment is
 * { lap, fromTick, toTick, shift } in loop positions; unwrapped = tick + shift.
 */
export function scheduleSegments(from, to, loopStart, loopEnd) {
  const length = loopEnd - loopStart;
  if (!(length > 0)) throw new Error("loop end must follow loop start");
  const segments = [];
  let cursor = from;
  while (cursor < to) {
    const lap = loopLap(cursor, loopStart, loopEnd);
    const shift = lap * length;
    const lapEnd = loopEnd + shift;
    const end = Math.min(to, lapEnd);
    segments.push({ lap, fromTick: cursor - shift, toTick: end - shift, shift });
    cursor = end;
  }
  return segments;
}

/** Maps AudioContext time to unwrapped ticks at a constant tempo. */
export class TransportClock {
  constructor(ppq, tempoUs) {
    this.spt = secondsPerTick(tempoUs, ppq);
    this.startTime = 0;
    this.startTick = 0;
  }

  start(time, tick) {
    this.startTime = time;
    this.startTick = tick;
  }

  unwrappedAt(time) {
    return this.startTick + (time - this.startTime) / this.spt;
  }

  timeAt(unwrapped) {
    return this.startTime + (unwrapped - this.startTick) * this.spt;
  }
}

function lowerBound(values, target) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function defaultIds() {
  let count = 0;
  const stamp = Date.now().toString(36);
  return () => {
    count += 1;
    return `rec-${stamp}-${count}`;
  };
}

/** The live engine. See the module comment for the tick model. */
export class MusicLabAudioEngine {
  constructor(options = {}) {
    const env = options.env ?? globalThis;
    this.env = env;
    this.fetch = options.fetch ?? (typeof env.fetch === "function" ? env.fetch.bind(env) : null);
    this.baseUrl = options.baseUrl ?? "";
    this.workletUrl = options.workletUrl ?? new URL("./dsp_worklet.js", import.meta.url).href;
    this.createContext =
      options.createContext ??
      (() => new (env.AudioContext || env.webkitAudioContext)({ latencyHint: "interactive" }));
    this.createWorkletNode =
      options.createWorkletNode ??
      ((ctx) =>
        new env.AudioWorkletNode(ctx, PROCESSOR_NAME, {
          numberOfInputs: 0,
          numberOfOutputs: 2,
          outputChannelCount: [2, 2],
        }));
    this.createSynth = options.createSynth ?? ((ctx) => new SynthVoices(ctx));
    this.timers = options.timers ?? {
      setInterval: (fn, ms) => env.setInterval(fn, ms),
      clearInterval: (id) => env.clearInterval(id),
    };
    this.performanceNow = options.performanceNow ?? (() => env.performance.now());
    this.seedFactory = options.seedFactory ?? (() => Math.floor(Math.random() * 4294967296) >>> 0);
    this.idFactory = options.idFactory ?? defaultIds();
    this.lookahead = options.lookaheadSec ?? DEFAULT_LOOKAHEAD_SEC;
    this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
    this.persist = options.persist ?? true;
    this.capabilities = options.capabilities ?? detectCapabilities(env);

    this.listeners = new Map();
    this.spec = null;
    this.fx = null;
    this.session = null;
    this.ctx = null;
    this.synth = null;
    this.worklet = null;
    this.midi = null;
    this.internalAudio = true;
    this.midiOut = false;
    this.latchMode = false;
    this.recordArmed = false;
    this.scope = "group";
    this.scopeTrack = null;
    this.playing = false;
    this.holds = new Map();
    this.released = [];
    this.optimistic = new Map();
    this.saveError = null;
    this.sourceControls = [];
    this.holdCount = 0;
    this.cache = new Map();
    this.postedLaps = new Map();
    this.stemMeters = null;
    this.timer = null;
    this.synthCursor = 0;
    this.midiCursor = 0;
    // MIDI channels this engine has sent to since the output was last reset
    // (stop, MIDI Out off, a new session or output): control resets reach
    // them even when the current lap no longer uses them.
    this.usedMidiChannels = new Set();
    this.pending = Promise.resolve();
  }

  // Events.

  /**
   * Subscribe to "loaded", "reloaded", "state", "pads", "playhead", "meter",
   * "span-recorded", "persisted", "persist-failed" or "error".
   */
  on(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
    return () => this.listeners.get(type)?.delete(listener);
  }

  emit(type, detail) {
    for (const listener of this.listeners.get(type) ?? []) {
      try {
        listener(detail);
      } catch (error) {
        if (type !== "error") this.emit("error", { message: String(error?.message ?? error), source: type });
      }
    }
  }

  state() {
    return {
      loaded: Boolean(this.session),
      audio: this.ctx ? this.ctx.state ?? "running" : "off",
      stems: Boolean(this.worklet),
      playing: this.playing,
      internalAudio: this.internalAudio,
      midiOut: this.midiOut,
      latchMode: this.latchMode,
      recordArmed: this.recordArmed,
      scope: this.scope,
      scopeTrack: this.scopeTrack,
      loop: this.loop ? { ...this.loop } : null,
      capabilities: this.capabilities,
      stateDigest: this.stateDigest ?? null,
    };
  }

  emitState() {
    this.emit("state", this.state());
  }

  // Session.

  async getJson(path, init) {
    if (!this.fetch) throw new Error("fetch is not available");
    const response = await this.fetch(`${this.baseUrl}${path}`, init);
    const body = await response.json();
    if (!response.ok) {
      const error = new Error(body?.error ?? `HTTP ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  }

  /** Load /api/spec and /api/session. Decodes stems too when audio has started. */
  async load() {
    const [spec, session] = await Promise.all([this.getJson("/api/spec"), this.getJson("/api/session")]);
    this.setSession(spec, session);
    if (this.ctx && this.worklet) await this.loadStems();
    return session;
  }

  /** Use a spec and session manifest directly (tests, or a UI with its own fetch). */
  setSession(spec, session) {
    this.spec = spec;
    this.fx = createPunchFxEngine(spec);
    this.effects = this.fx.effects;
    this.session = session;
    this.ppq = session.ppq;
    this.tempoUs = session.tempo_us;
    this.notes = session.notes ?? [];
    this.sourceControls = session.controls ?? [];
    this.persistedSpans = session.fx_spans ?? [];
    this.optimistic.clear();
    this.trackGroups = { ...(session.track_groups ?? {}) };
    this.stemGroups = { ...(session.stem_groups ?? {}) };
    this.stateDigest = session.state_digest ?? null;
    const [numerator, denominator] = session.time_signature ?? [4, 4];
    const bar = Math.max(1, Math.floor((this.ppq * 4 * numerator) / denominator));
    const total = Math.max(bar, Math.ceil((session.total_ticks ?? 0) / bar) * bar);
    this.barTicks = bar;
    this.loop = { start: 0, end: total };
    this.clock = new TransportClock(this.ppq, this.tempoUs);
    if (this.ctx) this.timing = new Timing(this.ppq, this.tempoUs, this.ctx.sampleRate);
    this.cache.clear();
    this.postedLaps.clear();
    this.usedMidiChannels.clear();
    this.postConfig();
    this.emit("loaded", { session });
    this.emitState();
  }

  /** MIDI track names: a bare legacy span track that names one is never a stem. */
  midiTrackNames() {
    const names = new Set((this.session?.tracks ?? []).map((track) => track.name));
    for (const note of this.notes ?? []) names.add(note.track);
    for (const control of this.sourceControls ?? []) names.add(control.track);
    return [...names].sort();
  }

  groupOf(track, channel = 0) {
    if (track in this.trackGroups) return this.trackGroups[track];
    return this.fx.defaultTrackGroup(track, [channel]);
  }

  setTrackGroups(groups) {
    this.trackGroups = { ...this.trackGroups, ...groups };
    this.cache.clear();
    this.refreshLive();
  }

  setStemGroups(groups) {
    this.stemGroups = { ...this.stemGroups, ...groups };
    this.worklet?.port.postMessage({ type: "groups", stem_groups: this.stemGroups });
    this.cache.clear(); // Stem overlay hits depend on the stem groups.
    this.refreshLive();
  }

  // Audio.

  /**
   * Create the AudioContext, synth and stem worklet. Call it from a user
   * gesture. Never throws for missing features: check capabilities.banner.
   */
  async startAudio() {
    if (this.ctx) {
      await this.ctx.resume?.();
      this.emitState();
      return this.state();
    }
    if (!this.capabilities.canPlay) {
      this.emit("error", { message: this.capabilities.banner, source: "capabilities" });
      this.emitState();
      return this.state();
    }
    this.ctx = this.createContext();
    this.timing = new Timing(this.ppq ?? 480, this.tempoUs ?? 500000, this.ctx.sampleRate);
    this.synth = this.createSynth(this.ctx);
    if (this.capabilities.audioWorklet) {
      try {
        await this.ctx.audioWorklet.addModule(this.workletUrl);
        this.worklet = this.createWorkletNode(this.ctx);
        this.worklet.connect(this.synth.busInput("percussion"), 0);
        this.worklet.connect(this.synth.busInput("melodic"), 1);
        this.worklet.port.onmessage = (event) => this.onWorkletMessage(event.data);
        this.postConfig();
        if (this.session) await this.loadStems();
      } catch (error) {
        this.worklet = null;
        this.capabilities = {
          ...this.capabilities,
          canPlayStems: false,
          warnings: [...this.capabilities.warnings, "worklet-failed"],
          banner: `The stem audio worklet did not load (${error?.message ?? error}). MIDI tracks still play.`,
        };
        this.emit("error", { message: this.capabilities.banner, source: "worklet" });
      }
    }
    await this.ctx.resume?.();
    this.emitState();
    return this.state();
  }

  postConfig() {
    if (!this.worklet || !this.spec) return;
    this.worklet.port.postMessage({
      type: "config",
      effects: this.spec.effects,
      ppq: this.ppq,
      tempo_us: this.tempoUs,
      midi_tracks: this.midiTrackNames(),
    });
    this.worklet.port.postMessage({ type: "spans", lap: null, spans: this.persistedSpans });
  }

  /**
   * Fetch and decode every stem, then hand the PCM to the worklet. A stem
   * that fails is reported with an "error" event and skipped.
   */
  async loadStems() {
    if (!this.worklet || !this.session) return [];
    const stems = [];
    const transfer = [];
    for (const stem of this.session.stems ?? []) {
      try {
        const response = await this.fetch(`${this.baseUrl}${stem.url ?? `/api/stems/${encodeURIComponent(stem.stem_id)}`}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { left, right } = await this.decodeStem(await response.arrayBuffer());
        stems.push({ stem_id: stem.stem_id, name: stem.name, group: this.stemGroups[stem.stem_id] ?? stem.group, left, right });
        transfer.push(left.buffer, right.buffer);
      } catch (error) {
        this.emit("error", { message: `Stem ${stem.name} did not load: ${error?.message ?? error}`, source: "stems", stem_id: stem.stem_id });
      }
    }
    this.worklet.port.postMessage({ type: "stems", stems }, transfer);
    this.postedLaps.clear();
    return stems.map((s) => s.stem_id);
  }

  /** Decode WAV like the offline renderer; fall back to the browser decoder. */
  async decodeStem(arrayBuffer) {
    const rate = this.ctx.sampleRate;
    try {
      const { left, right } = decodeWavStereo(arrayBuffer, rate);
      return { left, right };
    } catch (error) {
      const audio = await this.ctx.decodeAudioData(arrayBuffer);
      const left = new Float32Array(audio.getChannelData(0));
      const right = new Float32Array(audio.numberOfChannels > 1 ? audio.getChannelData(1) : audio.getChannelData(0));
      return { left, right };
    }
  }

  onWorkletMessage(message) {
    if (message?.type === "meter") {
      this.stemMeters = message.buses;
      this.emit("meter", { stems: message.buses, buses: this.synth?.meters() ?? null, tick: message.tick });
    } else if (message?.type === "error") {
      this.emit("error", { message: message.message, source: "worklet" });
    }
  }

  setInternalAudio(enabled) {
    this.internalAudio = Boolean(enabled);
    if (!this.internalAudio) this.synth?.allNotesOff();
    else if (this.playing && this.synth) {
      this.synthCursor = this.currentTick();
      this.applyControlState(this.synthCursor, this.now(), "synth");
    }
    this.emitState();
  }

  setMidiOut(enabled) {
    this.midiOut = Boolean(enabled);
    if (!this.midiOut) {
      this.midi?.allNotesOff();
      this.usedMidiChannels.clear();
    } else if (this.playing && this.midi) {
      this.midiCursor = this.currentTick();
      this.applyControlState(this.midiCursor, this.now(), "midi");
    }
    this.emitState();
  }

  /** Use a WebMidiBridge for pad input and MIDI Out. */
  attachMidi(bridge) {
    this.midi = bridge;
    bridge.onPadPress = (effectId) => this.pressPad(effectId);
    bridge.onPadRelease = (effectId) => this.releasePad(effectId);
    // A new output starts with nothing this engine has sent to.
    bridge.onOutputChange = () => this.usedMidiChannels.clear();
    return bridge;
  }

  /** Create, connect and attach a WebMidiBridge. Resolves to its state; never throws. */
  async connectMidi(options = {}) {
    if (!this.spec) throw new Error("load a session first");
    const bridge = this.attachMidi(new WebMidiBridge({ spec: this.spec, ...options }));
    const result = await bridge.connect();
    this.emitState();
    return result;
  }

  // Transport.

  now() {
    return this.ctx ? this.ctx.currentTime : this.performanceNow() / 1000;
  }

  midiTimestamp(time) {
    return this.performanceNow() + (time - this.now()) * 1000;
  }

  /**
   * The unwrapped tick at time, never before the start tick: during the
   * START_DELAY_SEC pre-roll the transport waits at its start tick.
   */
  currentTick(time = this.now()) {
    return Math.max(this.clock.startTick, this.clock.unwrappedAt(time));
  }

  setLoop(start, end) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      throw new Error("loop needs integer ticks with end after start");
    }
    const wasPlaying = this.playing;
    const position = wasPlaying ? Math.floor(this.positionAt(this.now())) : start;
    if (wasPlaying) this.stop();
    this.loop = { start, end };
    this.postedLaps.clear();
    if (wasPlaying) this.play({ fromTick: position >= start && position < end ? position : start });
    this.emitState();
  }

  positionAt(time) {
    return loopPosition(this.currentTick(time), this.loop.start, this.loop.end);
  }

  play({ fromTick } = {}) {
    if (!this.fx) throw new Error("load a session first");
    if (this.playing) return;
    const startTime = this.now() + START_DELAY_SEC;
    const tick = Number.isInteger(fromTick) ? fromTick : this.loop.start;
    const startTick = Math.min(this.loop.end - 1, Math.max(this.loop.start, tick));
    this.clock.start(startTime, startTick);
    this.synthCursor = startTick;
    this.midiCursor = startTick;
    this.playing = true;
    this.released = [];
    for (const hold of this.holds.values()) hold.pressTick = startTick;
    this.postedLaps.clear();
    this.worklet?.port.postMessage({
      type: "transport",
      playing: true,
      start_frame: Math.round(startTime * this.ctx.sampleRate),
      start_tick: startTick,
      loop_start_tick: this.loop.start,
      loop_end_tick: this.loop.end,
    });
    this.timer = this.timers.setInterval(() => this.pump(), this.tickMs);
    // Chase the controls in force at the start tick, so a source CC or an
    // FX value set before it plays from the first note.
    if (this.internalAudio && this.synth) this.applyControlState(startTick, startTime, "synth");
    if (this.midiOut && this.midi) this.applyControlState(startTick, startTime, "midi");
    this.pump();
    this.emitState();
  }

  stop() {
    if (!this.playing) return;
    const now = this.now();
    const tick = this.currentTick(now);
    for (const hold of this.holds.values()) {
      if (this.recordArmed && hold.pressTick !== null) this.recordHold(hold, tick);
      hold.pressTick = null;
    }
    this.playing = false;
    this.released = [];
    this.timers.clearInterval(this.timer);
    this.timer = null;
    this.synth?.allNotesOff();
    this.midi?.allNotesOff();
    this.usedMidiChannels.clear();
    this.worklet?.port.postMessage({ type: "transport", playing: false, start_frame: 0, start_tick: 0, loop_start_tick: this.loop.start, loop_end_tick: this.loop.end });
    this.emit("playhead", { tick: loopPosition(tick, this.loop.start, this.loop.end), playing: false });
    this.emitState();
  }

  /** Stop every sound now without stopping the transport. */
  panic() {
    this.synth?.allNotesOff();
    this.midi?.allNotesOff();
  }

  // Pads.

  setLatchMode(enabled) {
    this.latchMode = Boolean(enabled);
    if (!this.latchMode) for (const effectId of [...this.holds.keys()]) this.endHold(effectId);
    this.emitState();
  }

  setRecordArmed(armed) {
    this.recordArmed = Boolean(armed);
    this.emitState();
  }

  /** Default scope for new holds: "group", or "track" with a track or stem name. */
  setScope(scope, track = null) {
    if (scope !== "group" && scope !== "track") throw new Error("scope is group or track");
    if (scope === "track" && !track) throw new Error("single-track scope needs a track");
    this.scope = scope;
    this.scopeTrack = scope === "track" ? track : null;
    this.emitState();
  }

  activePads() {
    return [...this.holds.values()].map((hold) => ({
      effectId: hold.effectId,
      group: hold.group,
      scope: hold.scope,
      track: hold.track,
      seed: hold.seed,
      latched: this.latchMode,
    }));
  }

  /**
   * Press a pad. In latch mode a second press releases it. options:
   * { scope, track, seed } override the engine scope and the random seed.
   */
  pressPad(effectId, options = {}) {
    if (!this.fx) throw new Error("load a session first");
    const effect = this.effects.get(effectId);
    if (!effect) throw new Error(`unknown effect ${effectId}`);
    if (this.holds.has(effectId)) {
      if (this.latchMode) this.endHold(effectId);
      return this.holds.get(effectId) ?? null;
    }
    const scope = options.scope ?? this.scope;
    const track = scope === "track" ? options.track ?? this.scopeTrack : null;
    if (scope === "track" && !track) throw new Error("single-track scope needs a track");
    this.holdCount += 1;
    const hold = {
      fxId: String(this.holdCount),
      effectId,
      group: effect.group,
      scope,
      track,
      seed: (options.seed ?? this.seedFactory()) >>> 0,
      pressTick: this.playing ? this.currentTick() : null,
      releaseTick: null,
    };
    this.holds.set(effectId, hold);
    this.padsChanged(hold, "press");
    return hold;
  }

  /** Release a pad. Ignored in latch mode unless force is set. */
  releasePad(effectId, { force = false } = {}) {
    if (this.latchMode && !force) return false;
    return this.endHold(effectId);
  }

  endHold(effectId) {
    const hold = this.holds.get(effectId);
    if (!hold) return false;
    this.holds.delete(effectId);
    if (this.playing && hold.pressTick !== null) {
      hold.releaseTick = this.currentTick();
      // A recorded hold lives on as a persisted span; keeping it live too
      // would play it twice in this lap.
      const recorded = this.recordArmed ? this.recordHold(hold, hold.releaseTick) : null;
      if (!recorded) this.released.push(hold);
    }
    this.padsChanged(hold, "release");
    return true;
  }

  padsChanged(hold, kind) {
    this.emit("pads", { kind, effectId: hold.effectId, active: this.activePads() });
    if (!this.playing) return;
    const now = this.now();
    const effect = this.effects.get(hold.effectId);
    let muteChannels = null;
    if (kind === "press" && effect.stage === "mute") {
      // Mute wins at once: choke sounding target voices and MIDI notes.
      if (this.internalAudio && this.synth) {
        if (hold.scope === "track" && isStemTarget(hold.track)) {
          this.synth.chokeWhere({ group: hold.group, stemTarget: hold.track }, now);
        } else {
          const track = hold.scope === "track" ? decodeMidiTarget(hold.track) : null;
          this.synth.chokeWhere({ group: hold.group, track }, now);
        }
      }
      const entry = this.performanceForLap(loopLap(this.currentTick(now), this.loop.start, this.loop.end));
      const channels = this.channelsFor(hold, { perfNotes: entry.perf.notes, controls: entry.controls });
      if (channels.length) muteChannels = channels;
    }
    this.refreshLive({ muteChannels, changeTick: kind === "press" ? hold.pressTick : hold.releaseTick });
  }

  /**
   * Re-evaluate upcoming events and stem spans after a live change. Future
   * synth voices and automation are dropped and rescheduled, the control
   * state in force now is applied (so a released ramp, pan or swell lets go
   * at once), sounding voices whose note the change removed or shortened
   * are choked, and notes the change starts inside the current tick (a
   * Stutter retrigger at a fractional press tick) start now. MIDI Out
   * revises sounding notes the same way; when the port can clear its
   * queue it is cleared once, a live Mute's channels are silenced after
   * that clear, and queued events are rescheduled. muteChannels are the
   * MIDI channels a live Mute press silences. changeTick is the unwrapped
   * tick of the press or release that caused the refresh: the clock may
   * have moved on since, and notes the change starts from there on are
   * still started now.
   */
  refreshLive({ muteChannels = null, changeTick = null } = {}) {
    if (!this.playing) return;
    const now = this.now();
    const tick = this.currentTick(now);
    if (this.synth && this.internalAudio) {
      this.synth.cancelAfter(now);
      this.synthCursor = Math.min(this.synthCursor, tick);
      this.applyControlState(tick, now, "synth");
      this.reconcileVoices(now);
      this.dispatchStraddling(tick, now, "synth", changeTick);
    }
    if (this.midiOut && this.midi) {
      const stamp = this.midiTimestamp(now);
      const clearing = typeof this.midi.canClear === "function" && this.midi.canClear();
      for (const [entry, off] of this.reviseMidiNotes(stamp)) {
        // A clearing port re-queues the revised Note Off below; otherwise send it now.
        if (clearing) entry.offTime = off;
        else this.midi.endNote(entry, off);
      }
      const cleared = clearing && this.midi.clearQueued(stamp, { except: muteChannels });
      if (muteChannels?.length) this.midi.allNotesOff(muteChannels, stamp, { clear: false });
      if (cleared) {
        this.midiCursor = Math.min(this.midiCursor, tick);
        this.applyControlState(tick, now, "midi");
        this.dispatchStraddling(tick, now, "midi", changeTick);
      }
    }
    this.postedLaps.clear();
    this.pump();
  }

  /**
   * Sounding MIDI Out notes the newest evaluation of their lap no longer
   * plays as sent: [entry, new Note Off timestamp] for a note that is gone
   * or moved (off now) or now ends sooner (off at its new end, never
   * before now).
   */
  reviseMidiNotes(stamp) {
    const out = [];
    const length = this.loop.end - this.loop.start;
    for (const entry of this.midi.sounding ?? []) {
      if (entry.noteId === undefined || !Number.isInteger(entry.lap)) continue;
      if (entry.onTime > stamp || !(entry.offTime > stamp)) continue;
      const found = this.performanceForLap(entry.lap).byId.get(entry.noteId);
      if (!found || found.start_tick !== entry.startTick) {
        out.push([entry, stamp]);
        continue;
      }
      const endAt = this.midiTimestamp(this.clock.timeAt(found.start_tick + found.duration_tick + entry.lap * length));
      if (endAt < entry.offTime - 1e-6) out.push([entry, Math.max(stamp, endAt)]);
    }
    return out;
  }

  /**
   * Start now the notes of the current lap that begin in
   * [floor(min(changeTick, tick)), tick) and are not sounding: a live change
   * at a fractional tick puts its first retrigger (or a released Stutter's
   * tail) there, behind the cursor, and the clock may have moved past it
   * (by an audio quantum or more) before the refresh ran.
   */
  dispatchStraddling(tick, now, target, changeTick = null) {
    const { start, end } = this.loop;
    const lap = loopLap(tick, start, end);
    const shift = lap * (end - start);
    const position = tick - shift;
    const earliest = Number.isFinite(changeTick) ? Math.min(changeTick, tick) : tick;
    const from = Math.max(start, Math.floor(earliest) - shift);
    if (!(from < position)) return;
    const entry = this.performanceForLap(lap);
    const notes = target === "synth" ? entry.synthNotes : entry.perf.notes;
    const ticks = target === "synth" ? entry.synthNoteTicks : entry.noteTicks;
    const stamp = target === "midi" ? this.midiTimestamp(now) : null;
    const voices = target === "synth" && typeof this.synth.activeVoices === "function" ? this.synth.activeVoices(now) : [];
    const sounding = (note) =>
      target === "synth"
        ? voices.some((voice) => voice.lap === lap && voice.note?.note_id === note.note_id)
        : (this.midi.sounding ?? []).some((e) => e.lap === lap && e.noteId === note.note_id && e.offTime > stamp);
    let cutSpans = null;
    for (let i = lowerBound(ticks, from); i < notes.length; i += 1) {
      const note = notes[i];
      if (note.start_tick >= position) break;
      const remaining = note.start_tick + note.duration_tick - position;
      if (!(remaining > 0) || sounding(note)) continue;
      if (target === "midi" && note.stem_target) continue;
      cutSpans ??= this.cutSpansFor(entry, lap);
      this.dispatchNote(note, now, cutSpans, target, lap, remaining * this.clock.spt);
    }
  }

  /**
   * Every track a control could reach, with a MIDI channel for each: source
   * and performed notes, controls, saved groups, the generated percussion
   * track and every synth strip, so a released momentary FX always resets
   * the strips it touched.
   */
  controlTracks(entry) {
    const tracks = new Map();
    const add = (track, channel) => {
      if (!tracks.has(track)) tracks.set(track, channel);
    };
    for (const note of this.notes ?? []) add(note.track, note.channel);
    for (const note of entry.perf.notes) add(note.track, note.channel);
    for (const control of entry.controls) add(control.track, control.channel);
    for (const track of Object.keys(this.trackGroups ?? {})) add(track, 0);
    const rules = this.spec?.track_groups;
    if (rules) add(rules.generated_percussion_track, rules.generated_percussion_channel_index);
    const strips = this.synth?.strips;
    if (strips && typeof strips.keys === "function") {
      for (const key of strips.keys()) {
        const [group, track] = String(key).split("\u0000");
        if (track) add(track, group === "percussion" ? rules?.generated_percussion_channel_index ?? 9 : 0);
      }
    }
    return tracks;
  }

  /**
   * Every MIDI channel MIDI Out resets for a lap, ascending: the channels
   * of the source and performed notes, the lap's MIDI controls, and every
   * channel this engine has sent to. Unlike controlTracks() it never adds
   * the generated percussion channel unless something uses it.
   */
  midiChannels(entry) {
    const channels = new Set(this.usedMidiChannels);
    for (const note of this.notes ?? []) channels.add(note.channel);
    for (const note of entry.perf.notes) channels.add(note.channel);
    for (const control of entry.midiControls) channels.add(control.channel);
    return [...channels].sort((a, b) => a - b);
  }

  /**
   * Send the control state in force at the unwrapped tick to the synth or
   * MIDI Out at time. The synth gets the latest CC7, CC11, CC10 and pitch
   * bend per track in that lap, else the defaults (127, 127, 64, 0). MIDI
   * Out gets them per channel, in event order across every track on the
   * channel, plus CC64 sustain (default off); it sends CC7 only for
   * channels whose lap has a CC7, so an untouched device volume stays.
   */
  applyControlState(tick, time, target) {
    const { start, end } = this.loop;
    const lap = loopLap(tick, start, end);
    const position = tick - lap * (end - start);
    const entry = this.performanceForLap(lap);
    if (target === "midi") {
      const state = channelStateAt(entry.midiControls, position);
      const lapVolume = new Set(entry.midiControls.filter((c) => controlKey(c) === "volume").map((c) => c.channel));
      for (const channel of this.midiChannels(entry)) {
        const current = state.get(channel) ?? {};
        for (const key of MIDI_KEYS) {
          if (key === "volume" && !lapVolume.has(channel)) continue;
          this.dispatchControl(makeControl(key, position, null, channel, current[key] ?? MIDI_DEFAULTS[key]), time, target);
        }
      }
      return;
    }
    const state = controlStateAt(entry.controls, position);
    for (const [track, fallbackChannel] of this.controlTracks(entry)) {
      const current = state.get(track) ?? {};
      const channel = current.channel ?? fallbackChannel;
      for (const key of CONTROL_KEYS) {
        this.dispatchControl(makeControl(key, position, track, channel, current[key] ?? CONTROL_DEFAULTS[key]), time, target);
      }
    }
  }

  /**
   * At a lap wrap, send the controls that change from what the ending lap
   * left in force to what the next lap has at its start: per track for the
   * synth, per channel (with CC64) for MIDI Out. A control at the loop end
   * itself (the reset after a span that ends there) is never scheduled
   * inside its lap, so this is where it takes effect.
   */
  dispatchLapBoundary(lap, time, target) {
    const { start, end } = this.loop;
    const ending = this.performanceForLap(lap);
    const next = this.performanceForLap(lap + 1);
    if (target === "midi") {
      const before = channelStateAt(ending.midiControls, end, { inclusive: false });
      const after = channelStateAt(next.midiControls, start);
      const channels = new Set([...this.midiChannels(ending), ...this.midiChannels(next)]);
      for (const channel of [...channels].sort((a, b) => a - b)) {
        const was = before.get(channel) ?? {};
        const now = after.get(channel) ?? {};
        for (const key of MIDI_KEYS) {
          const value = now[key] ?? MIDI_DEFAULTS[key];
          if ((was[key] ?? MIDI_DEFAULTS[key]) === value) continue;
          this.dispatchControl(makeControl(key, end, null, channel, value), time, target);
        }
      }
      return;
    }
    const before = controlStateAt(ending.controls, end, { inclusive: false });
    const after = controlStateAt(next.controls, start);
    const tracks = new Map([...this.controlTracks(ending), ...this.controlTracks(next)]);
    for (const [track, fallbackChannel] of tracks) {
      const was = before.get(track) ?? {};
      const now = after.get(track) ?? {};
      const channel = now.channel ?? was.channel ?? fallbackChannel;
      for (const key of CONTROL_KEYS) {
        const value = now[key] ?? CONTROL_DEFAULTS[key];
        if ((was[key] ?? CONTROL_DEFAULTS[key]) === value) continue;
        this.dispatchControl(makeControl(key, end, track, channel, value), time, target);
      }
    }
  }

  /**
   * Choke sounding synth voices that the newest evaluation of their lap no
   * longer plays as scheduled: the note is gone, moved, or now ends before
   * the voice would release. Live Stutter and Follow retrigger cleanly.
   */
  reconcileVoices(now) {
    if (typeof this.synth.activeVoices !== "function") return;
    const length = this.loop.end - this.loop.start;
    for (const voice of this.synth.activeVoices(now)) {
      if (!Number.isInteger(voice.lap) || !voice.note?.note_id) continue;
      const entry = this.performanceForLap(voice.lap);
      const found = entry.byId.get(voice.note.note_id);
      if (!found || found.start_tick !== voice.note.start_tick) {
        this.synth.choke(voice, now);
        continue;
      }
      const endAt = this.clock.timeAt(found.start_tick + found.duration_tick + voice.lap * length);
      if (endAt < voice.endAt - 1e-9) this.synth.choke(voice, Math.max(now, endAt));
    }
  }

  /**
   * The MIDI channels a Mute hold or span silences: the channels of the
   * source notes, the performed notes (perfNotes: fill, groove and follow
   * hits) and the controls (controls) on the tracks it reaches. A stem
   * target ("stem:<id>") reaches no MIDI channel. No channel is invented:
   * a channel with no matching note or control is never silenced.
   */
  channelsFor(hold, { perfNotes = [], controls = [] } = {}) {
    if (hold.scope === "track" && isStemTarget(hold.track)) return [];
    const track = hold.scope === "track" ? decodeMidiTarget(hold.track) : null;
    const channels = new Set();
    const reach = (name, channel) => {
      if (typeof name !== "string" || !Number.isInteger(channel)) return;
      if (track !== null && name !== track) return;
      if (this.groupOf(name, channel) === hold.group) channels.add(channel);
    };
    for (const note of this.notes ?? []) reach(note.track, note.channel);
    for (const note of perfNotes) if (!note.stem_target) reach(note.track, note.channel);
    for (const control of controls) reach(control.track, control.channel);
    return [...channels].sort((a, b) => a - b);
  }

  /** The span list for one lap: persisted spans plus each hold's part of it. */
  spansForLap(lap) {
    const length = this.loop.end - this.loop.start;
    const lapStart = this.loop.start + lap * length;
    const lapEnd = lapStart + length;
    const live = [];
    for (const hold of [...this.released, ...this.holds.values()]) {
      if (hold.pressTick === null) continue;
      const from = Math.max(hold.pressTick, lapStart);
      const to = hold.releaseTick === null ? lapEnd : Math.min(hold.releaseTick, lapEnd);
      if (!(to > from)) continue;
      const startTick = Math.floor(from) - lap * length;
      const endTick = Math.min(this.loop.end, Math.floor(to) - lap * length);
      live.push({ ...hold, startTick: Math.max(this.loop.start, startTick), endTick });
    }
    return mergeLiveSpans(this.persistedSpans, live);
  }

  performanceForLap(lap) {
    const spans = this.spansForLap(lap);
    const key = canonicalJson(spans);
    let entry = this.cache.get(key);
    if (!entry) {
      const perf = this.fx.evaluate(this.notes, spans, this.trackGroups, this.ppq, { digest: false });
      // Source CC7, CC10, CC11 and pitch bend play under the FX controls.
      const controls = mergeControls(this.sourceControls ?? [], perf.controls);
      // Fill and groove hits over a percussion WAV stem play on the synth only.
      const overlay = this.fx.evaluateStemOverlayNotes(spans, this.stemGroups ?? {}, this.ppq);
      const synthNotes = overlay.length ? sortNotes([...perf.notes, ...overlay]) : perf.notes;
      // MIDI Out also lifts CC64 under every Mute (the synth has no pedal).
      const midiControls = this.muteSustain(controls, spans, perf.notes);
      entry = {
        spans,
        perf,
        controls,
        midiControls,
        midiControlTicks: midiControls.map((c) => c.tick),
        synthNotes,
        byId: new Map(synthNotes.map((n) => [n.note_id, n])),
        noteTicks: perf.notes.map((n) => n.start_tick),
        synthNoteTicks: synthNotes.map((n) => n.start_tick),
        controlTicks: controls.map((c) => c.tick),
      };
      if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(key, entry);
    }
    return entry;
  }

  /**
   * MIDI Out's controls for a lap: controls with CC64 sustain held off over
   * every Mute span on each MIDI channel the Mute reaches (channelsFor, with
   * the lap's performed notes and controls), so an external synth never
   * sustains a muted note. Source CC64 inside a Mute is dropped; at the
   * Mute's end the pedal the source holds there comes back. A stem Mute
   * reaches no channel, and a channel nothing in the lap uses gets no mask.
   */
  muteSustain(controls, spans, perfNotes = []) {
    const windows = new Map();
    for (const span of spans) {
      if (this.effects.get(span.effect)?.stem_dsp_mode !== "gain_ramp_silence") continue;
      if (!(span.end_tick > span.start_tick)) continue;
      for (const channel of this.channelsFor(span, { perfNotes, controls })) {
        if (!windows.has(channel)) windows.set(channel, []);
        windows.get(channel).push([span.start_tick, span.end_tick]);
      }
    }
    if (!windows.size) return controls;
    for (const [channel, list] of windows) {
      list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const merged = [];
      for (const [a, b] of list) {
        const last = merged.at(-1);
        if (last && a <= last[1]) last[1] = Math.max(last[1], b);
        else merged.push([a, b]);
      }
      windows.set(channel, merged);
    }
    const muted = (control) =>
      controlKey(control) === "sustain" && (windows.get(control.channel) ?? []).some(([a, b]) => a <= control.tick && control.tick < b);
    const masks = [];
    for (const [channel, list] of windows) {
      for (const [a, b] of list) {
        masks.push(makeControl("sustain", a, null, channel, 0));
        let pedal = 0;
        for (const control of controls) {
          if (control.tick >= b) break;
          if (control.channel === channel && controlKey(control) === "sustain") pedal = control.value;
        }
        if (pedal !== 0) masks.push(makeControl("sustain", b, null, channel, pedal));
      }
    }
    // Masks go first on a tie, so a source CC64 at a Mute's end still wins.
    return mergeControls(masks, controls.filter((control) => !muted(control)));
  }

  // Scheduling.

  pump() {
    if (!this.playing) return;
    const now = this.now();
    const horizon = this.clock.unwrappedAt(now + this.lookahead);
    this.syncWorkletLaps(now);
    if (this.internalAudio && this.synth) this.synthCursor = this.scheduleRange(this.synthCursor, horizon, "synth");
    if (this.midiOut && this.midi) this.midiCursor = this.scheduleRange(this.midiCursor, horizon, "midi");
    const tick = this.currentTick(now);
    const done = Math.min(
      this.internalAudio && this.synth ? this.synthCursor : Infinity,
      this.midiOut && this.midi ? this.midiCursor : Infinity,
      tick,
    );
    // A released hold stays while a note it generated still sounds (a
    // Stutter tail), so a later live change never finds that note gone.
    this.released = this.released.filter((hold) => hold.releaseTick > done || this.holdSounding(hold, now));
    this.emit("playhead", {
      tick: loopPosition(tick, this.loop.start, this.loop.end),
      lap: loopLap(tick, this.loop.start, this.loop.end),
      playing: true,
    });
  }

  /** Whether a synth voice or MIDI Out note generated by a live hold still sounds. */
  holdSounding(hold, now) {
    // Copied notes are "<note>~live~<fxId>~...", generated hits "live~<fxId>~...".
    const prefix = `live~${hold.fxId}~`;
    const ours = (id) => typeof id === "string" && (id.startsWith(prefix) || id.includes(`~${prefix}`));
    if (this.synth && typeof this.synth.activeVoices === "function") {
      if (this.synth.activeVoices(now).some((voice) => ours(voice.note?.note_id))) return true;
    }
    if (this.midi) {
      const stamp = this.midiTimestamp(now);
      if ((this.midi.sounding ?? []).some((e) => ours(e.noteId) && e.offTime > stamp)) return true;
    }
    return false;
  }

  /**
   * The spans that may cut a sound of this lap: its own, plus the next
   * lap's shifted by one loop length, so a Mute at the next lap's start
   * chokes a release that would ring over the loop end. Both are clipped
   * to the loop first: a span outside it never plays, and one already
   * running at the loop start cuts at the next lap's entry.
   */
  cutSpansFor(entry, lap) {
    const { start, end } = this.loop;
    const length = end - start;
    const clip = (span, shift) => {
      const a = Math.max(start, span.start_tick);
      const b = Math.min(end, span.end_tick);
      return b > a ? { ...span, start_tick: a + shift, end_tick: b + shift } : null;
    };
    const own = entry.spans.map((span) => clip(span, 0)).filter(Boolean);
    const next = this.spansForLap(lap + 1).map((span) => clip(span, length)).filter(Boolean);
    return [...own, ...next];
  }

  /**
   * Schedule every event in the unwrapped range [from, to); returns the new
   * cursor. Notes and controls go out in tick order, controls first on a
   * tie, so each note starts with the bend, level and pan in force then.
   */
  scheduleRange(from, to, target) {
    if (!(to > from)) return from;
    for (const segment of scheduleSegments(from, to, this.loop.start, this.loop.end)) {
      const entry = this.performanceForLap(segment.lap);
      const synth = target === "synth";
      const controls = synth ? entry.controls : entry.midiControls;
      const controlTicks = synth ? entry.controlTicks : entry.midiControlTicks;
      const notes = synth ? entry.synthNotes : entry.perf.notes;
      const cutSpans = synth ? this.cutSpansFor(entry, segment.lap) : entry.spans;
      let n = lowerBound(synth ? entry.synthNoteTicks : entry.noteTicks, segment.fromTick);
      let c = lowerBound(controlTicks, segment.fromTick);
      for (;;) {
        const note = n < notes.length && notes[n].start_tick < segment.toTick ? notes[n] : null;
        const control = c < controls.length && controls[c].tick < segment.toTick ? controls[c] : null;
        if (!note && !control) break;
        if (control && (!note || control.tick <= note.start_tick)) {
          this.dispatchControl(control, this.clock.timeAt(control.tick + segment.shift), target);
          c += 1;
        } else {
          this.dispatchNote(note, this.clock.timeAt(note.start_tick + segment.shift), cutSpans, target, segment.lap);
          n += 1;
        }
      }
      // The lap ends inside this range: settle its controls before the next lap's tick 0.
      if (segment.toTick === this.loop.end) {
        this.dispatchLapBoundary(segment.lap, this.clock.timeAt(this.loop.end + segment.shift), target);
      }
    }
    return to;
  }

  /**
   * Send one note. spans are the spans that may cut it (cutSpansFor).
   * durationSec overrides the note's length, for a note that starts late.
   * Stem overlay hits play on the synth only, never on MIDI Out.
   */
  dispatchNote(note, time, spans, target, lap = null, durationSec = null) {
    const duration = durationSec ?? note.duration_tick * this.clock.spt;
    if (target === "midi") {
      if (note.stem_target) return;
      this.usedMidiChannels.add(note.channel);
      const meta = { noteId: note.note_id, lap, startTick: note.start_tick };
      this.midi.sendNoteOn(note.channel, note.pitch, note.velocity, this.midiTimestamp(time), meta);
      this.midi.sendNoteOff(note.channel, note.pitch, this.midiTimestamp(time + duration));
      return;
    }
    const group = note.stem_target ? "percussion" : this.groupOf(note.track, note.channel);
    let cutSeconds = Infinity;
    let spanCut = false; // A span (Mute or Short) cuts the sound, not its own length.
    if (note.channel === 9 || group === "percussion") {
      const shot = this.synth.shot?.(note.pitch);
      if (shot && this.timing) {
        const cut = drumCutSamples(note, group, spans, this.timing, this.effects, shot.length);
        cutSeconds = cut / this.timing.sampleRate;
        spanCut = cut < shot.length;
      }
    } else if (this.timing) {
      // A melodic release never rings into a later Mute.
      cutSeconds = muteCutSamples(note, group, spans, this.timing, this.effects) / this.timing.sampleRate;
      spanCut = Number.isFinite(cutSeconds);
    }
    if (durationSec !== null && spanCut) {
      // A late start: the span cut is measured from the note's own start
      // tick, so the time already gone since then comes off it.
      cutSeconds -= Math.max(0, note.duration_tick * this.clock.spt - duration);
      if (!(cutSeconds > 0)) return;
    }
    this.synth.scheduleNote(note, time, duration, group, { cutSeconds, lap });
  }

  dispatchControl(control, time, target) {
    if (target === "midi") {
      const stamp = this.midiTimestamp(time);
      this.usedMidiChannels.add(control.channel);
      if (control.kind === "pitch_bend") this.midi.sendPitchBend(control.channel, control.value, stamp);
      else this.midi.sendControlChange(control.channel, control.controller, control.value, stamp);
      return;
    }
    this.synth.scheduleControl(control, time, this.groupOf(control.track, control.channel));
  }

  /** Post the span lists of the current and next lap to the stem worklet. */
  syncWorkletLaps(now) {
    if (!this.worklet || !this.playing) return;
    const lap = loopLap(this.currentTick(now), this.loop.start, this.loop.end);
    for (const l of [lap, lap + 1]) {
      const spans = this.spansForLap(l);
      const key = canonicalJson(spans);
      if (this.postedLaps.get(l) === key) continue;
      this.worklet.port.postMessage({ type: "spans", lap: l, spans });
      this.postedLaps.set(l, key);
    }
    for (const l of [...this.postedLaps.keys()]) if (l < lap - 1) this.postedLaps.delete(l);
  }

  // Recording.

  /** Turn a finished hold into add_fx_span ops, apply them locally and persist them. */
  recordHold(hold, releaseTick) {
    const start = Math.floor(hold.pressTick);
    const end = Math.floor(releaseTick);
    if (!(end > start)) return null; // A tap shorter than a tick records nothing.
    const { start: loopStart, end: loopEnd } = this.loop;
    const pieces = splitLoopHold(
      Math.floor(loopPosition(start, loopStart, loopEnd)),
      Math.floor(loopPosition(end, loopStart, loopEnd)),
      end - start,
      loopStart,
      loopEnd,
    );
    if (!pieces.length) return null;
    const spans = pieces.map(([startTick, endTick]) =>
      this.fx.makeSpan({
        fx_id: this.idFactory(),
        effect: hold.effectId,
        group: hold.group,
        scope: hold.scope,
        track: hold.scope === "track" ? hold.track : undefined,
        start_tick: startTick,
        end_tick: endTick,
        seed: hold.seed,
      }),
    );
    const ops = spans.map((span) => ({ op: "add_fx_span", fx_span: { ...span } }));
    this.persistedSpans = [...this.persistedSpans, ...spans];
    for (const span of spans) this.optimistic.set(span.fx_id, span);
    this.cache.clear();
    this.worklet?.port.postMessage({ type: "spans", lap: null, spans: this.persistedSpans });
    this.emit("span-recorded", { ops, spans });
    if (this.persist && this.fetch) this.pending = this.pending.then(() => this.persistOps(ops, spans));
    return ops;
  }

  /**
   * POST ops to /api/ops. Spans recorded optimistically and still waiting
   * for their own save stay on top of the server's span list. A 409 means
   * another tab or process changed the session: the engine reloads it and
   * says so. Any failure rolls this batch back in the worklet and the UI.
   */
  async persistOps(ops, spans = []) {
    const ids = new Set(spans.map((span) => span.fx_id));
    try {
      const body = { ops };
      if (this.stateDigest) body.expected_digest = this.stateDigest;
      const state = await this.getJson("/api/ops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      for (const id of ids) this.optimistic.delete(id);
      this.notes = state.notes;
      this.stateDigest = state.state_digest;
      this.setPersistedSpans(this.withOptimistic(state.fx_spans));
      // A later success never hides an earlier failure: only settle() clears it.
      this.emit("persisted", { ops, state });
      this.emitState();
      return state;
    } catch (error) {
      for (const id of ids) this.optimistic.delete(id);
      if (!this.saveError) this.saveError = error;
      this.setPersistedSpans(this.persistedSpans.filter((span) => !ids.has(span.fx_id)));
      let message = `Recording was not saved: ${error?.message ?? error}`;
      if (error?.status === 409) {
        try {
          await this.reloadSession();
          message = "Session changed elsewhere; reloaded.";
        } catch (reloadError) {
          message = `Session changed elsewhere and did not reload: ${reloadError?.message ?? reloadError}`;
        }
      }
      this.emit("persist-failed", { ops, error, conflict: error?.status === 409 });
      this.emit("error", { message, source: "persist", ops, conflict: error?.status === 409 });
      this.emitState();
      return null;
    }
  }

  /** Server spans plus optimistic spans whose own save has not finished. */
  withOptimistic(serverSpans) {
    const present = new Set(serverSpans.map((span) => span.fx_id));
    return [...serverSpans, ...[...this.optimistic.values()].filter((span) => !present.has(span.fx_id))];
  }

  /** Replace the persisted spans everywhere: evaluation cache, worklet and live refresh. */
  setPersistedSpans(spans) {
    this.persistedSpans = spans;
    this.cache.clear();
    this.worklet?.port.postMessage({ type: "spans", lap: null, spans: this.persistedSpans });
    this.refreshLive();
  }

  /**
   * Fetch /api/session and adopt its notes, spans, groups and digest
   * without touching the transport, so playback carries on.
   */
  async reloadSession() {
    const session = await this.getJson("/api/session");
    this.session = session;
    this.notes = session.notes ?? [];
    this.sourceControls = session.controls ?? [];
    this.trackGroups = { ...(session.track_groups ?? {}) };
    this.stemGroups = { ...(session.stem_groups ?? {}) };
    this.stateDigest = session.state_digest ?? null;
    this.cache.clear();
    this.worklet?.port.postMessage({ type: "groups", stem_groups: this.stemGroups });
    this.setPersistedSpans(this.withOptimistic(session.fx_spans ?? []));
    this.emit("reloaded", { session });
    return session;
  }

  /**
   * Wait for every queued save, including saves queued while waiting.
   * Resolves to { ok, error }: ok is false when any save since the last
   * settle() failed, and error is the first such failure. The failure is
   * reported once, so a retry proceeds.
   */
  async settle() {
    let pending;
    while ((pending = this.pending)) {
      await pending;
      if (this.pending === pending) break;
    }
    const error = this.saveError;
    this.saveError = null;
    return { ok: !error, error };
  }

  /** Stop playback and release audio. */
  async close() {
    this.stop();
    this.synth?.disconnect?.();
    this.worklet?.disconnect?.();
    await this.ctx?.close?.();
    this.ctx = null;
    this.synth = null;
    this.worklet = null;
  }
}
