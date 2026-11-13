"""Start and probe the bot's desktop Chrome so CDP fetches have a browser.

The bot's Chrome is the one launched with ``--user-data-dir=<profile>``; this
module brings it up on demand and reports whether its remote debugging port is
reachable. Standard library only.
"""

from __future__ import annotations

import glob
import os
import re
import socket
import subprocess
import threading
import time

PROFILES_ROOT = '/root/grokbot/profiles'
_BOT_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def profile_dir(bot_id: str, root: str = PROFILES_ROOT) -> str:
    """Chrome profile directory for a bot id, validated against path tricks."""
    if not isinstance(bot_id, str) or not _BOT_ID_RE.match(bot_id):
        raise ValueError('invalid bot_id')
    return os.path.join(root, bot_id)


def _default_probe(profile: str) -> bool:
    """True when DevToolsActivePort names a port that accepts a connection."""
    path = os.path.join(profile, 'DevToolsActivePort')
    try:
        with open(path) as handle:
            line = handle.readline().strip()
        port = int(line)
    except (OSError, ValueError):
        return False
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.5):
            return True
    except OSError:
        return False


def _profile_lock(profile: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _LOCKS.get(profile)
        if lock is None:
            lock = threading.Lock()
            _LOCKS[profile] = lock
        return lock


def _clear_stale(profile: str) -> None:
    for pattern in ('Singleton*', 'DevToolsActivePort'):
        for path in glob.glob(os.path.join(profile, pattern)):
            try:
                os.remove(path)
            except OSError:
                pass


def _spawn(profile: str, bot_id: str, display: str, popen) -> None:
    log = open(f'/tmp/chrome-{bot_id}.log', 'ab')
    try:
        popen(
            [
                'google-chrome',
                '--no-sandbox',
                '--test-type',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-dev-shm-usage',
                '--password-store=basic',
                '--lang=en-US',
                '--remote-debugging-port=0',
                '--user-data-dir=' + profile,
                '--start-maximized',
                'about:blank',
            ],
            env={**os.environ, 'DISPLAY': display},
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    finally:
        log.close()


def ensure_chrome(bot_id: str, display: str, *,
                  run=subprocess.run, popen=subprocess.Popen,
                  sleep=time.sleep, probe=None,
                  root: str = PROFILES_ROOT, timeout: float = 8.0) -> bool:
    """Make sure the bot's Chrome is up and its debug port answers; True if so."""
    if probe is None:
        probe = _default_probe
    profile = profile_dir(bot_id, root)
    with _profile_lock(profile):
        if probe(profile):
            return True
        os.makedirs(profile, exist_ok=True)
        try:
            result = run(['pgrep', '-f', 'user-data-dir=' + profile], capture_output=True)
            running = result.returncode == 0
        except Exception:
            running = False
        if not running:
            _clear_stale(profile)
            _spawn(profile, bot_id, display, popen)
        deadline = time.monotonic() + timeout
        while True:
            if probe(profile):
                return True
            if time.monotonic() >= deadline:
                return False
            sleep(0.25)
