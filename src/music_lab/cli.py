"""Command line interface for Music Lab."""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from .edit_log import apply_ops_full, load_ops, state_digest
from .fx_spec import GROUPS
from .midi_io import MidiDocument, read_midi, tempo_from_bpm, write_midi
from .provenance import run_self_test, scan_repository
from .punch_fx import evaluate_punch_fx, infer_track_groups


def _group_option(text: str) -> tuple[str, str]:
    track, separator, group = text.rpartition("=")
    if not separator or not track.strip() or group not in GROUPS:
        raise argparse.ArgumentTypeError("expected Track=percussion or Track=melodic")
    return track, group


def _bake(args: argparse.Namespace) -> dict[str, object]:
    ops = load_ops(args.log)
    source = read_midi(args.input) if args.input else None
    if source and args.output.resolve() == args.input.resolve():
        raise ValueError("output must not replace the input MIDI file")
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
