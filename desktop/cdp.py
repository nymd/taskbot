"""Minimal Chrome DevTools Protocol websocket client (stdlib + python3-websocket)."""

from __future__ import annotations

import collections
import json
import os
import socket
import threading
import time
from typing import Callable, Optional


class CdpError(Exception):
    pass


def _default_connect(ws_url: str, timeout: float):
    import websocket

    ws = websocket.create_connection(ws_url, timeout=timeout, suppress_origin=True)
    return _WebSocketSock(ws, websocket)


class _WebSocketSock:
    def __init__(self, ws, wsmod) -> None:
        self._ws = ws
        self._wsmod = wsmod

    def send(self, data: str) -> None:
        self._ws.send(data)

    def settimeout(self, value: float) -> None:
        self._ws.settimeout(value)

    def close(self) -> None:
        self._ws.close()

    def recv(self) -> str:
        try:
            return self._ws.recv()
        except self._wsmod.WebSocketTimeoutException:
            raise socket.timeout()
        except self._wsmod.WebSocketConnectionClosedException:
            raise ConnectionError()
        except self._wsmod.WebSocketException as exc:
            raise CdpError(str(exc))


def _is_websocket_exception(exc: BaseException) -> bool:
    return any(cls.__name__ == "WebSocketException" for cls in type(exc).__mro__)


class CdpConnection:
    def __init__(
        self,
        ws_url: str,
        timeout: float = 10.0,
        connect: Optional[Callable[[str, float], object]] = None,
    ) -> None:
        self._ws_url = ws_url
        self._timeout = timeout
        self._connect = connect
        self._sock = None
        self._lock = threading.RLock()
        self._events: collections.deque = collections.deque()
        self._next_id = 1

    def _ensure(self):
        if self._sock is None:
            try:
                if self._connect is not None:
                    sock = self._connect(self._ws_url, self._timeout)
                else:
                    sock = _default_connect(self._ws_url, self._timeout)
            except CdpError:
                raise
            except OSError as exc:
                raise CdpError(f"connect: {exc}")
            except Exception as exc:
                if _is_websocket_exception(exc):
                    raise CdpError(f"connect: {exc}")
                raise
            self._sock = sock
        return self._sock

    def _send(self, frame: dict) -> None:
        self._ensure().send(json.dumps(frame))

    def _recv(self, remaining: float) -> str:
        sock = self._ensure()
        sock.settimeout(max(remaining, 0.01))
        return sock.recv()

    @staticmethod
    def _parse(raw, prefix: str) -> dict:
        if raw is None or raw == '':
            raise CdpError(f"{prefix}connection closed")
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            raise CdpError(f"{prefix}bad frame")
        if not isinstance(obj, dict):
            raise CdpError(f"{prefix}bad frame")
        return obj

    def send(
        self,
        method: str,
        params: Optional[dict] = None,
        session_id: Optional[str] = None,
    ) -> int:
        """Write a frame without waiting for the reply; returns its id."""
        with self._lock:
            msg_id = self._next_id
            self._next_id += 1
            frame = {"id": msg_id, "method": method}
            if params is not None:
                frame["params"] = params
            if session_id is not None:
                frame["sessionId"] = session_id
            self._send(frame)
            return msg_id

    def call(
        self,
        method: str,
        params: Optional[dict] = None,
        session_id: Optional[str] = None,
        timeout: Optional[float] = None,
        on_event: Optional[Callable[[dict], bool]] = None,
    ) -> dict:
        with self._lock:
            msg_id = self._next_id
            self._next_id += 1
            frame = {"id": msg_id, "method": method}
            if params is not None:
                frame["params"] = params
            if session_id is not None:
                frame["sessionId"] = session_id
            limit = timeout if timeout is not None else self._timeout
            deadline = time.monotonic() + limit
            try:
                self._send(frame)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise CdpError(f"{method}: timeout")
                    obj = self._parse(self._recv(remaining), f"{method}: ")
                    if "id" not in obj:
                        if on_event is not None and on_event(obj):
                            continue
                        self._events.append(obj)
                        continue
                    if obj["id"] != msg_id:
                        continue
                    if "error" in obj:
                        raise CdpError(f"{method}: {obj['error']['message']}")
                    return obj.get("result", {})
            except socket.timeout:
                raise CdpError(f"{method}: timeout")
            except ConnectionError:
                raise CdpError(f"{method}: connection closed")

    def next_event(self, timeout: float = 1.0) -> Optional[dict]:
        with self._lock:
            if self._events:
                return self._events.popleft()
            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                try:
                    obj = self._parse(self._recv(remaining), "")
                except socket.timeout:
                    return None
                except ConnectionError:
                    raise CdpError("connection closed")
                if "id" in obj:
                    continue
                return obj

    def pump_events(self, on_event: Callable[[dict], bool]) -> None:
        """Hand every queued event to on_event; keep the ones it refuses."""
        with self._lock:
            kept = collections.deque()
            while self._events:
                event = self._events.popleft()
                if not on_event(event):
                    kept.append(event)
            self._events = kept

    def wait_event(
        self,
        method: str,
        session_id: Optional[str] = None,
        timeout: float = 10.0,
        on_event: Optional[Callable[[dict], bool]] = None,
    ) -> Optional[dict]:
        with self._lock:
            i = 0
            while i < len(self._events):
                event = self._events[i]
                if on_event is not None and on_event(event):
                    del self._events[i]
                    continue
                if self._matches(event, method, session_id):
                    del self._events[i]
                    return event
                i += 1
            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                try:
                    obj = self._parse(self._recv(remaining), "")
                except socket.timeout:
                    return None
                except ConnectionError:
                    raise CdpError("connection closed")
                if "id" in obj:
                    continue
                if on_event is not None and on_event(obj):
                    continue
                if self._matches(obj, method, session_id):
                    return obj
                self._events.append(obj)

    @staticmethod
    def _matches(event: dict, method: str, session_id: Optional[str]) -> bool:
        if event.get("method") != method:
            return False
        if session_id is not None and event.get("sessionId") != session_id:
            return False
        return True

    def close(self) -> None:
        with self._lock:
            if self._sock is not None:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None


def read_devtools_active_port(profile_dir: str):
    path = os.path.join(profile_dir, "DevToolsActivePort")
    try:
        with open(path) as handle:
            lines = handle.read().splitlines()
    except OSError:
        return None
    if len(lines) < 2:
        return None
    try:
        port = int(lines[0].strip())
    except ValueError:
        return None
    if not 1 <= port <= 65535:
        return None
    ws_path = lines[1].strip()
    if not ws_path.startswith("/devtools/browser/"):
        return None
    return (port, ws_path)


def browser_ws_url(profile_dir: str) -> Optional[str]:
    parsed = read_devtools_active_port(profile_dir)
    if parsed is None:
        return None
    port, ws_path = parsed
    return f"ws://127.0.0.1:{port}{ws_path}"
