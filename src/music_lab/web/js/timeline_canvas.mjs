// The live FX span timeline: a hairline canvas of the loop with a Melodic
// lane over a Percussion lane, persisted spans, live holds and the playhead.
//
// Every colour comes from the CSE Kit custom properties on the root element,
// read again on each theme change, so the canvas follows Light and Dark.
// Colour is never the only cue: lanes carry a hatch pattern (diagonal for
// Melodic, vertical for Percussion), live holds a dashed border and their own
// sub-rows, and the selected span a heavy border. Block labels are measured
// and fall back to a pad code or nothing, never a clipped fragment.

import { GROUP_LABEL, GROUP_ORDER, blockLabels, fitLabel, meter, packLane } from "./workbench_model.mjs";

const RULER = 22;
const ROW = 24;
const LANE_PAD = 6;
const MIN_ROWS = 2;
const BAND = 4;
// Inner text inset: 5px from the block's left edge and 5px kept on the right.
const LABEL_PAD = 10;
// The lane-name gutter never gets narrower than this, and leaves this much
// room between the longest lane name and the divider.
const MIN_GUTTER = 92;
const GUTTER_ROOM = 24;

const TOKENS = [
  "surface",
  "surface-2",
  "line",
  "line-strong",
  "ink",
  "ink-muted",
  "accent",
  "on-accent",
  "signal",
  "on-signal",
  "focus",
  "font-mono",
];

/** Read the kit tokens the canvas draws with. */
export function readPalette(root = document.documentElement) {
  const style = getComputedStyle(root);
  const palette = {};
  for (const name of TOKENS) palette[name] = style.getPropertyValue(`--cse-${name}`).trim();
  return palette;
}

export class TimelineCanvas {
  constructor(canvas, { onSelect = () => {} } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onSelect = onSelect;
    this.palette = readPalette();
    this.effects = new Map();
    this.spans = [];
    this.live = [];
    this.selected = null;
    this.playhead = null;
    this.ppq = 480;
    this.timeSignature = [4, 4];
    this.loop = { start: 0, end: 1920 };
    this.hits = [];
    this.width = 0;
    this.height = 0;
    this.gutter = 96;
    canvas.addEventListener("pointerdown", (event) => this.handlePointer(event));
    if (typeof ResizeObserver === "function") {
      this.observer = new ResizeObserver(() => this.draw());
      this.observer.observe(canvas.parentElement ?? canvas);
    }
  }

  setSession({ ppq, timeSignature, loop, effects, stems = [] }) {
    this.stems = stems;
    this.ppq = ppq;
    this.timeSignature = timeSignature ?? [4, 4];
    this.loop = { ...loop };
    this.effects = effects;
    this.draw();
  }

  setSpans(spans) {
    this.spans = spans;
    if (this.selected && !spans.some((span) => span.fx_id === this.selected)) this.selected = null;
    this.draw();
  }

  /** live: [{ group, effect, startTick, endTick, recording }] in loop ticks. */
  setLive(live) {
    this.live = live;
  }

  setPlayhead(tick) {
    this.playhead = tick;
  }

  setSelected(fxId) {
    this.selected = fxId;
    this.draw();
  }

  refreshPalette() {
    this.palette = readPalette();
    this.draw();
  }

  xOf(tick) {
    const span = this.loop.end - this.loop.start;
    return this.gutter + ((tick - this.loop.start) / span) * (this.width - this.gutter - 1);
  }

  layout() {
    const lanes = [];
    let y = RULER;
    for (const group of GROUP_ORDER) {
      const packed = packLane(
        this.spans.filter((span) => span.group === group),
        this.live.filter((hold) => hold.group === group),
      );
      const rows = Math.max(MIN_ROWS, packed.rows);
      const height = rows * ROW + LANE_PAD * 2;
      lanes.push({ group, y, height, packed });
      y += height;
    }
    return { lanes, height: y + 1 };
  }

  resize(height) {
    const dpr = globalThis.devicePixelRatio || 1;
    const width = Math.max(240, Math.floor(this.canvas.parentElement?.clientWidth ?? this.canvas.clientWidth ?? 600));
    if (this.width !== width || this.height !== height || this.dpr !== dpr) {
      this.width = width;
      this.height = height;
      this.dpr = dpr;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
    }
    this.gutter = this.gutterWidth(width);
  }

  /** Gutter wide enough that the divider never touches a lane name. */
  gutterWidth(width) {
    const { ctx, palette: p } = this;
    ctx.font = `600 12px ${p["font-mono"]}`;
    const names = GROUP_ORDER.map((group) => ctx.measureText(GROUP_LABEL[group]).width);
    const fitted = Math.ceil(Math.max(...names)) + GUTTER_ROOM;
    return Math.max(width < 560 ? MIN_GUTTER : 104, fitted);
  }

  draw() {
    const { lanes, height } = this.layout();
    this.resize(height);
    const { ctx, palette: p } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = p.surface;
    ctx.fillRect(0, 0, this.width, this.height);
    this.drawGrid(lanes);
    this.hits = [];
    for (const lane of lanes) {
      this.drawLane(lane);
      this.drawLive(lane);
    }
    this.drawPlayhead();
  }

  drawGrid(lanes) {
    const { ctx, palette: p } = this;
    const m = meter(this.ppq, this.timeSignature);
    const top = RULER;
    const bottom = this.height - 1;
    for (const lane of lanes) {
      ctx.fillStyle = p["surface-2"];
      ctx.fillRect(this.gutter, lane.y, this.width - this.gutter, lane.height);
    }
    ctx.font = `600 11px ${p["font-mono"]}`;
    ctx.textBaseline = "middle";
    const barWidth = this.xOf(this.loop.start + m.bar) - this.xOf(this.loop.start);
    const drawBeats = barWidth / m.numerator >= 14;
    const first = Math.ceil(this.loop.start / m.beat) * m.beat;
    for (let tick = first; tick <= this.loop.end; tick += m.beat) {
      const isBar = tick % m.bar === 0;
      if (!isBar && !drawBeats) continue;
      const x = Math.round(this.xOf(tick)) + 0.5;
      ctx.strokeStyle = isBar ? p["line-strong"] : p.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, isBar ? 4 : top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
      if (isBar && tick < this.loop.end) {
        ctx.fillStyle = p["ink-muted"];
        ctx.fillText(String(tick / m.bar + 1), x + 4, RULER / 2);
      }
    }
    // Hairline frame and lane separators.
    ctx.strokeStyle = p["line-strong"];
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, this.width - 1, this.height - 1);
    for (const lane of lanes) {
      ctx.beginPath();
      ctx.moveTo(0, lane.y + 0.5);
      ctx.lineTo(this.width, lane.y + 0.5);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(this.gutter + 0.5, 0);
    ctx.lineTo(this.gutter + 0.5, this.height);
    ctx.stroke();
    ctx.fillStyle = p["ink-muted"];
    ctx.fillText("Bar", 8, RULER / 2);
  }

  hatch(group, x, y, w, h, colour) {
    const { ctx } = this;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (group === "melodic") {
      for (let i = x - h; i < x + w; i += 4) {
        ctx.moveTo(i, y + h);
        ctx.lineTo(i + h, y);
      }
    } else {
      for (let i = Math.floor(x) + 1.5; i < x + w; i += 3) {
        ctx.moveTo(i, y);
        ctx.lineTo(i, y + h);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  drawLane(lane) {
    const { ctx, palette: p } = this;
    ctx.fillStyle = p.ink;
    ctx.font = `600 12px ${p["font-mono"]}`;
    ctx.fillText(GROUP_LABEL[lane.group], 8, lane.y + 14);
    this.hatch(lane.group, 8, lane.y + 24, Math.min(48, this.gutter - 16), 6, p["line-strong"]);
    for (const { span, row } of lane.packed.placed) {
      const x0 = Math.max(this.gutter, this.xOf(span.start_tick));
      const x1 = Math.min(this.width - 1, this.xOf(span.end_tick));
      const y = lane.y + LANE_PAD + row * ROW + 1;
      const w = Math.max(3, x1 - x0);
      const h = ROW - 3;
      const selected = span.fx_id === this.selected;
      ctx.fillStyle = selected ? p.accent : p.surface;
      ctx.fillRect(x0, y, w, h);
      this.hatch(span.group, x0, y, w, BAND, selected ? p["on-accent"] : p["line-strong"]);
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = selected ? 2 : 1;
      ctx.setLineDash([]);
      if (selected) ctx.strokeRect(x0 + 1, y + 1, w - 2, h - 2);
      else ctx.strokeRect(Math.round(x0) + 0.5, y + 0.5, Math.max(2, Math.round(w) - 1), h - 1);
      const labels = blockLabels(span, this.effects.get(span.effect), this.stems);
      this.label(labels, x0, y + BAND, w, h - BAND, selected ? p["on-accent"] : p.ink);
      this.hits.push({ fxId: span.fx_id, x: x0, y, w, h });
    }
  }

  /**
   * Draw the longest candidate label that fits the block whole. Text is
   * measured, never clipped, so a narrow block shows a pad code or nothing.
   */
  label(candidates, x, y, w, h, colour) {
    const { ctx, palette: p } = this;
    ctx.font = `600 11px ${p["font-mono"]}`;
    const text = fitLabel(candidates, w - LABEL_PAD, (t) => ctx.measureText(t).width);
    if (!text) return "";
    ctx.fillStyle = colour;
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + 5, y + h / 2 + 1);
    return text;
  }

  drawLive(lane) {
    const { ctx, palette: p } = this;
    for (const { hold, row } of lane.packed.live) {
      const x0 = Math.max(this.gutter, this.xOf(hold.startTick));
      const x1 = Math.min(this.width - 1, this.xOf(hold.endTick));
      const w = Math.max(3, x1 - x0);
      const y = lane.y + LANE_PAD + row * ROW + 2;
      const h = ROW - 4;
      ctx.fillStyle = hold.recording ? p.signal : p.surface;
      ctx.fillRect(x0, y, w, h);
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(Math.round(x0) + 0.5, y + 0.5, Math.max(2, Math.round(w) - 1), h - 1);
      ctx.setLineDash([]);
      const labels = blockLabels({ ...hold, live: true }, this.effects.get(hold.effect), this.stems);
      this.label(labels, x0, y, w, h, hold.recording ? p["on-signal"] : p.ink);
    }
  }

  drawPlayhead() {
    if (this.playhead === null || this.playhead === undefined) return;
    const { ctx, palette: p } = this;
    const x = Math.round(this.xOf(this.playhead));
    ctx.fillStyle = p.ink;
    ctx.fillRect(x - 1, 0, 2, this.height);
    ctx.beginPath();
    ctx.moveTo(x - 6, 0);
    ctx.lineTo(x + 6, 0);
    ctx.lineTo(x, 8);
    ctx.closePath();
    ctx.fill();
  }

  hitTest(x, y) {
    for (let i = this.hits.length - 1; i >= 0; i -= 1) {
      const hit = this.hits[i];
      if (x >= hit.x && x <= hit.x + hit.w && y >= hit.y && y <= hit.y + hit.h) return hit.fxId;
    }
    return null;
  }

  handlePointer(event) {
    const rect = this.canvas.getBoundingClientRect();
    const fxId = this.hitTest(event.clientX - rect.left, event.clientY - rect.top);
    this.onSelect(fxId);
  }
}
