"""Unit tests for the stealth.js CDP injector daemon (desktop/stealth.py)."""

import io
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import cdp
import stealth


class FakeConn:
    def __init__(self, events=None, results=None):
        self.calls = []
        self.events = list(events or [])
        self.results = dict(results or {})
        self.closed = False

    def call(self, method, params=None, session_id=None, timeout=None):
        self.calls.append((method, params, session_id))
        return self.results.get(method, {})

    def next_event(self, timeout=1.0):
        if self.events:
            return self.events.pop(0)
        raise cdp.CdpError('connection closed')

    def close(self):
        self.closed = True


def attach_event(target_type, session_id, target_id='T1', url='about:blank'):
    return {
        'method': 'Target.attachedToTarget',
        'params': {
            'sessionId': session_id,
            'targetInfo': {'type': target_type, 'targetId': target_id, 'url': url},
        },
    }


class AttachHandlerTest(unittest.TestCase):
    def test_page_event_script_then_auto_attach(self):
        conn = FakeConn()
        stealth.attach_handler(conn, 'SRC', attach_event('page', 'S1'))
        self.assertEqual(conn.calls, [
            ('Page.addScriptToEvaluateOnNewDocument', {'source': 'SRC'}, 'S1'),
            ('Target.setAutoAttach',
             {'autoAttach': True, 'waitForDebuggerOnStart': False, 'flatten': True},
             'S1'),
        ])

    def test_iframe_event_handled(self):
        conn = FakeConn()
        stealth.attach_handler(conn, 'SRC', attach_event('iframe', 'S2'))
        self.assertEqual(len(conn.calls), 2)
        self.assertEqual(conn.calls[0][0], 'Page.addScriptToEvaluateOnNewDocument')
        self.assertEqual(conn.calls[1][2], 'S2')

    def test_service_worker_event_ignored(self):
        conn = FakeConn()
        stealth.attach_handler(conn, 'SRC', attach_event('service_worker', 'S3'))
        self.assertEqual(conn.calls, [])

    def test_no_runtime_or_wait_for_debugger_anywhere(self):
        conn = FakeConn()
        stealth.attach_handler(conn, 'SRC', attach_event('page', 'S1'))
        for method, params, _ in conn.calls:
            self.assertNotIn(method, ('Runtime.enable', 'Runtime.runIfWaitingForDebugger'))
            if isinstance(params, dict):
                self.assertNotEqual(params.get('waitForDebuggerOnStart'), True)

    def test_cdp_error_from_first_call_swallowed(self):
        class BoomConn(FakeConn):
            def call(self, method, params=None, session_id=None, timeout=None):
                self.calls.append((method, params, session_id))
                raise cdp.CdpError('target gone')

        conn = BoomConn()
        stealth.attach_handler(conn, 'SRC', attach_event('page', 'S1'))
        self.assertEqual(conn.calls, [
            ('Page.addScriptToEvaluateOnNewDocument', {'source': 'SRC'}, 'S1'),
        ])


class WatchProfileTest(unittest.TestCase):
    def test_full_flow(self):
        conn = FakeConn(events=[
            attach_event('page', 'S1'),
            attach_event('service_worker', 'S2'),
            attach_event('page', 'S3'),
        ], results={
            'Target.getTargets': {'targetInfos': [
                {'type': 'page', 'targetId': 'T1'},
                {'type': 'service_worker', 'targetId': 'T2'},
            ]},
            'Target.attachToTarget': {'sessionId': 'S0'},
        })
        with tempfile.TemporaryDirectory() as root:
            profile_dir = os.path.join(root, 'bot1')
            os.mkdir(profile_dir)
            with open(os.path.join(profile_dir, 'DevToolsActivePort'), 'w') as f:
                f.write('9222\n/devtools/browser/uuid1\n')
            stop = threading.Event()
            stealth.watch_profile(
                profile_dir, 'SRC', conn=conn, should_stop=stop.is_set)
        self.assertTrue(conn.closed)
        self.assertEqual(conn.calls[0], ('Target.setAutoAttach',
                                         {'autoAttach': True, 'waitForDebuggerOnStart': False,
                                          'flatten': True}, None))
        self.assertEqual(conn.calls[1][0], 'Target.getTargets')
        self.assertIn(('Target.attachToTarget', {'targetId': 'T1', 'flatten': True}, None),
                      conn.calls)
        self.assertIn(('Page.addScriptToEvaluateOnNewDocument', {'source': 'SRC'}, 'S0'),
                      conn.calls)
        self.assertNotIn(('Target.attachToTarget', {'targetId': 'T2', 'flatten': True}, None),
                         conn.calls)
        methods = [c[0] for c in conn.calls]
        self.assertEqual(methods.count('Page.addScriptToEvaluateOnNewDocument'), 3)
        self.assertEqual(methods.count('Target.setAutoAttach'), 3)

    def test_returns_on_cdp_error_and_closes(self):
        conn = FakeConn(events=[])
        self.assertFalse(conn.closed)
        with tempfile.TemporaryDirectory() as root:
            profile_dir = os.path.join(root, 'bot1')
            os.mkdir(profile_dir)
            with open(os.path.join(profile_dir, 'DevToolsActivePort'), 'w') as f:
                f.write('9222\n/devtools/browser/uuid1\n')
            stealth.watch_profile(profile_dir, 'SRC', conn=conn)
        self.assertTrue(conn.closed)


class RunTest(unittest.TestCase):
    def _write_port(self, root, name, port, uuid):
        profile_dir = os.path.join(root, name)
        os.mkdir(profile_dir)
        with open(os.path.join(profile_dir, 'DevToolsActivePort'), 'w') as f:
            f.write(f'{port}\n/devtools/browser/{uuid}\n')
        return profile_dir

    def _run_blocker(self, release):
        started = []
        gate = threading.Event()

        def watch(profile_dir, source, **kwargs):
            started.append(profile_dir)
            gate.set()
            release.wait(timeout=10)

        return watch, started, gate

    def test_dedup_and_restart(self):
        with tempfile.TemporaryDirectory() as root:
            self._write_port(root, 'bot1', 9222, 'uuid1')
            self._write_port(root, 'bot2', 9223, 'uuid2')
            os.mkdir(os.path.join(root, 'bot3'))
            stealth_path = os.path.join(root, 'stealth.js')
            with open(stealth_path, 'w') as f:
                f.write('SRC')
            release = threading.Event()
            watch, started, gate = self._run_blocker(release)
            loops = {'n': 0}

            def should_stop():
                loops['n'] += 1
                return loops['n'] > 2

            def run_daemon():
                buf = io.StringIO()
                with redirect_stderr(buf):
                    stealth.run(root=root, stealth_path=stealth_path, watch=watch,
                                sleep=lambda s: None, should_stop=should_stop)

            t = threading.Thread(target=run_daemon, daemon=True)
            t.start()
            self.assertTrue(gate.wait(timeout=10))
            release.set()
            t.join(timeout=10)
        self.assertEqual(sorted(started),
                         sorted([os.path.join(root, 'bot1'), os.path.join(root, 'bot2')]))

    def test_port_change_starts_new_watcher(self):
        with tempfile.TemporaryDirectory() as root:
            profile1 = self._write_port(root, 'bot1', 9222, 'uuid1')
            stealth_path = os.path.join(root, 'stealth.js')
            with open(stealth_path, 'w') as f:
                f.write('SRC')
            gate = threading.Event()
            release1 = threading.Event()
            release2 = threading.Event()
            started = []

            def watch(profile_dir, source, **kwargs):
                started.append(profile_dir)
                gate.set()
                if len(started) == 1:
                    release1.wait(timeout=10)
                else:
                    release2.wait(timeout=10)

            loops = {'n': 0}

            def should_stop():
                loops['n'] += 1
                return loops['n'] > 3

            def mutate_after_first():
                gate.wait(timeout=10)
                with open(os.path.join(profile1, 'DevToolsActivePort'), 'w') as f:
                    f.write('9224\n/devtools/browser/uuid-new\n')
                release1.set()

            def run_daemon():
                with redirect_stderr(io.StringIO()):
                    stealth.run(root=root, stealth_path=stealth_path, watch=watch,
                                sleep=lambda s: None, should_stop=should_stop)

            t = threading.Thread(target=run_daemon, daemon=True)
            t.start()
            self.assertTrue(gate.wait(timeout=10))
            self.assertEqual(len(started), 1)
            mutator = threading.Thread(target=mutate_after_first, daemon=True)
            mutator.start()
            mutator.join(timeout=10)
            self.assertTrue(release1.is_set())
            release2.set()
            deadline = time.monotonic() + 10
            while len(started) < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
            t.join(timeout=10)
        self.assertEqual(started, [profile1, profile1])

    def test_dead_watcher_restarted_after_backoff(self):
        with tempfile.TemporaryDirectory() as root:
            self._write_port(root, 'bot1', 9222, 'uuid1')
            stealth_path = os.path.join(root, 'stealth.js')
            with open(stealth_path, 'w') as f:
                f.write('SRC')
            started = []

            def watch(profile_dir, source, **kwargs):
                started.append(profile_dir)

            loops = {'n': 0}
            clock = {'t': 0.0}

            def should_stop():
                loops['n'] += 1
                if loops['n'] == 5:
                    clock['t'] = 10.0
                return loops['n'] > 8

            def run_daemon():
                with redirect_stderr(io.StringIO()):
                    stealth.run(root=root, stealth_path=stealth_path, watch=watch,
                                sleep=lambda s: None, should_stop=should_stop,
                                clock=lambda: clock['t'])

            t = threading.Thread(target=run_daemon, daemon=True)
            t.start()
            t.join(timeout=10)
        self.assertEqual(len(started), 2)

    def test_no_stealth_js_starts_none(self):
        with tempfile.TemporaryDirectory() as root:
            self._write_port(root, 'bot1', 9222, 'uuid1')
            release = threading.Event()
            watch, started, gate = self._run_blocker(release)
            loops = {'n': 0}

            def should_stop():
                loops['n'] += 1
                return loops['n'] > 2

            def run_daemon():
                buf = io.StringIO()
                with redirect_stderr(buf):
                    stealth.run(root=root, stealth_path=os.path.join(root, 'missing.js'),
                                watch=watch, sleep=lambda s: None,
                                should_stop=should_stop)

            t = threading.Thread(target=run_daemon, daemon=True)
            t.start()
            self.assertFalse(gate.wait(timeout=2))
            release.set()
            t.join(timeout=10)
        self.assertEqual(started, [])


class EntrypointTest(unittest.TestCase):
    def test_stealth_started_before_exec(self):
        path = os.path.join(os.path.dirname(__file__), '..', 'entrypoint.sh')
        with open(path) as f:
            text = f.read()
        self.assertIn('stealth.py', text)
        lines = [l for l in text.splitlines() if l.strip()]
        exec_line = 'exec python3 /opt/taskbot/agent.py'
        self.assertEqual(lines[-1], exec_line)
        exec_idx = lines.index(exec_line)
        self.assertTrue(any('stealth.py' in l for l in lines[:exec_idx]))

    def test_sh_syntax(self):
        path = os.path.join(os.path.dirname(__file__), '..', 'entrypoint.sh')
        result = subprocess.run(['sh', '-n', path], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr.decode())


if __name__ == '__main__':
    unittest.main()
