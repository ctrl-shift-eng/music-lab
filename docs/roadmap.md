# Music Lab roadmap

1. **v0.1 · Foundation and provenance guardrails (shipped).** Replay a MIDI
   edit log, compare state digests, undo and redo edits in memory and check
   public source for private material.
2. **v0.2 · Punch-in FX vertical slice (shipped, in development builds).**
   - FX spans in the edit log, with add, delete and move operations and a
     digest that keeps v0.1 logs unchanged.
   - A clean-room engine for 24 momentary effects, with one spec and one
     set of golden vectors shared by Python and the browser.
   - A local, read-only session server for MIDI files and WAV stems.
   - A zero-build browser workbench: loop transport, AudioWorklet stem DSP,
     a built-in synthesizer and drum kit, Web MIDI In and Out, light and
     dark themes from the pinned CSE Kit.
   - Baked MIDI and WAV export from the CLI and the workbench.
3. **v0.3 · Editing and agent tools (next).**
   - A full piano-roll note editor in the workbench.
   - Waveform display and editing for stems, with audio windowing.
   - Model Context Protocol (MCP) session tools, so a coding agent can
     inspect notes and propose edits through the server, checked against
     the state digest.
4. **v0.4 · Native offline packs and DAW drop-in clips (later).** Package
   sessions for offline review and export clips to a digital audio
   workstation.
