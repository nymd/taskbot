import json
import os
import socket
import stat
import struct
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from meetrec import daemon as daemon_mod
from meetrec.daemon import Config, Daemon, config_from_env, http_post, socket_path
from meetrec.detect import DEFAULT_APPS
from meetrec.recorder import fix_wav_header, mic_cmd, remote_cmd


def node(obj_id, media_class, *, name="", app_name="", binary="", pid=None, state="running"):
    return {
        "id": obj_id,
        "type": "PipeWire:Interface:Node",
        "info": {
            "state": state,
            "props": {
                "media.class": media_class,
                "node.name": name,
                "application.name": app_name,
                "application.process.binary": binary,
                "application.process.id": pid,
            },
        },
    }


def link(obj_id, out, inp):
    return {
        "id": obj_id,
        "type": "PipeWire:Interface:Link",
        "info": {"output-node-id": out, "input-node-id": inp, "state": "linked"},
    }


def metadata_default(sink_value, source_value):
    return {
        "type": "PipeWire:Interface:Metadata",
        "props": {"metadata.name": "default"},
        "metadata": [
            {"key": "default.audio.sink", "value": sink_value},
            {"key": "default.audio.source", "value": source_value},
        ],
    }


def zoom_dump():
    return [
        node(10, "Audio/Source", name="alsa_input.mic"),
        node(20, "Stream/Input/Audio", binary="zoom", pid=100),
        node(30, "Stream/Output/Audio", binary="zoom", pid=100),
        node(40, "Audio/Sink", name="alsa_output.hp"),
        link(50, 10, 20),
        link(60, 30, 40),
    ]


def empty_dump():
    return [
        node(10, "Audio/Source", name="alsa_input.mic"),
        node(40, "Audio/Sink", name="alsa_output.hp"),
        metadata_default({"name": "alsa_output.hp"}, {"name": "alsa_input.mic"}),
    ]


def make_wav(path: Path, payload: bytes, riff_size: int = 0, data_size: int = 0) -> None:
    header = bytearray(b"RIFF" + struct.pack("<I", riff_size) + b"WAVE")
    header += b"fmt " + struct.pack("<I", 16)
    header += struct.pack("<HHIIHH", 1, 1, 16000, 32000, 2, 16)
    header += b"data" + struct.pack("<I", data_size)
    assert len(header) == 44
    path.write_bytes(bytes(header) + payload)


class Clock:
    def __init__(self, t: float = 1795000000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t

    def advance(self, dt: float) -> None:
        self.t += dt


class FakeRecording:
    def __init__(self, dir, mic_node, sink_node, clock, fail=False):
        self.dir = Path(dir)
        self.mic_node = mic_node
        self.sink_node = sink_node
        self._clock = clock
        self._fail = fail
        self.starts = 0
        self.stops = 0
        self.mic_started_at = None
        self.remote_started_at = None

    def start(self):
        self.starts += 1
        if self._fail:
            raise FileNotFoundError("pw-record")
        self.mic_started_at = int(self._clock() * 1000)
        self.remote_started_at = int(self._clock() * 1000)

    def stop(self, timeout: float = 5.0):
        self.stops += 1


class FakePost:
    def __init__(self, codes):
        self.codes = list(codes)
        self.calls = []

    def __call__(self, url, token, body):
        self.calls.append((url, token, body))
        return self.codes.pop(0) if self.codes else 200


class DaemonTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.meetings = self.root / "meetings"
        self.meetings.mkdir()
        self.clock = Clock()
        self.notified = []
        self.posts = FakePost([202])

    def notify(self, summary, body):
        self.notified.append((summary, body))

    def make(self, dump, posts=(202,), recording_factory=None, **overrides):
        cfg = Config(
            dir=self.meetings,
            apps=("zoom",),
            grokbot_url="http://127.0.0.1:8770",
            token="tok",
            **overrides,
        )
        self.posts = FakePost(posts)
        factory = recording_factory or (
            lambda d, mic, sink: FakeRecording(d, mic, sink, self.clock)
        )
        return Daemon(
            cfg,
            dump=dump,
            recording_factory=factory,
            post=self.posts,
            notify=self.notify,
            clock=self.clock,
        )

    def dirs(self):
        return sorted(p.name for p in self.meetings.iterdir() if p.is_dir())

    def only_dir(self):
        names = self.dirs()
        self.assertEqual(len(names), 1)
        return self.meetings / names[0]

    def read_meta(self, path):
        return json.loads((path / "meta.json").read_text(encoding="utf-8"))

    def summaries(self):
        return [s for s, _ in self.notified]


class AutoStartTests(DaemonTestCase):
    def test_two_consecutive_ticks_start(self):
        daemon = self.make(lambda: zoom_dump())
        daemon.tick()
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.dirs(), [])
        self.assertEqual(self.notified, [])
        daemon.tick()
        self.assertEqual(daemon.state, "recording")
        path = self.only_dir()
        self.assertRegex(path.name, r"^mtg_\d{8}-\d{6}$")
        meta = self.read_meta(path)
        self.assertEqual(meta["id"], path.name)
        self.assertEqual(meta["app"], "zoom")
        self.assertEqual(meta["trigger"], "auto")
        self.assertIsNone(meta["endedAt"])
        self.assertEqual(meta["mic"]["file"], "mic.wav")
        self.assertEqual(meta["mic"]["node"], "alsa_input.mic")
        self.assertEqual(meta["remote"]["node"], "alsa_output.hp")
        self.assertIsNotNone(meta["mic"]["startedAt"])
        self.assertIsNotNone(meta["remote"]["startedAt"])
        self.assertTrue((path / "ingest.pending").exists())
        self.assertIn("Recording meeting (zoom)", self.summaries())
        _, body = self.notified[-1]
        self.assertIn(
            'PYTHONPATH=/home/alex/repos/grokbot/meetrec python3 -m meetrec discard',
            body,
        )

    def test_single_tick_does_not_start(self):
        state = {"meeting": True}
        daemon = self.make(lambda: zoom_dump() if state["meeting"] else empty_dump())
        daemon.tick()
        state["meeting"] = False
        daemon.tick()
        daemon.tick()
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.dirs(), [])


class AutoStopTests(DaemonTestCase):
    def test_grace_window(self):
        state = {"meeting": True}
        daemon = self.make(
            lambda: zoom_dump() if state["meeting"] else empty_dump(), min_seconds=0
        )
        daemon.tick()
        daemon.tick()
        self.assertEqual(daemon.state, "recording")
        state["meeting"] = False
        self.clock.advance(29)
        daemon.tick()
        self.assertEqual(daemon.state, "recording")
        self.clock.advance(2)
        daemon.tick()
        self.assertEqual(daemon.state, "idle")
        meta = self.read_meta(self.only_dir())
        self.assertIsNotNone(meta["endedAt"])

    def test_dump_failure_does_not_stop(self):
        state = {"mode": "meeting"}

        def dump():
            if state["mode"] == "fail":
                raise RuntimeError("pw-dump died")
            return zoom_dump()

        daemon = self.make(dump, min_seconds=0)
        daemon.tick()
        daemon.tick()
        state["mode"] = "fail"
        for _ in range(6):
            self.clock.advance(10)
            daemon.tick()
        self.assertEqual(daemon.state, "recording")

    def test_too_short_is_deleted(self):
        daemon = self.make(lambda: zoom_dump())
        daemon.tick()
        daemon.tick()
        self.clock.advance(30)
        reply = daemon.command("stop")
        self.assertTrue(reply["ok"])
        self.assertEqual(self.dirs(), [])
        self.assertIn("Meeting too short, not saved.", self.summaries())
        self.assertEqual(self.posts.calls, [])

    def test_command_stop_does_not_post(self):
        daemon = self.make(lambda: zoom_dump(), posts=[500])
        daemon.tick()
        daemon.tick()
        self.clock.advance(120)
        reply = daemon.command("stop")
        self.assertTrue(reply["ok"])
        self.assertEqual(self.posts.calls, [])
        self.assertTrue(daemon.ingest_due)

    def test_saved_posts_and_clears_marker(self):
        daemon = self.make(lambda: zoom_dump(), posts=[202])
        daemon.tick()
        daemon.tick()
        path = self.only_dir()
        self.clock.advance(120)
        self.assertTrue(daemon.command("stop")["ok"])
        self.assertEqual(self.posts.calls, [])
        self.assertTrue(daemon.ingest_due)
        daemon.ingest_due = False
        daemon.ingest_pending()
        self.assertEqual(len(self.posts.calls), 1)
        url, token, body = self.posts.calls[0]
        self.assertEqual(url, "http://127.0.0.1:8770/api/meetings-ingest")
        self.assertEqual(token, "tok")
        self.assertEqual(body["id"], path.name)
        self.assertIsNotNone(body["endedAt"])
        self.assertFalse((path / "ingest.pending").exists())
        self.assertIn("Meeting saved, transcribing.", self.summaries())

    def test_max_length_stops(self):
        daemon = self.make(lambda: zoom_dump(), min_seconds=0)
        daemon.tick()
        daemon.tick()
        self.clock.advance(4 * 3600)
        daemon.tick()
        self.assertEqual(daemon.state, "recording")
        self.clock.advance(1)
        daemon.tick()
        self.assertEqual(daemon.state, "idle")


class ManualTests(DaemonTestCase):
    def test_manual_start_ignores_detection(self):
        state = {"meeting": False}
        daemon = self.make(
            lambda: zoom_dump() if state["meeting"] else empty_dump(), min_seconds=0
        )
        reply = daemon.command("start")
        self.assertTrue(reply["ok"])
        meta = self.read_meta(self.only_dir())
        self.assertEqual(meta["app"], "manual")
        self.assertEqual(meta["trigger"], "manual")
        self.assertEqual(meta["mic"]["node"], "alsa_input.mic")
        for _ in range(300):
            self.clock.advance(2)
            daemon.tick()
        self.assertEqual(daemon.state, "recording")
        self.assertTrue(daemon.command("stop")["ok"])
        self.assertEqual(daemon.state, "idle")

    def test_manual_start_uses_meeting_nodes(self):
        daemon = self.make(lambda: zoom_dump(), min_seconds=0)
        reply = daemon.command("start")
        self.assertTrue(reply["ok"])
        meta = self.read_meta(self.only_dir())
        self.assertEqual(meta["app"], "zoom")
        self.assertEqual(meta["trigger"], "manual")

    def test_stop_auto_suppresses_restart(self):
        state = {"meeting": True}
        daemon = self.make(
            lambda: zoom_dump() if state["meeting"] else empty_dump(), min_seconds=0
        )
        daemon.tick()
        daemon.tick()
        first = self.only_dir().name
        self.assertTrue(daemon.command("stop")["ok"])
        for _ in range(4):
            self.clock.advance(2)
            daemon.tick()
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.dirs(), [first])
        state["meeting"] = False
        self.clock.advance(2)
        daemon.tick()
        state["meeting"] = True
        self.clock.advance(2)
        daemon.tick()
        self.assertEqual(daemon.state, "idle")
        self.clock.advance(2)
        daemon.tick()
        self.assertEqual(daemon.state, "recording")
        names = self.dirs()
        self.assertEqual(len(names), 2)
        self.assertNotEqual(names[-1], first)

    def test_manual_stop_does_not_suppress(self):
        daemon = self.make(lambda: zoom_dump(), min_seconds=0)
        self.assertTrue(daemon.command("start")["ok"])
        self.assertTrue(daemon.command("stop")["ok"])
        self.clock.advance(2)
        daemon.tick()
        self.clock.advance(2)
        daemon.tick()
        self.assertEqual(daemon.state, "recording")

    def test_discard_deletes_and_never_posts(self):
        daemon = self.make(lambda: zoom_dump(), posts=[202])
        daemon.tick()
        daemon.tick()
        self.assertTrue(daemon.command("discard")["ok"])
        self.assertEqual(self.dirs(), [])
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.posts.calls, [])

    def test_spawn_failure_leaves_idle(self):
        factory = lambda d, mic, sink: FakeRecording(d, mic, sink, self.clock, fail=True)
        daemon = self.make(lambda: zoom_dump(), recording_factory=factory)
        reply = daemon.command("start")
        self.assertFalse(reply["ok"])
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.dirs(), [])
        self.assertTrue(any(s.startswith("Recording failed:") for s in self.summaries()))
        daemon.tick()
        daemon.tick()
        self.assertEqual(daemon.state, "idle")
        self.assertEqual(self.dirs(), [])


class IngestTests(DaemonTestCase):
    def _finished_dir(self, name, ended_at, marker=True):
        path = self.meetings / name
        path.mkdir()
        meta = {
            "id": name,
            "app": "zoom",
            "trigger": "auto",
            "startedAt": 1795000000000,
            "endedAt": ended_at,
            "mic": {"file": "mic.wav", "node": None, "startedAt": 1795000000000},
            "remote": {"file": "remote.wav", "node": None, "startedAt": 1795000000000},
        }
        (path / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        if marker:
            (path / "ingest.pending").write_text("", encoding="utf-8")
        return path

    def test_retry_until_accepted(self):
        daemon = self.make(lambda: zoom_dump(), posts=[500, 202])
        daemon.tick()
        daemon.tick()
        path = self.only_dir()
        self.clock.advance(120)
        daemon.command("stop")
        self.assertEqual(self.posts.calls, [])
        self.assertTrue((path / "ingest.pending").exists())
        daemon.ingest_due = False
        daemon.ingest_pending()
        self.assertTrue((path / "ingest.pending").exists())
        daemon.ingest_pending()
        self.assertFalse((path / "ingest.pending").exists())
        self.assertEqual(len(self.posts.calls), 2)

    def test_422_removes_marker(self):
        path = self._finished_dir("mtg_20260101-000000", 1795000120000)
        daemon = self.make(lambda: empty_dump(), posts=[422])
        daemon.ingest_pending()
        self.assertFalse((path / "ingest.pending").exists())
        self.assertEqual(len(self.posts.calls), 1)

    def test_401_keeps_marker(self):
        path = self._finished_dir("mtg_20260101-000000", 1795000120000)
        daemon = self.make(lambda: empty_dump(), posts=[401, 401])
        daemon.ingest_pending()
        daemon.ingest_pending()
        self.assertTrue((path / "ingest.pending").exists())
        self.assertEqual(len(self.posts.calls), 2)

    def test_503_warns_once_and_keeps_marker(self):
        path = self._finished_dir("mtg_20260101-000000", 1795000120000)
        daemon = self.make(lambda: empty_dump(), posts=[503, 503, 503])
        with self.assertLogs(level="WARNING") as logs:
            daemon.ingest_pending()
            self.clock.advance(60)
            daemon.ingest_pending()
            self.clock.advance(60)
            daemon.ingest_pending()
        self.assertEqual(len(logs.output), 1)
        self.assertIn("503", logs.output[0])
        self.assertTrue((path / "ingest.pending").exists())
        self.assertEqual(len(self.posts.calls), 3)

    def test_skips_current_and_unended(self):
        daemon = self.make(lambda: zoom_dump(), posts=[202])
        daemon.tick()
        daemon.tick()
        self._finished_dir("mtg_20260101-000000", None)
        daemon.ingest_pending()
        self.assertEqual(self.posts.calls, [])

    def test_no_token_skips(self):
        self._finished_dir("mtg_20260101-000000", 1795000120000)
        daemon = self.make(lambda: empty_dump(), posts=[202])
        daemon.cfg.token = ""
        daemon.ingest_pending()
        self.assertEqual(self.posts.calls, [])


class RecoverTests(DaemonTestCase):
    def test_recover_fixes_header_and_ended_at(self):
        name = "mtg_20260101-000000"
        path = self.meetings / name
        path.mkdir()
        meta = {
            "id": name,
            "app": "zoom",
            "trigger": "auto",
            "startedAt": 1795000000000,
            "endedAt": None,
            "mic": {"file": "mic.wav", "node": "a", "startedAt": 1795000000000},
            "remote": {"file": "remote.wav", "node": "b", "startedAt": 1795000000000},
        }
        (path / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        make_wav(path / "mic.wav", b"x" * 3200)
        make_wav(path / "remote.wav", b"y" * 6400)
        daemon = self.make(lambda: empty_dump(), min_seconds=0)
        daemon.recover()
        recovered = self.read_meta(path)
        newest = max(
            int((path / "mic.wav").stat().st_mtime * 1000),
            int((path / "remote.wav").stat().st_mtime * 1000),
        )
        self.assertEqual(recovered["endedAt"], newest)
        self.assertGreater(recovered["endedAt"], recovered["startedAt"])
        self.assertTrue((path / "ingest.pending").exists())
        for name_, size in (("mic.wav", 3200), ("remote.wav", 6400)):
            raw = (path / name_).read_bytes()
            self.assertEqual(struct.unpack("<I", raw[4:8])[0], len(raw) - 8)
            self.assertEqual(struct.unpack("<I", raw[40:44])[0], size)


class WavHeaderTests(unittest.TestCase):
    def test_short_file_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tiny.wav"
            path.write_bytes(b"0123456789")
            self.assertFalse(fix_wav_header(path))
            self.assertEqual(path.read_bytes(), b"0123456789")

    def test_already_correct(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "ok.wav"
            make_wav(
                path,
                b"z" * 100,
                riff_size=44 + 100 - 8,
                data_size=100,
            )
            self.assertFalse(fix_wav_header(path))


class CommandTests(DaemonTestCase):
    def test_bogus_command(self):
        daemon = self.make(lambda: empty_dump())
        self.assertEqual(daemon.command("bogus"), {"ok": False, "error": "bad request"})

    def test_status_while_recording(self):
        daemon = self.make(lambda: zoom_dump())
        daemon.tick()
        daemon.tick()
        reply = daemon.command("status")
        self.assertTrue(reply["ok"])
        self.assertEqual(reply["state"], "recording")
        for key in ("id", "app", "trigger", "since"):
            self.assertIn(key, reply)
        self.assertEqual(reply["app"], "zoom")
        self.assertEqual(reply["trigger"], "auto")
        self.assertEqual(reply["since"], self.read_meta(self.only_dir())["startedAt"])

    def test_status_while_idle(self):
        daemon = self.make(lambda: empty_dump())
        self.assertEqual(daemon.command("status"), {"ok": True, "state": "idle"})


class CmdTests(unittest.TestCase):
    def test_mic_cmd_with_node(self):
        self.assertEqual(
            mic_cmd("node.a", Path("/tmp/mic.wav")),
            [
                "pw-record",
                "--rate",
                "16000",
                "--channels",
                "1",
                "--format",
                "s16",
                "--target",
                "node.a",
                "/tmp/mic.wav",
            ],
        )

    def test_mic_cmd_without_node(self):
        self.assertEqual(
            mic_cmd(None, Path("/tmp/mic.wav")),
            [
                "pw-record",
                "--rate",
                "16000",
                "--channels",
                "1",
                "--format",
                "s16",
                "/tmp/mic.wav",
            ],
        )

    def test_remote_cmd_with_node(self):
        self.assertEqual(
            remote_cmd("node.b", Path("/tmp/remote.wav")),
            [
                "pw-record",
                "--rate",
                "16000",
                "--channels",
                "1",
                "--format",
                "s16",
                "-P",
                '{ "stream.capture.sink": true }',
                "--target",
                "node.b",
                "/tmp/remote.wav",
            ],
        )

    def test_remote_cmd_without_node(self):
        self.assertEqual(
            remote_cmd(None, Path("/tmp/remote.wav")),
            [
                "pw-record",
                "--rate",
                "16000",
                "--channels",
                "1",
                "--format",
                "s16",
                "-P",
                '{ "stream.capture.sink": true }',
                "/tmp/remote.wav",
            ],
        )


class HttpPostTests(unittest.TestCase):
    class Handler(BaseHTTPRequestHandler):
        status = 200

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            self.send_response(type(self).status)
            self.end_headers()

        def log_message(self, *args):
            pass

    def test_status_codes(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), HttpPostTests.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            url = f"http://127.0.0.1:{port}/api/meetings-ingest"
            HttpPostTests.Handler.status = 422
            self.assertEqual(http_post(url, "t", {"id": "x"}), 422)
            HttpPostTests.Handler.status = 500
            self.assertEqual(http_post(url, "t", {"id": "x"}), 500)
            HttpPostTests.Handler.status = 202
            self.assertEqual(http_post(url, "t", {"id": "x"}), 202)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(5)

    def test_closed_port_raises(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        with self.assertRaises(OSError):
            http_post(f"http://127.0.0.1:{port}/api/meetings-ingest", "t", {}, timeout=2)


class ConfigTests(unittest.TestCase):
    def test_defaults(self):
        cfg = config_from_env({})
        self.assertEqual(str(cfg.dir), "/home/alex/repos/grokbot/data/meetings")
        self.assertEqual(cfg.apps, DEFAULT_APPS)
        self.assertEqual(cfg.grokbot_url, "http://127.0.0.1:8770")
        self.assertEqual(cfg.token, "")
        self.assertEqual(cfg.poll, 2.0)
        self.assertEqual(cfg.start_polls, 2)
        self.assertEqual(cfg.grace, 30.0)
        self.assertEqual(cfg.max_seconds, 4 * 3600)
        self.assertEqual(cfg.min_seconds, 60.0)
        self.assertEqual(cfg.ingest_every, 60.0)

    def test_overrides_and_trailing_slash(self):
        cfg = config_from_env(
            {
                "MEETREC_DIR": "/tmp/m",
                "MEETREC_APPS": "Zoom, discord",
                "GROKBOT_URL": "http://host:9/",
                "MEETINGS_TOKEN": "s3cret",
            }
        )
        self.assertEqual(str(cfg.dir), "/tmp/m")
        self.assertEqual(cfg.apps, ("zoom", "discord"))
        self.assertEqual(cfg.grokbot_url, "http://host:9")
        self.assertEqual(cfg.token, "s3cret")


class ServeSocketTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.runtime = self.root / "runtime"
        self.runtime.mkdir()
        self.meetings = self.root / "meetings"
        self.meetings.mkdir()
        patcher = mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.runtime)})
        patcher.start()
        self.addCleanup(patcher.stop)
        daemon_mod.STOP_EVENT.clear()
        self.addCleanup(daemon_mod.STOP_EVENT.clear)

    def ask(self, path, raw):
        conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.settimeout(5)
        conn.connect(str(path))
        try:
            conn.sendall(raw)
            line = conn.makefile("rb").readline()
        finally:
            conn.close()
        return json.loads(line.decode("utf-8"))

    def test_bad_json_stale_socket_and_mode(self):
        sock = socket_path()
        sock.write_text("stale", encoding="utf-8")
        cfg = Config(
            dir=self.meetings,
            apps=("zoom",),
            grokbot_url="http://127.0.0.1:8770",
            token="",
            poll=0.05,
            ingest_every=3600,
        )
        with mock.patch.object(daemon_mod, "run_pw_dump", lambda: []), mock.patch.object(
            daemon_mod, "Recording", lambda *args: FakeRecording(*args, Clock())
        ), mock.patch.object(daemon_mod, "http_post", lambda *args: 202), mock.patch.object(
            daemon_mod, "notify_send", lambda *args: None
        ):
            thread = threading.Thread(target=daemon_mod.serve, args=(cfg,), daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 5
                mode = 0
                while time.monotonic() < deadline:
                    try:
                        st = sock.stat()
                    except OSError:
                        st = None
                    if st is not None and stat.S_ISSOCK(st.st_mode):
                        mode = stat.S_IMODE(st.st_mode)
                        break
                    time.sleep(0.02)
                self.assertTrue(stat.S_ISSOCK(sock.stat().st_mode))
                self.assertEqual(mode, 0o600)
                self.assertEqual(
                    self.ask(sock, b"this is not json\n"),
                    {"ok": False, "error": "bad request"},
                )
            finally:
                daemon_mod.STOP_EVENT.set()
                thread.join(5)
        self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
