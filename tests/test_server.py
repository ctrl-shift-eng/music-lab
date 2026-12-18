import http.client
import json
import os
import re
import threading
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from music_lab.server import (
    KIT_DIR_ENV,
    KIT_ROOT,
    MAX_BODY_BYTES,
    WEB_ROOT,
    kit_available,
    make_server,
    resolve_kit_root,
)
from music_lab.session import LocalSession, create_demo_session

from synthetic_wav import wav_bytes


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = TemporaryDirectory()
        cls.root = Path(cls.temp.name) / "session"
        create_demo_session(cls.root)
        (cls.root / "Shaker Perc.wav").write_bytes(wav_bytes([0.1, -0.1] * 400, rate=8000))
        cls.server = make_server(LocalSession(cls.root, demo=True), port=0, quiet=True)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(5)
        cls.temp.cleanup()

    def request(self, method, path, body=None, headers=None, raw=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=10)
        self.addCleanup(connection.close)
        sent = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            sent.setdefault("Content-Type", "application/json")
        connection.request(method, path, body=data, headers=sent)
        response = connection.getresponse()
        payload = response.read()
        return response, payload

    def json(self, method, path, body=None, status=200, **options):
        response, payload = self.request(method, path, body, **options)
        self.assertEqual(response.status, status, payload)
        self.assertTrue(response.getheader("Content-Type").startswith("application/json"))
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        data = json.loads(payload)
        if status >= 400:
            self.assertIsInstance(data["error"], str)
            self.assertNotIn("Traceback", data["error"])
        return data

    def test_health_spec_and_session(self):
        self.assertEqual(self.json("GET", "/api/health"), {"ok": True, "version": "0.2.0-dev", "demo": True})
        spec = self.json("GET", "/api/spec")
        self.assertEqual(len(spec["effects"]), 24)
        session = self.json("GET", "/api/session?x=1")
        for key in (
            "session", "demo", "bpm", "ppq", "time_signature", "total_ticks", "duration_sec", "tracks",
            "stems", "track_groups", "stem_groups", "notes", "fx_spans", "state_digest", "renders",
        ):
            self.assertIn(key, session)
        self.assertEqual(session["stems"][0]["stem_id"], "shaker-perc")
        self.assertEqual(session["stem_groups"], {"shaker-perc": "percussion"})

    def test_streams_stems_read_only(self):
        response, payload = self.request("GET", "/api/stems/shaker-perc")
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Content-Type"), "audio/wav")
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(payload, (self.root / "Shaker Perc.wav").read_bytes())
        for path in ("/api/stems/missing", "/api/stems/..%2Fdemo-groove.mid", "/api/stems/Shaker%20Perc.wav"):
            with self.subTest(path=path):
                self.json("GET", path, status=404)

    def test_ops_with_digest_checks(self):
        session = self.json("GET", "/api/session")
        digest = session["state_digest"]
        span = {
            "fx_id": "srv-1", "effect": "mel_stutter", "group": "melodic", "scope": "track",
            "track": "Keys", "start_tick": 0, "end_tick": 480, "seed": 9,
        }
        state = self.json("POST", "/api/ops", {"op": {"op": "add_fx_span", "fx_span": span}, "expected_digest": digest})
        self.assertNotEqual(state["state_digest"], digest)
        self.assertIn(span, state["fx_spans"])
        self.assertEqual(set(state), {"notes", "fx_spans", "state_digest", "op_count"})
        stale = self.json("POST", "/api/ops", {"ops": [{"op": "delete_fx_span", "fx_id": "srv-1"}], "expected_digest": digest}, status=409)
        self.assertEqual(stale["state_digest"], state["state_digest"])
        log = (self.root / "edits.jsonl").read_bytes()
        bad = self.json("POST", "/api/ops", {"ops": [
            {"op": "move_fx_span", "fx_id": "srv-1", "start_tick": 10},
            {"op": "delete_note", "note_id": "missing"},
        ]}, status=400)
        self.assertIn("missing note_id", bad["error"])
        for body in ({}, {"ops": []}, {"ops": "x"}, {"ops": [{"op": "nope"}]}, {"op": {}, "ops": []},
                     {"ops": [{"op": "quantize", "grid_tick": 1}], "expected_digest": 5}):
            with self.subTest(body=body):
                self.json("POST", "/api/ops", body, status=400)
        self.assertEqual((self.root / "edits.jsonl").read_bytes(), log)
        undo = self.json("POST", "/api/ops", {"ops": [{"op": "delete_fx_span", "fx_id": "srv-1"}],
                                              "expected_digest": state["state_digest"]})
        self.assertEqual(undo["state_digest"], digest)

    def test_groups(self):
        result = self.json("POST", "/api/groups", {"track_groups": {"Keys": "percussion"}, "stem_groups": {"shaker-perc": "melodic"}})
        self.assertEqual(result["track_groups"]["Keys"], "percussion")
        self.assertEqual(result["stem_groups"], {"shaker-perc": "melodic"})
        self.assertTrue((self.root / "track_groups.json").exists())
        for body in ({"track_groups": {"Keys": "loud"}}, {"stem_groups": {"ghost": "melodic"}}, {"extra": {}},
                     {"track_groups": []}):
            with self.subTest(body=body):
                self.json("POST", "/api/groups", body, status=400)
        self.json("POST", "/api/groups", {"track_groups": {"Keys": "melodic"}, "stem_groups": {"shaker-perc": "percussion"}})

    def test_bake_and_download(self):
        midi = self.json("POST", "/api/bake/midi", {"name": "srv-take"})
        self.assertEqual((midi["filename"], midi["download_url"]), ("srv-take.mid", "/api/renders/srv-take.mid"))
        for key in ("output_notes", "controls", "baked_digest"):
            self.assertIn(key, midi)
        response, payload = self.request("GET", midi["download_url"])
        self.assertEqual((response.status, response.getheader("Content-Type")), (200, "audio/midi"))
        self.assertTrue(payload.startswith(b"MThd"))
        wav = self.json("POST", "/api/bake/wav", {"name": "srv-take", "sample_rate": 8000})
        self.assertEqual((wav["sample_rate"], wav["channels"]), (8000, 2))
        for key in ("filename", "download_url", "duration_sec", "sha256"):
            self.assertIn(key, wav)
        response, payload = self.request("GET", wav["download_url"])
        self.assertEqual((response.status, response.getheader("Content-Type")), (200, "audio/wav"))
        self.assertTrue(payload.startswith(b"RIFF"))
        default = self.json("POST", "/api/bake/midi", None, raw=b"", headers={"Content-Type": "application/json"})
        self.assertTrue(default["filename"].startswith("bake-"))
        names = [r["filename"] for r in self.json("GET", "/api/session")["renders"]]
        self.assertIn("srv-take.wav", names)
        for body in ({"name": "../evil"}, {"name": 3}, {"sample_rate": 10}, {"sample_rate": "44100"}):
            with self.subTest(body=body):
                self.json("POST", "/api/bake/wav", body, status=400)
        for path in ("/api/renders/..%2Fdemo-groove.mid", "/api/renders/../demo-groove.mid",
                     "/api/renders/missing.mid", "/api/renders/a%5Cb.mid", "/api/renders/"):
            with self.subTest(path=path):
                self.json("GET", path, status=404)
        self.assertFalse(any(Path(self.temp.name).glob("evil*")))

    def test_static_files(self):
        response, payload = self.request("GET", "/")
        self.assertEqual((response.status, response.getheader("Content-Type")), (200, "text/html; charset=utf-8"))
        self.assertIn(b"Music Lab", payload)
        self.assertEqual(self.request("GET", "/index.html")[1], payload)
        for path in ("/../session.py", "/%2e%2e/server.py", "/missing.js", "/..%2f..%2fREADME.md", "/.hidden", "/a%00b"):
            with self.subTest(path=path):
                self.json("GET", path, status=404)

    def test_web_audio_modules_are_javascript(self):
        modules = sorted(path.name for path in (WEB_ROOT / "js").iterdir() if path.suffix in (".js", ".mjs"))
        self.assertIn("punch_fx_engine.mjs", modules)
        self.assertIn("dsp_worklet.js", modules)
        for name in modules:
            with self.subTest(module=name):
                response, payload = self.request("GET", f"/js/{name}")
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader("Content-Type"), "text/javascript; charset=utf-8")
                self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
                self.assertEqual(payload, (WEB_ROOT / "js" / name).read_bytes())
                # Zero-build: every relative import names a sibling module.
                for target in re.findall(rb'from "\./([\w.]+)"', payload):
                    self.assertTrue((WEB_ROOT / "js" / target.decode()).is_file(), target)
        for path in ("/js/", "/js/../../server.py", "/js/%2e%2e/index.html", "/js/.hidden.mjs", "/js/missing.mjs"):
            with self.subTest(path=path):
                self.json("GET", path, status=404)

    def test_serves_the_pinned_cse_kit(self):
        self.assertTrue((KIT_ROOT / "cse-kit.lock.json").is_file())
        for path, kind in [
            ("css/cse-kit.css", "text/css; charset=utf-8"),
            ("js/cse-theme.js", "text/javascript; charset=utf-8"),
            ("svg/cse-micro-light.svg", "image/svg+xml"),
            ("fonts/IBMPlexSans-Regular-Latin.woff2", "font/woff2"),
            ("fonts/OpenCherry-Regular.otf", "font/otf"),
            ("png/favicon-32.png", "image/png"),
            ("tokens.json", "application/json; charset=utf-8"),
        ]:
            with self.subTest(path=path):
                response, payload = self.request("GET", f"/vendor/cse-kit/{path}")
                self.assertEqual((response.status, response.getheader("Content-Type")), (200, kind))
                self.assertEqual(payload, (KIT_ROOT / path).read_bytes())
        for path in (
            "/vendor/cse-kit/",
            "/vendor/cse-kit/css",
            "/vendor/cse-kit/../../README.md",
            "/vendor/cse-kit/%2e%2e/%2e%2e/pyproject.toml",
            "/vendor/cse-kit/css/..%2f..%2f..%2fREADME.md",
            "/vendor/cse-kit/.hidden",
            "/vendor/cse-kit/missing.css",
            "/vendor/other/file.css",
        ):
            with self.subTest(path=path):
                self.json("GET", path, status=404)
        self.json("POST", "/vendor/cse-kit/css/cse-kit.css", {}, status=405)

    def test_package_data_ships_the_web_modules(self):
        with open(Path(__file__).resolve().parents[1] / "pyproject.toml", "rb") as handle:
            package_data = tomllib.load(handle)["tool"]["setuptools"]["package-data"]["music_lab"]
        self.assertIn("web/*", package_data)
        self.assertIn("web/js/*", package_data)

    def test_errors_are_json(self):
        self.json("GET", "/api/nope", status=404)
        self.json("POST", "/api/nope", {}, status=404)
        self.json("DELETE", "/api/session", status=405)
        self.json("POST", "/api/session", {}, status=405)
        self.json("GET", "/api/ops", status=405)
        self.json("POST", "/", {}, status=405)
        self.json("POST", "/api/ops", raw=b"{bad", headers={"Content-Type": "application/json"}, status=400)
        self.json("POST", "/api/ops", raw=b'{"ops": [], "ops": []}', headers={"Content-Type": "application/json"}, status=400)
        self.json("POST", "/api/ops", raw=b"[1]", headers={"Content-Type": "application/json"}, status=400)
        self.json("POST", "/api/ops", raw=b"{}", headers={"Content-Type": "text/plain"}, status=415)
        # The server answers from the headers and never reads the oversized body.
        connection = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=10)
        self.addCleanup(connection.close)
        connection.putrequest("POST", "/api/ops")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", str(MAX_BODY_BYTES + 1))
        connection.endheaders()
        response = connection.getresponse()
        self.assertEqual(response.status, 413)
        self.assertEqual(json.loads(response.read()), {"error": "request body too large"})
        response, _ = self.request("POST", "/api/ops", raw=b"{}", headers={"Content-Type": "application/json", "Content-Length": "-1"})
        self.assertEqual(response.status, 400)
        self.json("GET", "/api/health", headers={"Host": "attacker.example"}, status=403)
        self.json("GET", "/api/health", headers={"Host": "localhost:8765"})


class StaticContainmentTests(unittest.TestCase):
    def test_symlinks_out_of_the_web_root_are_refused(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            web = root / "web"
            web.mkdir()
            (web / "index.html").write_text("ok", encoding="utf-8")
            (root / "private.txt").write_text("private", encoding="utf-8")
            os.symlink(root / "private.txt", web / "leak.txt")
            create_demo_session(root / "session")
            from music_lab.server import MusicLabServer

            kit = root / "kit"
            kit.mkdir()
            os.symlink(root / "private.txt", kit / "leak.txt")
            server = MusicLabServer(
                LocalSession(root / "session"), port=0, quiet=True, web_root=web, kit_root=kit
            )
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                connection = http.client.HTTPConnection("127.0.0.1", server.port, timeout=10)
                connection.request("GET", "/leak.txt")
                response = connection.getresponse()
                self.assertEqual(response.status, 404)
                self.assertNotIn(b"private", response.read())
                connection.close()
                connection = http.client.HTTPConnection("127.0.0.1", server.port, timeout=10)
                connection.request("GET", "/vendor/cse-kit/leak.txt")
                response = connection.getresponse()
                self.assertEqual(response.status, 404)
                self.assertNotIn(b"private", response.read())
                connection.close()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(5)


class KitDirTests(unittest.TestCase):
    def test_resolve_kit_root_precedence(self):
        self.assertEqual(KIT_DIR_ENV, "MUSIC_LAB_KIT_DIR")
        self.assertEqual(resolve_kit_root(environ={}), KIT_ROOT)
        self.assertEqual(resolve_kit_root(environ={KIT_DIR_ENV: "  "}), KIT_ROOT)
        self.assertEqual(resolve_kit_root(environ={KIT_DIR_ENV: "/opt/kit"}), Path("/opt/kit"))
        self.assertEqual(resolve_kit_root("/srv/kit", {KIT_DIR_ENV: "/opt/kit"}), Path("/srv/kit"))
        self.assertEqual(resolve_kit_root("", {KIT_DIR_ENV: "/opt/kit"}), Path("/opt/kit"))
        self.assertEqual(resolve_kit_root("~/kit", {}), Path("~/kit").expanduser())
        self.assertTrue(kit_available(KIT_ROOT))

    def test_env_kit_dir_is_served(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            kit = root / "kit"
            (kit / "css").mkdir(parents=True)
            (kit / "css" / "cse-kit.css").write_text("/* synthetic kit */", encoding="utf-8")
            self.assertTrue(kit_available(kit))
            self.assertFalse(kit_available(root))
            create_demo_session(root / "session")
            previous = os.environ.get(KIT_DIR_ENV)
            os.environ[KIT_DIR_ENV] = str(kit)
            try:
                server = make_server(LocalSession(root / "session"), port=0, quiet=True)
            finally:
                if previous is None:
                    del os.environ[KIT_DIR_ENV]
                else:
                    os.environ[KIT_DIR_ENV] = previous
            self.assertEqual(server.kit_root, kit.resolve())
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                connection = http.client.HTTPConnection("127.0.0.1", server.port, timeout=10)
                connection.request("GET", "/vendor/cse-kit/css/cse-kit.css")
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.read(), b"/* synthetic kit */")
                connection.close()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(5)
            explicit = make_server(LocalSession(root / "session"), port=0, quiet=True, kit_root=root)
            self.addCleanup(explicit.server_close)
            self.assertEqual(explicit.kit_root, root.resolve())


if __name__ == "__main__":
    unittest.main()
