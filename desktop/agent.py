"""HTTP control service for a Grokbot desktop container.

Runs inside the desktop container and lets the Grokbot server drive the
X displays: screenshots, mouse/keyboard input, shell commands, screen
management and Library downloads. Standard library only.
"""

from __future__ import annotations

import base64
import hmac
import http.server
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from typing import Any
import humaninput

LIBRARY_ROOT = '/root/grokbot/files'
DEFAULT_DISPLAY = ':99'
DEFAULT_VNC_PORT = 5900
DEFAULT_SCREEN = 'default'
MAX_EXTRA_SCREENS = 3
VNC_PASSWD_FILE = '/etc/grokbot/vncpasswd'
MAX_BODY_BYTES = 4 * 1024 * 1024
MAX_OUTPUT_CHARS = 200000
SECRET_ENV = ('DESKTOP_TOKEN', 'VNC_PASSWORD')
HUMAN = humaninput.Humanizer(enabled=humaninput.enabled())

import chromeproc
import cdpfetch


class NoFreeScreen(Exception):
    """Raised when all extra screens are already active."""


class ValidationError(Exception):
    """Raised for a bad request field; the message is the client-facing error."""


def parse_resolution(s: str) -> tuple[int, int]:
    """'1280x800x24' or '1920x1080' -> (width, height)."""
    parts = s.split('x')
    if len(parts) not in (2, 3):
        raise ValueError(f'bad resolution: {s!r}')
    for part in parts[:2]:
        if not part.isdigit():
            raise ValueError(f'bad resolution: {s!r}')
    width, height = int(parts[0]), int(parts[1])
    if width <= 0 or height <= 0:
        raise ValueError(f'bad resolution: {s!r}')
    return width, height


def resolution_depth(s: str) -> int:
    """Colour depth from 'WxHxD'; 24 when the depth part is missing."""
    parts = s.split('x')
    if len(parts) == 3 and parts[2].isdigit() and int(parts[2]) > 0:
        return int(parts[2])
    return 24


def screen_display(screen_id: str | None) -> tuple[str, int]:
    """Screen id -> (X display, VNC port)."""
    if screen_id in (None, '', DEFAULT_SCREEN):
        return DEFAULT_DISPLAY, DEFAULT_VNC_PORT
    if not isinstance(screen_id, str) or not screen_id.startswith('screen-'):
        raise ValueError(f'unknown screen: {screen_id!r}')
    suffix = screen_id[len('screen-'):]
    if not suffix.isdigit():
        raise ValueError(f'unknown screen: {screen_id!r}')
    number = int(suffix)
    if number < 1 or number > MAX_EXTRA_SCREENS:
        raise ValueError(f'unknown screen: {screen_id!r}')
    return f':{number}', DEFAULT_VNC_PORT + number


def check_auth(header: str | None, token: str) -> bool:
    """True only for an exact 'Bearer <token>' header and a non-empty token."""
    if not token or not header:
        return False
    expected = ('Bearer ' + token).encode('utf-8')
    return hmac.compare_digest(header.encode('utf-8', 'surrogateescape'), expected)


def click_args(button: str, double: bool) -> list[str]:
    buttons = {'left': '1', 'middle': '2', 'right': '3'}
    if button not in buttons:
        raise ValueError(f'unknown button: {button!r}')
    number = buttons[button]
    if double:
        return ['click', '--repeat', '2', '--delay', '80', number]
    return ['click', number]


def scroll_args(direction: str, amount: int) -> list[str]:
    buttons = {'up': '4', 'down': '5'}
    if direction not in buttons:
        raise ValueError(f'unknown direction: {direction!r}')
    clicks = min(max(int(amount), 1), 20)
    return ['click', '--repeat', str(clicks), buttons[direction]]


def resolve_library_path(path: str, root: str | None = None) -> str | None:
    """Realpath of path when it is inside the Library, else None."""
    if not isinstance(path, str) or not os.path.isabs(path):
        return None
    real_root = os.path.realpath(LIBRARY_ROOT if root is None else root)
    real = os.path.realpath(path)
    if real == real_root or real.startswith(real_root + os.sep):
        return real
    return None


def content_disposition(name: str) -> str:
    """RFC 6266/5987 attachment header: ASCII fallback plus UTF-8 percent-encoded name."""
    fallback = ''.join(
        c if 0x20 <= ord(c) <= 0x7e and c not in '"\\;' else '_'
        for c in name.replace('\r', '').replace('\n', '')
    )
    if not fallback or set(fallback) <= set('_.'):
        fallback = 'download'
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{urllib.parse.quote(name, safe='')}"


def run_bash(command: str, display: str, timeout: int, cwd: str | None = None) -> dict:
    """Run command in a login bash via a script file (so pkill -f cannot match it).

    Bash's own exit ends the call, not pipe EOF: a background job it started
    (e.g. ``python3 -m http.server 8000 &``) inherits the output pipe, so
    waiting on EOF would block the full timeout and get the whole process
    group killed. We watch the pipe with select, return as soon as bash exits
    (draining the rest for a short grace or until EOF) and leave the process
    group alone so background jobs keep running. When bash exits but writers are
    still on the pipe, a daemon thread keeps draining and discarding it so the
    background jobs never see EPIPE/SIGPIPE. A bash that does not exit in time
    still has its group killed and reports exit_code 124.
    """
    fd, script = tempfile.mkstemp(prefix='grokbot-cmd-', suffix='.sh')
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(command)
    env = {key: value for key, value in os.environ.items() if key not in SECRET_ENV}
    env['DISPLAY'] = display
    timed_out = False
    handed_off = False
    exit_code = 0
    chunks: list[bytes] = []
    proc = None
    try:
        proc = subprocess.Popen(
            ['bash', '-l', script],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            cwd=cwd or os.environ.get('HOME') or '/',
            env=env,
            start_new_session=True,
        )
        pipe_fd = proc.stdout.fileno()
        eof = False
        deadline = time.monotonic() + timeout
        while proc.poll() is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            ready, _, _ = select.select([pipe_fd], [], [], min(remaining, 0.05))
            if ready:
                try:
                    data = os.read(pipe_fd, 65536)
                except OSError:
                    eof = True
                else:
                    if data:
                        chunks.append(data)
                    else:
                        eof = True
        if timed_out:
            _kill_process_group(proc)
            try:
                proc.wait(timeout=5)
            except (subprocess.TimeoutExpired, OSError):
                try:
                    proc.kill()
                except OSError:
                    pass
            _drain_pipe(pipe_fd, chunks, 1.0, eof)
            exit_code = 124
        else:
            reached_eof = _drain_pipe(pipe_fd, chunks, 0.5, eof)
            exit_code = proc.returncode if proc.returncode is not None else 0
            if not reached_eof:
                threading.Thread(
                    target=_discard_pipe, args=(proc.stdout,), daemon=True
                ).start()
                handed_off = True
    finally:
        if proc is not None and proc.stdout is not None and not handed_off:
            try:
                proc.stdout.close()
            except OSError:
                pass
        try:
            os.unlink(script)
        except OSError:
            pass
    output = b''.join(chunks).decode('utf-8', errors='replace')
    if timed_out:
        output += f'\n[timed out after {timeout}s]'
    output = output[-MAX_OUTPUT_CHARS:]
    return {'success': exit_code == 0, 'output': output, 'exit_code': exit_code}


def _drain_pipe(pipe_fd: int, chunks: list[bytes], grace: float, eof: bool) -> bool:
    """Read whatever the pipe still offers for up to grace seconds, or until EOF.

    Returns True when EOF was reached (no writers remain), False otherwise.
    """
    if eof:
        return True
    deadline = time.monotonic() + grace
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        ready, _, _ = select.select([pipe_fd], [], [], remaining)
        if not ready:
            return False
        try:
            data = os.read(pipe_fd, 65536)
        except OSError:
            return True
        if not data:
            return True
        chunks.append(data)


def _discard_pipe(pipe) -> None:
    """Keep draining a pipe a background job still writes to, then close it.

    Used when bash exited in time but writers (background jobs) still hold the
    write end: closing our read end would make their next write fail with
    EPIPE/SIGPIPE, so we read and discard until EOF and only then close.
    """
    fd = pipe.fileno()
    while True:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
    try:
        pipe.close()
    except OSError:
        pass


def _kill_process_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _terminate_group(proc: subprocess.Popen, grace: float = 3.0) -> None:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    deadline = time.monotonic() + grace
    while proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if proc.poll() is None:
        _kill_process_group(proc)
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            pass


class Desktop:
    """The real screen manager: Xvfb + XFCE/xfwm4 + x11vnc per screen."""

    def __init__(self, resolution: str = '1280x800x24') -> None:
        self.width, self.height = parse_resolution(resolution)
        self.depth = resolution_depth(resolution)
        self._lock = threading.Lock()
        self._screens: dict[str, dict] = {}
        self._procs: dict[int, list[subprocess.Popen]] = {}
        self._starting: set[int] = set()

    def list_screens(self) -> list[dict]:
        with self._lock:
            screens = [dict(s) for s in self._screens.values()]
        screens.sort(key=lambda s: (not s['default'], int(s['display'][1:])))
        return screens

    def get_screen(self, screen_id: str | None) -> dict:
        with self._lock:
            screen = self._screens.get(_normalize_screen_id(screen_id))
        if screen is None:
            raise KeyError(f'unknown screen: {screen_id!r}')
        return dict(screen)

    def display_for(self, screen_id: str | None) -> str:
        return self.get_screen(screen_id)['display']

    def create_screen(self) -> dict:
        with self._lock:
            number = next((n for n in range(1, MAX_EXTRA_SCREENS + 1) if n not in self._procs and n not in self._starting), None)
            if number is None:
                raise NoFreeScreen('no free screen')
            self._starting.add(number)
        try:
            screen, procs = self._start_screen(number)
        except Exception:
            with self._lock:
                self._starting.discard(number)
            raise
        with self._lock:
            self._starting.discard(number)
            self._screens[screen['id']] = screen
            self._procs[number] = procs
        return dict(screen)

    def delete_screen(self, screen_id: str | None) -> None:
        normalized = _normalize_screen_id(screen_id)
        with self._lock:
            screen = self._screens.get(normalized)
            if screen is None:
                raise KeyError(f'unknown screen: {screen_id!r}')
            if screen['default']:
                raise ValueError('cannot delete the default screen')
            number = int(screen['display'][1:])
            procs = self._procs.pop(number, [])
            del self._screens[normalized]
        for proc in procs:
            _terminate_group(proc)
        _clear_x_locks(number)

    def start_default(self) -> None:
        with self._lock:
            if DEFAULT_SCREEN in self._screens:
                return
            screen, procs = self._start_screen(99)
            self._screens[DEFAULT_SCREEN] = screen
            self._procs[99] = procs

    def stop_all(self) -> None:
        with self._lock:
            procs = [p for group in self._procs.values() for p in group]
            self._procs.clear()
            self._screens.clear()
        for proc in procs:
            _terminate_group(proc)

    def screenshot(self, screen_id: str | None) -> dict:
        screen = self.get_screen(screen_id)
        proc = subprocess.run(
            ['import', '-silent', '-window', 'root', '-display', screen['display'], '-quality', '75', 'jpeg:-'],
            capture_output=True,
            timeout=30,
        )
        if proc.returncode != 0:
            raise RuntimeError(_stderr_text(proc) or f'screenshot failed with exit code {proc.returncode}')
        return {
            'image': base64.b64encode(proc.stdout).decode('ascii'),
            'mime_type': 'image/jpeg',
            'width': screen['width'],
            'height': screen['height'],
        }

    def xdotool(self, screen_id: str | None, args: list[str]) -> None:
        display = self.display_for(screen_id)
        proc = subprocess.run(
            ['xdotool', *args],
            env={**os.environ, 'DISPLAY': display},
            timeout=30,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(_stderr_text(proc) or f'xdotool failed with exit code {proc.returncode}')

    def _start_screen(self, number: int) -> tuple[dict, list[subprocess.Popen]]:
        """Spawn the screen's processes; return (screen, procs) without storing them.

        Callers store procs under the lock so a concurrent stop_all cannot miss
        them; on failure the spawned processes are cleaned up here.
        """
        display = f':{number}'
        _clear_x_locks(number)
        procs: list[subprocess.Popen] = []
        try:
            procs.append(self._spawn('xvfb', number, [
                'Xvfb', display, '-screen', '0', f'{self.width}x{self.height}x{self.depth}',
                '-nolisten', 'tcp', '-ac',
            ]))
            _wait_for_display(number)
            if number == 99:
                procs.append(self._spawn('xfce', number, ['dbus-launch', '--exit-with-session', 'startxfce4'], {'DISPLAY': display}))
            else:
                procs.append(self._spawn('xfwm4', number, ['xfwm4'], {'DISPLAY': display}))
            _, vnc_port = screen_display(DEFAULT_SCREEN if number == 99 else f'screen-{number}')
            procs.append(self._spawn('x11vnc', number, [
                'x11vnc', '-display', display, '-rfbport', str(vnc_port),
                '-rfbauth', VNC_PASSWD_FILE, '-forever', '-shared', '-noxdamage', '-quiet',
            ]))
        except Exception:
            for proc in procs:
                _terminate_group(proc)
            _clear_x_locks(number)
            raise
        screen = {
            'id': DEFAULT_SCREEN if number == 99 else f'screen-{number}',
            'display': display,
            'width': self.width,
            'height': self.height,
            'default': number == 99,
        }
        return screen, procs

    def _spawn(self, name: str, number: int, argv: list[str], env: dict[str, str] | None = None) -> subprocess.Popen:
        full_env = {key: value for key, value in os.environ.items() if key not in SECRET_ENV}
        if env:
            full_env.update(env)
        log_path = f'/tmp/grokbot-{name}-{number}.log'
        log = open(log_path, 'wb')
        try:
            return subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=full_env,
            )
        finally:
            log.close()


def _normalize_screen_id(screen_id: str | None) -> str:
    if screen_id in (None, '', DEFAULT_SCREEN):
        return DEFAULT_SCREEN
    return screen_id


def _clear_x_locks(number: int) -> None:
    for path in (f'/tmp/.X{number}-lock', f'/tmp/.X11-unix/X{number}'):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def _wait_for_display(number: int, timeout: float = 15.0) -> None:
    path = f'/tmp/.X11-unix/X{number}'
    deadline = time.monotonic() + timeout
    while not os.path.exists(path):
        if time.monotonic() > deadline:
            raise RuntimeError(f'timed out waiting for display :{number}')
        time.sleep(0.1)


def _stderr_text(proc: subprocess.CompletedProcess) -> str:
    stderr = proc.stderr or b''
    if isinstance(stderr, bytes):
        stderr = stderr.decode('utf-8', errors='replace')
    return stderr.strip()


_ROUTES: dict[str, frozenset[str]] = {
    '/health': frozenset({'GET'}),
    '/screens': frozenset({'GET', 'POST'}),
    '/screenshot': frozenset({'GET'}),
    '/click': frozenset({'POST'}),
    '/mouse-move': frozenset({'POST'}),
    '/drag': frozenset({'POST'}),
    '/type': frozenset({'POST'}),
    '/key': frozenset({'POST'}),
    '/scroll': frozenset({'POST'}),
    '/bash': frozenset({'POST'}),
    '/files': frozenset({'GET'}),
    '/cdp-fetch': frozenset({'POST'}),
}
_BODY_ROUTES = frozenset({'/click', '/mouse-move', '/drag', '/type', '/key', '/scroll', '/bash', '/cdp-fetch'})
_SCREEN_ROUTE = '/screens/<id>'
_SCREEN_METHODS = frozenset({'GET', 'DELETE'})
_BUTTONS = ('left', 'middle', 'right')
_CDP_SEMAPHORE = threading.BoundedSemaphore(3)


def _match_route(path: str) -> tuple[str | None, str | None, frozenset[str] | None]:
    methods = _ROUTES.get(path)
    if methods is not None:
        return path, None, methods
    if path.startswith('/screens/'):
        screen_id = path[len('/screens/'):]
        if screen_id and '/' not in screen_id:
            return _SCREEN_ROUTE, screen_id, _SCREEN_METHODS
    return None, None, None


def _require_int(body: dict, field: str) -> int:
    value = body.get(field)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValidationError(f'{field} must be a non-negative integer')
    return value


def _optional_int(body: dict, field: str, default: int) -> int:
    value = body.get(field)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValidationError(f'{field} must be an integer')
    return value


def _require_str(body: dict, field: str, non_empty: bool = False) -> str:
    value = body.get(field)
    if not isinstance(value, str) or (non_empty and not value):
        raise ValidationError(f'{field} must be a non-empty string' if non_empty else f'{field} must be a string')
    return value


def _button_of(body: dict) -> str:
    value = body.get('button', 'left')
    if value is None:
        value = 'left'
    if value not in _BUTTONS:
        raise ValidationError('button must be one of left, middle, right')
    return value


def _direction_of(body: dict) -> str:
    value = body.get('direction')
    if value not in ('up', 'down'):
        raise ValidationError('direction must be up or down')
    return value


def _parse_json_object(raw: bytes) -> dict | None:
    try:
        parsed = json.loads(raw.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


class _RequestHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    token: str = ''
    desktop: Any = None

    def do_GET(self) -> None:
        self._handle('GET')

    def do_POST(self) -> None:
        self._handle('POST')

    def do_DELETE(self) -> None:
        self._handle('DELETE')

    def do_PUT(self) -> None:
        self._handle('PUT')

    def do_PATCH(self) -> None:
        self._handle('PATCH')

    def do_HEAD(self) -> None:
        self._handle('HEAD')

    def do_OPTIONS(self) -> None:
        self._handle('OPTIONS')

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _handle(self, method: str) -> None:
        split = urllib.parse.urlsplit(self.path)
        path = split.path
        self._status = 500
        self._sent = False
        try:
            self._dispatch(method, path, urllib.parse.parse_qs(split.query))
        except Exception as exc:
            if not self._sent:
                self._json(500, {'error': str(exc)})
        sys.stderr.write(f'{method} {path} {self._status}\n')
        sys.stderr.flush()

    def _dispatch(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        route, path_screen, methods = _match_route(path)
        if route is None:
            self._reject(404, 'not found')
            return
        if method not in methods:
            self._reject(405, 'method not allowed')
            return
        if route != '/health' and not check_auth(self.headers.get('Authorization'), self.token):
            self._reject(401, 'unauthorized')
            return
        raw = self._read_body()
        if raw is None:
            self._reject(413, 'request body too large')
            return
        body: dict = {}
        if route in _BODY_ROUTES:
            parsed = _parse_json_object(raw)
            if parsed is None:
                self._json(400, {'error': 'invalid JSON'})
                return
            body = parsed
        if route == '/health':
            self._json(200, {'ok': True})
        elif route == '/screens':
            self._screens_route(method)
        elif route == _SCREEN_ROUTE:
            self._screen_route(method, path_screen)
        elif route == '/files':
            self._files_route(query)
        elif route == '/cdp-fetch':
            self._cdp_fetch_route(query, body)
        else:
            self._screen_api(route, query, body)

    def _screens_route(self, method: str) -> None:
        if method == 'GET':
            self._json(200, {'screens': self.desktop.list_screens()})
            return
        try:
            self._json(201, self.desktop.create_screen())
        except NoFreeScreen:
            self._json(409, {'error': 'no free screen'})

    def _screen_route(self, method: str, screen_id: str | None) -> None:
        if method == 'GET':
            try:
                self._json(200, self.desktop.get_screen(screen_id))
            except KeyError:
                self._json(404, {'error': 'unknown screen'})
            return
        try:
            self.desktop.delete_screen(screen_id)
        except ValueError:
            self._json(400, {'error': 'cannot delete the default screen'})
            return
        except KeyError:
            self._json(404, {'error': 'unknown screen'})
            return
        self._no_content()

    def _files_route(self, query: dict[str, list[str]]) -> None:
        requested = (query.get('path') or [''])[0]
        if not requested:
            self._json(400, {'error': 'path required'})
            return
        real = resolve_library_path(requested)
        if real is None:
            self._json(403, {'error': 'forbidden'})
            return
        if not os.path.isfile(real):
            self._json(404, {'error': 'not found'})
            return
        disposition = content_disposition(os.path.basename(real))
        self._status = 200
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(os.path.getsize(real)))
        self.send_header('Content-Disposition', disposition)
        self.end_headers()
        self._sent = True
        with open(real, 'rb') as handle:
            while True:
                chunk = handle.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _cdp_request(self, body: dict) -> dict:
        mode = body.get('mode')
        if mode not in ('search', 'read', 'shot'):
            raise ValidationError("mode must be 'search', 'read' or 'shot'")
        bot_id = _require_str(body, 'bot_id')
        chromeproc.profile_dir(bot_id)
        req: dict = {'mode': mode, 'bot_id': bot_id}
        if mode == 'search':
            query = _require_str(body, 'query', non_empty=True)
            if len(query) > 500:
                raise ValidationError('query too long')
            req['query'] = query
        else:
            url = _require_str(body, 'url', non_empty=True)
            if len(url) > 2048:
                raise ValidationError('url too long')
            req['url'] = url
        req['max_results'] = min(max(_optional_int(body, 'max_results', 5), 1), 10)
        req['max_chars'] = min(max(_optional_int(body, 'max_chars', 20000), 1000), 60000)
        time_range = body.get('time_range')
        if time_range in ('day', 'month', 'year'):
            req['time_range'] = time_range
        return req

    def _cdp_fetch_route(self, query: dict[str, list[str]], body: dict) -> None:
        screen = (query.get('screen') or [''])[0] or DEFAULT_SCREEN
        try:
            screen_display(screen)
        except ValueError:
            self._json(404, {'error': 'unknown screen'})
            return
        try:
            req = self._cdp_request(body)
        except (ValidationError, ValueError, TypeError) as exc:
            self._json(400, {'error': str(exc)})
            return
        try:
            display = self.desktop.display_for(screen)
        except KeyError:
            self._json(404, {'error': 'unknown screen'})
            return
        start = time.monotonic()
        if not _CDP_SEMAPHORE.acquire(timeout=12):
            self._json(200, {'ok': False, 'reason': 'timeout', 'detail': 'browser busy'})
            return
        try:
            bot_id = req['bot_id']
            if not chromeproc.ensure_chrome(bot_id, display, timeout=8.0):
                self._json(200, {'ok': False, 'reason': 'no_chrome'})
                return
            budget = 40.0 - (time.monotonic() - start)
            try:
                result = cdpfetch.cdp_fetch(chromeproc.profile_dir(bot_id), req, budget=budget)
            except Exception as exc:
                result = {'ok': False, 'reason': 'error', 'detail': str(exc)[:200]}
            self._json(200, result)
        finally:
            _CDP_SEMAPHORE.release()

    def _screen_api(self, route: str, query: dict[str, list[str]], body: dict) -> None:
        screen = (query.get('screen') or [''])[0] or DEFAULT_SCREEN
        try:
            screen_display(screen)
        except ValueError:
            self._json(404, {'error': 'unknown screen'})
            return
        try:
            if route == '/screenshot':
                self._json(200, self.desktop.screenshot(screen))
                return
            if route == '/bash':
                command = _require_str(body, 'command')
                timeout = min(max(_optional_int(body, 'timeout', 120), 1), 300)
                self._json(200, run_bash(command, self.desktop.display_for(screen), timeout))
                return
            if route == '/click':
                x = _require_int(body, 'x')
                y = _require_int(body, 'y')
                self._move(screen, x, y)
                args = click_args(_button_of(body), bool(body.get('double')))
                self.desktop.xdotool(screen, HUMAN.click_args(args, bool(body.get('double'))) if HUMAN else args)
            elif route == '/mouse-move':
                self._move(screen, _require_int(body, 'x'), _require_int(body, 'y'))
            elif route == '/drag':
                self._move(screen, _require_int(body, 'start_x'), _require_int(body, 'start_y'))
                self.desktop.xdotool(screen, ['mousedown', '1'])
                self._move(screen, _require_int(body, 'end_x'), _require_int(body, 'end_y'))
                self.desktop.xdotool(screen, ['mouseup', '1'])
            elif route == '/type':
                text = _require_str(body, 'text')
                self.desktop.xdotool(screen, HUMAN.type_args(text) if HUMAN else ['type', '--delay', '12', '--', text])
            elif route == '/key':
                key = _require_str(body, 'key', non_empty=True)
                self.desktop.xdotool(screen, ['key', '--clearmodifiers', '--', key])
            elif route == '/scroll':
                x = _require_int(body, 'x')
                y = _require_int(body, 'y')
                direction = _direction_of(body)
                amount = _optional_int(body, 'amount', 3)
                self._move(screen, x, y)
                self.desktop.xdotool(screen, scroll_args(direction, amount))
            else:
                self._json(404, {'error': 'not found'})
                return
            self._json(200, {'ok': True})
        except ValidationError as exc:
            self._json(400, {'error': str(exc)})
        except ValueError as exc:
            self._json(400, {'error': str(exc)})
        except KeyError:
            self._json(404, {'error': 'unknown screen'})

    def _move(self, screen: str, x: int, y: int) -> None:
        args = HUMAN.move_args(screen, int(x), int(y)) if HUMAN else ['mousemove', '--sync', str(int(x)), str(int(y))]
        self.desktop.xdotool(screen, args)

    def _read_body(self) -> bytes | None:
        header = self.headers.get('Content-Length')
        if header is None:
            return b''
        try:
            length = int(header)
        except ValueError:
            self.close_connection = True
            return b''
        if length < 0:
            self.close_connection = True
            return b''
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            return None
        return self.rfile.read(length)

    def _reject(self, status: int, message: str) -> None:
        self.close_connection = True
        self._json(status, {'error': message})

    def _json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload).encode('utf-8')
        self._status = status
        self.send_response(status)
        if self.close_connection:
            self.send_header('Connection', 'close')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self._sent = True
        try:
            self.wfile.write(data)
        except OSError:
            self.close_connection = True

    def _no_content(self) -> None:
        self._status = 204
        self.send_response(204)
        if self.close_connection:
            self.send_header('Connection', 'close')
        self.end_headers()
        self._sent = True


class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: Any, client_address: tuple[str, int]) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, OSError):
            sys.stderr.write(f'connection closed by {client_address[0]}:{client_address[1]}\n')
            return
        super().handle_error(request, client_address)


def make_server(host: str, port: int, token: str, desktop: Any) -> http.server.ThreadingHTTPServer:
    """ThreadingHTTPServer implementing the desktop control API."""

    class Handler(_RequestHandler):
        pass

    Handler.token = token
    Handler.desktop = desktop
    return _Server((host, port), Handler)


def main() -> None:
    token = os.environ.get('DESKTOP_TOKEN', '')
    if not token:
        sys.stderr.write('agent: DESKTOP_TOKEN is required\n')
        sys.exit(2)
    resolution = os.environ.get('RESOLUTION') or '1280x800x24'
    for directory in ('/root/grokbot/profiles', LIBRARY_ROOT):
        os.makedirs(directory, exist_ok=True)
    for secret in SECRET_ENV:
        os.environ.pop(secret, None)
    try:
        desktop = Desktop(resolution)
    except ValueError as exc:
        sys.stderr.write(f'agent: {exc}\n')
        sys.exit(2)
    desktop.start_default()
    server = make_server('0.0.0.0', 7400, token, desktop)

    def on_signal(signum: int, frame: Any) -> None:
        def stop() -> None:
            server.shutdown()
            desktop.stop_all()

        threading.Thread(target=stop, daemon=True).start()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    sys.stderr.write('agent: listening on 0.0.0.0:7400\n')
    try:
        server.serve_forever()
    finally:
        desktop.stop_all()


if __name__ == '__main__':
    main()
