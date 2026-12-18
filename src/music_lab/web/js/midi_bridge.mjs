// Web MIDI input and output for Punch-in FX.
//
// MIDI In: channel 10 Note On and Note Off for notes 53 to 76 press and
// release the pads named by data/punch_fx_spec.json (midi_input and each
// effect's midi_note). Other channels and notes are ignored.
//
// MIDI Out: the live performance (notes, source CCs such as CC64 sustain,
// CC10 pan, CC11 expression, pitch bend) goes to one selected output port
// with timestamps, plus an All Notes Off panic that releases sustain. The bridge remembers every note it queued with its
// on and off times, so a panic, a stop or a live Mute can silence notes
// that are sounding or still queued, and clearQueued() can drop queued
// output (where the port supports clear()) without leaving notes hanging.
//
// MIDI In tracks held pads per input port, so unplugging one controller
// releases its pads unless another controller still holds them.
//
// navigator.requestMIDIAccess is injectable so Node tests can run the bridge
// against fake ports. Without Web MIDI, or when permission is denied, the
// bridge reports why and every send is a no-op.

const NOTE_OFF = 0x80;
const NOTE_ON = 0x90;
const CONTROL_CHANGE = 0xb0;
const PITCH_BEND = 0xe0;
const ALL_NOTES_OFF = 123;
const SUSTAIN = 64;
const PAN = 10;
const EXPRESSION = 11;
const DEFAULT_INPUT = "default";

function channelByte(status, channel) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 15) throw new Error("invalid MIDI channel");
  return status | channel;
}

function data7(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 127) throw new Error(`invalid ${name}`);
  return value;
}

export function encodeNoteOn(channel, pitch, velocity) {
  return [channelByte(NOTE_ON, channel), data7(pitch, "pitch"), data7(velocity, "velocity")];
}

export function encodeNoteOff(channel, pitch, velocity = 0) {
  return [channelByte(NOTE_OFF, channel), data7(pitch, "pitch"), data7(velocity, "velocity")];
}

export function encodeControlChange(channel, controller, value) {
  return [channelByte(CONTROL_CHANGE, channel), data7(controller, "controller"), data7(value, "control value")];
}

/** Pitch bend -8192..8191 as 14 bits, LSB first. */
export function encodePitchBend(channel, value) {
  if (!Number.isInteger(value) || value < -8192 || value > 8191) throw new Error("invalid pitch bend");
  const raw = value + 8192;
  return [channelByte(PITCH_BEND, channel), raw & 0x7f, (raw >> 7) & 0x7f];
}

export function encodeAllNotesOff(channel) {
  return encodeControlChange(channel, ALL_NOTES_OFF, 0);
}

/** Map MIDI note numbers to effect ids from the spec. */
export function padNoteMap(spec) {
  const input = spec.midi_input;
  const map = new Map();
  for (const effect of spec.effects) {
    if (effect.midi_note >= input.first_note && effect.midi_note <= input.last_note) {
      map.set(effect.midi_note, effect.id);
    }
  }
  return map;
}

/**
 * Parse one incoming MIDI message into a pad event, or null.
 * Returns { kind: "press", effectId, note, velocity } or { kind: "release", effectId, note }.
 */
export function parsePadMessage(data, noteMap, channelIndex = 9) {
  if (!data || data.length < 3) return null;
  const status = data[0] & 0xf0;
  if ((data[0] & 0x0f) !== channelIndex) return null;
  const note = data[1];
  const velocity = data[2];
  const effectId = noteMap.get(note);
  if (!effectId) return null;
  if (status === NOTE_ON && velocity > 0) return { kind: "press", effectId, note, velocity };
  if (status === NOTE_OFF || (status === NOTE_ON && velocity === 0)) return { kind: "release", effectId, note };
  return null;
}

function portInfo(port) {
  return {
    id: port.id,
    name: port.name ?? "",
    manufacturer: port.manufacturer ?? "",
    state: port.state ?? "connected",
  };
}

function portsOf(collection) {
  if (!collection) return [];
  return [...collection.values()];
}

export class WebMidiBridge {
  /**
   * options: { spec, requestMIDIAccess, onPadPress, onPadRelease, onPortsChange,
   * onOutputChange }. requestMIDIAccess defaults to
   * navigator.requestMIDIAccess when present. onOutputChange(id) runs when
   * selectOutput replaces or clears the output.
   */
  constructor({
    spec,
    requestMIDIAccess,
    onPadPress = () => {},
    onPadRelease = () => {},
    onPortsChange = () => {},
    onOutputChange = () => {},
    now = () => globalThis.performance?.now?.() ?? Date.now(),
  } = {}) {
    if (!spec) throw new Error("WebMidiBridge needs the Punch-in FX spec");
    this.noteMap = padNoteMap(spec);
    this.channelIndex = spec.midi_input.channel_index;
    const nav = globalThis.navigator;
    this.requestAccess =
      requestMIDIAccess ?? (nav && typeof nav.requestMIDIAccess === "function" ? nav.requestMIDIAccess.bind(nav) : null);
    this.onPadPress = onPadPress;
    this.onPadRelease = onPadRelease;
    this.onPortsChange = onPortsChange;
    this.onOutputChange = onOutputChange;
    this.access = null;
    this.status = this.requestAccess ? "idle" : "unsupported";
    this.reason = this.requestAccess ? null : "Web MIDI is not available in this browser.";
    this.now = now;
    this.outputId = null;
    // { channel, pitch, onTime, offTime } in performance.now() ms, plus the
    // engine's { noteId, lap, startTick } when it sent them.
    this.sounding = [];
    this.inputHolds = new Map(); // input id -> Set of effect ids held from that input.
    this.inputPorts = new Map(); // input id -> port with our listener attached.
    this.listening = new Set();
  }

  /** Effect ids held from any MIDI input. */
  get held() {
    const all = new Set();
    for (const holds of this.inputHolds.values()) for (const effectId of holds) all.add(effectId);
    return all;
  }

  /** Ask for MIDI access. Resolves to { ok, status, reason } and never throws. */
  async connect() {
    if (!this.requestAccess) return this.state();
    try {
      this.access = await this.requestAccess({ sysex: false });
    } catch (error) {
      this.status = "denied";
      this.reason = `Web MIDI access was refused: ${error && error.message ? error.message : error}`;
      return this.state();
    }
    this.status = "connected";
    this.reason = null;
    this.access.onstatechange = () => this.refresh();
    this.refresh();
    return this.state();
  }

  state() {
    return { ok: this.status === "connected", status: this.status, reason: this.reason };
  }

  inputs() {
    return portsOf(this.access?.inputs).map(portInfo);
  }

  outputs() {
    return portsOf(this.access?.outputs).map(portInfo);
  }

  /**
   * Re-attach input listeners and report ports after a hot-plug change. An
   * input that went away loses its listener and releases the pads it held,
   * unless another input still holds them.
   */
  refresh() {
    const live = new Set();
    for (const input of portsOf(this.access?.inputs)) {
      if (input.state === "disconnected") continue;
      live.add(input.id);
      input.onmidimessage = (event) => this.handleMessage(event.data, input.id);
      this.inputPorts.set(input.id, input);
      this.listening.add(input.id);
    }
    for (const [id, port] of [...this.inputPorts]) {
      if (live.has(id)) continue;
      port.onmidimessage = null;
      this.inputPorts.delete(id);
      this.listening.delete(id);
      this.releaseInput(id);
    }
    if (this.outputId && !this.output()) this.outputId = null;
    this.onPortsChange({ inputs: this.inputs(), outputs: this.outputs(), outputId: this.outputId });
  }

  /** Release the pads one input held that no other input holds. */
  releaseInput(inputId) {
    const holds = this.inputHolds.get(inputId);
    this.inputHolds.delete(inputId);
    if (!holds) return;
    const still = this.held;
    for (const effectId of holds) if (!still.has(effectId)) this.onPadRelease(effectId);
  }

  /** Feed one incoming message from inputId; returns the pad event or null. */
  handleMessage(data, inputId = DEFAULT_INPUT) {
    const event = parsePadMessage(data, this.noteMap, this.channelIndex);
    if (!event) return null;
    if (event.kind === "press") {
      if (!this.inputHolds.has(inputId)) this.inputHolds.set(inputId, new Set());
      this.inputHolds.get(inputId).add(event.effectId);
      this.onPadPress(event.effectId, event.velocity);
    } else {
      const holds = this.inputHolds.get(inputId);
      if (!holds?.has(event.effectId)) return null;
      holds.delete(event.effectId);
      if (!holds.size) this.inputHolds.delete(inputId);
      if (!this.held.has(event.effectId)) this.onPadRelease(event.effectId);
    }
    return event;
  }

  selectOutput(id) {
    const previous = this.outputId;
    if (id === null) {
      this.allNotesOff();
      this.outputId = null;
      if (previous !== null) this.onOutputChange(null);
      return true;
    }
    const found = portsOf(this.access?.outputs).some((port) => port.id === id);
    if (found) {
      if (previous && previous !== id) this.allNotesOff();
      this.outputId = id;
      if (previous !== id) this.onOutputChange(id);
    }
    return found;
  }

  output() {
    if (!this.outputId || !this.access) return null;
    const port = portsOf(this.access.outputs).find((p) => p.id === this.outputId);
    return port && port.state !== "disconnected" ? port : null;
  }

  send(bytes, timestamp) {
    const port = this.output();
    if (!port) return false;
    if (timestamp === undefined) port.send(bytes);
    else port.send(bytes, timestamp);
    return true;
  }

  /** Forget notes whose Note Off time has passed. */
  prune(at = this.now()) {
    this.sounding = this.sounding.filter((entry) => entry.offTime > at);
  }

  /** meta { noteId, lap, startTick } lets the engine revise the note later. */
  sendNoteOn(channel, pitch, velocity, timestamp, meta = null) {
    const bytes = encodeNoteOn(channel, pitch, velocity);
    this.prune();
    this.sounding.push({ channel, pitch, onTime: timestamp ?? this.now(), offTime: Infinity, ...(meta ?? {}) });
    return this.send(bytes, timestamp);
  }

  /** Whether the selected port can drop queued messages (MIDIOutput.clear()). */
  canClear() {
    return typeof this.output()?.clear === "function";
  }

  /** Send a sounding entry's Note Off at timestamp, earlier than queued. */
  endNote(entry, timestamp) {
    entry.offTime = timestamp;
    return this.send(encodeNoteOff(entry.channel, entry.pitch), timestamp);
  }

  sendNoteOff(channel, pitch, timestamp) {
    const bytes = encodeNoteOff(channel, pitch);
    const entry = this.sounding.find((e) => e.channel === channel && e.pitch === pitch && e.offTime === Infinity);
    if (entry) entry.offTime = timestamp ?? this.now();
    return this.send(bytes, timestamp);
  }

  /**
   * Drop every message queued on the output (MIDIOutput.clear()), so live
   * changes can be rescheduled. Notes already sounding at timestamp get
   * their Note Off queued again at their (possibly revised) off time; notes
   * that had not started are forgotten. Sounding notes on except channels
   * stay listed without a new Note Off, for a caller that silences them at
   * once. Returns false, and changes nothing, when the port cannot clear.
   */
  clearQueued(timestamp = this.now(), { except = null } = {}) {
    const port = this.output();
    if (!port || typeof port.clear !== "function") return false;
    port.clear();
    const kept = [];
    for (const entry of this.sounding) {
      if (entry.onTime > timestamp || entry.offTime < timestamp) continue;
      kept.push(entry);
      if (except?.includes(entry.channel)) continue;
      if (Number.isFinite(entry.offTime)) port.send(encodeNoteOff(entry.channel, entry.pitch), entry.offTime);
    }
    this.sounding = kept;
    return true;
  }

  sendControlChange(channel, controller, value, timestamp) {
    return this.send(encodeControlChange(channel, controller, value), timestamp);
  }

  sendPitchBend(channel, value, timestamp) {
    return this.send(encodePitchBend(channel, value), timestamp);
  }

  /**
   * Silence the given channels (all 16 by default) at timestamp: CC64
   * sustain off, Note Off for every note sounding or queued on them, then
   * CC 123 All Notes Off, pitch bend centre, CC10 pan centre and CC11 full
   * expression. All channels also clear the port's queue first, so queued
   * Note Ons never fire after a stop or panic; for some channels
   * clearQueued() keeps the other channels' Note Offs. clear: false skips
   * the clear, for a caller that has just cleared the queue itself.
   */
  allNotesOff(channels = null, timestamp, { clear = true } = {}) {
    const list = channels ?? Array.from({ length: 16 }, (_, i) => i);
    // Keep notes that end exactly now: a revised Note Off at this timestamp
    // may not have been sent yet, and a second Note Off is harmless.
    const at = timestamp ?? this.now();
    this.sounding = this.sounding.filter((entry) => entry.offTime >= at);
    const port = this.output();
    if (clear && port && typeof port.clear === "function") {
      if (channels === null) {
        port.clear();
      } else {
        const others = this.sounding.filter((entry) => !list.includes(entry.channel));
        const mine = this.sounding.filter((entry) => list.includes(entry.channel));
        this.sounding = others;
        this.clearQueued(timestamp ?? this.now());
        this.sounding.push(...mine);
      }
    }
    // Sustain off first, so the Note Offs and CC 123 below really end the notes.
    for (const channel of list) this.send(encodeControlChange(channel, SUSTAIN, 0), timestamp);
    const kept = [];
    for (const entry of this.sounding) {
      if (list.includes(entry.channel)) this.send(encodeNoteOff(entry.channel, entry.pitch), timestamp);
      else kept.push(entry);
    }
    this.sounding = kept;
    for (const channel of list) {
      this.send(encodeAllNotesOff(channel), timestamp);
      this.send(encodePitchBend(channel, 0), timestamp);
      this.send(encodeControlChange(channel, PAN, 64), timestamp);
      this.send(encodeControlChange(channel, EXPRESSION, 127), timestamp);
    }
  }

  /** Release every pad held from MIDI input. */
  releaseAll() {
    const held = this.held;
    this.inputHolds.clear();
    for (const effectId of held) this.onPadRelease(effectId);
  }
}
