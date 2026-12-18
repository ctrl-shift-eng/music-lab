"""The local Music Lab HTTP API and static workbench server.

It binds to 127.0.0.1 by default. Every error is a JSON object with an
"error" field and never a stack trace.

The server has no authentication. On every bind it accepts only Host
headers it knows: the loopback names, a concrete bind address, and names
added with allowed_hosts (--allow-host). That blocks DNS rebinding. A
mutation (any method but GET and HEAD) with an Origin header must come from
one of those host names too, so another site cannot post edits through a
user's browser. A loopback or bind-address Origin must also name this
server's port, so a dev server on another local port cannot post either.
"""

import json
import mimetypes
import os
import shutil
import socket
import sys
import threading
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .edit_log import EditOp
from .fx_spec import SPEC
from .session import DigestConflict, LocalSession
from .wav_render import DEFAULT_SAMPLE_RATE

API_VERSION = "0.2.0-dev"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_BODY_BYTES = 2 * 1024 * 1024
WEB_ROOT = Path(__file__).resolve().parent / "web"
# The pinned CSE Kit lives at the repository root, beside src/.
KIT_ROOT = Path(__file__).resolve().parents[2] / "vendor" / "cse-kit"
KIT_DIR_ENV = "MUSIC_LAB_KIT_DIR"
KIT_PREFIX = "/vendor/cse-kit/"
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
WILDCARD_HOSTS = frozenset({"", "0.0.0.0", "::"})
_SAFE_METHODS = ("GET", "HEAD")
_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".otf": "font/otf",
    ".png": "image/png",
    ".pdf": "application/pdf",
    ".mid": "audio/midi",
    ".wav": "audio/wav",
}


_ROUTES = (
    ("/api/health", "GET", "_health"),
    ("/api/spec", "GET", "_spec"),
    ("/api/session", "GET", "_session"),
    ("/api/stems/", "GET", "_stem"),
    ("/api/renders/", "GET", "_render"),
    ("/api/ops", "POST", "_ops"),
    ("/api/groups", "POST", "_groups"),
    ("/api/bake/midi", "POST", "_bake_midi"),
    ("/api/bake/wav", "POST", "_bake_wav"),
)


class ApiError(Exception):
    def __init__(self, status: HTTPStatus, message: str, **extra: object) -> None:
        super().__init__(message)
        self.status = status
        self.extra = extra


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate JSON field")
    return data


def is_loopback(host: str) -> bool:
    return host.strip("[]") in LOOPBACK_HOSTS


def resolve_kit_root(
    override: str | Path | None = None, environ: Mapping[str, str] | None = None
) -> Path:
    """The CSE Kit directory: the override, then MUSIC_LAB_KIT_DIR, then the checkout's kit."""
    if override is not None and str(override).strip():
        return Path(override).expanduser()
    value = (os.environ if environ is None else environ).get(KIT_DIR_ENV, "").strip()
    return Path(value).expanduser() if value else KIT_ROOT


def kit_available(root: Path) -> bool:
    """True when root holds the kit stylesheet the workbench loads."""
    return (root / "css" / "cse-kit.css").is_file()


def _host_name(header: str) -> str:
    """The host part of a Host header, without the port."""
    if header.startswith("["):
        return header[1 : header.find("]")] if "]" in header else header
    return header.rsplit(":", 1)[0] if header.count(":") == 1 else header


def _normal_host(host: str) -> str:
    return host.strip().strip("[]").rstrip(".").lower()


def _host_port(text: str) -> tuple[str, int | None]:
    """Split "name", "name:port", "[v6]" or "[v6]:port" into (normal name, port)."""
    text = text.strip()
    if text.startswith("[") and "]" in text:
        end = text.find("]")
        name, rest = text[1:end], text[end + 1 :]
    elif text.count(":") == 1:
        name, rest = text.split(":")[0], ":" + text.split(":")[1]
    else:
        name, rest = text, ""
    port: int | None = None
    if rest:
        if not rest.startswith(":") or not rest[1:].isdigit() or not 0 < int(rest[1:]) < 65536:
            raise ValueError(f"invalid allowed host: {text!r}")
        port = int(rest[1:])
    return _normal_host(name), port


@dataclass(frozen=True)
class OriginRule:
    """The Origin ports one --allow-host name accepts.

    allow_standard is set by a portless entry: the standard ports (80, 443)
    and this server's port. ports are the ports entries name explicitly.
    A portless entry never drops a port another entry names.
    """

    allow_standard: bool = False
    ports: frozenset[int] = frozenset()


def allowed_origin_ports(extra: Iterable[str] = ()) -> dict[str, OriginRule]:
    """Per --allow-host name, the Origin ports it accepts."""
    standard: dict[str, bool] = {}
    ports: dict[str, set[int]] = {}
    for host in extra:
        name, port = _host_port(host)
        standard.setdefault(name, False)
        ports.setdefault(name, set())
        if port is None:
            standard[name] = True
        else:
            ports[name].add(port)
    return {name: OriginRule(standard[name], frozenset(ports[name])) for name in standard}


def allowed_host_names(bind_host: str, extra: Iterable[str] = ()) -> frozenset[str]:
    """Host header names a server accepts: loopback, a concrete bind address, extras."""
    names = set(LOOPBACK_HOSTS)
    bound = _normal_host(bind_host)
    if bound not in WILDCARD_HOSTS:
        names.add(bound)
    for host in extra:
        name = _normal_host(_host_name(host.strip()))
        if not name or name in WILDCARD_HOSTS:
            raise ValueError(f"invalid allowed host: {host!r}")
        names.add(name)
    return frozenset(names)


class MusicLabServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(
        self, session: LocalSession, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT,
        *, quiet: bool = False, web_root: Path = WEB_ROOT, kit_root: Path | None = None,
        allowed_hosts: Iterable[str] = (),
    ) -> None:
        allowed_hosts = list(allowed_hosts)
        self.allowed_hosts = allowed_host_names(host, allowed_hosts)
        self.origin_ports = allowed_origin_ports(allowed_hosts)
        bound = _normal_host(host)
        self.local_hosts = LOOPBACK_HOSTS | ({bound} if bound not in WILDCARD_HOSTS else set())
        if ":" in host:
            self.address_family = socket.AF_INET6
        super().__init__((host, port), MusicLabHandler)
        self.session = session
        self.lock = threading.RLock()
        self.quiet = quiet
        self.web_root = web_root.resolve()
        self.kit_root = (resolve_kit_root() if kit_root is None else kit_root).resolve()
        self.bind_host = host

    def handle_error(self, request: object, client_address: object) -> None:
        """Stay quiet when a browser drops a keep-alive connection."""
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)

    @property
    def port(self) -> int:
        return self.server_address[1]

    @property
    def wildcard(self) -> bool:
        """True when the server listens on every interface (0.0.0.0 or ::)."""
        return _normal_host(self.bind_host) in WILDCARD_HOSTS

    @property
    def url(self) -> str:
        """A URL that answers: wildcard binds print the loopback address."""
        host = self.bind_host
        if self.wildcard:
            host = "::1" if ":" in host else "127.0.0.1"
        host = f"[{host.strip('[]')}]" if ":" in host else host
        return f"http://{host}:{self.port}/"

    def origin_allowed(self, origin: str) -> bool:
        """True when a mutation's Origin names this server.

        A loopback or bind-address Origin must use this server's port, or a
        port an --allow-host entry names for it explicitly. Any other
        --allow-host name with a port must match it exactly; without one,
        the standard ports (80, 443) and this server's port are allowed.
        """
        try:
            parts = urlsplit(origin.strip())
            name, port = parts.hostname, parts.port
        except ValueError:
            return False
        if parts.scheme not in ("http", "https") or not name:
            return False
        host = _normal_host(name)
        if port is None:
            port = 443 if parts.scheme == "https" else 80
        rule = self.origin_ports.get(host, OriginRule())
        if host in self.local_hosts:
            # A loopback or bind name keeps this server's port: a portless
            # --allow-host localhost never opens port 80 or 443 to it.
            return port == self.port or port in rule.ports
        if rule.allow_standard and port in (80, 443, self.port):
            return True
        return port in rule.ports


class MusicLabHandler(BaseHTTPRequestHandler):
    server: MusicLabServer
    server_version = "MusicLab/" + API_VERSION
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # Plumbing.

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        if not self.server.quiet:
            super().log_message(format, *args)

    def _headers(self, status: HTTPStatus, content_type: str, length: int) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()

    def _json(self, status: HTTPStatus, data: object) -> None:
        body = json.dumps(data, sort_keys=True, ensure_ascii=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(body))
        if self.command != "HEAD":
            self.wfile.write(body)

    def _file(self, path: Path, content_type: str, disposition: str | None = None) -> None:
        with path.open("rb") as source:
            size = path.stat().st_size
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if disposition:
                self.send_header("Content-Disposition", disposition)
            self.end_headers()
            if self.command != "HEAD":
                shutil.copyfileobj(source, self.wfile, 1 << 16)

    def _error(self, status: HTTPStatus, message: str, **extra: object) -> None:
        self._json(status, {"error": message, **extra})

    def _dispatch(self) -> None:
        try:
            self._check_host()
            self._route(urlsplit(self.path).path)
        except ApiError as exc:
            if self.command not in _SAFE_METHODS:
                self.close_connection = True  # The body may be unread.
            self._error(exc.status, str(exc), **exc.extra)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # noqa: BLE001 - never leak a stack trace to a client.
            self.close_connection = True
            self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "internal error")

    def _route(self, path: str) -> None:
        matched = [
            (prefix, method, name)
            for prefix, method, name in _ROUTES
            if path == prefix or (prefix.endswith("/") and path.startswith(prefix) and path != prefix)
        ]
        # HEAD runs the GET handler; _json and _file send headers only.
        command = "GET" if self.command == "HEAD" else self.command
        for prefix, method, name in matched:
            if method == command:
                getattr(self, name)(path[len(prefix) :] if prefix.endswith("/") else "")
                return
        if matched:
            raise ApiError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")
        if path == "/api" or path.startswith("/api/"):
            raise ApiError(HTTPStatus.NOT_FOUND, "not found")
        if command != "GET":
            raise ApiError(HTTPStatus.METHOD_NOT_ALLOWED, "method not allowed")
        if path.startswith(KIT_PREFIX):
            self._static_file(self.server.kit_root, path[len(KIT_PREFIX) :], index=False)
        else:
            self._static_file(self.server.web_root, path, index=True)

    def _check_host(self) -> None:
        """Refuse unknown Host names on every bind (DNS rebinding), and
        cross-origin mutations: an Origin header must name an allowed host."""
        allowed = self.server.allowed_hosts
        header = self.headers.get("Host", "")
        if _normal_host(_host_name(header)) not in allowed:
            raise ApiError(HTTPStatus.FORBIDDEN, "host not allowed")
        origin = self.headers.get("Origin")
        if origin is not None and self.command not in _SAFE_METHODS:
            if not self.server.origin_allowed(origin):
                raise ApiError(HTTPStatus.FORBIDDEN, "origin not allowed")

    def _body(self) -> dict[str, object]:
        kind = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        length_text = self.headers.get("Content-Length")
        if length_text is None:
            self.close_connection = True
            raise ApiError(HTTPStatus.LENGTH_REQUIRED, "Content-Length required")
        try:
            length = int(length_text)
        except ValueError:
            self.close_connection = True
            raise ApiError(HTTPStatus.BAD_REQUEST, "invalid Content-Length") from None
        if length < 0:
            self.close_connection = True
            raise ApiError(HTTPStatus.BAD_REQUEST, "invalid Content-Length")
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            raise ApiError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "request body too large")
        raw = self.rfile.read(length)
        if kind != "application/json":
            raise ApiError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "use Content-Type: application/json")
        if not raw.strip():
            return {}
        try:
            data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
        except (UnicodeDecodeError, ValueError):
            raise ApiError(HTTPStatus.BAD_REQUEST, "invalid JSON") from None
        if not isinstance(data, dict):
            raise ApiError(HTTPStatus.BAD_REQUEST, "expected a JSON object")
        return data

    # Methods.

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch()

    do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = do_GET  # noqa: N815

    # GET handlers.

    def _health(self, _: str) -> None:
        self._json(HTTPStatus.OK, {"ok": True, "version": API_VERSION, "demo": self.server.session.demo})

    def _spec(self, _: str) -> None:
        self._json(HTTPStatus.OK, SPEC)

    def _session(self, _: str) -> None:
        with self.server.lock:
            self._json(HTTPStatus.OK, self.server.session.manifest())

    def _stem(self, stem_id: str) -> None:
        try:
            path = self.server.session.stem_file(unquote(stem_id))
        except KeyError:
            raise ApiError(HTTPStatus.NOT_FOUND, "unknown stem") from None
        self._file(path, "audio/wav")

    def _render(self, name: str) -> None:
        filename = unquote(name)
        if "/" in filename or "\\" in filename:
            raise ApiError(HTTPStatus.NOT_FOUND, "unknown render")
        with self.server.lock:
            try:
                path = self.server.session.render_file(filename)
            except KeyError:
                raise ApiError(HTTPStatus.NOT_FOUND, "unknown render") from None
        disposition = f'attachment; filename="{path.name}"'
        self._file(path, _TYPES[path.suffix], disposition)

    def _static_file(self, root: Path, path: str, *, index: bool) -> None:
        """Serve a file inside root. Hidden names, traversal and links out are refused."""
        relative = unquote(path).lstrip("/") or ("index.html" if index else "")
        parts = relative.split("/")
        if (
            "\\" in relative
            or "\x00" in relative
            or any(part in ("", ".", "..") or part.startswith(".") for part in parts)
        ):
            raise ApiError(HTTPStatus.NOT_FOUND, "not found")
        target = root.joinpath(*parts)
        if index and target.is_dir():
            target = target / "index.html"
        try:
            resolved = target.resolve(strict=True)
        except (OSError, RuntimeError):
            raise ApiError(HTTPStatus.NOT_FOUND, "not found") from None
        if not resolved.is_relative_to(root) or not resolved.is_file():
            raise ApiError(HTTPStatus.NOT_FOUND, "not found")
        content_type = _TYPES.get(resolved.suffix) or (
            mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
        )
        self._file(resolved, content_type)

    # POST handlers.

    def _ops(self, _: str) -> None:
        body = self._body()
        if "ops" in body and "op" in body:
            raise ApiError(HTTPStatus.BAD_REQUEST, "send ops or op, not both")
        ops = body.get("ops", [body["op"]] if "op" in body else None)
        if not isinstance(ops, list) or not ops:
            raise ApiError(HTTPStatus.BAD_REQUEST, "expected a non-empty ops list")
        expected = body.get("expected_digest")
        if expected is not None and not isinstance(expected, str):
            raise ApiError(HTTPStatus.BAD_REQUEST, "expected_digest must be a string")
        try:
            parsed = [EditOp.from_dict(op) for op in ops]
        except (ValueError, TypeError) as exc:
            raise ApiError(HTTPStatus.BAD_REQUEST, f"invalid op: {exc}") from None
        with self.server.lock:
            try:
                state = self.server.session.apply_ops(parsed, expected)
            except DigestConflict as exc:
                raise ApiError(
                    HTTPStatus.CONFLICT, "state digest mismatch", state_digest=exc.current
                ) from None
            except ValueError as exc:
                raise ApiError(HTTPStatus.BAD_REQUEST, f"invalid op: {exc}") from None
        self._json(HTTPStatus.OK, state)

    def _groups(self, _: str) -> None:
        body = self._body()
        unknown = set(body) - {"track_groups", "stem_groups"}
        if unknown:
            raise ApiError(HTTPStatus.BAD_REQUEST, f"unknown field: {sorted(unknown)[0]}")
        with self.server.lock:
            try:
                result = self.server.session.set_groups(
                    body.get("track_groups", {}), body.get("stem_groups", {})
                )
            except (ValueError, TypeError) as exc:
                raise ApiError(HTTPStatus.BAD_REQUEST, str(exc)) from None
        self._json(HTTPStatus.OK, result)

    def _name(self, body: dict[str, object]) -> str | None:
        name = body.get("name")
        if name is not None and not isinstance(name, str):
            raise ApiError(HTTPStatus.BAD_REQUEST, "name must be a string")
        return name

    # Bakes copy the state under the session lock and render without any
    # lock, so edits and page loads never wait for a long WAV mix. Each bake
    # writes an exclusive temporary file and renames it into renders/.

    def _bake_midi(self, _: str) -> None:
        body = self._body()
        try:
            result = self.server.session.bake_midi(self._name(body))
        except ValueError as exc:
            raise ApiError(HTTPStatus.BAD_REQUEST, str(exc)) from None
        self._json(HTTPStatus.OK, result)

    def _bake_wav(self, _: str) -> None:
        body = self._body()
        rate = body.get("sample_rate", DEFAULT_SAMPLE_RATE)
        try:
            result = self.server.session.bake_wav(self._name(body), rate)  # type: ignore[arg-type]
        except ValueError as exc:
            raise ApiError(HTTPStatus.BAD_REQUEST, str(exc)) from None
        self._json(HTTPStatus.OK, result)


def make_server(
    session: LocalSession,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    *,
    quiet: bool = False,
    kit_root: Path | None = None,
    allowed_hosts: Iterable[str] = (),
) -> MusicLabServer:
    """A server for session. kit_root defaults to resolve_kit_root().

    allowed_hosts adds Host header names to accept, for example the name a
    reverse proxy forwards, beside the loopback names and a concrete bind address.
    """
    return MusicLabServer(
        session, host, port, quiet=quiet, kit_root=kit_root, allowed_hosts=allowed_hosts
    )
