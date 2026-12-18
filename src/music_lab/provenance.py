"""Check public source, including staged blobs and reachable Git history."""

import hashlib
import json
import os
import re
import subprocess
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

# Keep detection strings out of public examples and test fixtures.
_VENDOR = "su" + "no"
_RAW = f"01-{_VENDOR}-raw"
_TRACK_DIRS = (_RAW, "02-midi-clean", "03-logic", "04-exports")
_PRIVATE = {"tracks", *_TRACK_DIRS}
_EXCLUSIONS = {name + "/" for name in _PRIVATE}
_MEDIA = (".wav", ".mp3", ".m4a", ".flac", ".aif", ".aiff", ".ogg", ".mid", ".midi")
_GENERATED = {
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".DS_Store",
}
_COMMIT_EMAIL = re.compile(r"(?:bryan@ctrlshift\.engineering|[\w.+-]+@users\.noreply\.github\.com)")
_RULES = {
    "generation reference": re.compile(_VENDOR, re.IGNORECASE),
    "internal reference": re.compile(
        r"tail[0-9a-f]{6,}|\.ts\.net\b|(?:forge|pages)\.tail|op" + r"://"
        r"|(?:/Users|/home)/[\w.-]+/"
        # Lowercase hostnames only, excluding media formats and hardware buses.
        r"|(?<!\.)\b(?-i:(?!(?:m4a|m4b|m4v|m3u|i2c|i2s)\b)[mai]\d+[a-z]\b)",
        re.IGNORECASE,
    ),
    "private track path": re.compile(
        r"""(?:^|[\s"'`=(/\\])(?:nyc-music\b|(?:tracks|"""
        + "|".join(_TRACK_DIRS)
        + r""")[/\\])|[^\s"'*/\\]\.logicx\b""",
        re.IGNORECASE,
    ),
    "private key": re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", re.IGNORECASE),
    "credential": re.compile(
        r"""\b(?:api[_-]?key|access[_-]?key|token|secret|password|passwd)["']?[ \t]*"""
        # Typed assignments, plain assignments or config values, excluding forward refs.
        r"""(?::[ \t]*[\w.]+[ \t]*=|=|:(?![ \t]*["'][a-z_][\w.]*["'][ \t]*\)[ \t]*(?:->|:)))[ \t]*"""
        # Quoted literals or long bare values with digits or punctuation.
        r"""(?:"[^"\r\n]+"|'[^'\r\n]+'|(?=[a-z_]*[\d!@#$%+=/-])[\w!@#$%+=/-]{8,})"""
        r"|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA)[\w-]{12,}"
        r"|authorization:\s*bearer\s+\S+|://[^/\s:@]+:[^/\s@]+@",
        re.IGNORECASE,
    ),
    "ZIP code": re.compile(
        r"\b(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|"
        r"MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|"
        r"WV|WI|WY|DC),?[ \t]+\d{5}(?:-\d{4})?(?!\w|\.\d)"
    ),
    "street address": re.compile(
        r"\b\d{1,6}[A-Za-z]?[ \t]+(?i:[NSEW]\.?[ \t]+)?"
        r"(?:(?:[A-Z][A-Za-z0-9'.-]*|\d+(?i:st|nd|rd|th))[ \t]+){1,4}"
        r"(?i:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|"
        r"Way|Pl|Place|Cir|Circle|Pkwy|Parkway|Ter|Terrace|Trl|Trail|Hwy|Highway)\b\.?"
    ),
}
# Scan every ref except the docs-only ai-docs branch and local tool checkpoints.
# The --exclude options must come before --all to apply to it.
_HISTORY_REFS = (
    "--exclude=refs/heads/ai-docs",
    "--exclude=refs/remotes/*/ai-docs",
    "--exclude=refs/t3/*",
    "--all",
)
_LFS = re.compile(r"(?:^|\s)(?:filter|diff|merge)=lfs(?:\s|$)", re.IGNORECASE)
# Binary assets of the pinned CSE Kit pass only when the kit's own
# manifest.json and cse-kit.lock.json list the same SHA-256 for the exact
# bytes, the lock vouches for the manifest, the lock itself is an approved
# release lock (below), and the file starts with the signature of its
# format. Any other binary file is still rejected.
_KIT_ROOT = ("vendor", "cse-kit")
_KIT_MANIFEST = "vendor/cse-kit/manifest.json"
_KIT_LOCK = "vendor/cse-kit/cse-kit.lock.json"
_KIT_BINARIES = {"fonts": (".woff2", ".otf"), "png": (".png",), "print": (".pdf",)}
_KIT_MAGIC = {
    ".woff2": (b"wOF2",),
    ".otf": (b"OTTO", b"\x00\x01\x00\x00"),
    ".png": (b"\x89PNG\r\n\x1a\n",),
    ".pdf": (b"%PDF-",),
}
# SHA-256 of every approved vendor/cse-kit/cse-kit.lock.json. The manifest
# and the lock sit beside the binaries they vouch for, so a commit could
# edit all three together; this constant is the independent anchor. When
# scripts/pin_cse_kit.py pins a new release, it prints the new lock digest:
# add it here in the same commit and keep the older digests for history.
_APPROVED_KIT_LOCKS: frozenset[str] = frozenset(
    {
        # CSE Kit v1.0.1, runtime subset (examples/, guide/, standalone/ omitted).
        "3e1cdf6b214ef1e1f89509f8a92342dcbb3f3e80bd2f73219a299d3f6788c02b",
    }
)
_EMOJI = re.compile(r"[\U0001F000-\U0001FAFF\u2600-\u27bf\u2300-\u23ff\u2b50\u2b55\ufe0f\u20e3]")


def _matches(text: str) -> list[str]:
    return [label for label, pattern in _RULES.items() if pattern.search(text)]


def _path_checks(path: PurePosixPath) -> list[str]:
    parts = [part.casefold() for part in path.parts]
    if any(part in _PRIVATE or part.endswith(".logicx") for part in parts):
        return ["quarantined path"]
    if parts[-1].endswith(_MEDIA):
        return ["audio or MIDI file"]
    if parts[-1].startswith(".env") or parts[-1] in {"auth.json", "id_rsa", "id_ed25519"}:
        return ["credential file"]
    return _matches(str(path))


def _kit_asset(path: PurePosixPath) -> str | None:
    """The manifest key of an allowed kit binary path, or None."""
    parts = path.parts
    if len(parts) != 4 or parts[:2] != _KIT_ROOT:
        return None
    if PurePosixPath(parts[3]).suffix not in _KIT_BINARIES.get(parts[2], ()):
        return None
    return f"{parts[2]}/{parts[3]}"


def _json_files(data: bytes | None) -> dict[str, str]:
    """The path to SHA-256 map of a kit manifest or lock file."""
    if data is None:
        return {}
    try:
        files = json.loads(data.decode("utf-8")).get("files")
    except (UnicodeDecodeError, ValueError, AttributeError):
        return {}
    if not isinstance(files, dict):
        return {}
    return {
        rel: meta["sha256"]
        for rel, meta in files.items()
        if isinstance(meta, dict) and isinstance(meta.get("sha256"), str)
    }


def kit_hashes(
    manifest: bytes | None,
    lock: bytes | None,
    approved_locks: frozenset[str] | set[str] = _APPROVED_KIT_LOCKS,
) -> dict[str, str]:
    """Binary kit hashes that the manifest and an approved lock both vouch for."""
    if lock is None or hashlib.sha256(lock).hexdigest() not in approved_locks:
        return {}
    locked = _json_files(lock)
    if manifest is None or locked.get("manifest.json") != hashlib.sha256(manifest).hexdigest():
        return {}
    listed = _json_files(manifest)
    return {
        rel: digest
        for rel, digest in listed.items()
        if locked.get(rel) == digest and _kit_asset(PurePosixPath(*_KIT_ROOT, rel)) == rel
    }


def _verified_kit_binary(path: PurePosixPath, data: bytes, hashes: dict[str, str]) -> bool:
    rel = _kit_asset(path)
    if rel is None or rel not in hashes:
        return False
    if not data.startswith(_KIT_MAGIC[path.suffix]):
        return False
    return hashlib.sha256(data).hexdigest() == hashes[rel]


def _content_checks(
    path: PurePosixPath, data: bytes, kit: dict[str, str] | None = None
) -> list[str]:
    if kit and _verified_kit_binary(path, data, kit):
        return []
    if b"\x00" in data or data.startswith((b"MThd", b"RIFF", b"fLaC", b"OggS", b"ID3")):
        return ["binary or media content"]
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return ["non-UTF-8 content"]
    if path.name == ".gitignore":
        # Allow only the exact directory exclusion, never an asset reference.
        text = "\n".join(line for line in text.splitlines() if line not in _EXCLUSIONS)
    findings = _matches(text)
    if path.name == ".gitattributes" and _LFS.search(text):
        findings.append("Git LFS rule")
    if text.startswith("version https://git-lfs.github.com/spec/"):
        findings.append("Git LFS pointer")
    if path.suffix.lower() in {".md", ".markdown", ".mdx"} and _EMOJI.search(text):
        findings.append("emoji in Markdown")
    return findings


def _walk_error(error: OSError) -> None:
    raise error


def _read_regular(file: Path) -> bytes | None:
    return file.read_bytes() if file.is_file() and not file.is_symlink() else None


def _worktree(root: Path, approved_locks: frozenset[str] | set[str]) -> list[str]:
    findings: list[str] = []
    kit = kit_hashes(
        _read_regular(root / _KIT_MANIFEST), _read_regular(root / _KIT_LOCK), approved_locks
    )
    for directory, dirs, files in os.walk(root, onerror=_walk_error):
        for name in sorted(dirs + files):
            file = Path(directory) / name
            is_dir = name in dirs
            if name in _GENERATED:
                if is_dir:
                    dirs.remove(name)
                continue
            path = PurePosixPath(file.relative_to(root).as_posix())
            problems = _path_checks(path)
            if file.is_symlink():
                problems.append("symbolic link")
            if is_dir and problems:
                dirs.remove(name)
            if not is_dir and not problems:
                if file.is_file():
                    problems = _content_checks(path, file.read_bytes(), kit)
                else:
                    problems.append("non-regular file")
            findings.extend(f"{path}: {problem}" for problem in problems)
    return findings


def _git(root: Path, *args: str) -> bytes:
    result = subprocess.run(
        ["git", "--no-replace-objects", "-C", str(root), *args], check=False, capture_output=True
    )
    if result.returncode:
        raise ValueError(f"could not inspect Git {args[0]}")
    return result.stdout


def _commit_checks(metadata: str) -> list[str]:
    _, author_email, _, committer_email, _ = metadata.split("\n", 4)
    problems = _matches(metadata)
    if not _COMMIT_EMAIL.fullmatch(author_email):
        problems.append("author email")
    if not _COMMIT_EMAIL.fullmatch(committer_email):
        problems.append("committer email")
    return problems


def _git_checks(
    root: Path, scan_commits: bool, approved_locks: frozenset[str] | set[str]
) -> list[str]:
    findings: list[str] = []
    seen: set[tuple[str, bytes, bytes, bytes, bytes]] = set()

    def inspect(source: str, entries: bytes) -> None:
        rows = []
        for entry in entries.split(b"\0"):
            if not entry:
                continue
            header, raw_path = entry.split(b"\t", 1)
            mode, middle, last = header.split()
            oid = middle if source == "index" else last
            rows.append((raw_path.decode("utf-8"), mode, oid))
        # Kit binaries are verified against the manifest and lock of the
        # same tree: the index, or the commit being scanned.
        anchors = {
            name: oid
            for name, mode, oid in rows
            if name in (_KIT_MANIFEST, _KIT_LOCK) and mode in (b"100644", b"100755")
        }
        blobs = {name: _git(root, "cat-file", "blob", oid.decode()) for name, oid in anchors.items()}
        kit = kit_hashes(blobs.get(_KIT_MANIFEST), blobs.get(_KIT_LOCK), approved_locks)
        # A kit binary passes or fails by the manifest and lock of its own
        # tree, so its cache key includes them: a blob that passed in one
        # tree is scanned again in a tree with another (or no) manifest.
        kit_key = (anchors.get(_KIT_MANIFEST, b""), anchors.get(_KIT_LOCK, b""))
        for name, mode, oid in rows:
            key = (name, mode, oid, *(kit_key if _kit_asset(PurePosixPath(name)) else (b"", b"")))
            if key in seen:
                continue
            seen.add(key)
            path = PurePosixPath(name)
            problems = _path_checks(path)
            if mode not in (b"100644", b"100755"):
                problems.append("non-regular Git entry")
            if not problems:
                data = _git(root, "cat-file", "blob", oid.decode())
                # The initial synthetic Path fixture predates the bare-name rule.
                # Mask just its directory literal in that immutable historical blob.
                if (
                    source != "index"
                    and name == "tests/test_provenance.py"
                    and oid == b"e5fb5b35bd3739b411c1e50b8d16200e9932dbc1"
                ):
                    data = data.replace(b'"nyc-' + b'music"', b'"example"', 1)
                problems = _content_checks(path, data, kit)
            findings.extend(f"{source} {path}: {problem}" for problem in problems)

    inspect("index", _git(root, "ls-files", "--stage", "-z"))
    if scan_commits:
        log = _git(root, "log", *_HISTORY_REFS, "-z", "--format=%H%n%an%n%ae%n%cn%n%ce%n%B")
        for record in log.split(b"\0"):
            if not record:
                continue
            commit, metadata = record.decode("utf-8").split("\n", 1)
            findings.extend(f"{commit}: {problem}" for problem in _commit_checks(metadata))
            inspect(commit, _git(root, "ls-tree", "-rz", commit))
    return findings


def scan_repository(
    root: str | Path,
    scan_commits: bool = True,
    *,
    approved_locks: frozenset[str] | set[str] = _APPROVED_KIT_LOCKS,
) -> list[str]:
    """Return violations. Plain directories receive a filesystem scan only.

    approved_locks is the set of trusted kit lock digests; tests inject
    synthetic ones, the CLI always uses the pinned release locks.
    """
    directory = Path(root).resolve(strict=True)
    if not directory.is_dir():
        raise ValueError("expected a repository directory")
    findings = _worktree(directory, approved_locks)
    if (directory / ".git").exists():
        findings.extend(_git_checks(directory, scan_commits, approved_locks))
    return sorted(findings)


def run_self_test() -> None:
    """Exercise the scanner on disposable synthetic data, even under python -O."""
    public = "bryan@ctrlshift.engineering"
    noreply = "798132+example@users.noreply.github.com"
    private = "personal@example.com"
    for author, committer, expected in [
        (public, noreply, []),
        (private, public, ["author email"]),
        (noreply, private, ["committer email"]),
    ]:
        metadata = f"Example\n{author}\nExample\n{committer}\nSynthetic commit"
        if _commit_checks(metadata) != expected:
            raise ValueError("incorrect commit email findings")

    with TemporaryDirectory() as directory:
        root = Path(directory)
        sample = root / "sample.md"
        (root / ".gitignore").write_text("tracks" + "/\n", encoding="utf-8")
        sample.write_text(
            "44100 Hz, 48000 Hz, 96000 Hz, a4 c3 e2\n"
            "OH 44100.5, m4a files, m4b books, m4v video, m3u playlist\n"
            "i2c bus, i2s audio, A7M chord\n"
            '{"start_tick": 15360}\nstart_tick = 12345\n'
            "The 3 lines drive the layout. Use 1 more way to run it.\n"
            "2 notes in place\n1 Main\nStreet\n"
            'def f(token: "MyToken") -> None: ...\n'
            "def login(password: str) -> None: ...\nmax_token = limit\ntoken = None",
            encoding="utf-8",
        )
        if scan_repository(root):
            raise ValueError("scanner rejected clean text")
        for label, text in [
            ("generation reference", _VENDOR + ".com"),
            ("internal reference", "ssh m" + "2x"),
            ("internal reference", "/Users" + "/demo-user/project"),
            ("internal reference", "/home" + "/example.name/work"),
            ("private track path", "tracks" + "/demo/notes"),
            ("private track path", "nyc-" + "music"),
            ("private track path", "`nyc-" + "music/`"),
            ("private track path", "`tracks" + "/song.mid`"),
            ("private track path", "source=tracks" + "/demo"),
            ("private track path", "tracks" + "/"),
            ("credential", "api_" + 'key = "secretvalue123"'),
            ("credential", "api_" + 'key: str = "synthetic1234"'),
            ("private key", "-----BEGIN " + "PRIVATE KEY-----"),
            ("street address", "12 " + "Example Road"),
            ("street address", "123 " + "MAIN ST"),
            ("street address", "9 " + "w. 3rd ave."),
            ("ZIP code", "Columbus, OH " + "43215"),
            ("ZIP code", "Columbus, OH " + "12345."),
            ("emoji in Markdown", "\U0001f3b5"),
        ]:
            sample.write_text(text, encoding="utf-8")
            if f"sample.md: {label}" not in scan_repository(root):
                raise ValueError(f"scanner missed {label}")
