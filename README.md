# Music Lab

Music Lab is an open-source, local-first MIDI and stem review workbench.
We’re building it so you can loop a section, check MIDI against the audio
and review reversible edits with a coding agent.

## What works in v0.1

The first release runs in a terminal. Record notes in an append-only JSONL
log. Move a note, change its velocity or snap it to a grid. Replay the log
to get the same notes and SHA-256 digest on another machine. The Python
session supports undo and redo.

The CLI validates logs, prints replay results and checks the repository for
private material. The gate runs the tests and the provenance checks.
Audio playback and the web workbench are on the [roadmap](docs/roadmap.md).

## Quickstart

Use Python 3.11 or later. The CLI and tests use the standard library.
The gate also runs the browser engine tests with Node.js 20 or later and its
built-in test runner. There are no npm packages and no build step.
Run these commands from the repository root with Git installed.

```sh
./scripts/gate.sh
export PYTHONPATH=src
python3 -m music_lab check-provenance --root . --self-test

session=$(mktemp -d)
cat > "$session/edits.jsonl" <<'LOG'
{"op":"add_note","note":{"note_id":"a","pitch":60,"start_tick":125,"duration_tick":96,"velocity":80,"channel":0,"track":"Keys"}}
{"op":"quantize","note_id":"a","grid_tick":120}
LOG
python3 -m music_lab validate-log "$session/edits.jsonl"
python3 -m music_lab replay "$session/edits.jsonl"
```

You should see one note at tick 120. The duration stays at 96 ticks.

To try the local session server with a synthetic groove, run
`python3 -m music_lab serve --demo` and open the printed URL. Point
`--session` at your own directory of MIDI files and WAV stems instead.
The server never changes those files. It writes `edits.jsonl`,
`track_groups.json` and `renders/` beside them.

The [architecture guide](docs/architecture.md) covers the log format,
the storage rules and the planned local clients.

## License

We publish Music Lab under the [MIT license](LICENSE). Keep your recordings
and session files outside this repository.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
