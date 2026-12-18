"""Pin a CSE Kit release tarball into vendor/cse-kit as a runtime subset.

Usage: python3 scripts/pin_cse_kit.py <cse-kit-X.Y.Z.tgz> [--sha256 <hex>]

The kit's pin command copies the whole release. Music Lab is a public
repository, so this script then drops the reference pages (examples/,
guide/, standalone/), which carry internal sample data, and removes them
from cse-kit.lock.json. `cse-kit check vendor/cse-kit` still verifies every
remaining file. The pin runs from a temporary directory with a bare tarball
name, so no local path reaches the lock file.
"""

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "vendor" / "cse-kit"
LOCK = "cse-kit.lock.json"
OMITTED = ("examples", "guide", "standalone")


def prune(target: Path) -> int:
    """Remove the omitted directories and their lock entries; returns the file count."""
    lock_path = target / LOCK
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    for name in OMITTED:
        shutil.rmtree(target / name, ignore_errors=True)
    files = {
        rel: meta for rel, meta in lock["files"].items() if rel.split("/", 1)[0] not in OMITTED
    }
    lock["files"] = files
    lock["fileCount"] = len(files)
    lock["omitted"] = [f"{name}/" for name in OMITTED]
    lock_path.write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")
    return len(files)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("tgz", type=Path, help="release tarball, cse-kit-X.Y.Z.tgz")
    parser.add_argument("--sha256", help="expected SHA-256 of the tarball")
    args = parser.parse_args(argv)
    data = args.tgz.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if args.sha256 and digest != args.sha256.lower():
        print(f"SHA-256 mismatch: {digest}", file=sys.stderr)
        return 1
    with TemporaryDirectory(prefix="cse-kit-pin-") as temporary:
        work = Path(temporary)
        tgz = work / args.tgz.name
        tgz.write_bytes(data)
        with tarfile.open(tgz) as archive:
            archive.extractall(work / "release", filter="data")
        (cli,) = (work / "release").glob("*/bin/cse-kit.mjs")
        if TARGET.exists():
            shutil.rmtree(TARGET)
        subprocess.run(
            ["node", str(cli), "pin", str(TARGET), "--from", tgz.name], cwd=work, check=True
        )
    count = prune(TARGET)
    subprocess.run(["node", str(TARGET / "bin" / "cse-kit.mjs"), "check", str(TARGET)], check=True)
    print(f"Pinned {count} runtime files; omitted {', '.join(OMITTED)}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
