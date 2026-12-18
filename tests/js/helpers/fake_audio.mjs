// Minimal Web Audio and Web MIDI fakes for headless Node tests.

export class FakeParam {
  constructor(value = 0) {
    this.value = value;
    this.events = [];
  }

  setValueAtTime(value, time) {
    this.events.push(["set", value, time]);
    return this;
  }

  linearRampToValueAtTime(value, time) {
    this.events.push(["ramp", value, time]);
    return this;
  }

  cancelScheduledValues(time) {
    this.events.push(["cancel", null, time]);
    return this;
  }

  cancelAndHoldAtTime(time) {
    this.events.push(["hold", null, time]);
    return this;
  }
}

export class FakeNode {
  constructor(ctx, kind) {
    this.ctx = ctx;
    this.kind = kind;
    this.connections = [];
    ctx.nodes.push(this);
  }

  connect(destination, output = 0) {
    this.connections.push({ destination, output });
    return destination;
  }

  disconnect() {
    this.connections = [];
  }
}

class FakeSource extends FakeNode {
  constructor(ctx, kind) {
    super(ctx, kind);
    this.startedAt = null;
    this.stoppedAt = null;
    this.onended = null;
  }

  start(time = 0) {
    this.startedAt = time;
  }

  stop(time = this.ctx.currentTime) {
    this.stoppedAt = time;
  }
}

export class FakeAudioBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.data = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(index) {
    return this.data[index];
  }
}

export class FakeAudioContext {
  constructor({ sampleRate = 48000 } = {}) {
    this.sampleRate = sampleRate;
    this.currentTime = 0;
    this.state = "suspended";
    this.nodes = [];
    this.modules = [];
    this.analyserLevel = 0;
    this.destination = new FakeNode(this, "destination");
    this.audioWorklet = { addModule: async (url) => this.modules.push(url) };
    this.decoded = [];
  }

  async resume() {
    this.state = "running";
  }

  async close() {
    this.state = "closed";
  }

  createGain() {
    const node = new FakeNode(this, "gain");
    node.gain = new FakeParam(1);
    return node;
  }

  createAnalyser() {
    const node = new FakeNode(this, "analyser");
    node.fftSize = 2048;
    node.getFloatTimeDomainData = (array) => array.fill(this.analyserLevel);
    return node;
  }

  createStereoPanner() {
    const node = new FakeNode(this, "panner");
    node.pan = new FakeParam(0);
    return node;
  }

  createWaveShaper() {
    const node = new FakeNode(this, "shaper");
    node.curve = null;
    node.oversample = "none";
    return node;
  }

  createBiquadFilter() {
    const node = new FakeNode(this, "filter");
    node.type = "lowpass";
    node.frequency = new FakeParam(350);
    return node;
  }

  createOscillator() {
    const node = new FakeSource(this, "oscillator");
    node.frequency = new FakeParam(440);
    node.detune = new FakeParam(0);
    node.setPeriodicWave = (wave) => {
      node.wave = wave;
    };
    return node;
  }

  createBufferSource() {
    const node = new FakeSource(this, "buffer-source");
    node.buffer = null;
    return node;
  }

  createBuffer(channels, length, sampleRate) {
    return new FakeAudioBuffer(channels, length, sampleRate);
  }

  createPeriodicWave(real, imag) {
    return { real, imag };
  }

  async decodeAudioData(arrayBuffer) {
    // Test stems arrive as raw little-endian float32 stereo frames.
    const floats = new Float32Array(arrayBuffer);
    const frames = floats.length / 2;
    const buffer = new FakeAudioBuffer(2, frames, this.sampleRate);
    for (let i = 0; i < frames; i += 1) {
      buffer.data[0][i] = floats[2 * i];
      buffer.data[1][i] = floats[2 * i + 1];
    }
    this.decoded.push(buffer);
    return buffer;
  }

  of(kind) {
    return this.nodes.filter((node) => node.kind === kind);
  }
}

export class FakeWorkletNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.connections = [];
    this.messages = [];
    this.port = {
      onmessage: null,
      postMessage: (message, transfer) => this.messages.push({ message, transfer }),
    };
  }

  connect(destination, output = 0) {
    this.connections.push({ destination, output });
  }

  disconnect() {
    this.connections = [];
  }

  posted(type) {
    return this.messages.map((m) => m.message).filter((m) => m.type === type);
  }
}

/** A fake MIDIAccess with Map-like port collections and hot-plug support. */
export class FakeMidiAccess {
  constructor() {
    this.inputs = new Map();
    this.outputs = new Map();
    this.onstatechange = null;
  }

  addInput(id, name = id) {
    const port = { id, name, manufacturer: "Test", state: "connected", onmidimessage: null, type: "input" };
    this.inputs.set(id, port);
    this.onstatechange?.({ port });
    return port;
  }

  addOutput(id, name = id) {
    const port = {
      id,
      name,
      manufacturer: "Test",
      state: "connected",
      type: "output",
      sent: [],
      send(bytes, timestamp) {
        this.sent.push({ bytes: [...bytes], timestamp });
      },
    };
    this.outputs.set(id, port);
    this.onstatechange?.({ port });
    return port;
  }

  remove(id) {
    const port = this.inputs.get(id) ?? this.outputs.get(id);
    port.state = "disconnected";
    this.inputs.delete(id);
    this.outputs.delete(id);
    this.onstatechange?.({ port });
  }
}

/** Interval timers driven by hand. */
export class ManualTimers {
  constructor() {
    this.next = 1;
    this.active = new Map();
  }

  setInterval(fn, ms) {
    const id = this.next;
    this.next += 1;
    this.active.set(id, { fn, ms });
    return id;
  }

  clearInterval(id) {
    this.active.delete(id);
  }

  fire() {
    for (const { fn } of [...this.active.values()]) fn();
  }
}
