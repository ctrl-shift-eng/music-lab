#!/usr/bin/env node
// End-to-end check of the Punch-in FX workbench in headless Chromium.
//
// Zero npm dependencies: it starts Playwright's cached headless Chromium with
// --remote-debugging-port=0 and drives it over the DevTools protocol with
// Node's built-in WebSocket. It serves a temporary session (the synthetic
// demo MIDI plus two synthetic WAV stems) with `music-lab serve`.
//
// Usage: node tests/e2e/test_workbench.mjs [--screenshots <dir>] [--chromium <path>]
// Exit codes: 0 pass, 1 fail, 77 skipped (no headless Chromium found).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKIP = 77;
const WIDE = { width: 1440, height: 900, mobile: false };
const NARROW = { width: 430, height: 932, mobile: true };
const KEYS = {
  Space: { key: " ", vk: 32 },
  KeyR: { key: "r", vk: 82 },
  KeyA: { key: "a", vk: 65 },
  KeyD: { key: "d", vk: 68 },
  Digit2: { key: "2", vk: 50 },
  Digit6: { key: "6", vk: 54 },
  ShiftLeft: { key: "Shift", vk: 16 },
};

// Arguments and discovery.

function parseArgs(argv) {
  const args = { screenshots: null, chromium: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--screenshots") args.screenshots = path.resolve(argv[++i]);
    else if (argv[i] === "--chromium") args.chromium = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return args;
}

/** The newest Playwright headless shell, then the newest full Chromium. */
export function findChromium(explicit = null) {
  const direct = explicit ?? process.env.MUSIC_LAB_CHROMIUM ?? null;
  if (direct) return fs.existsSync(direct) ? { path: direct, headlessShell: /headless/.test(direct) } : null;
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), ".cache", "ms-playwright"),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : null,
  ].filter(Boolean);
  const shells = [
    ["chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
    ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
    ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
    ["chrome-linux", "headless_shell"],
    ["chrome-mac", "headless_shell"],
  ];
  const fulls = [
    ["chrome-linux64", "chrome"],
    ["chrome-linux", "chrome"],
    ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-win64", "chrome.exe"],
    ["chrome-win", "chrome.exe"],
  ];
  const version = (name) => Number(name.split("-").pop()) || 0;
  for (const [prefix, layouts, headlessShell] of [
    ["chromium_headless_shell-", shells, true],
    ["chromium-", fulls, false],
  ]) {
    for (const base of roots) {
      if (!fs.existsSync(base)) continue;
      const dirs = fs
        .readdirSync(base)
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => version(b) - version(a));
      for (const dir of dirs) {
        for (const layout of layouts) {
          const candidate = path.join(base, dir, ...layout);
          if (fs.existsSync(candidate)) return { path: candidate, headlessShell };
        }
      }
    }
  }
  return null;
}

// Processes.

function readLine(stream, pattern, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      stream.off("data", onData);
      reject(new Error(`${label} did not start: ${buffer.slice(-400)}`));
    }, timeoutMs);
    function onData(chunk) {
      buffer += chunk.toString("utf8");
      const match = pattern.exec(buffer);
      if (match) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolve(match[1]);
      }
    }
    stream.on("data", onData);
  });
}

async function startServer(args, label) {
  const python = process.env.PYTHON ?? "python3";
  const proc = spawn(python, ["-m", "music_lab", "serve", ...args, "--port", "0", "--quiet"], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: path.join(REPO, "src") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (chunk) => process.stderr.write(`[${label}] ${chunk}`));
  const url = await readLine(proc.stdout, /serving (http:\/\/\S+)/, 20000, label);
  return { proc, url: url.replace(/\/$/, "") };
}

function stop(proc, signal = "SIGTERM") {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill(signal);
  });
}

// Synthetic session.

function wavBytes(seconds, frequency, rate = 22050, amplitude = 0.25) {
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * i) / rate) * amplitude * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function createSession(dir) {
  const python = process.env.PYTHON ?? "python3";
  const result = spawnSync(
    python,
    ["-c", "import sys; from music_lab.session import create_demo_session; create_demo_session(sys.argv[1])", dir],
    { cwd: REPO, env: { ...process.env, PYTHONPATH: path.join(REPO, "src") }, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`could not create the demo session: ${result.stderr}`);
  // "Bass" links to the Bass MIDI track; "Pad Strings" is a melodic stem with no MIDI.
  fs.writeFileSync(path.join(dir, "Bass.wav"), wavBytes(2, 55));
  fs.writeFileSync(path.join(dir, "Pad Strings.wav"), wavBytes(2, 220));
}

function readEdits(dir) {
  const file = path.join(dir, "edits.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

// DevTools protocol.

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
  }

  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("DevTools socket failed")), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
        else entry.resolve(message.result);
      } else {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 60000) {
    const id = (this.nextId += 1);
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
    });
  }

  on(listener) {
    this.listeners.add(listener);
  }

  close() {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    try {
      this.ws?.close();
    } catch {
      // Already closed.
    }
  }
}

async function launchBrowser(chromium) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "music-lab-e2e-profile-"));
  const flags = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--force-color-profile=srgb",
    "--mute-audio",
    "--hide-scrollbars",
  ];
  if (!chromium.headlessShell) flags.push("--headless=new");
  // Like Playwright's default on Linux: user-namespace sandboxes are often
  // blocked (AppArmor, containers), and this harness only loads local pages.
  if (process.platform === "linux") flags.push("--no-sandbox");
  const proc = spawn(chromium.path, [...flags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const ws = await readLine(proc.stderr, /DevTools listening on (ws:\/\/\S+)/, 20000, "Chromium");
  return { proc, ws, profile };
}

class Page {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }

  send(method, params = {}, timeoutMs) {
    return this.cdp.send(method, params, this.sessionId, timeoutMs);
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`evaluate failed: ${detail.split("\n")[0]} in ${expression.trim().slice(0, 120)}`);
    }
    return result.result.value;
  }

  async waitFor(expression, label, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
      last = await this.evaluate(expression);
      if (last) return last;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${label} (last value ${JSON.stringify(last)})`);
  }

  async goto(url) {
    // Mark the old document so a reload of the same URL cannot pass early.
    await this.evaluate("window.__e2eStale = true").catch(() => {});
    await this.send("Page.navigate", { url });
    const ready = `!window.__e2eStale && document.documentElement !== null &&
      (document.documentElement.dataset.wbReady === "true" || Number(document.documentElement.dataset.wbErrors || 0) > 0)`;
    await this.waitFor(ready, "workbench ready", 20000);
    const errors = await this.evaluate(`document.documentElement.dataset.wbErrors || "0"`);
    if (errors !== "0") throw new Error(`workbench reported errors: ${await this.evaluate(`document.getElementById("status").textContent`)}`);
  }

  async viewport({ width, height, mobile }) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await sleep(150);
  }

  async colorScheme(value) {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    await sleep(100);
  }

  async center(selector) {
    const box = await this.evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return null;
      node.scrollIntoView({ block: "center", inline: "center" });
      const r = node.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (!box || !box.w || !box.h) throw new Error(`no visible element for ${selector}`);
    return box;
  }

  async mouse(type, x, y) {
    await this.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: type === "mouseMoved" ? "none" : "left",
      buttons: type === "mousePressed" ? 1 : 0,
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  }

  async pointerDown(selector) {
    const { x, y } = await this.center(selector);
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y);
    return { x, y };
  }

  async pointerUp({ x, y }) {
    await this.mouse("mouseReleased", x, y);
  }

  async click(selector) {
    const at = await this.pointerDown(selector);
    await this.pointerUp(at);
  }

  async clickAt(x, y) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y);
    await this.mouse("mouseReleased", x, y);
  }

  async key(type, code, modifiers = 0) {
    const { key, vk } = KEYS[code];
    await this.send("Input.dispatchKeyEvent", {
      type,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
    });
  }

  async tap(code) {
    await this.key("keyDown", code);
    await this.key("keyUp", code);
  }

  async screenshot(file) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

// Checks.

const results = [];

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
  } catch (error) {
    throw new Error(`${name}: ${error.message}`);
  }
  results.push(`ok   ${name} (${Date.now() - started} ms)`);
  console.log(`ok   ${name}`);
}

/** Collect console errors, page errors and bad requests. net.origin may change. */
function monitor(cdp, sessionId, net) {
  const problems = [];
  const requests = new Map();
  cdp.on((message) => {
    if (message.sessionId !== sessionId) return;
    const { method, params } = message;
    if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "assert")) {
      problems.push(`console ${params.type}: ${params.args.map((a) => a.value ?? a.description).join(" ")}`);
    } else if (method === "Runtime.exceptionThrown") {
      problems.push(`page error: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    } else if (method === "Log.entryAdded" && params.entry.level === "error") {
      problems.push(`log error: ${params.entry.text} ${params.entry.url ?? ""}`);
    } else if (method === "Network.requestWillBeSent") {
      const url = params.request.url;
      requests.set(params.requestId, url);
      if (!url.startsWith(net.origin) && !/^(data|blob|about):/.test(url)) problems.push(`external request: ${url}`);
    } else if (method === "Network.responseReceived" && params.response.status >= 400) {
      problems.push(`HTTP ${params.response.status}: ${params.response.url}`);
    } else if (method === "Network.loadingFailed") {
      problems.push(`failed request: ${requests.get(params.requestId) ?? params.requestId} ${params.errorText}`);
    }
  });
  return problems;
}

async function sampleTheme(page) {
  return page.evaluate(`(() => {
    const canvas = document.getElementById("timeline");
    const gutter = window.musicLab.timeline.gutter;
    const ctx = canvas.getContext("2d");
    const dpr = canvas.width / canvas.clientWidth;
    const px = ctx.getImageData(Math.round((gutter + 6) * dpr), Math.round(25 * dpr), 1, 1).data;
    const probe = document.createElement("div");
    probe.style.color = "var(--cse-surface-2)";
    document.body.append(probe);
    const surface2 = getComputedStyle(probe).color;
    probe.remove();
    return {
      attr: document.documentElement.getAttribute("data-theme"),
      body: getComputedStyle(document.body).backgroundColor,
      canvas: "rgb(" + px[0] + ", " + px[1] + ", " + px[2] + ")",
      surface2,
    };
  })()`);
}

async function layoutCheck(page, label) {
  const report = await page.evaluate(`(() => {
    const doc = document.documentElement;
    const width = window.innerWidth;
    const bad = [];
    const controls = [...document.querySelectorAll("button, select, a[href], summary, canvas")];
    for (const node of controls) {
      if (node.closest("[hidden]") || node.classList.contains("cse-skip-link")) continue;
      if (node.closest("details:not([open])") && node.tagName !== "SUMMARY") continue;
      const r = node.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0) || r.left < -1 || r.right > width + 1) {
        bad.push((node.id || node.dataset.effect || node.textContent.trim().slice(0, 24)) + " " + Math.round(r.left) + ".." + Math.round(r.right));
      }
    }
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, bad, pads: document.querySelectorAll(".wb-pad").length };
  })()`);
  assert(report.scrollWidth <= report.clientWidth, `${label}: horizontal overflow ${report.scrollWidth} > ${report.clientWidth}`);
  assert(report.bad.length === 0, `${label}: controls outside the viewport: ${report.bad.join(", ")}`);
  assert(report.pads === 24, `${label}: ${report.pads} pads`);
}

async function padState(page, effect) {
  return page.evaluate(`(() => {
    const pad = document.querySelector('.wb-pad[data-effect="${effect}"]');
    return { pressed: pad.getAttribute("aria-pressed"), latched: pad.dataset.latched, state: pad.querySelector(".wb-pad-state").textContent };
  })()`);
}

async function badges(page) {
  return page.evaluate(
    `[...document.querySelectorAll(".wb-pad")].filter((p) => !p.querySelector("[data-midi-only]").hidden).map((p) => p.dataset.effect).sort()`,
  );
}

async function waitForEdit(sessionDir, predicate, label) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const found = readEdits(sessionDir).find(predicate);
    if (found) return found;
    await sleep(50);
  }
  throw new Error(`edits.jsonl never got ${label}`);
}

async function holdKey(page, code, ms, modifiers = 0) {
  await page.key("keyDown", code, modifiers);
  await sleep(ms);
  await page.key("keyUp", code, modifiers);
}

async function setTheme(page, value) {
  await page.click(`[data-cse-theme-value="${value}"]`);
  await sleep(120);
}

async function fetchHead(url) {
  const response = await fetch(url);
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: response.status, magic: bytes.subarray(0, 4).toString("latin1"), size: bytes.length };
}

// The run.

async function run(args) {
  const chromium = findChromium(args.chromium);
  if (!chromium) {
    console.log("SKIP: no headless Chromium found. Install one with Playwright or pass --chromium <path>.");
    return SKIP;
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "music-lab-e2e-"));
  const sessionDir = path.join(temp, "session");
  fs.mkdirSync(sessionDir);
  createSession(sessionDir);
  const spec = JSON.parse(fs.readFileSync(path.join(REPO, "src", "music_lab", "data", "punch_fx_spec.json"), "utf8"));

  let browser = null;
  let cdp = null;
  const servers = [];
  try {
    browser = await launchBrowser(chromium);
    cdp = new Cdp(browser.ws);
    await cdp.open();

    const demo = await startServer(["--demo"], "demo server");
    servers.push(demo.proc);
    const main = await startServer(["--session", sessionDir], "session server");
    servers.push(main.proc);

    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(cdp, sessionId);
    const net = { origin: new URL(demo.url).origin };
    const problems = monitor(cdp, sessionId, net);
    await Promise.all(["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"].map((m) => page.send(m)));
    await page.viewport(WIDE);
    await page.colorScheme("light");

    await check("demo server loads offline with zero errors", async () => {
      await page.goto(`${demo.url}/`);
      assert((await page.evaluate(`document.querySelectorAll(".wb-pad").length`)) === 24, "24 pads on the demo");
      assert(await page.evaluate(`document.getElementById("capability-banner").hidden`), "banner hidden on localhost");
      assert(problems.length === 0, `demo problems: ${problems.join("; ")}`);
    });

    // From here on, only the session server's origin is local.
    net.origin = new URL(main.url).origin;

    await check("session loads with strips for MIDI tracks and WAV stems", async () => {
      await page.goto(`${main.url}/`);
      const strips = await page.evaluate(`[...document.querySelectorAll(".wb-strip")].map((s) => s.dataset.strip)`);
      for (const key of ["midi:Drums", "midi:Bass", "midi:Keys"]) assert(strips.includes(key), `strip ${key}`);
      assert(strips.filter((k) => k.startsWith("wav:")).length === 2, "two WAV strips");
      const text = await page.evaluate(`document.getElementById("strip-list").textContent`);
      assert(text.includes("MIDI link: Bass") && text.includes("No MIDI"), "stem link badges");
    });

    await check("24 pads match the spec labels, keys and notes", async () => {
      const pads = await page.evaluate(`[...document.querySelectorAll(".wb-pad")].map((p) => ({
        id: p.dataset.effect,
        group: p.closest(".wb-pad-row").dataset.group,
        name: p.querySelector(".wb-pad-name").textContent,
        key: p.querySelector("kbd").textContent,
        note: p.querySelector(".wb-pad-note").textContent,
      }))`);
      assert(pads.length === 24, "24 pads");
      assert(pads.slice(0, 12).every((p) => p.group === "melodic"), "melodic row on top");
      assert(pads.slice(12).every((p) => p.group === "percussion"), "percussion row below");
      for (const effect of spec.effects) {
        const pad = pads.find((p) => p.id === effect.id);
        assert(pad, `pad ${effect.id}`);
        assert(pad.name === effect.label, `${effect.id} label ${pad.name}`);
        assert(pad.key === effect.keyboard_key, `${effect.id} key ${pad.key}`);
        assert(pad.note === `N${effect.midi_note}`, `${effect.id} note ${pad.note}`);
      }
    });

    await check("MIDI only badges follow the targeted bus and track", async () => {
      assert(JSON.stringify(await badges(page)) === JSON.stringify(["mel_follow", "mel_random_leap"]), "group scope badges");
      await page.click("#scope-track");
      await page.click('.wb-strip-select[data-strip="midi:Drums"]');
      assert((await badges(page)).length === 0, "no badges on a MIDI track");
      const stem = await page.evaluate(`document.querySelector('.wb-strip-select[data-strip^="wav:"][data-strip*="pad"]').dataset.strip`);
      await page.click(`.wb-strip-select[data-strip="${stem}"]`);
      assert(JSON.stringify(await badges(page)) === JSON.stringify(["mel_follow", "mel_random_leap"]), "stem-only target badges");
      assert((await page.evaluate(`document.getElementById("target").value`)) === stem, "target select follows the strip");
      await page.click("#scope-group");
    });

    await check("theme switcher: Light, Dark, System", async () => {
      await setTheme(page, "light");
      let t = await sampleTheme(page);
      assert(t.attr === "light" && t.body === "rgb(250, 249, 246)", `light ${JSON.stringify(t)}`);
      assert(t.canvas === t.surface2 && t.canvas === "rgb(239, 236, 228)", `light canvas ${JSON.stringify(t)}`);
      await setTheme(page, "dark");
      t = await sampleTheme(page);
      assert(t.attr === "dark" && t.body === "rgb(31, 31, 31)", `dark ${JSON.stringify(t)}`);
      assert(t.canvas === t.surface2 && t.canvas === "rgb(42, 42, 40)", `dark canvas ${JSON.stringify(t)}`);
      assert((await page.evaluate(`localStorage.getItem("cse-theme")`)) === "dark", "explicit choice remembered");
      await setTheme(page, "system");
      t = await sampleTheme(page);
      assert(t.attr === null && t.body === "rgb(250, 249, 246)", `system follows light ${JSON.stringify(t)}`);
      await page.colorScheme("dark");
      await sleep(150);
      t = await sampleTheme(page);
      assert(t.body === "rgb(31, 31, 31)" && t.canvas === "rgb(42, 42, 40)", `system follows dark ${JSON.stringify(t)}`);
      await page.colorScheme("light");
      await sleep(150);
      assert((await page.evaluate(`localStorage.getItem("cse-theme")`)) === null, "system clears the stored choice");
    });

    let recorded = {};
    await check("keyboard: R arms, Space plays, held keys record spans", async () => {
      await page.tap("KeyR");
      await page.waitFor(`document.getElementById("record").getAttribute("aria-pressed") === "true"`, "record armed");
      await page.tap("Space");
      await page.waitFor(`document.getElementById("transport-state").dataset.state === "playing"`, "playing", 15000);
      await sleep(300);
      await page.key("keyDown", "KeyA");
      await page.waitFor(`document.querySelector('.wb-pad[data-effect="perc_mute"]').getAttribute("aria-pressed") === "true"`, "KeyA held");
      assert((await padState(page, "perc_mute")).state.startsWith("Held"), "held text cue");
      await sleep(600);
      await page.key("keyUp", "KeyA");
      await page.waitFor(`document.querySelector('.wb-pad[data-effect="perc_mute"]').getAttribute("aria-pressed") === "false"`, "KeyA released");
      recorded.mute = await waitForEdit(sessionDir, (op) => op.op === "add_fx_span" && op.fx_span.effect === "perc_mute", "perc_mute span");
      assert(recorded.mute.fx_span.scope === "group", "group scope span");
      await page.waitFor(`!!document.querySelector('.wb-span-item[data-effect="perc_mute"]')`, "perc_mute in the span list");
    });

    await check("keyboard: Shift holds single-track scope", async () => {
      await page.key("keyDown", "ShiftLeft", 8);
      await page.waitFor(`document.getElementById("scope-track").getAttribute("aria-pressed") === "true"`, "Shift scope");
      await holdKey(page, "Digit2", 500, 8);
      await page.key("keyUp", "ShiftLeft", 0);
      await page.waitFor(`document.getElementById("scope-group").getAttribute("aria-pressed") === "true"`, "group scope back");
      const op = await waitForEdit(sessionDir, (o) => o.op === "add_fx_span" && o.fx_span.effect === "mel_stutter", "mel_stutter span");
      assert(op.fx_span.scope === "track" && op.fx_span.track === "stem:pad-strings", `track span ${JSON.stringify(op.fx_span)}`);
    });

    await check("single-track scope keeps MIDI Bass and WAV Bass apart", async () => {
      // The WAV stem "Bass" records as stem:bass, the MIDI track "Bass" as Bass.
      const shiftHold = async () => {
        await page.key("keyDown", "ShiftLeft", 8);
        await page.waitFor(`document.getElementById("scope-track").getAttribute("aria-pressed") === "true"`, "Shift scope");
        await holdKey(page, "Digit2", 400, 8);
        await page.key("keyUp", "ShiftLeft", 0);
        await page.waitFor(`document.getElementById("scope-group").getAttribute("aria-pressed") === "true"`, "group scope back");
      };
      await page.click('.wb-strip-select[data-strip="wav:bass"]');
      await shiftHold();
      const onStem = await waitForEdit(
        sessionDir, (o) => o.op === "add_fx_span" && o.fx_span.effect === "mel_stutter" && o.fx_span.track === "stem:bass", "stem:bass span",
      );
      await page.click('.wb-strip-select[data-strip="midi:Bass"]');
      await shiftHold();
      const onMidi = await waitForEdit(
        sessionDir, (o) => o.op === "add_fx_span" && o.fx_span.effect === "mel_stutter" && o.fx_span.track === "Bass", "MIDI Bass span",
      );
      assert(onStem.fx_span.scope === "track" && onMidi.fx_span.scope === "track", "both spans are single-track");
      await page.waitFor(`document.getElementById("span-list").textContent.includes("Track: Bass (WAV)")`, "stem span label");
      const probe = await page.evaluate(`(async () => {
        const { engine } = window.musicLab;
        const kernel = await import("/js/stem_dsp_kernel.mjs");
        const mute = (track) => ({ fx_id: "probe", effect: "mel_mute", group: "melodic", scope: "track", track, start_tick: 0, end_tick: engine.loop.end, seed: 1 });
        const bassNotes = (spans) => engine.fx.evaluate(engine.notes, spans, engine.trackGroups, engine.ppq, { digest: false }).notes.filter((n) => n.track === "Bass").length;
        const stem = engine.session.stems.find((s) => s.stem_id === "bass");
        const midi = new Set(engine.midiTrackNames());
        return {
          base: bassNotes([]),
          onStem: bassNotes([mute("stem:bass")]),
          onMidi: bassNotes([mute("Bass")]),
          stemHitByStem: kernel.stemTargetedBy(stem, mute("stem:bass"), midi),
          stemHitByMidi: kernel.stemTargetedBy(stem, mute("Bass"), midi),
        };
      })()`);
      assert(probe.base > 0 && probe.onStem === probe.base, `a stem Mute leaves MIDI Bass alone ${JSON.stringify(probe)}`);
      assert(probe.onMidi === 0, `a MIDI Bass Mute silences MIDI Bass ${JSON.stringify(probe)}`);
      assert(probe.stemHitByStem && !probe.stemHitByMidi, `a MIDI Bass span never reaches the WAV stem ${JSON.stringify(probe)}`);
      const pad = await page.evaluate(`document.querySelector('.wb-strip-select[data-strip^="wav:"][data-strip*="pad"]').dataset.strip`);
      await page.click(`.wb-strip-select[data-strip="${pad}"]`);
    });

    await check("pointer press-and-hold and latch", async () => {
      const at = await page.pointerDown('.wb-pad[data-effect="perc_chop"]');
      await page.waitFor(`document.querySelector('.wb-pad[data-effect="perc_chop"]').getAttribute("aria-pressed") === "true"`, "pointer held");
      await sleep(500);
      await page.pointerUp(at);
      await page.waitFor(`document.querySelector('.wb-pad[data-effect="perc_chop"]').getAttribute("aria-pressed") === "false"`, "pointer released");
      recorded.chop = await waitForEdit(sessionDir, (o) => o.op === "add_fx_span" && o.fx_span.effect === "perc_chop", "perc_chop span");

      await page.click("#latch");
      await page.waitFor(`document.getElementById("latch").getAttribute("aria-pressed") === "true"`, "latch on");
      await page.click('.wb-pad[data-effect="mel_octave_down"]');
      await sleep(250);
      let state = await padState(page, "mel_octave_down");
      assert(state.pressed === "true" && state.latched === "true" && state.state.startsWith("Latched"), `latched ${JSON.stringify(state)}`);
      await page.click('.wb-pad[data-effect="mel_octave_down"]');
      await sleep(150);
      state = await padState(page, "mel_octave_down");
      assert(state.pressed === "false", "second click unlatches");
      await page.click("#latch");
      await page.tap("KeyR");
      await page.waitFor(`document.getElementById("record").getAttribute("aria-pressed") === "false"`, "record off");
      await page.tap("Space");
      await page.waitFor(`document.getElementById("transport-state").dataset.state === "stopped"`, "stopped");
    });

    await check("timeline: click selects, move and delete persist", async () => {
      await page.click(".wb-span-details summary");
      // Click the perc_chop block on the canvas itself.
      const hit = await page.evaluate(`(() => {
        const hit = window.musicLab.timeline.hits.find((h) => h.fxId === ${JSON.stringify(recorded.chop.fx_span.fx_id)});
        const canvas = document.getElementById("timeline");
        canvas.scrollIntoView({ block: "center" });
        const r = canvas.getBoundingClientRect();
        return hit ? { x: r.left + hit.x + Math.min(6, hit.w / 2), y: r.top + hit.y + hit.h / 2 } : null;
      })()`);
      assert(hit, "perc_chop block drawn on the canvas");
      await page.clickAt(hit.x, hit.y);
      await page.waitFor(`document.querySelector('.wb-span-item[data-fx-id=${JSON.stringify(recorded.chop.fx_span.fx_id)}]').getAttribute("aria-pressed") === "true"`, "canvas selection");
      await page.click('#span-edit [data-edit="move"][data-delta="1"]');
      const moved = await waitForEdit(sessionDir, (o) => o.op === "move_fx_span" && o.fx_id === recorded.chop.fx_span.fx_id, "move_fx_span");
      assert(moved.start_tick === recorded.chop.fx_span.start_tick + 120, `moved one sixteenth ${JSON.stringify(moved)}`);

      const muteId = recorded.mute.fx_span.fx_id;
      await page.click(`.wb-span-item[data-fx-id=${JSON.stringify(muteId)}]`);
      await page.click("#delete-span");
      await waitForEdit(sessionDir, (o) => o.op === "delete_fx_span" && o.fx_id === muteId, "delete_fx_span");
      await page.waitFor(`!document.querySelector('.wb-span-item[data-fx-id=${JSON.stringify(muteId)}]')`, "span gone from the list");
    });

    await check("timeline: simultaneous live holds take their own rows", async () => {
      await page.tap("Space");
      await page.waitFor(`document.getElementById("transport-state").dataset.state === "playing"`, "playing", 15000);
      await page.key("keyDown", "Digit2");
      await page.key("keyDown", "Digit6");
      await sleep(400);
      const lane = await page.evaluate(`(() => {
        const t = window.musicLab.timeline;
        const mel = t.layout().lanes.find((l) => l.group === "melodic");
        return {
          loopEnd: window.musicLab.engine.loop.end,
          live: mel.packed.live.map((p) => p.row),
          pieces: mel.packed.live.map((p) => [p.row, p.hold.effect, p.hold.startTick, p.hold.endTick]),
          recorded: mel.packed.placed.map((p) => p.row),
          gutter: t.gutter,
        };
      })()`);
      await page.key("keyUp", "Digit6");
      await page.key("keyUp", "Digit2");
      await page.tap("Space");
      await page.waitFor(`document.getElementById("transport-state").dataset.state === "stopped"`, "stopped");
      assert(new Set(lane.pieces.map((p) => p[1])).size === 2, `two live holds ${JSON.stringify(lane)}`);
      // Keys pressed right after Space land in the start delay: they start at
      // the loop start and never draw a sliver at the loop end (C7).
      assert(lane.pieces.length === 2, `one piece per hold ${JSON.stringify(lane)}`);
      assert(lane.pieces.every((p) => p[3] < lane.loopEnd), `no stray sliver at the loop end ${JSON.stringify(lane)}`);
      for (const a of lane.pieces) {
        for (const b of lane.pieces) {
          if (a !== b && a[0] === b[0]) assert(a[3] <= b[2] || b[3] <= a[2], `live holds overlap on a row ${JSON.stringify(lane)}`);
        }
      }
      const below = Math.max(-1, ...lane.recorded);
      assert(lane.live.every((row) => row > below), `live holds below recorded spans ${JSON.stringify(lane)}`);
      assert(lane.gutter >= 92, `gutter fits the lane names ${JSON.stringify(lane)}`);
    });

    await check("track group toggle persists across reload", async () => {
      await page.click('.wb-strip[data-strip="midi:Keys"] [data-bus="percussion"]');
      await page.waitFor(`document.querySelector('.wb-strip[data-strip="midi:Keys"]').dataset.group === "percussion"`, "Keys on percussion");
      const saved = JSON.parse(fs.readFileSync(path.join(sessionDir, "track_groups.json"), "utf8"));
      assert(saved.track_groups.Keys === "percussion", "track_groups.json");
      await page.goto(`${main.url}/`);
      assert(
        (await page.evaluate(`document.querySelector('.wb-strip[data-strip="midi:Keys"]').dataset.group`)) === "percussion",
        "group survives reload",
      );
      await page.click('.wb-strip[data-strip="midi:Keys"] [data-bus="melodic"]');
      await page.waitFor(`document.querySelector('.wb-strip[data-strip="midi:Keys"]').dataset.group === "melodic"`, "Keys back on melodic");
    });

    await check("Bake MIDI and Bake WAV produce downloads", async () => {
      await page.click("#bake-midi");
      const midi = await page.waitFor(`document.querySelector('#render-list a[href$=".mid"]')?.getAttribute("href")`, "MIDI link", 30000);
      await page.click("#bake-wav");
      const wav = await page.waitFor(`document.querySelector('#render-list a[href$=".wav"]')?.getAttribute("href")`, "WAV link", 60000);
      const m = await fetchHead(`${main.url}${midi}`);
      assert(m.status === 200 && m.magic === "MThd", `MIDI download ${JSON.stringify(m)}`);
      const w = await fetchHead(`${main.url}${wav}`);
      assert(w.status === 200 && w.magic === "RIFF", `WAV download ${JSON.stringify(w)}`);
      const names = fs.readdirSync(path.join(sessionDir, "renders"));
      assert(names.some((n) => n.endsWith(".mid")) && names.some((n) => n.endsWith(".wav")), "renders/ outside the checkout");
    });

    await check("layout: wide 1440x900 and narrow 430x932", async () => {
      await page.viewport(WIDE);
      await layoutCheck(page, "wide");
      const pinned = await page.evaluate(`(() => {
        const deck = document.getElementById("pad-deck").getBoundingClientRect();
        return deck.top >= 0 && deck.bottom <= window.innerHeight + 1;
      })()`);
      assert(pinned, "pad deck pinned inside the wide viewport");
      await page.viewport(NARROW);
      await layoutCheck(page, "narrow");
      await page.click("#midi-toggle");
      await layoutCheck(page, "narrow with MIDI panel");
      await page.click("#midi-close");
      await page.viewport(WIDE);
    });

    if (args.screenshots) {
      await check("screenshots", async () => {
        fs.mkdirSync(args.screenshots, { recursive: true });
        await page.evaluate(`window.scrollTo(0, 0); document.getElementById("main-content").querySelector(".wb-upper").scrollTo(0, 0)`);
        await page.tap("Space");
        await page.waitFor(`document.getElementById("transport-state").dataset.state === "playing"`, "playing");
        // Record two overlapping melodic spans so the shots show sub-row packing.
        await page.tap("KeyR");
        await page.waitFor(`document.getElementById("record").getAttribute("aria-pressed") === "true"`, "record armed");
        await page.key("keyDown", "Digit2");
        await sleep(250);
        await page.key("keyDown", "Digit6");
        await sleep(700);
        await page.key("keyUp", "Digit2");
        await sleep(200);
        await page.key("keyUp", "Digit6");
        await page.tap("KeyR");
        await page.waitFor(`document.getElementById("record").getAttribute("aria-pressed") === "false"`, "record off");
        await sleep(300);
        for (const [viewport, name] of [
          [WIDE, "wide"],
          [NARROW, "narrow"],
        ]) {
          await page.viewport(viewport);
          for (const theme of ["light", "dark"]) {
            await setTheme(page, theme);
            await page.evaluate(`window.scrollTo(0, 0)`);
            // Two simultaneous live holds, each on its own sub-row.
            await page.key("keyDown", "Digit6");
            await page.key("keyDown", "Digit2");
            await sleep(900);
            await page.screenshot(path.join(args.screenshots, `${name}-${theme}.png`));
            if (name === "narrow") {
              // A second narrow shot scrolled to the timeline and pad grid.
              await page.evaluate(`document.getElementById("timeline").scrollIntoView({ block: "start" })`);
              await sleep(300);
              await page.screenshot(path.join(args.screenshots, `${name}-${theme}-deck.png`));
            }
            await page.key("keyUp", "Digit2");
            await page.key("keyUp", "Digit6");
            await sleep(100);
          }
        }
        await page.tap("Space");
        await page.viewport(WIDE);
        await setTheme(page, "system");
      });
    }

    await check("zero console errors, page errors, failed or external requests", async () => {
      assert(problems.length === 0, problems.join("; "));
      assert((await page.evaluate(`document.documentElement.dataset.wbErrors || "0"`)) === "0", "no workbench errors");
    });

    await cdp.send("Browser.close").catch(() => {});
    return 0;
  } finally {
    cdp?.close();
    await stop(browser?.proc);
    for (const proc of servers) await stop(proc);
    fs.rmSync(temp, { recursive: true, force: true });
    if (browser?.profile) fs.rmSync(browser.profile, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
run(args).then(
  (code) => {
    if (code === 0) console.log(`E2E: ${results.length} checks passed`);
    process.exit(code);
  },
  (error) => {
    console.error(`FAIL: ${error.message}`);
    process.exit(1);
  },
);
