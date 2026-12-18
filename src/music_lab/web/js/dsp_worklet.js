// AudioWorkletProcessor for Punch-in FX on WAV stems.
//
// The main thread posts decoded stems, the timing, the transport and FX
// spans over the MessagePort. process() renders 128-frame blocks through the
// stem_dsp_kernel.mjs chains into two stereo outputs: output 0 is the
// percussion stem bus and output 1 the melodic stem bus. Chains are built in
// the message handler, so process() itself does not allocate in its sample
// loops. Peak meter snapshots go back to the main thread about 30 times a
// second.
//
// Messages in:
//   { type: "config", effects, ppq, tempo_us, midi_tracks }   midi_tracks: MIDI track names
//   { type: "stems", stems: [{ stem_id, name, group, left, right }] }
//   { type: "groups", stem_groups: { stem_id: group } }
//   { type: "spans", lap: null | integer, spans: [...] }   null sets the base spans
//   { type: "transport", playing, start_frame, start_tick, loop_start_tick, loop_end_tick }
// Messages out:
//   { type: "ready" }
//   { type: "meter", frame, tick, lap, buses: { percussion, melodic } }
//   { type: "error", message }

import { PeakMeter, StemFxChain, Timing, blockPositions, frameTick } from "./stem_dsp_kernel.mjs";

const PROCESSOR_NAME = "music-lab-punch-fx-processor";
const MAX_LAPS = 4;

class MusicLabPunchFxProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.effects = null;
    this.timing = null;
    this.midiTracks = new Set();
    this.stems = [];
    this.baseSpans = [];
    this.lapSpans = new Map();
    this.baseChains = [];
    this.lapChains = new Map();
    this.transport = { playing: false, start_frame: 0, start_tick: 0, loop_start_tick: 0, loop_end_tick: 1 };
    this.positions = new Float64Array(128);
    this.laps = new Float64Array(128);
    this.meters = { percussion: new PeakMeter(), melodic: new PeakMeter() };
    this.meterEvery = Math.max(128, Math.round(sampleRate / 30));
    this.sinceMeter = 0;
    this.port.onmessage = (event) => {
      try {
        this.handle(event.data);
      } catch (error) {
        this.port.postMessage({ type: "error", message: String(error && error.message ? error.message : error) });
      }
    };
    this.port.postMessage({ type: "ready" });
  }

  handle(message) {
    switch (message && message.type) {
      case "config":
        this.effects = new Map(message.effects.map((effect) => [effect.id, effect]));
        this.timing = new Timing(message.ppq, message.tempo_us, sampleRate);
        this.midiTracks = new Set(message.midi_tracks || []);
        this.rebuild();
        break;
      case "stems":
        this.stems = message.stems.map((stem) => ({ ...stem }));
        this.rebuild();
        break;
      case "groups":
        for (const stem of this.stems) {
          const group = message.stem_groups[stem.stem_id];
          if (group) stem.group = group;
        }
        this.rebuild();
        break;
      case "spans":
        if (message.lap === null || message.lap === undefined) {
          this.baseSpans = message.spans;
          this.baseChains = this.chains(this.baseSpans);
        } else {
          this.lapSpans.set(message.lap, message.spans);
          this.lapChains.set(message.lap, this.chains(message.spans));
          this.prune(message.lap);
        }
        break;
      case "transport":
        this.transport = {
          playing: Boolean(message.playing),
          start_frame: message.start_frame,
          start_tick: message.start_tick,
          loop_start_tick: message.loop_start_tick,
          loop_end_tick: message.loop_end_tick,
        };
        if (!this.transport.playing) {
          this.lapSpans.clear();
          this.lapChains.clear();
        }
        break;
      default:
        throw new Error("unknown message");
    }
  }

  prune(newest) {
    for (const lap of [...this.lapChains.keys()]) {
      if (lap < newest - MAX_LAPS) {
        this.lapChains.delete(lap);
        this.lapSpans.delete(lap);
      }
    }
  }

  chains(spans) {
    if (!this.effects || !this.timing) return [];
    return this.stems.map((stem) => {
      const chain = new StemFxChain(stem, this.effects, this.timing, { midiTracks: this.midiTracks }).setSpans(spans);
      chain.bus = stem.group === "percussion" ? 0 : 1;
      return chain;
    });
  }

  rebuild() {
    this.baseChains = this.chains(this.baseSpans);
    for (const [lap, spans] of this.lapSpans) this.lapChains.set(lap, this.chains(spans));
  }

  process(inputs, outputs) {
    const perc = outputs[0];
    const mel = outputs[1];
    const frames = perc && perc[0] ? perc[0].length : 128;
    for (const output of outputs) for (const channel of output) channel.fill(0);
    if (this.positions.length < frames) {
      this.positions = new Float64Array(frames);
      this.laps = new Float64Array(frames);
    }
    const t = this.transport;
    if (t.playing && this.timing && this.stems.length) {
      blockPositions(this.timing, t, currentFrame, frames, this.positions, this.laps);
      const outs = [perc, mel];
      let f0 = 0;
      while (f0 < frames) {
        const lap = this.laps[f0];
        let f1 = f0 + 1;
        while (f1 < frames && this.laps[f1] === lap) f1 += 1;
        const chains = this.lapChains.get(lap) || this.baseChains;
        for (let c = 0; c < chains.length; c += 1) {
          const chain = chains[c];
          const out = outs[chain.bus];
          if (!out || !out[0]) continue;
          const left = out[0];
          const right = out[1] || out[0];
          for (let f = f0; f < f1; f += 1) {
            const i = this.positions[f];
            if (i < 0) continue;
            left[f] += chain.read(0, i);
            right[f] += chain.read(1, i);
          }
        }
        f0 = f1;
      }
    }
    if (perc && perc[0]) this.meters.percussion.accumulate(perc[0], perc[1] || perc[0], frames);
    if (mel && mel[0]) this.meters.melodic.accumulate(mel[0], mel[1] || mel[0], frames);
    this.sinceMeter += frames;
    if (this.sinceMeter >= this.meterEvery) {
      this.sinceMeter = 0;
      const tick = this.timing && t.playing ? frameTick(this.timing, t, currentFrame) : null;
      this.port.postMessage({
        type: "meter",
        frame: currentFrame,
        tick,
        lap: t.playing ? this.laps[0] : null,
        buses: { percussion: this.meters.percussion.snapshot(), melodic: this.meters.melodic.snapshot() },
      });
      this.meters.percussion.reset();
      this.meters.melodic.reset();
    }
    return true;
  }
}

registerProcessor(PROCESSOR_NAME, MusicLabPunchFxProcessor);
