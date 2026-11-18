"""Unit tests for the desktop control service (desktop/agent.py)."""

import json
import os
import random
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import agent
import humaninput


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


class ParseResolutionTest(unittest.TestCase):
    def test_with_depth(self):
        self.assertEqual(agent.parse_resolution('1280x800x24'), (1280, 800))

    def test_without_depth(self):
        self.assertEqual(agent.parse_resolution('1920x1080'), (1920, 1080))

    def test_alpha(self):
        with self.assertRaises(ValueError):
            agent.parse_resolution('abc')

    def test_zero_width(self):
        with self.assertRaises(ValueError):
            agent.parse_resolution('0x10x24')

    def test_empty(self):
        with self.assertRaises(ValueError):
            agent.parse_resolution('')


class ScreenDisplayTest(unittest.TestCase):
    def test_none(self):
        self.assertEqual(agent.screen_display(None), (':99', 5900))

    def test_empty(self):
        self.assertEqual(agent.screen_display(''), (':99', 5900))

    def test_default(self):
        self.assertEqual(agent.screen_display('default'), (':99', 5900))

    def test_screen_1(self):
        self.assertEqual(agent.screen_display('screen-1'), (':1', 5901))

    def test_screen_3(self):
        self.assertEqual(agent.screen_display('screen-3'), (':3', 5903))

    def test_screen_0(self):
        with self.assertRaises(ValueError):
            agent.screen_display('screen-0')

    def test_screen_4(self):
        with self.assertRaises(ValueError):
            agent.screen_display('screen-4')

    def test_screen_x(self):
        with self.assertRaises(ValueError):
            agent.screen_display('screen-x')

    def test_colon_form(self):
        with self.assertRaises(ValueError):
            agent.screen_display(':1')

    def test_foo(self):
        with self.assertRaises(ValueError):
            agent.screen_display('foo')


class DesktopVncPortTest(unittest.TestCase):
    def test_default_screen_uses_port_5900_and_screen_1_uses_5901(self):
        spawns = []

        def fake_spawn(self, name, number, argv, env=None):
            spawns.append((name, number, list(argv)))
            return mock.Mock(pid=1, poll=lambda: 0)

        with mock.patch.object(agent.Desktop, '_spawn', fake_spawn), \
                mock.patch.object(agent, '_wait_for_display'), \
                mock.patch.object(agent, '_clear_x_locks'):
            desktop = agent.Desktop('1280x800x24')
            desktop.start_default()
            desktop.create_screen()
        vnc = [argv for name, _number, argv in spawns if name == 'x11vnc']
        self.assertEqual(len(vnc), 2)
        for number, expected in ((0, '5900'), (1, '5901')):
            argv = vnc[number]
            i = argv.index('-rfbport')
            self.assertEqual(argv[i + 1], expected)


class CheckAuthTest(unittest.TestCase):
    def test_valid(self):
        self.assertTrue(agent.check_auth('Bearer sekret', 'sekret'))

    def test_wrong_token(self):
        self.assertFalse(agent.check_auth('Bearer nope', 'sekret'))

    def test_none_header(self):
        self.assertFalse(agent.check_auth(None, 'sekret'))

    def test_empty_token(self):
        self.assertFalse(agent.check_auth('Bearer ', ''))

    def test_missing_bearer(self):
        self.assertFalse(agent.check_auth('sekret', 'sekret'))


class ClickArgsTest(unittest.TestCase):
    def test_left_single(self):
        self.assertEqual(agent.click_args('left', False), ['click', '1'])

    def test_right_double(self):
        self.assertEqual(agent.click_args('right', True), ['click', '--repeat', '2', '--delay', '80', '3'])

    def test_middle_single(self):
        self.assertEqual(agent.click_args('middle', False), ['click', '2'])

    def test_unknown_button(self):
        with self.assertRaises(ValueError):
            agent.click_args('x', False)


class ScrollArgsTest(unittest.TestCase):
    def test_up_3(self):
        self.assertEqual(agent.scroll_args('up', 3), ['click', '--repeat', '3', '4'])

    def test_down_clamped(self):
        self.assertEqual(agent.scroll_args('down', 50), ['click', '--repeat', '20', '5'])

    def test_down_zero(self):
        self.assertEqual(agent.scroll_args('down', 0), ['click', '--repeat', '1', '5'])

    def test_unknown_direction(self):
        with self.assertRaises(ValueError):
            agent.scroll_args('left', 1)


class ResolveLibraryPathTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_inside_file(self):
        path = os.path.join(self.root, 'a.txt')
        with open(path, 'w') as handle:
            handle.write('x')
        self.assertEqual(agent.resolve_library_path(path, self.root), path)

    def test_root_itself(self):
        self.assertEqual(agent.resolve_library_path(self.root, self.root), self.root)

    def test_parent_traversal(self):
        self.assertIsNone(agent.resolve_library_path(self.root + '/../etc/passwd', self.root))

    def test_relative(self):
        self.assertIsNone(agent.resolve_library_path('a.txt', self.root))

    def test_symlink_out(self):
        link = os.path.join(self.root, 'link')
        os.symlink('/etc/passwd', link)
        self.assertIsNone(agent.resolve_library_path(link, self.root))

    def test_sibling_evil_dir(self):
        self.assertIsNone(agent.resolve_library_path(self.root + '-evil/secret', self.root))


class RunBashTest(unittest.TestCase):
    def test_stdout_and_stderr(self):
        result = agent.run_bash('echo hi; echo err >&2', ':99', 5)
        self.assertTrue(result['success'])
        self.assertEqual(result['exit_code'], 0)
        self.assertIn('hi', result['output'])
        self.assertIn('err', result['output'])

    def test_nonzero_exit(self):
        result = agent.run_bash('exit 3', ':99', 5)
        self.assertFalse(result['success'])
        self.assertEqual(result['exit_code'], 3)

    def test_display_in_env(self):
        result = agent.run_bash('echo $DISPLAY', ':7', 5)
        self.assertIn(':7', result['output'])

    def test_timeout(self):
        start = time.monotonic()
        result = agent.run_bash('sleep 5', ':99', 1)
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 4)
        self.assertEqual(result['exit_code'], 124)
        self.assertFalse(result['success'])
        self.assertTrue(result['output'].endswith('[timed out after 1s]'), result['output'])

    def test_cwd(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = agent.run_bash('pwd', ':99', 5, cwd=tmp)
            self.assertIn(os.path.realpath(tmp), result['output'])

    def test_pkill_marker(self):
        result = agent.run_bash('pkill -f zz-marker-91; echo alive', ':99', 5)
        self.assertIn('alive', result['output'])

    def test_secret_env_stripped(self):
        old = os.environ.get('DESKTOP_TOKEN')
        os.environ['DESKTOP_TOKEN'] = 'sekret'
        try:
            result = agent.run_bash('echo [$DESKTOP_TOKEN]', ':99', 5)
        finally:
            if old is None:
                os.environ.pop('DESKTOP_TOKEN', None)
            else:
                os.environ['DESKTOP_TOKEN'] = old
        self.assertIn('[]', result['output'])

    def test_background_job_redirected_returns_fast(self):
        start = time.monotonic()
        result = agent.run_bash('sleep 30 >/dev/null 2>&1 & echo started', ':99', 20)
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 3)
        self.assertEqual(result['exit_code'], 0)
        self.assertTrue(result['success'])
        self.assertIn('started', result['output'])

    def test_background_job_holds_pipe_returns_fast(self):
        marker = 'gb15-bg-%d' % os.getpid()
        command = 'python3 -c "import time; time.sleep(30)" %s & echo started' % marker
        start = time.monotonic()
        try:
            result = agent.run_bash(command, ':99', 20)
            elapsed = time.monotonic() - start
            self.assertLess(elapsed, 3)
            self.assertEqual(result['exit_code'], 0)
            self.assertTrue(result['success'])
            self.assertIn('started', result['output'])
        finally:
            self._kill_by_marker(marker)

    def test_background_writer_not_broken_pipe(self):
        marker = 'gb15-pipe-%d' % os.getpid()
        with tempfile.TemporaryDirectory() as tmp:
            done = os.path.join(tmp, 'done')
            writer = os.path.join(tmp, 'writer.py')
            with open(writer, 'w') as fh:
                fh.write(
                    'import sys, time\n'
                    'for i in range(40):\n'
                    '    print(i, flush=True)\n'
                    '    time.sleep(0.05)\n'
                    'open(sys.argv[2], "w").write("done")\n'
                )
            command = 'python3 %s %s %s & echo started' % (writer, marker, done)
            start = time.monotonic()
            try:
                result = agent.run_bash(command, ':99', 20)
                elapsed = time.monotonic() - start
                self.assertLess(elapsed, 3)
                self.assertEqual(result['exit_code'], 0)
                self.assertIn('started', result['output'])
                deadline = time.monotonic() + 5
                while not os.path.exists(done) and time.monotonic() < deadline:
                    time.sleep(0.1)
                self.assertTrue(os.path.exists(done), 'background writer died early')
                with open(done) as fh:
                    self.assertEqual(fh.read(), 'done')
            finally:
                self._kill_by_marker(marker)

    @staticmethod
    def _kill_by_marker(marker):
        found = subprocess.run(['pgrep', '-f', marker], capture_output=True, text=True, timeout=5)
        for line in found.stdout.split():
            try:
                pid = int(line)
            except ValueError:
                continue
            if pid == os.getpid():
                continue
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


class FakeDesktop:
    def __init__(self):
        self.calls = []
        self.full = False
        self.screens = {
            'default': {'id': 'default', 'display': ':99', 'width': 1280, 'height': 800, 'default': True},
            'screen-1': {'id': 'screen-1', 'display': ':1', 'width': 1280, 'height': 800, 'default': False},
        }

    def list_screens(self):
        return [self.screens['default'], self.screens['screen-1']]

    def create_screen(self):
        if self.full:
            raise agent.NoFreeScreen('no free screen')
        screen = {'id': 'screen-2', 'display': ':2', 'width': 1280, 'height': 800, 'default': False}
        return screen

    def get_screen(self, screen_id):
        if screen_id not in self.screens:
            raise KeyError(screen_id)
        return self.screens[screen_id]

    def delete_screen(self, screen_id):
        if screen_id not in self.screens:
            raise KeyError(screen_id)
        if self.screens[screen_id]['default']:
            raise ValueError('default')
        del self.screens[screen_id]

    def screenshot(self, screen_id):
        self.get_screen(screen_id)
        return {'image': 'AA==', 'mime_type': 'image/jpeg', 'width': 1280, 'height': 800}

    def xdotool(self, screen_id, args):
        self.get_screen(screen_id)
        self.calls.append((screen_id, list(args)))

    def display_for(self, screen_id):
        return self.get_screen(screen_id)['display']


class HttpApiTest(unittest.TestCase):
    def setUp(self):
        self.human = agent.HUMAN
        agent.HUMAN = None
        self.fake = FakeDesktop()
        self.server = agent.make_server('127.0.0.1', 0, 'tok', self.fake)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = 'http://127.0.0.1:%d' % self.server.server_address[1]

    def tearDown(self):
        agent.HUMAN = self.human
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def test_health_no_token(self):
        status, _headers, body = request(self.base, '/health')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': True})

    def test_screens_no_token(self):
        status, _headers, body = request(self.base, '/screens')
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(body), {'error': 'unauthorized'})

    def test_screens_wrong_token(self):
        status, _headers, body = request(self.base, '/screens', token='wrong')
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(body), {'error': 'unauthorized'})

    def test_screens_with_token(self):
        status, _headers, body = request(self.base, '/screens', token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['screens'], self.fake.list_screens())

    def test_create_screen(self):
        status, _headers, body = request(self.base, '/screens', method='POST', body={}, token='tok')
        self.assertEqual(status, 201)
        self.assertEqual(json.loads(body)['id'], 'screen-2')

    def test_create_screen_full(self):
        self.fake.full = True
        status, _headers, body = request(self.base, '/screens', method='POST', body={}, token='tok')
        self.assertEqual(status, 409)
        self.assertIn('error', json.loads(body))

    def test_get_unknown_screen(self):
        status, _headers, body = request(self.base, '/screens/screen-9', token='tok')
        self.assertEqual(status, 404)
        self.assertIn('error', json.loads(body))

    def test_delete_default_screen(self):
        status, _headers, body = request(self.base, '/screens/default', method='DELETE', token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_delete_screen(self):
        status, _headers, body = request(self.base, '/screens/screen-1', method='DELETE', token='tok')
        self.assertEqual(status, 204)

    def test_click_right_double(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/click', method='POST',
            body={'x': 10, 'y': 20, 'button': 'right', 'double': True}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {'ok': True})
        self.assertEqual(self.fake.calls, [
            ('default', ['mousemove', '--sync', '10', '20']),
            ('default', ['click', '--repeat', '2', '--delay', '80', '3']),
        ])

    def test_drag_on_screen_1(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/drag?screen=screen-1', method='POST',
            body={'start_x': 1, 'start_y': 2, 'end_x': 3, 'end_y': 4}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.calls, [
            ('screen-1', ['mousemove', '--sync', '1', '2']),
            ('screen-1', ['mousedown', '1']),
            ('screen-1', ['mousemove', '--sync', '3', '4']),
            ('screen-1', ['mouseup', '1']),
        ])

    def test_type(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/type', method='POST', body={'text': 'a b'}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.calls, [('default', ['type', '--delay', '12', '--', 'a b'])])

    def test_key(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/key', method='POST', body={'key': 'ctrl+l'}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.calls, [('default', ['key', '--clearmodifiers', '--', 'ctrl+l'])])

    def test_scroll_down_default_amount(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/scroll', method='POST',
            body={'x': 1, 'y': 2, 'direction': 'down'}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.calls, [
            ('default', ['mousemove', '--sync', '1', '2']),
            ('default', ['click', '--repeat', '3', '5']),
        ])

    def test_scroll_up_zero_amount(self):
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/scroll', method='POST',
            body={'x': 1, 'y': 2, 'direction': 'up', 'amount': 0}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.calls, [
            ('default', ['mousemove', '--sync', '1', '2']),
            ('default', ['click', '--repeat', '1', '4']),
        ])

    def test_click_negative_x(self):
        status, _headers, body = request(
            self.base, '/click', method='POST', body={'x': -1, 'y': 0}, token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_click_bool_x(self):
        status, _headers, body = request(
            self.base, '/click', method='POST', body={'x': True, 'y': 0}, token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_click_bad_button(self):
        status, _headers, body = request(
            self.base, '/click', method='POST', body={'x': 1, 'y': 1, 'button': 'x'}, token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_click_invalid_json(self):
        status, _headers, body = request(
            self.base, '/click', method='POST', body='not json', token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_click_unknown_screen(self):
        status, _headers, body = request(
            self.base, '/click?screen=screen-7', method='POST', body={'x': 1, 'y': 1}, token='tok')
        self.assertEqual(status, 404)
        self.assertIn('error', json.loads(body))

    def test_bash(self):
        status, _headers, body = request(
            self.base, '/bash', method='POST', body={'command': 'echo hi'}, token='tok')
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload['exit_code'], 0)
        self.assertIn('hi', payload['output'])
        self.assertTrue(payload['success'])

    def test_files_outside_root(self):
        status, _headers, body = request(
            self.base, '/files?path=' + urllib.parse.quote('/etc/passwd'), token='tok')
        self.assertEqual(status, 403)
        self.assertIn('error', json.loads(body))

    def test_files_no_path(self):
        status, _headers, body = request(self.base, '/files', token='tok')
        self.assertEqual(status, 400)
        self.assertIn('error', json.loads(body))

    def test_files_inside_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.realpath(tmp)
            path = os.path.join(root, 'a.txt')
            with open(path, 'w') as handle:
                handle.write('hello')
            resolved = agent.resolve_library_path(path, root)
            self.assertEqual(resolved, path)

    def test_files_non_ascii_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.realpath(tmp)
            name = '报告 😀.md'
            path = os.path.join(root, name)
            with open(path, 'w', encoding='utf-8') as handle:
                handle.write('body')
            with mock.patch.object(agent, 'LIBRARY_ROOT', root):
                status, headers, body = request(
                    self.base, '/files?path=' + urllib.parse.quote(path), token='tok')
            self.assertEqual(status, 200)
            self.assertEqual(body, b'body')
            disp = headers.get('Content-Disposition', '')
            self.assertIn("filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%F0%9F%98%80.md", disp)
            self.assertIn('filename="', disp)

    def test_unknown_route(self):
        status, _headers, body = request(self.base, '/nope', token='tok')
        self.assertEqual(status, 404)
        self.assertIn('error', json.loads(body))

    def _type_pieces(self, args):
        pieces = []
        for i, token in enumerate(args):
            if token == '--':
                pieces.append(args[i + 1])
        return pieces

    def test_human_mouse_move_chained_path(self):
        agent.HUMAN = humaninput.Humanizer(rng=random.Random(2))
        self.fake.calls = []
        for x, y in ((100, 100), (400, 350)):
            status, _headers, body = request(
                self.base, '/mouse-move', method='POST', body={'x': x, 'y': y}, token='tok')
            self.assertEqual(status, 200)
        self.assertEqual(len(self.fake.calls), 2)
        self.assertEqual(self.fake.calls[0], ('default', ['mousemove', '--sync', '100', '100']))
        screen, args = self.fake.calls[1]
        self.assertEqual(screen, 'default')
        self.assertEqual(args[0], 'mousemove')
        moves = 0
        i = 0
        while i < len(args):
            if args[i] == 'mousemove':
                moves += 1
                i += 4 if args[i + 1] == '--sync' else 3
            elif args[i] == 'sleep':
                i += 2
            else:
                self.fail(f'unexpected token {args[i]!r}')
        self.assertGreaterEqual(moves, 4)
        self.assertLessEqual(moves, 12)
        self.assertEqual(args[-4:], ['mousemove', '--sync', '400', '350'])
        self.assertIn('sleep', args)

    def test_human_click_hold(self):
        agent.HUMAN = humaninput.Humanizer(rng=random.Random(2))
        self.fake.calls = []
        status, _headers, body = request(
            self.base, '/mouse-move', method='POST', body={'x': 100, 'y': 100}, token='tok')
        self.assertEqual(status, 200)
        status, _headers, body = request(
            self.base, '/click', method='POST', body={'x': 150, 'y': 120}, token='tok')
        self.assertEqual(status, 200)
        click = self.fake.calls[-1]
        self.assertEqual(click[0], 'default')
        args = click[1]
        self.assertEqual(args[0], 'mousedown')
        self.assertEqual(args[1], '1')
        self.assertEqual(args[2], 'sleep')
        self.assertGreaterEqual(float(args[3]), 0.035)
        self.assertLessEqual(float(args[3]), 0.085)
        self.assertEqual(args[4], 'mouseup')
        self.assertEqual(args[5], '1')
        self.assertEqual(len(args), 6)

    def test_human_type_single_chained_call(self):
        agent.HUMAN = humaninput.Humanizer(rng=random.Random(2))
        self.fake.calls = []
        text = 'a b c d e f g h i j'
        status, _headers, body = request(
            self.base, '/type', method='POST', body={'text': text}, token='tok')
        self.assertEqual(status, 200)
        self.assertEqual(len(self.fake.calls), 1)
        screen, args = self.fake.calls[0]
        self.assertEqual(screen, 'default')
        self.assertEqual(args[0], 'type')
        self.assertIn('sleep', args)
        self.assertEqual(''.join(self._type_pieces(args)), text)


class CdpRequestTest(unittest.TestCase):
    def test_shot_mode_with_url(self):
        req = agent._RequestHandler._cdp_request(
            None, {'mode': 'shot', 'bot_id': 'b1', 'url': 'https://example.com/'})
        self.assertEqual(req['mode'], 'shot')
        self.assertEqual(req['url'], 'https://example.com/')

    def test_shot_mode_without_url(self):
        with self.assertRaises(agent.ValidationError):
            agent._RequestHandler._cdp_request(None, {'mode': 'shot', 'bot_id': 'b1'})

    def test_bad_mode(self):
        with self.assertRaises(agent.ValidationError):
            agent._RequestHandler._cdp_request(
                None, {'mode': 'nope', 'bot_id': 'b1', 'url': 'https://example.com/'})


class CreateScreenLockTest(unittest.TestCase):
    def test_list_screens_not_blocked_by_slow_create(self):
        desktop = agent.Desktop('1280x800x24')

        def fake_start(self, number):
            time.sleep(0.5)
            screen = {
                'id': f'screen-{number}',
                'display': f':{number}',
                'width': 1280,
                'height': 800,
                'default': False,
            }
            return screen, []

        with mock.patch.object(agent.Desktop, '_start_screen', fake_start):
            created = {}

            def make():
                try:
                    created['screen'] = desktop.create_screen()
                except Exception as exc:
                    created['error'] = exc

            worker = threading.Thread(target=make)
            worker.start()
            time.sleep(0.2)
            start = time.monotonic()
            screens = desktop.list_screens()
            elapsed = time.monotonic() - start
            worker.join(timeout=5)
        self.assertIsNone(created.get('error'), created.get('error'))
        self.assertLess(elapsed, 0.2)
        self.assertEqual(screens, [])
        self.assertEqual(created['screen']['id'], 'screen-1')


class ScreenProcessBookkeepingTest(unittest.TestCase):
    def test_create_screen_registers_procs_and_stop_all_terminates(self):
        spawned = []

        def fake_spawn(self, name, number, argv, env=None):
            proc = mock.Mock(name=name)
            spawned.append(proc)
            return proc

        terminated = []

        def fake_terminate(proc, grace=3.0):
            terminated.append(proc)

        with mock.patch.object(agent.Desktop, '_spawn', fake_spawn), \
                mock.patch.object(agent, '_wait_for_display'), \
                mock.patch.object(agent, '_clear_x_locks'), \
                mock.patch.object(agent, '_terminate_group', fake_terminate):
            desktop = agent.Desktop('1280x800x24')
            desktop.create_screen()
            self.assertIn(1, desktop._procs)
            self.assertEqual(len(desktop._procs[1]), 3)
            self.assertEqual(set(desktop._screens), {'screen-1'})
            desktop.stop_all()
        self.assertEqual(desktop._procs, {})
        self.assertEqual(desktop._screens, {})
        self.assertEqual(len(terminated), 3)
        for proc in spawned:
            self.assertIn(proc, terminated)


if __name__ == '__main__':
    unittest.main()
