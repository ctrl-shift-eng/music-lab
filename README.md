# Music Lab

Music Lab is an open-source, local-first MIDI and stem review workbench.
Loop a section, play momentary effects over it, check the MIDI against the
audio and keep every change as a reversible edit that a coding agent can
read.

## What Music Lab does today

- **Reversible edit logs.** Note edits and Punch-in FX spans live in an
  append-only `edits.jsonl` log. Replay the log on another machine to get
  the same notes, the same spans and the same SHA-256 state digest. The
  Python session supports undo and redo.
- **Punch-in FX.** A clean-room engine for 24 momentary performance
  effects: 12 percussion pads and 12 melodic pads. Hold a pad to write a
  span. The engine turns spans into notes, controller changes and pitch
  bend. Python and the browser share one spec and one set of golden test
  vectors, so they produce the same result bit for bit.
- **Local session server.** `music-lab serve` serves one session directory
  to the browser on `127.0.0.1`. It reads your MIDI files and WAV stems and
  never changes them.
- **Browser workbench.** A zero-build page with a loop transport, an
  AudioWorklet DSP chain for WAV stems, a built-in synthesizer and drum kit,
  Web MIDI In (channel 10, notes 53 to 76) and Web MIDI Out.
- **Baked exports.** `music-lab bake-midi` and `music-lab bake-wav` apply
  the log and the effects and write a MIDI file or a stereo WAV preview.
  The Bake MIDI and Bake WAV buttons in the workbench do the same into the
  session's `renders/` directory.
- **Provenance checks.** `music-lab check-provenance` scans the working
  tree and Git history for private material before you publish.

The [architecture guide](docs/architecture.md) covers the log format, the
effect matrix, the session layout and the server. The
[roadmap](docs/roadmap.md) lists what ships and what comes next.

## Requirements

- Python 3.11 or later. Music Lab uses the standard library only.
- Node.js 20 or later for the browser engine tests and the CSE Kit checks.
  The tests use Node's built-in test runner. There are no npm packages and
  no build step.
- Optional: a cached Playwright headless Chromium for the browser
  end-to-end test. Without one, the gate skips that test and says so.
- Git, to run the provenance history checks.

Run the web workbench from a checkout. The server loads the design system
from the checkout's `vendor/cse-kit`. If you install the package somewhere
else, point `--kit-dir` or the `MUSIC_LAB_KIT_DIR` environment variable at
a copy of that directory.

## Quickstart

Run these commands from the repository root. An editable install in a
virtual environment adds the `music-lab` command. Without an install, run
`PYTHONPATH=src python3 -m music_lab` in place of `music-lab`.

```sh
./scripts/gate.sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -e .
music-lab check-provenance --root . --self-test
```

The gate runs the Python tests, the JavaScript tests, the CSE Kit check and
lint, the browser end-to-end test and the provenance scan. Set
`MUSIC_LAB_SKIP_E2E=1` to skip the browser test.

### Replay an edit log

```sh
session=$(mktemp -d)
cat > "$session/edits.jsonl" <<'LOG'
{"op":"add_note","note":{"note_id":"a","pitch":60,"start_tick":125,"duration_tick":96,"velocity":80,"channel":0,"track":"Keys"}}
{"op":"quantize","note_id":"a","grid_tick":120}
{"op":"add_fx_span","fx_span":{"fx_id":"fx1","effect":"mel_octave_down","group":"melodic","scope":"group","start_tick":0,"end_tick":480,"seed":7}}
LOG
music-lab validate-log "$session/edits.jsonl"
music-lab replay "$session/edits.jsonl"
```

You should see one note at tick 120 with a duration of 96 ticks, one FX
span and the state digest. The span does not change the note. Effects
apply when you bake.

### Bake MIDI and WAV

```sh
music-lab bake-midi --log "$session/edits.jsonl" --output "$session/baked.mid"
music-lab bake-wav --log "$session/edits.jsonl" --output "$session/baked.wav"
```

The baked note plays an octave lower, at pitch 48. Add `--input song.mid`
to start from a MIDI file. The input stays read only. `--group
Track=percussion` sets a track group, and `--bpm` sets the tempo when there
is no input. `bake-midi` takes `--ppq` without an input. `bake-wav` takes
`--sample-rate`.

### Serve the workbench

```sh
music-lab serve --demo
music-lab serve --session /path/to/external-dir
```

Open the printed URL. `--demo` writes a synthetic four-bar groove to a
temporary directory and removes it on exit. `--session` serves your own
directory of `.mid` files and `.wav` stems. Keep that directory outside
this repository. The server never changes your files. It writes only
`edits.jsonl`, `track_groups.json` and `renders/` beside them.
`music-lab bake-wav --session DIR` renders that session to `renders/`.

In the workbench, press Space to play or stop and R to arm recording.
The home row, A to the backslash key, holds the 12 percussion pads. The
number row, 1 to the equals key, holds the 12 melodic pads. Hold Shift to
apply a pad to the selected track only. You can also press and hold the
pads with a pointer, use Latch, or play them from a MIDI controller on
channel 10.

### Secure contexts

Browsers allow AudioWorklet and Web MIDI only in a secure context.
`http://127.0.0.1:<port>` and `http://localhost:<port>` are secure
contexts, so the default `serve` setup works. If you bind `--host` to
another interface, serve the page over HTTPS, for example through a reverse
proxy. On a plain HTTP remote origin the workbench shows a banner: the
built-in synthesizer still plays, but WAV stems and Web MIDI stay off.
The server prints the same note when you start it on a non-loopback host.

### Network access

The local server has no authentication. Run it only on your own machine or
a trusted private network. It answers only requests whose Host header names
the bind address, `127.0.0.1`, `localhost` or `::1`, on every bind. Add
other names with `--allow-host NAME`, which you can repeat. Requests that
change state also need an `Origin` header that is absent or names an
allowed host; a loopback Origin must also use the server's port. A reverse proxy must forward the original Host header, or
rewrite it to an allowed name. Otherwise add the proxy's public name with
`--allow-host`.

## License

We publish Music Lab under the [MIT license](LICENSE). Keep your recordings
and session files outside this repository.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
