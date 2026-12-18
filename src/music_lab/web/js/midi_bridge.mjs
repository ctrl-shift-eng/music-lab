// Web MIDI input and output for Punch-in FX.
//
// MIDI In: channel 10 Note On and Note Off for notes 53 to 76 press and
// release the pads named by data/punch_fx_spec.json (midi_input and each
// effect's midi_note). Other channels and notes are ignored.
//
// MIDI Out: the live performance (notes, CC10 pan, CC11 expression, pitch
// bend) goes to one selected output port with timestamps, plus an
// All Notes Off panic.
//
// navigator.requestMIDIAccess is injectable so Node tests can run the bridge
// against fake ports. Without Web MIDI, or when permission is denied, the
// bridge reports why and every send is a no-op.

const NOTE_OFF = 0x80;
const NOTE_ON = 0x90;
const CONTROL_CHANGE = 0xb0;
const PITCH_BEND = 0xe0;
const ALL_NOTES_OFF = 123;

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
   * options: { spec, requestMIDIAccess, onPadPress, onPadRelease, onPortsChange }.
   * requestMIDIAccess defaults to navigator.requestMIDIAccess when present.
   */
  constructor({ spec, requestMIDIAccess, onPadPress = () => {}, onPadRelease = () => {}, onPortsChange = () => {} } = {}) {
    if (!spec) throw new Error("WebMidiBridge needs the Punch-in FX spec");
    this.noteMap = padNoteMap(spec);
    this.channelIndex = spec.midi_input.channel_index;
    const nav = globalThis.navigator;
    this.requestAccess =
      requestMIDIAccess ?? (nav && typeof nav.requestMIDIAccess === "function" ? nav.requestMIDIAccess.bind(nav) : null);
    this.onPadPress = onPadPress;
    this.onPadRelease = onPadRelease;
    this.onPortsChange = onPortsChange;
    this.access = null;
    this.status = this.requestAccess ? "idle" : "unsupported";
    this.reason = this.requestAccess ? null : "Web MIDI is not available in this browser.";
    this.outputId = null;
    this.sounding = new Map();
    this.held = new Set();
    this.listening = new Set();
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

  /** Re-attach input listeners and report ports after a hot-plug change. */
  refresh() {
    for (const input of portsOf(this.access?.inputs)) {
      if (input.state === "disconnected") {
        this.listening.delete(input.id);
        continue;
      }
      input.onmidimessage = (event) => this.handleMessage(event.data);
      this.listening.add(input.id);
    }
    if (this.outputId && !this.output()) this.outputId = null;
    this.onPortsChange({ inputs: this.inputs(), outputs: this.outputs(), outputId: this.outputId });
  }

  /** Feed one incoming message; returns the pad event or null. */
  handleMessage(data) {
    const event = parsePadMessage(data, this.noteMap, this.channelIndex);
    if (!event) return null;
    if (event.kind === "press") {
      this.held.add(event.effectId);
      this.onPadPress(event.effectId, event.velocity);
    } else {
      if (!this.held.has(event.effectId)) return null;
      this.held.delete(event.effectId);
      this.onPadRelease(event.effectId);
    }
    return event;
  }

  selectOutput(id) {
    if (id === null) {
      this.allNotesOff();
      this.outputId = null;
      return true;
    }
    const found = portsOf(this.access?.outputs).some((port) => port.id === id);
    if (found) {
      if (this.outputId && this.outputId !== id) this.allNotesOff();
      this.outputId = id;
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

  sendNoteOn(channel, pitch, velocity, timestamp) {
    const key = channel * 128 + pitch;
    this.sounding.set(key, (this.sounding.get(key) ?? 0) + 1);
    return this.send(encodeNoteOn(channel, pitch, velocity), timestamp);
  }

  sendNoteOff(channel, pitch, timestamp) {
    const key = channel * 128 + pitch;
    const count = (this.sounding.get(key) ?? 0) - 1;
    if (count > 0) this.sounding.set(key, count);
    else this.sounding.delete(key);
    return this.send(encodeNoteOff(channel, pitch), timestamp);
  }

  sendControlChange(channel, controller, value, timestamp) {
    return this.send(encodeControlChange(channel, controller, value), timestamp);
  }

  sendPitchBend(channel, value, timestamp) {
    return this.send(encodePitchBend(channel, value), timestamp);
  }

  /** Note Off for every sounding note, then CC 123 on the given channels (all 16 by default). */
  allNotesOff(channels = null, timestamp) {
    const list = channels ?? Array.from({ length: 16 }, (_, i) => i);
    for (const key of [...this.sounding.keys()]) {
      const channel = Math.floor(key / 128);
      if (!list.includes(channel)) continue;
      this.send(encodeNoteOff(channel, key % 128), timestamp);
      this.sounding.delete(key);
    }
    for (const channel of list) this.send(encodeAllNotesOff(channel), timestamp);
  }

  /** Release every pad held from MIDI input, for example when a port goes away. */
  releaseAll() {
    for (const effectId of [...this.held]) {
      this.held.delete(effectId);
      this.onPadRelease(effectId);
    }
  }
}
