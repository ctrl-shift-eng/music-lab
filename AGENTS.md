Mode: cse
Workflow: trunk

# Music Lab

This is ctrl-shift-eng/music-lab, a public open-source project under the MIT
license. Push identical commits on main to Forgejo (origin) and public GitHub
(github). Use plain Git blobs only. Never use Git LFS.

Keep private game tracks, raw third-party generation exports, audio, MIDI and
DAW projects out of Git, including .wav, .mp3, .m4a, .flac, .aiff, .ogg, .mid,
.midi and .logicx files. Keep media and sessions outside this checkout.
Use synthetic note data in tests. Never commit internal tailnet hostnames or
URLs, secrets, street addresses or ZIP codes, even in examples or commit messages.

Run `./scripts/gate.sh` before committing and check the history again before
publishing. Use Python 3.11 or later and the standard library.

Web and native interfaces follow the Ctrl Shift Engineering design system.
Use the flat five-colour palette, offline typography, hairline borders and
light and dark themes. Apply the same rules to piano rolls, meters and waveforms.
