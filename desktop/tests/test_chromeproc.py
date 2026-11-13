"""Unit tests for the Chrome starter (chromeproc) and the /cdp-fetch route."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import agent
import chromeproc


def request(base, path, method='GET', body=None, token=None):
    url = base + path
    data = None
    headers = {}
    if body is not None:
        data = body.encode('utf-8') if isinstance(body, str) else json.dumps(body).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    if token is not None:
        headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        resp = urllib.request.urlopen(req, timeout=10)
        return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, dict(exc.headers), exc.read()
        finally:
            exc.close()


class ProfileDirTest(unittest.TestCase):
    def test_ok(self):
        self.assertEqual(chromeproc.profile_dir('bot-1', '/root/p'), '/root/p/bot-1')

    def test_dotdot(self):
        with self.assertRaises(ValueError):
            chromeproc.profile_dir('../x')

    def test_empty(self):
        with self.assertRaises(ValueError):
            chromeproc.profile_dir('')

    def test_too_long(self):
        with self.assertRaises(ValueError):
            chromeproc.profile_dir('a' * 65)

    def test_slash(self):
        with self.assertRaises(ValueError):
            chromeproc.profile_dir('a/b')


def _done(returncode):
    return subprocess.CompletedProcess(['pgrep'], returncode, b'', b'')


class EnsureChromeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_probe_true_no_spawn(self):
        spawned = []
        result = chromeproc.ensure_chrome(
            'bot1', ':99',
            run=lambda *a, **k: _done(1),
            popen=lambda *a, **k: spawned.append(a),
            sleep=lambda s: None,
            probe=lambda p: True,
            root=self.tmp,
        )
        self.assertTrue(result)
        self.assertEqual(spawned, [])

    def test_spawn_once_and_clear_stale(self):
        profile = os.path.join(self.tmp, 'bot1')
        os.makedirs(profile)
        with open(os.path.join(profile, 'DevToolsActivePort'), 'w') as fh:
            fh.write('9999\n')
        with open(os.path.join(profile, 'SingletonLock'), 'w') as fh:
            fh.write('x')
        seq = [False, False, True]
        spawned = []

        def probe(p):
            return seq.pop(0) if seq else True

        result = chromeproc.ensure_chrome(
            'bot1', ':99',
            run=lambda *a, **k: _done(1),
            popen=lambda argv, **k: spawned.append((argv, k)),
            sleep=lambda s: None,
            probe=probe,
            root=self.tmp,
        )
        self.assertTrue(result)
        self.assertEqual(len(spawned), 1)
        argv, kwargs = spawned[0]
        self.assertEqual(argv, [
            'google-chrome', '--no-sandbox', '--test-type', '--no-first-run',
            '--no-default-browser-check', '--disable-dev-shm-usage',
            '--password-store=basic', '--lang=en-US', '--remote-debugging-port=0',
            '--user-data-dir=' + profile, '--start-maximized', 'about:blank',
        ])
        self.assertEqual(kwargs['env']['DISPLAY'], ':99')
        self.assertFalse(os.path.exists(os.path.join(profile, 'DevToolsActivePort')))
        self.assertFalse(os.path.exists(os.path.join(profile, 'SingletonLock')))

    def test_running_but_no_probe_times_out(self):
        spawned = []
        result = chromeproc.ensure_chrome(
            'bot1', ':99',
            run=lambda *a, **k: _done(0),
            popen=lambda *a, **k: spawned.append(a),
            sleep=lambda s: None,
            probe=lambda p: False,
            root=self.tmp,
            timeout=0.3,
        )
        self.assertFalse(result)
        self.assertEqual(spawned, [])

    def test_two_threads_spawn_once(self):
        state = {'spawned': 0}
        lock = threading.Lock()

        def popen(argv, **k):
            with lock:
                state['spawned'] += 1

        results = []

        def worker():
            results.append(chromeproc.ensure_chrome(
                'bot1', ':99',
                run=lambda *a, **k: _done(1),
                popen=popen,
                sleep=lambda s: None,
                probe=lambda p: bool(state['spawned']),
                root=self.tmp,
            ))

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)
        self.assertEqual(results, [True, True])
        self.assertEqual(state['spawned'], 1)


class FakeDesktop:
    def __init__(self):
        self.screens = {
            'default': {'id': 'default', 'display': ':99'},
            'screen-1': {'id': 'screen-1', 'display': ':1'},
        }

    def get_screen(self, screen_id):
        if screen_id not in self.screens:
            raise KeyError(screen_id)
        return self.screens[screen_id]

    def display_for(self, screen_id):
        return self.get_screen(screen_id)['display']


class FakeChromeproc:
    def __init__(self, ensure_ok=True):
        self.ensure_ok = ensure_ok
        self.ensure_calls = []

    def profile_dir(self, bot_id, root=chromeproc.PROFILES_ROOT):
        return os.path.join(root, bot_id)

    def ensure_chrome(self, bot_id, display, **kwargs):
        self.ensure_calls.append((bot_id, display, kwargs))
        return self.ensure_ok


class FakeCdpfetch:
    def __init__(self, result=None, exc=None):
        self.result = result if result is not None else {'ok': True, 'mode': 'search'}
        self.exc = exc
        self.calls = []

    def cdp_fetch(self, profile, req, *, budget=None):
        self.calls.append((profile, req, budget))
        if self.exc is not None:
            raise self.exc
        return self.result


class CdpFetchRouteTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeDesktop()
        self.server = agent.make_server('127.0.0.1', 0, 'tok', self.fake)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = 'http://127.0.0.1:%d' % self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def _post(self, body, query='', token='tok'):
        return request(self.base, '/cdp-fetch' + query, method='POST', body=body, token=token)

    def test_no_token(self):
        status, _h, body = self._post({'mode': 'search', 'bot_id': 'b', 'query': 'x'}, token=None)
        self.assertEqual(status, 401)

    def test_get_not_allowed(self):
        status, _h, _b = request(self.base, '/cdp-fetch', method='GET', token='tok')
        self.assertEqual(status, 405)

    def test_bad_mode(self):
        status, _h, body = self._post({'mode': 'browse', 'bot_id': 'b', 'query': 'x'})
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_missing_query(self):
        status, _h, _b = self._post({'mode': 'search', 'bot_id': 'b'})
        self.assertEqual(status, 400)

    def test_missing_url(self):
        status, _h, _b = self._post({'mode': 'read', 'bot_id': 'b'})
        self.assertEqual(status, 400)

    def test_bad_bot_id(self):
        status, _h, body = self._post({'mode': 'search', 'bot_id': '../x', 'query': 'x'})
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body), {'error': 'invalid bot_id'})

    def test_unknown_screen(self):
        status, _h, body = self._post({'mode': 'search', 'bot_id': 'b', 'query': 'x'}, query='?screen=bogus')
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body), {'error': 'unknown screen'})

    def test_display_for_keyerror_is_404(self):
        status, _h, body = self._post({'mode': 'search', 'bot_id': 'b', 'query': 'x'}, query='?screen=screen-2')
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body), {'error': 'unknown screen'})

    def test_success_clamps_request(self):
        cp = FakeChromeproc()
        cf = FakeCdpfetch(result={'ok': True, 'mode': 'search', 'results': []})
        with mock.patch.object(agent, 'chromeproc', cp), mock.patch.object(agent, 'cdpfetch', cf):
            status, _h, body = self._post({
                'mode': 'search', 'bot_id': 'bot-7', 'query': 'cats',
                'max_results': 99, 'max_chars': 999999, 'time_range': 'week',
            })
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': True, 'mode': 'search', 'results': []})
        self.assertEqual(len(cf.calls), 1)
        _profile, req, budget = cf.calls[0]
        self.assertEqual(req['max_results'], 10)
        self.assertEqual(req['max_chars'], 60000)
        self.assertNotIn('time_range', req)
        self.assertEqual(req['query'], 'cats')
        self.assertEqual(cp.ensure_calls[0][:2], ('bot-7', ':99'))
        self.assertLessEqual(budget, 40.0)

    def test_no_chrome(self):
        cp = FakeChromeproc(ensure_ok=False)
        cf = FakeCdpfetch()
        with mock.patch.object(agent, 'chromeproc', cp), mock.patch.object(agent, 'cdpfetch', cf):
            status, _h, body = self._post({'mode': 'search', 'bot_id': 'b', 'query': 'x'})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': False, 'reason': 'no_chrome'})
        self.assertEqual(cf.calls, [])

    def test_fetch_error(self):
        cp = FakeChromeproc()
        cf = FakeCdpfetch(exc=RuntimeError('boom'))
        with mock.patch.object(agent, 'chromeproc', cp), mock.patch.object(agent, 'cdpfetch', cf):
            status, _h, body = self._post({'mode': 'read', 'bot_id': 'b', 'url': 'http://x.example/'})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': False, 'reason': 'error', 'detail': 'boom'})

    def test_budget_shrinks_with_slow_chrome(self):
        clock = FakeClock()
        cp = SlowChromeproc(clock, 12.0)
        cf = FakeCdpfetch()
        with mock.patch.object(agent, 'time', clock), \
                mock.patch.object(agent, 'chromeproc', cp), \
                mock.patch.object(agent, 'cdpfetch', cf):
            status, _h, _b = self._post({'mode': 'search', 'bot_id': 'b', 'query': 'x'})
        self.assertEqual(status, 200)
        _profile, _req, budget = cf.calls[0]
        self.assertLessEqual(budget, 40.0)
        self.assertLess(budget, 40.0)


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def monotonic(self):
        return self.t


class SlowChromeproc(FakeChromeproc):
    def __init__(self, clock, delay):
        super().__init__()
        self.clock = clock
        self.delay = delay

    def ensure_chrome(self, bot_id, display, **kwargs):
        self.clock.t += self.delay
        return True


if __name__ == '__main__':
    unittest.main()
