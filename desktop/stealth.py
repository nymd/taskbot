"""CDP injector daemon: patches new tabs with stealth.js next to the desktop agent."""

from __future__ import annotations

import os
import sys
import threading
import time

import cdp

PROFILES_ROOT = '/root/taskbot/profiles'
STEALTH_JS_PATH = '/opt/taskbot/stealth.js'
POLL_SECONDS = 2.0
RESTART_BACKOFF_SECONDS = 10.0

_AUTO_ATTACH = {
    'autoAttach': True,
    'waitForDebuggerOnStart': False,
    'flatten': True,
}

_INJECT_TYPES = ('page', 'iframe')


def attach_handler(conn, source, event) -> None:
    params = event.get('params', {})
    target_info = params.get('targetInfo', {})
    if target_info.get('type') not in _INJECT_TYPES:
        return
    session_id = params.get('sessionId')
    try:
        conn.call('Page.addScriptToEvaluateOnNewDocument',
                  {'source': source}, session_id=session_id)
        conn.call('Target.setAutoAttach', dict(_AUTO_ATTACH), session_id=session_id)
    except cdp.CdpError:
        pass


def watch_profile(profile_dir, source, *, connect=None, conn=None,
                  should_stop=lambda: False) -> None:
    if conn is None:
        ws_url = cdp.browser_ws_url(profile_dir)
        if ws_url is None:
            return
        conn = cdp.CdpConnection(ws_url, connect=connect)
    try:
        conn.call('Target.setAutoAttach', dict(_AUTO_ATTACH))
        for target in conn.call('Target.getTargets').get('targetInfos', []):
            if target.get('type') not in _INJECT_TYPES:
                continue
            try:
                result = conn.call('Target.attachToTarget',
                                   {'targetId': target.get('targetId'),
                                    'flatten': True})
                session_id = result.get('sessionId')
                conn.call('Page.addScriptToEvaluateOnNewDocument',
                          {'source': source}, session_id=session_id)
            except cdp.CdpError:
                pass
        while not should_stop():
            try:
                event = conn.next_event(1.0)
            except cdp.CdpError:
                return
            if event is None:
                continue
            if event.get('method') == 'Target.attachedToTarget':
                attach_handler(conn, source, event)
    finally:
        conn.close()


def run(root=PROFILES_ROOT, stealth_path=STEALTH_JS_PATH, *,
        watch=watch_profile, sleep=time.sleep, should_stop=lambda: False,
        listdir=os.listdir,
        read_port=cdp.read_devtools_active_port,
        clock=time.monotonic) -> None:
    watchers = {}
    logged = set()
    while not should_stop():
        try:
            source = open(stealth_path).read()
        except OSError:
            source = None
            if stealth_path not in logged:
                logged.add(stealth_path)
                sys.stderr.write(f'stealth: {stealth_path} not readable\n')
                sys.stderr.flush()
            sleep(POLL_SECONDS)
            continue
        try:
            names = list(listdir(root))
        except OSError:
            names = []
        for name in names:
            try:
                profile_dir = os.path.join(root, name)
                if not os.path.isdir(profile_dir):
                    continue
                parsed = read_port(profile_dir)
                if parsed is None:
                    continue
                entry = watchers.get(profile_dir)
                if entry is not None:
                    if entry['port'] == parsed and entry['thread'].is_alive():
                        continue
                    if entry['port'] == parsed:
                        # (port, path) unchanged but watcher died: restart after backoff.
                        if entry.get('died') is None:
                            entry['died'] = clock()
                        if clock() - entry['died'] < RESTART_BACKOFF_SECONDS:
                            continue
                    entry['thread'].join(timeout=0)

                def body(profile_dir=profile_dir, parsed=parsed, source=source):
                    try:
                        watch(profile_dir, source, should_stop=should_stop)
                    except BaseException as exc:
                        msg = f'{parsed[0]}{parsed[1]}: {exc!r}'
                        if msg not in logged:
                            logged.add(msg)
                            sys.stderr.write(f'stealth: {msg}\n')
                            sys.stderr.flush()

                thread = threading.Thread(target=body, daemon=True)
                watchers[profile_dir] = {'thread': thread, 'port': parsed}
                thread.start()
            except BaseException as exc:
                if str(exc) not in logged:
                    logged.add(str(exc))
                    sys.stderr.write(f'stealth: {exc}\n')
                    sys.stderr.flush()
        sleep(POLL_SECONDS)


def main():
    run()


if __name__ == '__main__':
    main()
