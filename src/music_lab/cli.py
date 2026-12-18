"""Command line interface for Music Lab."""

import argparse
import json
import os
import signal
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory

from .edit_log import apply_ops_full, load_ops, state_digest
from .fx_spec import GROUPS
from .midi_io import MidiDocument, read_midi, tempo_from_bpm, write_midi
from .provenance import run_self_test, scan_repository
from .punch_fx import evaluate_punch_fx, infer_track_groups
from .server import (
    API_VERSION,
    DEFAULT_HOST,
    DEFAULT_PORT,
    KIT_DIR_ENV,
    WILDCARD_HOSTS,
    is_loopback,
    kit_available,
    make_server,
    resolve_kit_root,
)
from .session import LocalSession, create_demo_session
from .wav_render import DEFAULT_SAMPLE_RATE, check_sample_rate, render_mix, render_wav


def _group_option(text: str) -> tuple[str, str]:
    track, separator, group = text.rpartition("=")
    if not separator or not track.strip() or group not in GROUPS:
        raise argparse.ArgumentTypeError("expected Track=percussion or Track=melodic")
    return track, group


def _port(text: str) -> int:
    try:
        port = int(text)
    except ValueError:
        port = -1
    if not 0 <= port <= 65535:
        raise argparse.ArgumentTypeError("expected a port from 0 to 65535")
    return port


def _sample_rate(text: str) -> int:
    try:
        return check_sample_rate(int(text))
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from None


def _stop(signum: int, frame: object) -> None:
    raise KeyboardInterrupt


def _same_file(first: Path, second: Path) -> bool:
    """True when two paths name one file: the same resolved path or the same inode."""
    try:
        if first.resolve() == second.resolve():
            return True
    except (OSError, RuntimeError):
        pass
    try:
        return os.path.samefile(first, second)
    except OSError:
        return False  # One of them does not exist yet.


def _guard_output(output: Path, protected: list[tuple[Path | None, str]]) -> None:
    """Refuse an --output that aliases an input, a log or session metadata.

    Hard links and symbolic links count as the same file. Writers also go
    through an exclusive temporary file and a rename, so even a missed alias
    is replaced by name and never truncated in place.
    """
    for path, label in protected:
        if path is not None and _same_file(output, path):
            raise ValueError(f"output must not replace {label}")


def serve_summary(
    url: str, session: LocalSession, host: str, kit_root: Path | None = None
) -> list[str]:
    where = "demo (temporary directory, removed on exit)" if session.demo else str(session.root)
    lines = [
        f"Music Lab {API_VERSION} serving {url}",
        f"Session: {where}",
        f"MIDI tracks: {len(session.source_tracks)}",
        f"WAV stems: {len(session.stems)}",
    ]
    if host.strip("[]") in WILDCARD_HOSTS:
        lines.append(
            f"Note: listening on every interface ({host}). The URL above uses loopback; "
            "LAN host names answer 403 until you add them with --allow-host."
        )
    if not is_loopback(host):
        lines.append(
            "Note: browsers allow AudioWorklet and Web MIDI only on secure origins. "
            "Serve this host over HTTPS, or open the workbench through localhost."
        )
        lines.append(
            "Note: the server has no authentication. Bind other hosts only on a trusted "
            "private network; add proxy or LAN host names with --allow-host."
        )
    if kit_root is not None and not kit_available(kit_root):
        lines.append(
            f"Note: no CSE Kit at {kit_root}, so the workbench has no styles. "
            f"Run from a checkout, or set --kit-dir or {KIT_DIR_ENV} to a vendor/cse-kit directory."
        )
    return lines + ["Press Ctrl+C to stop."]


def _serve(args: argparse.Namespace) -> int:
    with TemporaryDirectory(prefix="music-lab-demo-") as temporary:
        root = create_demo_session(temporary) if args.demo else args.session
        session = LocalSession(root, demo=args.demo)
        server = make_server(
            session,
            args.host,
            args.port,
            quiet=args.quiet,
            kit_root=resolve_kit_root(args.kit_dir),
            allowed_hosts=args.allow_host,
        )
        for line in serve_summary(server.url, session, args.host, server.kit_root):
            print(line)
        sys.stdout.flush()
        previous = signal.signal(signal.SIGTERM, _stop)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            signal.signal(signal.SIGTERM, previous)
            server.server_close()
    return 0


def _bake_wav(args: argparse.Namespace) -> dict[str, object]:
    if args.output is not None and args.output.suffix.casefold() != ".wav":
        raise ValueError("output must be a .wav file")
    if args.session is not None:
        if args.input or args.log or args.group or args.bpm is not None:
            raise ValueError("--session takes no --input, --log, --group or --bpm")
        session = LocalSession(args.session)
        if args.output is None:
            return session.bake_wav(None, args.sample_rate)
        _guard_output(
            args.output, [(path, "a session source file") for path in session.protected_paths()]
        )
        result, info = session.render(args.sample_rate)
        return {**render_wav(args.output, result), **info, "output": str(args.output)}
    if args.output is None:
        raise ValueError("--output is required without --session")
    if args.input is None and args.log is None:
        raise ValueError("use --session, or --input and or --log")
    _guard_output(args.output, [(args.input, "the input MIDI file"), (args.log, "the edit log")])
    source = read_midi(args.input) if args.input else None
    ops = load_ops(args.log) if args.log else []
    base = list(source.notes) if source else []
    notes, spans = apply_ops_full(base, ops)
    groups = {**infer_track_groups(notes), **dict(args.group)}
    ppq = source.ppq if source else 480
    baked = evaluate_punch_fx(notes, spans, groups, ppq)
    tempo = source.tempo_us if source and args.bpm is None else tempo_from_bpm(args.bpm or 120.0)
    result = render_mix(
        baked,
        tempo_us=tempo,
        fx_spans=spans,
        track_groups=groups,
        controls=source.controls if source else (),
        sample_rate=args.sample_rate,
    )
    return {
        **render_wav(args.output, result),
        "fx_spans": len(spans),
        "stems": 0,
        "state_digest": state_digest(notes, spans),
        "baked_digest": baked.digest,
        "output": str(args.output),
    }


def _bake(args: argparse.Namespace) -> dict[str, object]:
    _guard_output(args.output, [(args.input, "the input MIDI file"), (args.log, "the edit log")])
    ops = load_ops(args.log)
    source = read_midi(args.input) if args.input else None
    if source and args.ppq is not None and args.ppq != source.ppq:
        raise ValueError(f"--ppq {args.ppq} differs from the input resolution {source.ppq}")
    ppq = source.ppq if source else (480 if args.ppq is None else args.ppq)
    base = list(source.notes) if source else []
    notes, spans = apply_ops_full(base, ops)
    groups = {**infer_track_groups(notes), **dict(args.group)}
    baked = evaluate_punch_fx(notes, spans, groups, ppq)
    bpm = 120.0 if args.bpm is None else args.bpm
    tempo = source.tempo_us if source and args.bpm is None else tempo_from_bpm(bpm)
    write_midi(
        args.output,
        MidiDocument(
            ppq=ppq,
            notes=baked.notes,
            controls=(source.controls if source else ()) + baked.controls,
            tempo_us=tempo,
            time_signature=source.time_signature if source else (4, 4),
            tracks=source.tracks if source else (),
        ),
    )
    return {
        "input_notes": len(base),
        "output_notes": len(baked.notes),
        "fx_spans": len(spans),
        "controls": len(baked.controls),
        "state_digest": state_digest(notes, spans),
        "baked_digest": baked.digest,
        "output": str(args.output),
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="music-lab")
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check-provenance", help="check public source and Git history")
    check.add_argument("--root", type=Path, default=Path("."))
    check.add_argument("--self-test", action="store_true", help="verify the scanner first")
    check.add_argument("--no-commits", action="store_true", help="skip Git history")
    for name, help_text in [
        ("validate-log", "validate a standalone JSONL edit log"),
        ("replay", "print the final notes and state digest as JSON"),
    ]:
        commands.add_parser(name, help=help_text).add_argument("path", type=Path)
    bake = commands.add_parser("bake-midi", help="apply edits and Punch-in FX, write a MIDI file")
    bake.add_argument("--log", type=Path, required=True, help="JSONL edit log")
    bake.add_argument("--output", type=Path, required=True, help="baked Format 1 MIDI file")
    bake.add_argument("--input", type=Path, help="source MIDI file (read only)")
    bake.add_argument("--ppq", type=int, help="ticks per quarter note without --input (480)")
    bake.add_argument("--bpm", type=float, help="tempo (default: input tempo or 120)")
    bake.add_argument(
        "--group", type=_group_option, action="append", default=[], metavar="TRACK=GROUP",
        help="set a track group: percussion or melodic (repeatable)",
    )
    serve = commands.add_parser("serve", help="serve a session to the local workbench")
    source = serve.add_mutually_exclusive_group(required=True)
    source.add_argument("--session", type=Path, help="session directory (inputs stay read only)")
    source.add_argument("--demo", action="store_true", help="serve a temporary synthetic demo")
    serve.add_argument("--host", default=DEFAULT_HOST, help=f"bind address ({DEFAULT_HOST})")
    serve.add_argument("--port", type=_port, default=DEFAULT_PORT, help=f"port ({DEFAULT_PORT}, 0 picks one)")
    serve.add_argument("--quiet", action="store_true", help="hide request logs")
    serve.add_argument(
        "--allow-host", action="append", default=[], metavar="HOST",
        help="also accept this Host header name, for example a reverse proxy name (repeatable)",
    )
    serve.add_argument(
        "--kit-dir", type=Path,
        help=f"CSE Kit directory (default: ${KIT_DIR_ENV}, else the checkout's vendor/cse-kit)",
    )
    wav = commands.add_parser("bake-wav", help="render MIDI, stems and Punch-in FX to a stereo WAV")
    wav.add_argument("--session", type=Path, help="session directory; output defaults to renders/")
    wav.add_argument("--input", type=Path, help="source MIDI file (read only)")
    wav.add_argument("--log", type=Path, help="JSONL edit log")
    wav.add_argument("--output", type=Path, help="WAV file to write")
    wav.add_argument("--sample-rate", type=_sample_rate, default=DEFAULT_SAMPLE_RATE)
    wav.add_argument("--bpm", type=float, help="tempo without --session (default: input tempo or 120)")
    wav.add_argument(
        "--group", type=_group_option, action="append", default=[], metavar="TRACK=GROUP",
        help="set a track group without --session (repeatable)",
    )
    args = parser.parse_args(argv)
    try:
        if args.command == "check-provenance":
            if args.self_test:
                run_self_test()
                print("Provenance self-test passed")
            findings = scan_repository(args.root, scan_commits=not args.no_commits)
            if findings:
                for finding in findings:
                    print(finding, file=sys.stderr)
                return 1
            print("Provenance check passed")
            return 0
        if args.command == "bake-midi":
            print(json.dumps(_bake(args), sort_keys=True))
            return 0
        if args.command == "bake-wav":
            print(json.dumps(_bake_wav(args), sort_keys=True))
            return 0
        if args.command == "serve":
            return _serve(args)
        ops = load_ops(args.path)
        notes, spans = apply_ops_full([], ops)
        if args.command == "validate-log":
            print(f"Valid log ({len(ops)} operations)")
        else:
            state: dict[str, object] = {
                "note_count": len(notes),
                "state_digest": state_digest(notes, spans),
                "notes": [asdict(note) for note in notes],
            }
            if spans:
                state["fx_span_count"] = len(spans)
                state["fx_spans"] = [span.to_dict() for span in spans]
            print(json.dumps(state, sort_keys=True))
        return 0
    except (OSError, ValueError) as exc:
        print(f"music-lab: {exc}", file=sys.stderr)
        return 1
