// The Punch-in FX workbench page: binds the DOM to MusicLabAudioEngine.
//
// Live inputs: computer keyboard (two 12-key rows, Space, R, Shift), pointer
// press-and-hold with Latch, and Web MIDI In through the engine's bridge.
// Edits go to the local server as add_fx_span, move_fx_span and
// delete_fx_span ops; group choices go to /api/groups.

import { MusicLabAudioEngine, detectCapabilities } from "./audio_engine.mjs";
import { TimelineCanvas } from "./timeline_canvas.mjs";
import {
  GROUP_LABEL,
  describeSpan,
  describeSpanDetail,
  formatBytes,
  formatPosition,
  holdPieces,
  isTypingTarget,
  keyMap,
  meter,
  meterReadout,
  midiOnlyBadge,
  padRows,
  spanEditOp,
  strips,
} from "./workbench_model.mjs";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "className") node.className = value;
    else if (name === "text") node.textContent = value;
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children) if (child !== null && child !== undefined) node.append(child);
  return node;
}

const capabilities = detectCapabilities();
const engine = new MusicLabAudioEngine({ capabilities });

const ui = {
  spec: null,
  session: null,
  effects: new Map(),
  keys: new Map(),
  pads: new Map(),
  stripList: [],
  scope: "group",
  targetKey: null,
  shiftHeld: false,
  selected: null,
  recorded: [],
  keysDown: new Map(),
  pointers: new Map(),
  starting: false,
  playhead: 0,
  dirty: true,
  errors: 0,
  meterTextAt: 0,
};

const timeline = new TimelineCanvas($("timeline"), { onSelect: (fxId) => selectSpan(fxId) });

// Status.

function setStatus(text, level = "info") {
  const status = $("status");
  status.textContent = text;
  status.dataset.level = level;
  if (level === "error") {
    ui.errors += 1;
    root.dataset.wbErrors = String(ui.errors);
  }
}

function showBanner() {
  const banner = $("capability-banner");
  const text = engine.capabilities.banner;
  banner.hidden = !text;
  $("capability-text").textContent = text ?? "";
}

// Session and spec.

function sessionTarget() {
  return ui.stripList.find((strip) => strip.key === ui.targetKey) ?? null;
}

function effectiveScope() {
  return ui.shiftHeld ? "track" : ui.scope;
}

function renderSessionMeta() {
  const s = ui.session;
  const [numerator, denominator] = s.time_signature;
  const m = meter(s.ppq, s.time_signature);
  const bars = Math.max(1, Math.round((engine.loop.end - engine.loop.start) / m.bar));
  $("session-name").textContent = s.session;
  $("session-meta").textContent = `${Number(s.bpm).toFixed(0)} BPM · ${numerator}/${denominator} · Loop bars 1 to ${bars}`;
}

function buildPads() {
  const rows = $("pad-rows");
  rows.replaceChildren();
  ui.pads.clear();
  for (const row of padRows(ui.spec)) {
    const first = row.pads[0];
    const last = row.pads[row.pads.length - 1];
    const head = el(
      "div",
      { className: "wb-row-head" },
      el("h3", { className: "wb-heading", text: row.label }),
      el("span", { className: "cse-caption cse-muted", text: `Keys ${first.keyboard_key} to ${last.keyboard_key}` }),
      el("span", { className: "cse-caption cse-muted", text: `Notes ${first.midi_note} to ${last.midi_note}` }),
    );
    const line = el("div", { className: "wb-pad-row", role: "group", "aria-label": `${row.label} pads`, "data-group": row.group }, head);
    for (const effect of row.pads) {
      const state = el("span", { className: "wb-pad-state" });
      const badge = el("span", { className: "wb-chip", "data-midi-only": "", hidden: true, text: "MIDI only" });
      const pad = el(
        "button",
        {
          type: "button",
          className: "wb-pad",
          id: `pad-${effect.id}`,
          "data-effect": effect.id,
          "data-group": effect.group,
          "aria-pressed": "false",
          "aria-keyshortcuts": effect.keyboard_key,
          "aria-label": `${row.label} ${effect.slot}: ${effect.label}. Key ${effect.keyboard_key}, MIDI note ${effect.midi_note}.`,
        },
        el(
          "span",
          { className: "wb-pad-top" },
          el("span", { text: String(effect.slot).padStart(2, "0") }),
          el("span", { className: "wb-pad-note", text: `N${effect.midi_note}` }),
          el("kbd", { className: "cse-keycap", text: effect.keyboard_key }),
        ),
        el("span", { className: "wb-pad-name", text: effect.label }),
        el("span", { className: "wb-pad-foot" }, state, badge),
      );
      bindPad(pad, effect.id);
      ui.pads.set(effect.id, { pad, state, badge, effect });
      line.append(pad);
    }
    rows.append(line);
  }
}

function renderStrips() {
  const list = $("strip-list");
  list.replaceChildren();
  for (const strip of ui.stripList) {
    const isTarget = strip.key === ui.targetKey;
    const chips = [el("span", { className: "wb-chip", text: strip.kind === "midi" ? "MIDI" : "WAV" })];
    if (strip.kind === "wav") {
      chips.push(
        strip.linked
          ? el("span", { className: "wb-chip", text: `MIDI link: ${strip.linked}` })
          : el("span", { className: "wb-chip wb-chip-warn", text: "No MIDI" }),
      );
    }
    if (isTarget) chips.push(el("span", { className: "wb-chip wb-chip-target", text: "Target" }));
    const select = el(
      "button",
      { type: "button", className: "wb-strip-select", "aria-pressed": isTarget ? "true" : "false", "data-strip": strip.key },
      el("span", { className: "wb-strip-name" }, el("span", { text: strip.name }), ...chips),
      el("span", { className: "wb-strip-meta", text: strip.detail }),
    );
    select.addEventListener("click", () => setTarget(strip.key));
    const bus = el("div", { className: "wb-bus", role: "group", "aria-label": `Bus for ${strip.name}` });
    for (const group of ["percussion", "melodic"]) {
      const button = el("button", {
        type: "button",
        className: "cse-btn cse-btn-sm",
        "aria-pressed": strip.group === group ? "true" : "false",
        "data-bus": group,
        text: GROUP_LABEL[group],
      });
      button.addEventListener("click", () => setStripGroup(strip, group));
      bus.append(button);
    }
    list.append(el("li", { className: "wb-strip", "data-strip": strip.key, "data-group": strip.group }, select, bus));
  }
  const tracks = ui.stripList.filter((s) => s.kind === "midi").length;
  $("strip-count").textContent = `${tracks} MIDI, ${ui.stripList.length - tracks} WAV`;

  const target = $("target");
  target.replaceChildren(
    ...ui.stripList.map((strip) =>
      el("option", { value: strip.key, text: `${strip.kind === "midi" ? "MIDI" : "WAV"} · ${strip.name}` }),
    ),
  );
  target.value = ui.targetKey ?? "";
}

function renderRenders(renders) {
  const list = $("render-list");
  list.replaceChildren();
  if (!renders.length) {
    list.append(el("li", { className: "cse-muted", text: "None yet. Bake MIDI or WAV." }));
    return;
  }
  for (const render of renders) {
    list.append(
      el(
        "li",
        { "data-kind": render.kind },
        el("a", { href: render.download_url, download: render.filename, text: render.filename }),
        el("span", { className: "cse-muted", text: `${render.kind === "midi" ? "MIDI" : "WAV"} ${formatBytes(render.size)}` }),
      ),
    );
  }
}

function spans() {
  return engine.persistedSpans ?? [];
}

function renderSpans() {
  const all = [...spans()].sort((a, b) => a.start_tick - b.start_tick || String(a.fx_id).localeCompare(String(b.fx_id)));
  if (ui.selected && !all.some((span) => span.fx_id === ui.selected)) ui.selected = null;
  timeline.setSelected(ui.selected);
  timeline.setSpans(all);
  $("span-count").textContent = String(all.length);
  const list = $("span-list");
  list.replaceChildren(
    ...all.map((span) => {
      const button = el("button", {
        type: "button",
        className: "wb-span-item",
        "aria-pressed": span.fx_id === ui.selected ? "true" : "false",
        "data-fx-id": span.fx_id,
        "data-effect": span.effect,
        text: describeSpan(span, ui.effects, ui.session.ppq, ui.session.time_signature, ui.session.stems),
      });
      button.addEventListener("click", () => selectSpan(span.fx_id === ui.selected ? null : span.fx_id));
      return el("li", {}, button);
    }),
  );
  const selected = all.find((span) => span.fx_id === ui.selected);
  $("span-selected").textContent = selected
    ? `Selected: ${describeSpanDetail(selected, ui.effects, ui.session.ppq, ui.session.time_signature, ui.session.stems)}`
    : "No span selected. Click a span or pick one from the list.";
  for (const button of document.querySelectorAll("#span-edit button")) button.disabled = !selected;
  $("undo-span").disabled = !ui.recorded.some((ids) => ids.some((id) => all.some((s) => s.fx_id === id)));
  ui.dirty = true;
}

function selectSpan(fxId) {
  ui.selected = fxId;
  renderSpans();
}

// Scope, target and badges.

function setTarget(key) {
  ui.targetKey = key;
  renderStrips();
  applyScope();
}

function applyScope() {
  let scope = effectiveScope();
  if (scope === "track" && !sessionTarget() && ui.stripList.length) ui.targetKey = ui.stripList[0].key;
  const target = sessionTarget();
  if (scope === "track" && !target) scope = "group";
  if (engine.session) {
    try {
      engine.setScope(scope, scope === "track" ? target.target : null);
    } catch (error) {
      setStatus(String(error.message ?? error), "error");
    }
  }
  $("scope-group").setAttribute("aria-pressed", scope === "group" ? "true" : "false");
  $("scope-track").setAttribute("aria-pressed", scope === "track" ? "true" : "false");
  $("scope-track").textContent = ui.shiftHeld ? "Single track (Shift)" : "Single track";
  $("target").value = ui.targetKey ?? "";
  updateBadges();
}

function updateBadges() {
  const scope = engine.scope ?? "group";
  const context = { scope, target: sessionTarget(), stripList: ui.stripList };
  for (const { badge, effect } of ui.pads.values()) badge.hidden = !midiOnlyBadge(effect, context);
}

async function setStripGroup(strip, group) {
  if (strip.group === group) return;
  const body = strip.kind === "midi" ? { track_groups: { [strip.name]: group } } : { stem_groups: { [strip.stemId]: group } };
  try {
    const result = await engine.getJson("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    ui.session.track_groups = result.track_groups;
    ui.session.stem_groups = result.stem_groups;
    for (const track of ui.session.tracks) track.group = result.track_groups[track.name] ?? track.group;
    for (const stem of ui.session.stems) stem.group = result.stem_groups[stem.stem_id] ?? stem.group;
    engine.setTrackGroups(result.track_groups);
    engine.setStemGroups(result.stem_groups);
    ui.stripList = strips(ui.session);
    renderStrips();
    updateBadges();
    setStatus(`${strip.name} now plays on the ${GROUP_LABEL[group]} bus.`);
  } catch (error) {
    setStatus(`Group change was not saved: ${error.message ?? error}`, "error");
  }
}

// Pads.

function press(effectId) {
  if (!engine.session) return;
  try {
    engine.pressPad(effectId);
  } catch (error) {
    setStatus(String(error.message ?? error), "error");
  }
}

function release(effectId) {
  if (!engine.session) return;
  engine.releasePad(effectId);
}

function bindPad(pad, effectId) {
  pad.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    pad.setPointerCapture?.(event.pointerId);
    ui.pointers.set(event.pointerId, effectId);
    press(effectId);
  });
  const end = (event) => {
    if (ui.pointers.get(event.pointerId) !== effectId) return;
    ui.pointers.delete(event.pointerId);
    release(effectId);
  };
  pad.addEventListener("pointerup", end);
  pad.addEventListener("pointercancel", end);
  pad.addEventListener("lostpointercapture", end);
  pad.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.repeat) return;
    event.preventDefault();
    press(effectId);
  });
  pad.addEventListener("keyup", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    release(effectId);
  });
  pad.addEventListener("click", (event) => event.preventDefault());
  pad.addEventListener("contextmenu", (event) => event.preventDefault());
}

function renderPads(active) {
  const byId = new Map(active.map((hold) => [hold.effectId, hold]));
  for (const [id, { pad, state }] of ui.pads) {
    const hold = byId.get(id);
    pad.dataset.active = hold ? "true" : "false";
    pad.dataset.latched = hold && hold.latched ? "true" : "false";
    pad.setAttribute("aria-pressed", hold ? "true" : "false");
    state.textContent = hold ? `${hold.latched ? "Latched" : "Held"}${hold.scope === "track" ? " · Track" : ""}` : "";
  }
  ui.dirty = true;
}

// Transport.

async function togglePlay() {
  if (!engine.session || ui.starting) return;
  if (engine.playing) {
    engine.stop();
    return;
  }
  if (!engine.ctx) {
    ui.starting = true;
    setStatus("Starting audio");
    try {
      await engine.startAudio();
      showBanner();
    } finally {
      ui.starting = false;
    }
    if (!engine.ctx) return;
    setStatus(engine.worklet ? "Audio on: synth and stems." : "Audio on: synth only.");
  }
  engine.play();
}

function renderState(state) {
  $("play").setAttribute("aria-pressed", state.playing ? "true" : "false");
  $("play-label").textContent = state.playing ? "Stop" : "Play";
  $("record").setAttribute("aria-pressed", state.recordArmed ? "true" : "false");
  $("record-label").textContent = state.recordArmed ? "Record armed" : "Record off";
  $("latch").setAttribute("aria-pressed", state.latchMode ? "true" : "false");
  $("latch-label").textContent = state.latchMode ? "Latch on" : "Latch off";
  const transport = $("transport-state");
  const label = state.playing ? (state.recordArmed ? "Recording" : "Playing") : "Stopped";
  transport.textContent = label;
  transport.dataset.state = state.playing ? "playing" : "stopped";
  $("synth-switch").setAttribute("aria-checked", state.internalAudio ? "true" : "false");
  $("midi-out-switch").setAttribute("aria-checked", state.midiOut ? "true" : "false");
}

// Meters.

const meters = [...document.querySelectorAll("[data-meter]")].map((node) => ({
  node,
  bus: node.dataset.meter,
  fill: node.querySelector("[data-meter-fill]"),
  text: node.querySelector("[data-meter-text]"),
}));

function renderMeters(now) {
  // Fill, role colour and text change together, about 15 times a second,
  // so the colour cue never disagrees with its label.
  if (now - ui.meterTextAt < 66) return;
  ui.meterTextAt = now;
  const snapshot = engine.synth?.meters?.() ?? null;
  for (const m of meters) {
    const reading = meterReadout(snapshot?.[m.bus] ?? null);
    m.fill.style.width = `${reading.percent.toFixed(1)}%`;
    m.fill.classList.toggle("cse-meter-hot", reading.state === "hot");
    m.fill.classList.toggle("cse-meter-clip", reading.state === "clip");
    m.node.dataset.state = reading.state;
    m.node.setAttribute("aria-valuenow", reading.percent.toFixed(0));
    m.text.textContent = `${reading.text} · ${reading.label}`;
  }
}

// Frame loop: playhead, live holds and meters.

function liveHolds() {
  if (!engine.playing || !engine.clock) return [];
  // Clamped to the start tick, so a press during the start delay never draws a sliver at the loop end.
  const now = engine.currentTick();
  const live = [];
  for (const hold of engine.holds.values()) {
    if (hold.pressTick === null) continue;
    for (const [startTick, endTick] of holdPieces(hold.pressTick, now, engine.loop.start, engine.loop.end)) {
      live.push({ group: hold.group, effect: hold.effectId, startTick, endTick, recording: engine.recordArmed });
    }
  }
  return live;
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!engine.session) return;
  if (engine.playing || ui.dirty) {
    timeline.setLive(liveHolds());
    timeline.setPlayhead(ui.playhead);
    timeline.draw();
    ui.dirty = false;
  }
  if (engine.ctx) renderMeters(now);
}

function renderPlayhead(tick) {
  ui.playhead = tick;
  $("position").textContent = formatPosition(tick, ui.session.ppq, ui.session.time_signature);
  $("tick").textContent = String(Math.floor(tick));
  ui.dirty = true;
}

// Edits.

async function submitOps(ops, message) {
  engine.pending = engine.pending.then(() => engine.persistOps(ops));
  const state = await engine.pending;
  if (state) setStatus(message);
  return state;
}

async function editSelected(edit, sixteenths) {
  const span = spans().find((s) => s.fx_id === ui.selected);
  if (!span) return;
  const m = meter(ui.session.ppq, ui.session.time_signature);
  const op = spanEditOp(span, edit, sixteenths * m.sixteenth, engine.loop.end);
  if (!op) return;
  await submitOps([op], "Span moved.");
}

async function deleteSelected() {
  const fxId = ui.selected;
  if (!fxId) return;
  ui.selected = null;
  await submitOps([{ op: "delete_fx_span", fx_id: fxId }], "Span deleted.");
}

async function undoLastSpan() {
  const present = new Set(spans().map((span) => span.fx_id));
  while (ui.recorded.length) {
    const ids = ui.recorded.pop().filter((id) => present.has(id));
    if (!ids.length) continue;
    await submitOps(
      ids.map((fx_id) => ({ op: "delete_fx_span", fx_id })),
      "Last span removed.",
    );
    return;
  }
}

// Exports.

async function bake(kind) {
  const button = $(kind === "midi" ? "bake-midi" : "bake-wav");
  button.disabled = true;
  try {
    // Bake only what the server has: wait for queued saves, and stop if the last one failed.
    setStatus("Saving edits before the bake");
    const saved = await engine.settle();
    if (!saved.ok) {
      setStatus(`Bake stopped: the last edit was not saved (${saved.error?.message ?? saved.error}). Check the spans, then bake again.`, "error");
      return;
    }
    setStatus(kind === "midi" ? "Baking MIDI" : "Rendering WAV");
    const result = await engine.getJson(`/api/bake/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const session = await engine.getJson("/api/session");
    renderRenders(session.renders ?? []);
    setStatus(`Baked ${result.filename}.`);
  } catch (error) {
    setStatus(`Bake failed: ${error.message ?? error}`, "error");
  } finally {
    button.disabled = false;
  }
}

// MIDI I/O.

function setMidiPill(state, text) {
  const pill = $("midi-pill");
  pill.dataset.state = state;
  pill.textContent = text;
}

function renderPorts({ inputs = [], outputs = [], outputId = null } = {}) {
  $("midi-inputs").textContent = inputs.length
    ? `Inputs: ${inputs.map((port) => port.name).join(", ")}. Pads listen on channel 10, notes 53 to 76.`
    : "Inputs: none. Pads listen on channel 10, notes 53 to 76.";
  const select = $("midi-output");
  select.replaceChildren(
    el("option", { value: "", text: "No output" }),
    ...outputs.map((port) => el("option", { value: port.id, text: port.name })),
  );
  select.value = outputId ?? "";
  select.disabled = !engine.midi || !outputs.length;
  $("midi-out-switch").disabled = !outputId;
}

async function connectMidi() {
  if (!engine.session) return;
  $("midi-connect").disabled = true;
  const result = await engine.connectMidi({ onPortsChange: renderPorts });
  if (result.ok) {
    setMidiPill("on", "On");
    $("midi-status").textContent = "Web MIDI is connected.";
    renderPorts({ inputs: engine.midi.inputs(), outputs: engine.midi.outputs(), outputId: engine.midi.outputId });
  } else {
    setMidiPill("blocked", "Blocked");
    $("midi-status").textContent = result.reason ?? "Web MIDI is not available.";
    $("midi-connect").disabled = false;
  }
}

function toggleMidiPanel(open) {
  const panel = $("midi-panel");
  const next = open ?? panel.hidden;
  panel.hidden = !next;
  $("midi-toggle").setAttribute("aria-expanded", next ? "true" : "false");
}

// Keyboard.

function releaseKeyboard() {
  for (const effectId of ui.keysDown.values()) release(effectId);
  ui.keysDown.clear();
  if (ui.shiftHeld) {
    ui.shiftHeld = false;
    applyScope();
  }
}

function onKeyDown(event) {
  if (event.key === "Shift") {
    if (!ui.shiftHeld && !isTypingTarget(event.target)) {
      ui.shiftHeld = true;
      applyScope();
    }
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
  if (event.code === "Escape") {
    toggleMidiPanel(false);
    return;
  }
  if (event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) togglePlay();
    return;
  }
  if (event.code === "KeyR") {
    event.preventDefault();
    if (!event.repeat && engine.session) engine.setRecordArmed(!engine.recordArmed);
    return;
  }
  const effectId = ui.keys.get(event.code);
  if (effectId) {
    event.preventDefault();
    if (event.repeat || ui.keysDown.has(event.code)) return;
    ui.keysDown.set(event.code, effectId);
    press(effectId);
    return;
  }
  if ((event.code === "Delete" || event.code === "Backspace") && ui.selected) {
    event.preventDefault();
    deleteSelected();
  }
}

function onKeyUp(event) {
  if (event.key === "Shift") {
    if (ui.shiftHeld) {
      ui.shiftHeld = false;
      applyScope();
    }
    return;
  }
  if (event.code === "Space" && !isTypingTarget(event.target)) {
    event.preventDefault();
    return;
  }
  const effectId = ui.keysDown.get(event.code);
  if (effectId) {
    event.preventDefault();
    ui.keysDown.delete(event.code);
    release(effectId);
  }
}

// Wiring.

function wire() {
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", releaseKeyboard);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseKeyboard();
  });
  $("play").addEventListener("click", () => togglePlay());
  $("record").addEventListener("click", () => engine.session && engine.setRecordArmed(!engine.recordArmed));
  $("latch").addEventListener("click", () => engine.session && engine.setLatchMode(!engine.latchMode));
  $("scope-group").addEventListener("click", () => {
    ui.scope = "group";
    applyScope();
  });
  $("scope-track").addEventListener("click", () => {
    ui.scope = "track";
    applyScope();
  });
  $("target").addEventListener("change", (event) => setTarget(event.target.value || null));
  $("undo-span").addEventListener("click", () => undoLastSpan());
  $("delete-span").addEventListener("click", () => deleteSelected());
  for (const button of document.querySelectorAll("#span-edit [data-edit]")) {
    button.addEventListener("click", () => editSelected(button.dataset.edit, Number(button.dataset.delta)));
  }
  $("bake-midi").addEventListener("click", () => bake("midi"));
  $("bake-wav").addEventListener("click", () => bake("wav"));
  $("midi-toggle").addEventListener("click", () => toggleMidiPanel());
  $("midi-close").addEventListener("click", () => toggleMidiPanel(false));
  $("midi-connect").addEventListener("click", () => connectMidi());
  $("midi-output").addEventListener("change", (event) => {
    engine.midi?.selectOutput(event.target.value || null);
    $("midi-out-switch").disabled = !event.target.value;
    if (!event.target.value) engine.setMidiOut(false);
  });
  $("midi-out-switch").addEventListener("click", () => engine.setMidiOut(!engine.midiOut));
  $("synth-switch").addEventListener("click", () => engine.setInternalAudio(!engine.internalAudio));
  $("panic").addEventListener("click", () => engine.panic());

  document.addEventListener("cse:theme-change", () => requestAnimationFrame(() => timeline.refreshPalette()));
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => timeline.refreshPalette());

  engine.on("state", renderState);
  engine.on("pads", ({ active }) => renderPads(active));
  engine.on("playhead", ({ tick }) => renderPlayhead(tick));
  engine.on("span-recorded", ({ spans: recorded }) => {
    ui.recorded.push(recorded.map((span) => span.fx_id));
    renderSpans();
  });
  engine.on("persisted", () => renderSpans());
  engine.on("persist-failed", () => renderSpans());
  engine.on("reloaded", ({ session }) => {
    ui.session = session;
    timeline.stems = session.stems ?? [];
    ui.stripList = strips(session);
    renderStrips();
    renderRenders(session.renders ?? []);
    renderSpans();
    applyScope();
  });
  engine.on("error", ({ message }) => setStatus(message, "error"));
}

async function main() {
  wire();
  showBanner();
  if (!capabilities.webMidi) {
    setMidiPill("blocked", "Blocked");
    $("midi-status").textContent = capabilities.secureContext
      ? "This browser has no Web MIDI."
      : "Web MIDI needs a secure context: open Music Lab on localhost or HTTPS.";
    $("midi-connect").disabled = true;
  }
  try {
    const session = await engine.load();
    ui.spec = engine.spec;
    ui.session = session;
    ui.effects = engine.effects;
    ui.keys = keyMap(ui.spec);
    ui.stripList = strips(session);
    ui.targetKey = ui.stripList[0]?.key ?? null;
    renderSessionMeta();
    buildPads();
    renderStrips();
    renderRenders(session.renders ?? []);
    timeline.setSession({
      ppq: session.ppq,
      timeSignature: session.time_signature,
      loop: engine.loop,
      effects: engine.effects,
      stems: session.stems ?? [],
    });
    renderSpans();
    applyScope();
    renderPlayhead(engine.loop.start);
    renderState(engine.state());
    setStatus("Ready. Press Space to play.");
    // A debugging handle for the browser console and the E2E test.
    window.musicLab = { engine, timeline, ui };
    root.dataset.wbReady = "true";
    requestAnimationFrame(frame);
  } catch (error) {
    setStatus(`The session did not load: ${error.message ?? error}`, "error");
  }
}

main();
