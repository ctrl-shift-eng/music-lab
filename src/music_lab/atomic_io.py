"""Atomic file replacement through an exclusive temporary file.

Every export goes to a fresh, randomly named sibling file that is created
with O_CREAT | O_EXCL (and O_NOFOLLOW where the platform has it), so a
planted symbolic link or a concurrent writer is never followed or shared.
The finished file is renamed over the target, so a reader sees the old
bytes or the new bytes and never a truncated file. A hard link to the old
target keeps the old bytes, because the rename replaces only the name.
"""

import os
import tempfile
from pathlib import Path

FILE_MODE = 0o644


def replace_bytes(path: str | Path, data: bytes) -> None:
    """Write data to an exclusive sibling temporary file, then rename it over path."""
    target = Path(path)
    descriptor, temporary = tempfile.mkstemp(
        dir=target.parent, prefix=f".{target.name}.", suffix=".tmp"
    )
    replaced = False
    try:
        with os.fdopen(descriptor, "wb") as handle:
            if hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), FILE_MODE)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target)
        replaced = True
    finally:
        if not replaced:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
