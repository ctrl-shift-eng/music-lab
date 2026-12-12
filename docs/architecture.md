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

A note has two nonblank strings, `note_id` and `track`. The remaining
fields are integers. Pitch spans 0–127, velocity 1–127 and channel 0–15.
Use zero or more ticks for `start_tick` and at least one for `duration_tick`
and `grid_tick`. Quantizing leaves duration unchanged.

`save_ops` creates a new log. `append_op` adds a record. `load_ops`
checks the schema. `apply_ops(base_notes, ops)` checks IDs as it replays
operations in order. Both CLI commands start from an empty note list,
so a standalone log adds its own notes. In Python, `EditSession` keeps
undo and redo in memory. Applying an edit after undo clears redo.
To persist an alternate take, save the chosen sequence in a new log.

## Reproducible state

Sort notes by start tick, track, channel, pitch and ID, all ascending.
The state digest covers the resulting array of complete note objects.
Serialize with sorted object keys, literal Unicode, compact commas and
colons and no trailing newline. Hash the UTF-8 bytes with SHA-256 and
encode the result as lowercase hex. Different edits that reach the same
notes have the same digest. The digest covers neither the recording nor
the history of edits.

## Planned clients

A local session server will own the log and serve short windows of audio.
Browser and native clients will share the same transport and editing model.
A Model Context Protocol (MCP) interface will let a coding agent inspect
notes and propose edits through the same server. Clients will compare the
state digest before applying changes so a stale proposal can be reviewed.

The workbench will follow the Ctrl Shift Engineering design system.
The piano roll, waveform, meters and controls share a flat five-colour
palette, offline type, hairline borders and light and dark themes.
Labels or line patterns accompany colour cues. The interface follows
the device theme until you choose one.
