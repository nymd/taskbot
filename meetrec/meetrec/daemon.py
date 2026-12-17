"""meetrec daemon: detect meetings, record them, hand them to the taskbot server."""

from __future__ import annotations

import json
import logging
import os
import select
import shutil
import signal
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping

from meetrec.detect import find_meeting, parse_apps, parse_dump, run_pw_dump
from meetrec.recorder import Recording, fix_wav_header

log = logging.getLogger("meetrec")

DEFAULT_DIR = "/home/alex/repos/taskbot/data/meetings"
DEFAULT_URL = "http://127.0.0.1:8770"
INGEST_PATH = "/api/meetings-ingest"
SOCKET_NAME = "meetrec.sock"
WARN_INTERVAL = 3600.0

MIC_FILE = "mic.wav"
REMOTE_FILE = "remote.wav"
META_FILE = "meta.json"
PENDING_FILE = "ingest.pending"

STOP_EVENT = threading.Event()


def stop() -> None:
    """Ask serve() to return."""
    STOP_EVENT.set()


@dataclass
class Config:
    dir: Path
    apps: tuple[str, ...]
    taskbot_url: str
    token: str
    poll: float = 2.0
    start_polls: int = 2
    grace: float = 30.0
    max_seconds: float = 4 * 3600
    min_seconds: float = 60.0
    ingest_every: float = 60.0


def config_from_env(env: Mapping[str, str]) -> Config:
    return Config(
        dir=Path(env.get("MEETREC_DIR") or DEFAULT_DIR),
        apps=parse_apps(env.get("MEETREC_APPS")),
        taskbot_url=(env.get("TASKBOT_URL") or DEFAULT_URL).rstrip("/"),
        token=env.get("MEETINGS_TOKEN") or "",
    )


def socket_path(env: Mapping[str, str] | None = None) -> Path:
    env = os.environ if env is None else env
    runtime = env.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return Path(runtime) / SOCKET_NAME


def http_post(url: str, token: str, body: dict, timeout: float = 10.0) -> int:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return int(resp.status)
    except urllib.error.HTTPError as exc:
        return int(exc.code)


def notify_send(summary: str, body: str) -> None:
    try:
        subprocess.run(
            ["notify-send", summary, body],
            capture_output=True,
            timeout=10,
            check=False,
        )
    except Exception as exc:
        log.debug("notify-send failed: %s", exc)


def meeting_id(struct_time: time.struct_time) -> str:
    return time.strftime("mtg_%Y%m%d-%H%M%S", struct_time)


class Daemon:
    def __init__(
        self,
        cfg: Config,
        dump: Callable[[], list] = run_pw_dump,
        recording_factory: Callable = Recording,
        post: Callable = http_post,
        notify: Callable = notify_send,
        clock: Callable[[], float] = time.time,
        local_time: Callable[[float], time.struct_time] = time.localtime,
    ) -> None:
        self.cfg = cfg
        self._dump = dump
        self._recording_factory = recording_factory
        self._post = post
        self._notify = notify
        self._clock = clock
        self._local_time = local_time
        self.state = "idle"
        self._recording = None
        self._meta: dict | None = None
        self._dir: Path | None = None
        self._hits = 0
        self._suppressed = False
        self._last_seen: float | None = None
        self._warned: dict[str, float] = {}
        self._no_token_logged = False
        self.ingest_due = False

    # ---------------------------------------------------------------- detect

    def _detect(self) -> tuple[object | None, object | None]:
        """Return (meeting, graph); graph is None when pw-dump failed."""
        try:
            graph = parse_dump(self._dump())
        except Exception as exc:
            log.warning("pw-dump failed: %s", exc)
            return None, None
        return find_meeting(graph, self.cfg.apps), graph

    # ------------------------------------------------------------------ tick

    def tick(self) -> None:
        now = self._clock()
        meeting, graph = self._detect()
        failed = graph is None
        if self.state == "recording":
            if failed:
                self._check_max(now)
                return
            if meeting is not None:
                self._last_seen = now
            elif (
                self._meta is not None
                and self._meta.get("trigger") == "auto"
                and self._last_seen is not None
                and now - self._last_seen >= self.cfg.grace
            ):
                log.info("no meeting stream for %.0fs, stopping", self.cfg.grace)
                self._stop()
                return
            self._check_max(now)
            return
        if failed:
            self._hits = 0
            return
        if meeting is None:
            self._hits = 0
            self._suppressed = False
            return
        if self._suppressed:
            return
        self._hits += 1
        if self._hits >= self.cfg.start_polls:
            self._hits = 0
            self._start(meeting.app, meeting.source, meeting.sink, "auto")

    def _check_max(self, now: float) -> None:
        if self._meta is None:
            return
        started = int(self._meta.get("startedAt") or 0)
        if now * 1000 - started > self.cfg.max_seconds * 1000:
            log.info("recording reached the %.0fs cap", self.cfg.max_seconds)
            self._stop()

    # ------------------------------------------------------------- recording

    def _start(self, app: str, source: str | None, sink: str | None, trigger: str) -> dict:
        now = self._clock()
        mtg_id = meeting_id(self._local_time(now))
        path = self.cfg.dir / mtg_id
        if path.exists():
            log.warning("meeting dir %s already exists, not starting", path)
            return {"ok": False, "error": "try again"}
        meta = {
            "id": mtg_id,
            "app": app,
            "trigger": trigger,
            "startedAt": int(now * 1000),
            "endedAt": None,
            "mic": {"file": MIC_FILE, "node": source, "startedAt": None},
            "remote": {"file": REMOTE_FILE, "node": sink, "startedAt": None},
        }
        recording = None
        try:
            path.mkdir(parents=True, exist_ok=False)
            self._write_meta(path, meta)
            self._touch(path / PENDING_FILE)
            recording = self._recording_factory(path, source, sink)
            recording.start()
        except Exception as exc:
            log.warning("could not start recording: %s", exc)
            if recording is not None:
                try:
                    recording.stop()
                except Exception:
                    pass
            shutil.rmtree(path, ignore_errors=True)
            self._notify(f"Recording failed: {exc}", "")
            self.state = "idle"
            return {"ok": False, "error": str(exc)}
        meta["mic"]["startedAt"] = recording.mic_started_at
        meta["remote"]["startedAt"] = recording.remote_started_at
        self._write_meta(path, meta)
        self._recording = recording
        self._meta = meta
        self._dir = path
        self.state = "recording"
        self._last_seen = now
        self._hits = 0
        self._notify(
            f"Recording meeting ({app})",
            'Run "PYTHONPATH=/home/alex/repos/taskbot/meetrec python3 -m meetrec discard" to drop it.',
        )
        return self._status_reply()

    def _stop(
        self,
        discard: bool = False,
        suppress: bool = False,
        schedule_ingest: bool = False,
    ) -> dict:
        recording = self._recording
        meta = self._meta
        path = self._dir
        self._recording = None
        self._meta = None
        self._dir = None
        self.state = "idle"
        self._last_seen = None
        self._hits = 0
        if recording is not None:
            try:
                recording.stop()
            except Exception as exc:
                log.warning("error stopping pw-record: %s", exc)
        if path is None or meta is None:
            return {"ok": False, "error": "not recording"}
        for name in (MIC_FILE, REMOTE_FILE):
            try:
                fix_wav_header(path / name)
            except OSError as exc:
                log.warning("could not fix %s: %s", name, exc)
        ended_at = int(self._clock() * 1000)
        meta["endedAt"] = ended_at
        self._write_meta(path, meta)
        trigger = meta.get("trigger")
        if discard:
            shutil.rmtree(path, ignore_errors=True)
            log.info("discarded %s", meta.get("id"))
        elif ended_at - int(meta.get("startedAt") or 0) < self.cfg.min_seconds * 1000:
            shutil.rmtree(path, ignore_errors=True)
            self._notify("Meeting too short, not saved.", "")
        else:
            self._notify("Meeting saved, transcribing.", "")
            if schedule_ingest:
                self.ingest_due = True
        if suppress and trigger == "auto":
            self._suppressed = True
        return {"ok": True, "state": "idle"}

    def shutdown(self) -> None:
        """Stop a running recording without ingesting it."""
        if self.state == "recording":
            self._stop()

    # -------------------------------------------------------------- commands

    def command(self, cmd: str) -> dict:
        if cmd == "status":
            if self.state == "recording":
                return self._status_reply()
            return {"ok": True, "state": "idle"}
        if cmd == "start":
            if self.state == "recording":
                return {"ok": False, "error": "already recording"}
            meeting, graph = self._detect()
            if meeting is not None:
                app, source, sink = meeting.app, meeting.source, meeting.sink
            elif graph is not None:
                app, source, sink = "manual", graph.default_source, graph.default_sink
            else:
                app, source, sink = "manual", None, None
            return self._start(app, source, sink, "manual")
        if cmd == "stop":
            if self.state != "recording":
                return {"ok": False, "error": "not recording"}
            return self._stop(suppress=True, schedule_ingest=True)
        if cmd == "discard":
            if self.state != "recording":
                return {"ok": False, "error": "not recording"}
            return self._stop(discard=True, suppress=True)
        return {"ok": False, "error": "bad request"}

    def _status_reply(self) -> dict:
        meta = self._meta or {}
        return {
            "ok": True,
            "state": "recording",
            "id": meta.get("id"),
            "app": meta.get("app"),
            "trigger": meta.get("trigger"),
            "since": meta.get("startedAt"),
        }

    # ---------------------------------------------------------------- ingest

    def _meeting_dirs(self) -> list[Path]:
        try:
            return sorted(p for p in self.cfg.dir.iterdir() if p.is_dir())
        except OSError:
            return []

    def ingest_pending(self) -> None:
        if not self.cfg.token:
            if not self._no_token_logged:
                log.info("no MEETINGS_TOKEN, skipping ingest")
                self._no_token_logged = True
            return
        url = f"{self.cfg.taskbot_url}{INGEST_PATH}"
        current = self._dir
        for path in self._meeting_dirs():
            if current is not None and path == current:
                continue
            if not (path / PENDING_FILE).exists():
                continue
            meta = self._read_meta(path)
            if meta is None or meta.get("endedAt") is None:
                continue
            try:
                code = self._post(url, self.cfg.token, meta)
            except OSError as exc:
                log.warning("ingest %s failed: %s", meta.get("id"), exc)
                continue
            if 200 <= code < 300 or code == 422:
                try:
                    (path / PENDING_FILE).unlink()
                except OSError:
                    pass
                log.info("ingested %s (%s)", meta.get("id"), code)
            elif code in (400, 401, 404, 503):
                self._warn_once(path, f"ingest of {meta.get('id')} rejected ({code})")
            else:
                log.warning("ingest of %s refused with %s", meta.get("id"), code)

    def _warn_once(self, path: Path, message: str) -> None:
        now = self._clock()
        key = path.name
        last = self._warned.get(key)
        if last is None or now - last >= WARN_INTERVAL:
            self._warned[key] = now
            log.warning(message)

    # --------------------------------------------------------------- recover

    def recover(self) -> None:
        for path in self._meeting_dirs():
            meta = self._read_meta(path)
            if meta is None or meta.get("endedAt") is not None:
                continue
            for name in (MIC_FILE, REMOTE_FILE):
                try:
                    fix_wav_header(path / name)
                except OSError as exc:
                    log.warning("could not fix %s: %s", name, exc)
            started_at = int(meta.get("startedAt") or 0)
            newest: int | None = None
            for name in (MIC_FILE, REMOTE_FILE):
                try:
                    newest = max(newest or 0, int((path / name).stat().st_mtime * 1000))
                except OSError:
                    continue
            meta["endedAt"] = newest if newest is not None else started_at
            self._write_meta(path, meta)
            pending = path / PENDING_FILE
            if not pending.exists():
                self._touch(pending)
            if meta["endedAt"] - started_at < self.cfg.min_seconds * 1000:
                log.info("recovered %s is too short, deleting", meta.get("id"))
                shutil.rmtree(path, ignore_errors=True)

    # ----------------------------------------------------------------- files

    def _read_meta(self, path: Path) -> dict | None:
        try:
            with (path / META_FILE).open("r", encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, ValueError):
            return None
        return meta if isinstance(meta, dict) else None

    def _write_meta(self, path: Path, meta: dict) -> None:
        tmp = path / f"{META_FILE}.tmp"
        try:
            tmp.write_text(json.dumps(meta), encoding="utf-8")
            os.replace(tmp, path / META_FILE)
        except OSError as exc:
            log.warning("could not write %s: %s", path / META_FILE, exc)

    def _touch(self, path: Path) -> None:
        try:
            with path.open("a", encoding="utf-8"):
                pass
        except OSError as exc:
            log.warning("could not create %s: %s", path, exc)


# ------------------------------------------------------------------ serve


def _handle_connection(daemon: Daemon, conn: socket.socket) -> None:
    try:
        conn.settimeout(10.0)
        line = conn.makefile("rb").readline()
        try:
            request = json.loads(line.decode("utf-8"))
            cmd = request.get("cmd") if isinstance(request, dict) else None
            if isinstance(cmd, str):
                reply = daemon.command(cmd)
            else:
                reply = {"ok": False, "error": "bad request"}
        except Exception:
            reply = {"ok": False, "error": "bad request"}
        try:
            conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
        except OSError:
            pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def serve(cfg: Config) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    daemon = Daemon(
        cfg,
        dump=run_pw_dump,
        recording_factory=Recording,
        post=http_post,
        notify=notify_send,
    )
    daemon.recover()

    path = socket_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            path.unlink()
        except OSError as exc:
            log.warning("could not remove stale socket %s: %s", path, exc)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(path))
    os.chmod(path, 0o600)
    server.listen(8)

    def _signal(signum, frame):  # noqa: ARG001
        STOP_EVENT.set()

    installed: list[int] = []
    try:
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, _signal)
            installed.append(sig)
    except ValueError:
        pass

    clock = time.time
    next_tick = clock()
    next_ingest = clock() + cfg.ingest_every
    try:
        while not STOP_EVENT.is_set():
            now = clock()
            timeout = max(0.0, min(cfg.poll, next_tick - now))
            try:
                readable, _, _ = select.select([server], [], [], timeout)
            except OSError:
                readable = []
            if readable:
                try:
                    conn, _ = server.accept()
                except OSError as exc:
                    log.warning("accept failed: %s", exc)
                else:
                    _handle_connection(daemon, conn)
            if daemon.ingest_due:
                daemon.ingest_due = False
                daemon.ingest_pending()
            now = clock()
            if now >= next_tick:
                next_tick = now + cfg.poll
                daemon.tick()
            now = clock()
            if now >= next_ingest:
                next_ingest = now + cfg.ingest_every
                daemon.ingest_pending()
    finally:
        daemon.shutdown()
        try:
            server.close()
        except OSError:
            pass
        try:
            path.unlink()
        except OSError:
            pass
        for sig in installed:
            try:
                signal.signal(sig, signal.SIG_DFL)
            except (ValueError, OSError):
                pass
