"""Command line interface for Music Lab."""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from .edit_log import apply_ops, load_ops, state_digest
from .provenance import run_self_test, scan_repository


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
        ops = load_ops(args.path)
        notes = apply_ops([], ops)
        if args.command == "validate-log":
            print(f"Valid log ({len(ops)} operations)")
        else:
            print(
                json.dumps(
                    {
                        "note_count": len(notes),
                        "state_digest": state_digest(notes),
                        "notes": [asdict(note) for note in notes],
                    },
                    sort_keys=True,
                )
            )
        return 0
    except (OSError, ValueError) as exc:
        print(f"music-lab: {exc}", file=sys.stderr)
        return 1
