# Music Lab architecture

## Files and provenance

Keep each session outside the source checkout. It has three parts.

- **Inputs** are immutable. Keep the original audio, stems and MIDI with
  their source and rights information. The engine accepts decoded notes.
- **Edits** live in `edits.jsonl`. One writer appends operations. Keep the
  starting notes and the log together to reproduce a session.
- **Renders** are disposable local files. Rebuild a preview from the inputs
  and the log. A preview never replaces the source.

We publish code and synthetic examples. The provenance check looks for
quarantined paths, media, generation markers, internal links, credentials,
addresses, ZIP codes, Git LFS and emoji in Markdown. It checks the working
tree, index, reachable commit metadata and historical files. The
`--no-commits` option skips history. A plain directory gets a file scan only.
These checks catch known patterns. Review the source and rights of every
contribution before publishing.

## Edit log format

The `music_lab.edit_log` module reads one UTF-8 JSON object per line.
Each object has an `op` and the fields below. Omit unused fields. Null
values, duplicate fields and blank records are invalid.

| Operation | Fields | Effect |
| --- | --- | --- |
| `add_note` | `note` | Insert a note with an unused ID. |
| `delete_note` | `note_id` | Remove an existing note. |
| `move_note` | `note_id` and at least one of `start_tick`, `pitch` | Set absolute time, pitch or both. |
| `set_velocity` | `note_id`, `velocity` | Set the attack velocity. |
| `quantize` | `grid_tick`, optional `note_id` | Round the start of one note or all notes to the nearest grid line. Ties go forward. |
| `add_fx_span` | `fx_span` | Insert an FX span with an unused `fx_id`. |
| `delete_fx_span` | `fx_id` | Remove an existing FX span. |
| `move_fx_span` | `fx_id` and at least one of `start_tick`, `end_tick`, `scope`, `track` | Set new bounds, scope or track. Unchanged fields keep their values. |

A note has two nonblank strings, `note_id` and `track`. The remaining
fields are integers. Pitch spans 0–127, velocity 1–127 and channel 0–15.
Use zero or more ticks for `start_tick` and at least one for `duration_tick`
and `grid_tick`. Quantizing leaves duration unchanged.

An `FxSpan` is a non-destructive effect hold over the half-open interval
`[start_tick, end_tick)`. It has these fields.

| Field | Rule |
| --- | --- |
| `fx_id` | A nonblank string, unique in the session. |
| `effect` | One of the 24 effect IDs in `punch_fx_spec.json`. |
| `group` | `percussion` or `melodic`. It must match the effect's group. |
| `scope` | `group` targets every track of the group. `track` targets one track. |
| `track` | Required with `track` scope. Not allowed with `group` scope. |
| `start_tick`, `end_tick` | Integers, with `0 <= start_tick < end_tick`. |
| `seed` | An unsigned 32-bit integer for the effects that draw random numbers. |

`move_fx_span` builds the new span before it changes the state, so an
invalid move leaves the state unchanged. A move to `group` scope clears
the track. With `track` scope, the span keeps its track unless the op names
a new one.

`save_ops` creates a new log. `append_op` adds a record. `load_ops`
checks the schema. `apply_ops(base_notes, ops)` checks IDs as it replays
operations in order, and `apply_ops_full` also returns the FX spans. Both
CLI commands start from an empty note list, so a standalone log adds its
own notes. In Python, `EditSession` keeps undo and redo in memory for notes
and spans. Applying an edit after undo clears redo. To persist an alternate
take, save the chosen sequence in a new log.

## Reproducible state

Sort notes by start tick, track, channel, pitch and ID, all ascending.
Sort FX spans by start tick, end tick, group, effect, scope, track (empty
for group scope) and `fx_id`. The Python and browser engines share this
span order.

With no FX spans, the state digest covers the sorted array of complete
note objects, exactly as in v0.1. Logs written before FX spans existed keep
their digests. With one or more spans, the digest covers the object
`{"fx_spans": [...], "notes": [...]}`. Serialize with sorted object keys,
literal Unicode, compact commas and colons and no trailing newline. Hash
the UTF-8 bytes with SHA-256 and encode the result as lowercase hex.
Different edits that reach the same state have the same digest. The digest
covers neither the recording nor the history of edits.

## Punch-in FX

Punch-in FX are 24 momentary performance effects. Their clean-room rules
live in `src/music_lab/data/punch_fx_spec.json`. Python
(`music_lab.punch_fx`) and the browser (`web/js/punch_fx_engine.mjs`) both
read that file. `punch_fx_golden.json` holds synthetic cases and expected
outputs. Both test suites check them, and the results must match bit for
bit. `scripts/gen_punch_fx_golden.py` regenerates the vectors.

| Slot | Percussion | MIDI | Key | Melodic | MIDI | Key |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Mute | 53 | A | Mute | 65 | 1 |
| 2 | Chop | 54 | S | Stutter | 66 | 2 |
| 3 | Repeat 2 | 55 | D | Repeat 2 | 67 | 3 |
| 4 | Pan alternate | 56 | F | Pan sweep | 68 | 4 |
| 5 | Repeat 3 | 57 | G | Repeat 3 | 69 | 5 |
| 6 | Octave up | 58 | H | Octave down | 70 | 6 |
| 7 | Follow (MIDI only) | 59 | J | Follow (MIDI only) | 71 | 7 |
| 8 | Kick-snare fill | 60 | K | Ramp up | 72 | 8 |
| 9 | Short | 61 | L | Short | 73 | 9 |
| 10 | Hat groove | 62 | ; | Ramp down | 74 | 0 |
| 11 | Soft attack | 63 | ' | Soft attack | 75 | - |
| 12 | Random kit | 64 | \\ | Random leap (MIDI only) | 76 | = |

- **Live input.** The keyboard follows the US layout by key position:
  the home row, A to the backslash key, plays percussion and the number
  row, 1 to the equals key, plays melodic. Space plays or stops, R arms
  recording and Shift selects single-track scope. Web MIDI In listens on
  channel 10 for notes 53 to 76. Other channels and notes are ignored.
- **Groups and scope.** A note is a target when its track group equals the
  span group. With `track` scope, its track must also equal the span's
  track. Explicit choices in `track_groups.json` override the heuristic,
  and generator tracks join percussion. The heuristic puts channel 10 tracks and drum-like track names in
  percussion and every other track in melodic.
- **Evaluation.** The engine runs five stages in order: generate, time,
  transform, mute and control. In each stage it runs every span that has
  a handler for that stage, in span order, over the current note list.
  Integer math uses floor division, so both engines round the same way.
- **Mute priority.** Mute runs after every note stage. It drops target
  notes that start inside the span and cuts earlier target notes that
  sound into it, so they end at the span's start. Mute always wins.
- **Randomness.** Effects that need random numbers use mulberry32, seeded
  from the span's `seed`. The spec holds the reference algorithm.
- **Generated notes.** Copies get the ID `<source note_id>~<fx_id>~<suffix>`
  and new notes get `<fx_id>~<tag>~<suffix>`. Group-scope generators write
  to the first percussion track by name, else to a new `Punch FX Drums`
  track on channel 10.
- **Controls.** Pan, expression and pitch bend effects emit CC10, CC11 and
  pitch bend on each target track, then reset at the span's end.
- **Stems.** Each effect has a stem DSP equivalent for WAV stems, named by
  its `stem_dsp_mode`. The two Follow effects and melodic Random leap need
  MIDI notes and leave stem audio unchanged. The workbench shows a
  `MIDI only` badge on those pads when the target bus or track has a WAV
  stem with no linked MIDI track.
- **Stem targets.** A track-scope span on `stem:<stem_id>` reaches only that
  WAV stem. A bare track name reaches a stem of the same name only when no
  MIDI track has that name, so a MIDI `Bass` and a WAV `Bass` stay apart.
  A MIDI track whose own name starts with `stem:` or `midi:` is targeted as
  `midi:<name>`, which never reaches a stem. Only those escaped forms
  (`midi:stem:` and `midi:midi:`) decode, so an older bare target
  `midi:Lead` still names the MIDI track `midi:Lead`. Track-scope
  generators run only when the span's group matches the track's group.
- **Stem overlays.** A track-scope Kick-snare fill or Hat groove on a
  percussion stem adds no MIDI notes. The same generators make drum hits
  that the synth plays over the stem, offline and live, never on MIDI Out.
  A Mute on that stem or the percussion group silences them.

## Session directory

A session directory holds the inputs and three files that Music Lab owns.

- **Inputs.** The server reads `.mid`, `.midi` and `.wav` files directly in
  the directory and never changes them. It skips hidden files, symbolic
  links and subdirectories. Note IDs take the MIDI file name as a prefix.
  A stem links to the MIDI track with the same normalized name. Its default
  group follows its file name.
- **Edits.** `edits.jsonl` is append-only. It holds only edit operations,
  including FX spans.
- **Groups.** Track and stem group choices live in `track_groups.json`.
- **Renders.** `renders/` holds baked MIDI and WAV files. They are
  disposable. Names default to `bake-<UTC time>` and are limited to
  letters, digits, `.`, `_` and `-`.

## Local session server

`music-lab serve --session DIR` serves one session directory on
`127.0.0.1:8765`. `music-lab serve --demo` writes a synthetic four-bar
groove to a temporary directory and removes it on exit. `--host` and
`--port` change the address. `--port 0` picks a free port.
`--allow-host NAME` adds a name to the Host allowlist and can repeat.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Version and demo flag. |
| GET | `/api/spec` | The Punch-in FX spec. |
| GET | `/api/session` | Tracks, stems, groups, notes, controls, FX spans, state digest and renders. |
| GET | `/api/stems/<stem_id>` | One WAV stem, read only. |
| GET | `/api/renders/<name>` | Download one render. |
| POST | `/api/ops` | Apply `ops` (a list) or one `op`, with an optional `expected_digest`. |
| POST | `/api/groups` | Save `track_groups` and `stem_groups`. |
| POST | `/api/bake/midi` | Bake MIDI into `renders/`, with an optional `name`. |
| POST | `/api/bake/wav` | Bake WAV into `renders/`, with an optional `name` and `sample_rate`. |

`POST /api/ops` dry-runs every operation and then appends them all to
`edits.jsonl`, or none. A stale `expected_digest` returns 409 with the
current digest. Other paths serve the workbench from `web/` and the design
system from `/vendor/cse-kit/`. Static files refuse hidden names, path
traversal and symbolic links that leave their root.

- **No authentication.** The server trusts every client that reaches it.
  Run it only on your own machine or a trusted private network.
- **Host allowlist.** On every bind, the server answers only requests whose
  Host header names the concrete bind address, `127.0.0.1`, `localhost`,
  `::1` or a name given with `--allow-host`. Other names get 403, which
  blocks DNS rebinding. A wildcard bind such as `0.0.0.0` adds no names,
  so the server prints a loopback URL for it.
- **Origin check.** POST requests with an `Origin` header whose host is not
  on the allowlist get 403. A loopback or bind-address Origin must also use
  the server's port. An `--allow-host` name with a port must match it; one
  without a port allows ports 80, 443 and the server's port. GET and HEAD
  skip this check.
- **Reverse proxies.** A proxy must forward the original Host header or
  rewrite it to an allowed name. Otherwise add the proxy's public name with
  `--allow-host`.
- **HEAD.** Every GET route also answers HEAD with headers only.
- **Bodies.** POST bodies need `Content-Type: application/json` and a
  `Content-Length` of at most 2 MiB. Duplicate JSON fields are invalid.
- **Errors.** Every error is `{"error": "..."}` with no stack trace.

## Browser workbench

The workbench in `src/music_lab/web` is plain HTML, CSS and ES modules
with no build step. `audio_engine.mjs` plays the loop with a lookahead
scheduler and turns pad holds into live FX spans. When recording is armed,
a finished hold becomes `add_fx_span` ops on the server. The span list and
the edit buttons send `move_fx_span` and `delete_fx_span`. Delete or
Backspace removes the selected span.

- **MIDI tracks** play on the built-in synthesizer and drum kit in
  `synth_voices.mjs`. Web MIDI Out can send the same notes, CC10, CC11 and
  pitch bend to one output port, with an All Notes Off panic.
- **WAV stems** play through `dsp_worklet.js`, an AudioWorklet that runs
  the stem DSP chains in `stem_dsp_kernel.mjs` on a percussion bus and a
  melodic bus.
- **Secure contexts.** Browsers allow AudioWorklet and Web MIDI only in a
  secure context: HTTPS, `localhost` or `127.0.0.1`. On a plain HTTP
  remote origin the page shows a banner. The synthesizer still plays, and
  stems and Web MIDI stay off. Serve remote hosts over HTTPS, for example
  through a reverse proxy.

The interface uses the Ctrl Shift Engineering design system: a flat
five-colour palette, offline fonts, hairline borders and light and dark
themes. Labels or line patterns accompany colour cues. The interface
follows the device theme until you choose one.

## Offline WAV render

`music_lab.wav_render` uses only the standard library. It reads 8-, 16-,
24- and 32-bit PCM and 32- or 64-bit float WAV stems, and writes 16-bit
stereo PCM after a soft limiter. A built-in drum kit and harmonic
oscillator play the baked MIDI, including CC7, CC10, CC11 and pitch bend.
Stems get the DSP versions of the Punch-in FX. Mute runs last, so it always
wins. The fill and hat overlays are the notes the FX engine generates, so
the synthesizer plays them once on the percussion bus. On a single
percussion stem they are drum hits from the same generators. Seeded noise makes
every render byte-identical for the same inputs.

The browser stem kernel, drum shots, envelopes, limiter and WAV decoder
follow the same rules. The JavaScript tests compare them with the Python
renderer within 1e-12.

`music-lab bake-wav --session DIR` writes a preview to `renders/`.
`--input` and `--log` render a MIDI file and an edit log instead.

## CSE Kit

`vendor/cse-kit` holds a pinned runtime subset of CSE Kit v1.0.1.
`scripts/pin_cse_kit.py` installs it from a release tarball and drops the
reference pages. `cse-kit.lock.json` lists the SHA-256 of every file, and
the gate runs `cse-kit check` on the kit and `cse-kit lint` on the
workbench. The provenance scan allows a kit font or image only when the
kit's manifest and lock list the same hash for the exact bytes and the lock
vouches for the manifest.

The server loads the kit from the checkout by default. `serve --kit-dir`
or the `MUSIC_LAB_KIT_DIR` environment variable points it at another copy,
for example when the package is installed outside the checkout. The server
prints a note when the chosen directory has no kit stylesheet.

## Planned clients

A Model Context Protocol (MCP) interface will let a coding agent inspect
notes and propose edits through the same server. Clients will compare the
state digest before applying changes so a stale proposal can be reviewed.
Native clients will share the same transport and editing model.
