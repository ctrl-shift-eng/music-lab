"""Atomic file replacement through an exclusive temporary file.

Every export goes to a fresh, randomly named sibling file that is created
with O_CREAT | O_EXCL (and O_NOFOLLOW where the platform has it), so a
planted symbolic link or a concurrent writer is never followed or shared.
The finished file is renamed over the target, so a reader sees the old
bytes or the new bytes and never a truncated file. A hard link to the old
target keeps the old bytes, because the rename replaces only the name.

The new file keeps the permission bits of the regular file it replaces, so
a private 0o600 file stays private. A new file gets 0o666 less the process
umask, like open() would give it.
"""

import os
import stat
import tempfile
import threading
from pathlib import Path

_UMASK_LOCK = threading.Lock()


def current_umask() -> int:
    """The process umask, read without changing it where the platform allows."""
    try:
        with open("/proc/self/status", encoding="ascii") as status:
            for line in status:
                if line.startswith("Umask:"):
                    return int(line.split()[1], 8)
    except (OSError, ValueError, IndexError):
        pass
    # os.umask is the only portable reader and it sets the mask too; the
    # lock keeps two writers here from probing at once.
    with _UMASK_LOCK:
        mask = os.umask(0o077)
        os.umask(mask)
    return mask


def target_mode(target: Path) -> int:
    """Mode bits for a file that replaces target."""
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        info = None
    if info is not None and stat.S_ISREG(info.st_mode):
        return stat.S_IMODE(info.st_mode)
    return 0o666 & ~current_umask()


def replace_bytes(path: str | Path, data: bytes) -> None:
    """Write data to an exclusive sibling temporary file, then rename it over path."""
    target = Path(path)
    mode = target_mode(target)
    descriptor, temporary = tempfile.mkstemp(
        dir=target.parent, prefix=f".{target.name}.", suffix=".tmp"
    )
    replaced = False
    try:
        with os.fdopen(descriptor, "wb") as handle:
            if hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), mode)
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
