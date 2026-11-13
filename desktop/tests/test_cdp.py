"""Unit tests for the CDP websocket client (desktop/cdp.py)."""

import json
import os
import socket
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import cdp


class FakeSock:
    def __init__(self, frames, on_empty='timeout'):
        self.frames = list(frames)
        self.sent = []
        self.timeouts = []
        self.on_empty = on_empty
        self.closed = False

    def send(self, data):
        self.sent.append(data)

    def settimeout(self, value):
        self.timeouts.append(value)

    def close(self):
        self.closed = True

    def recv(self):
        if self.frames:
            return self.frames.pop(0)
        if self.on_empty == 'raise':
            raise ConnectionError('closed')
        if self.on_empty == 'empty':
            return ''
        raise socket.timeout()


def conn_for(sock, timeout=10.0):
    return cdp.CdpConnection('ws://127.0.0.1:0/x', timeout=timeout, connect=lambda url, t: sock)


class CallTest(unittest.TestCase):
    def test_simple_no_params_keys(self):
        sock = FakeSock([json.dumps({'id': 1, 'result': {'ok': True}})])
        conn = conn_for(sock)
        result = conn.call('Page.enable')
        self.assertEqual(result, {'ok': True})
        self.assertEqual(json.loads(sock.sent[0]), {'id': 1, 'method': 'Page.enable'})

    def test_second_call_increments_id(self):
        sock = FakeSock([
            json.dumps({'id': 1, 'result': {}}),
            json.dumps({'id': 2, 'result': {}}),
        ])
        conn = conn_for(sock)
        conn.call('Page.enable')
        conn.call('Page.disable')
        self.assertEqual(json.loads(sock.sent[1]), {'id': 2, 'method': 'Page.disable'})

    def test_params_and_session_included(self):
        sock = FakeSock([json.dumps({'id': 1, 'result': {}})])
        conn = conn_for(sock)
        conn.call('Page.navigate', params={'url': 'http://x'}, session_id='S1')
        self.assertEqual(json.loads(sock.sent[0]), {
            'id': 1, 'method': 'Page.navigate', 'params': {'url': 'http://x'}, 'sessionId': 'S1'})

    def test_events_queued_before_reply(self):
        e1 = json.dumps({'method': 'Page.loadEventFired', 'params': {}})
        e2 = json.dumps({'method': 'Page.frameNavigated', 'params': {}})
        reply = json.dumps({'id': 1, 'result': {'frameId': 'F'}})
        sock = FakeSock([e1, e2, reply])
        conn = conn_for(sock)
        self.assertEqual(conn.call('Page.navigate', params={'url': 'u'}), {'frameId': 'F'})
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'Page.loadEventFired')
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'Page.frameNavigated')

    def test_other_id_dropped(self):
        other = json.dumps({'id': 99, 'result': {'x': 1}})
        reply = json.dumps({'id': 1, 'result': {'y': 2}})
        sock = FakeSock([other, reply])
        conn = conn_for(sock)
        self.assertEqual(conn.call('Page.enable'), {'y': 2})

    def test_error_reply(self):
        sock = FakeSock([json.dumps({'id': 1, 'error': {'code': -32000, 'message': 'boom'}})])
        conn = conn_for(sock)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.navigate')
        text = str(cm.exception)
        self.assertTrue(text.startswith('Page.navigate'), text)
        self.assertIn('boom', text)

    def test_timeout(self):
        sock = FakeSock([], on_empty='timeout')
        conn = conn_for(sock, timeout=0.05)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable', timeout=0.05)
        self.assertTrue(str(cm.exception).endswith('timeout'), str(cm.exception))

    def test_settimeout_before_recv(self):
        sock = FakeSock([json.dumps({'id': 1, 'result': {}})])
        conn = conn_for(sock, timeout=1.0)
        conn.call('Page.enable')
        self.assertEqual(len(sock.timeouts), 1)
        self.assertLessEqual(sock.timeouts[0], 1.0)

    def test_closed_raise(self):
        sock = FakeSock([], on_empty='raise')
        conn = conn_for(sock)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable')
        self.assertIn('connection closed', str(cm.exception))

    def test_closed_empty(self):
        sock = FakeSock([''], on_empty='raise')
        conn = conn_for(sock)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable')
        self.assertIn('connection closed', str(cm.exception))

    def test_bad_frame(self):
        sock = FakeSock(['not json'])
        conn = conn_for(sock)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable')
        self.assertIn('bad frame', str(cm.exception))


class NextEventTest(unittest.TestCase):
    def test_returns_event(self):
        e1 = json.dumps({'method': 'A', 'params': {}})
        sock = FakeSock([e1])
        conn = conn_for(sock)
        self.assertEqual(conn.next_event(timeout=0.05), {'method': 'A', 'params': {}})

    def test_no_duplicate_after_read(self):
        e1 = json.dumps({'method': 'A', 'params': {}})
        e2 = json.dumps({'method': 'B', 'params': {}})
        sock = FakeSock([e1, e2], on_empty='timeout')
        conn = conn_for(sock)
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'A')
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'B')
        self.assertIsNone(conn.next_event(timeout=0.05))

    def test_drops_replies(self):
        reply = json.dumps({'id': 5, 'result': {}})
        e1 = json.dumps({'method': 'A', 'params': {}})
        sock = FakeSock([reply, e1])
        conn = conn_for(sock)
        self.assertEqual(conn.next_event(timeout=0.05), {'method': 'A', 'params': {}})

    def test_timeout_returns_none(self):
        sock = FakeSock([], on_empty='timeout')
        conn = conn_for(sock)
        self.assertIsNone(conn.next_event(timeout=0.05))

    def test_closed_raises(self):
        sock = FakeSock([], on_empty='raise')
        conn = conn_for(sock)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.next_event(timeout=0.05)
        self.assertEqual(str(cm.exception), 'connection closed')


class WaitEventTest(unittest.TestCase):
    def test_matches_session_leaves_other_queued(self):
        other = json.dumps({'method': 'Page.loadEventFired', 'sessionId': 'S2', 'params': {}})
        match = json.dumps({'method': 'Page.loadEventFired', 'sessionId': 'S1', 'params': {}})
        sock = FakeSock([other, match], on_empty='timeout')
        conn = conn_for(sock)
        got = conn.wait_event('Page.loadEventFired', session_id='S1', timeout=0.05)
        self.assertEqual(got['sessionId'], 'S1')
        self.assertEqual(conn.next_event(timeout=0.05)['sessionId'], 'S2')

    def test_timeout_returns_none(self):
        sock = FakeSock([], on_empty='timeout')
        conn = conn_for(sock)
        self.assertIsNone(conn.wait_event('Page.loadEventFired', timeout=0.05))

    def test_finds_queued_match(self):
        match = json.dumps({'method': 'Page.x', 'sessionId': 'S1', 'params': {}})
        reply = json.dumps({'id': 1, 'result': {}})
        sock = FakeSock([match, reply], on_empty='timeout')
        conn = conn_for(sock)
        conn.call('Page.enable')
        self.assertEqual(conn.wait_event('Page.x', session_id='S1', timeout=0.05)['method'], 'Page.x')


class SendTest(unittest.TestCase):
    def test_send_returns_increasing_ids_and_does_not_read(self):
        sock = FakeSock([], on_empty='raise')
        conn = conn_for(sock)
        first = conn.send('Fetch.continueRequest', {'requestId': 'r1'})
        second = conn.send('Fetch.failRequest', {'requestId': 'r2'}, session_id='S1')
        self.assertLess(first, second)
        self.assertEqual(json.loads(sock.sent[0]),
                         {'id': first, 'method': 'Fetch.continueRequest', 'params': {'requestId': 'r1'}})
        self.assertEqual(json.loads(sock.sent[1]),
                         {'id': second, 'method': 'Fetch.failRequest', 'params': {'requestId': 'r2'},
                          'sessionId': 'S1'})
        self.assertEqual(sock.timeouts, [])

    def test_send_ids_do_not_collide_with_call(self):
        sock = FakeSock([json.dumps({'id': 2, 'result': {}})])
        conn = conn_for(sock)
        sent_id = conn.send('Fetch.continueRequest', {'requestId': 'r1'})
        conn.call('Page.enable')
        self.assertEqual(sent_id, 1)
        self.assertEqual(json.loads(sock.sent[1])['id'], 2)


class OnEventTest(unittest.TestCase):
    def test_event_before_reply_goes_to_on_event_not_queued(self):
        paused = json.dumps({'method': 'Fetch.requestPaused', 'sessionId': 'S1',
                             'params': {'requestId': 'r1', 'request': {'url': 'http://x/'}}})
        other = json.dumps({'method': 'Page.frameNavigated', 'params': {}})
        reply = json.dumps({'id': 1, 'result': {'frameId': 'F'}})
        sock = FakeSock([paused, other, reply])
        conn = conn_for(sock)
        seen = []

        def on_event(event):
            seen.append(event['method'])
            return event['method'] == 'Fetch.requestPaused'

        self.assertEqual(conn.call('Page.navigate', params={'url': 'u'}, on_event=on_event),
                         {'frameId': 'F'})
        self.assertEqual(seen, ['Fetch.requestPaused', 'Page.frameNavigated'])
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'Page.frameNavigated')

    def test_wait_event_hands_events_to_on_event(self):
        paused = json.dumps({'method': 'Fetch.requestPaused', 'sessionId': 'S1',
                             'params': {'requestId': 'r1', 'request': {'url': 'http://x/'}}})
        load = json.dumps({'method': 'Page.loadEventFired', 'sessionId': 'S1', 'params': {}})
        sock = FakeSock([paused, load], on_empty='timeout')
        conn = conn_for(sock)
        handled = []

        def on_event(event):
            handled.append(event['method'])
            return event['method'] == 'Fetch.requestPaused'

        got = conn.wait_event('Page.loadEventFired', session_id='S1', timeout=0.05,
                              on_event=on_event)
        self.assertEqual(got['method'], 'Page.loadEventFired')
        self.assertEqual(handled, ['Fetch.requestPaused', 'Page.loadEventFired'])
        self.assertIsNone(conn.next_event(timeout=0.05))

    def test_pump_events_answers_queued_paused(self):
        paused = json.dumps({'method': 'Fetch.requestPaused', 'sessionId': 'S1',
                             'params': {'requestId': 'r1', 'request': {'url': 'http://x/'}}})
        load = json.dumps({'method': 'Page.loadEventFired', 'sessionId': 'S1', 'params': {}})
        sock = FakeSock([paused, load], on_empty='timeout')
        conn = conn_for(sock)
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'Fetch.requestPaused')

        def on_event(event):
            return event['method'] == 'Fetch.requestPaused'

        conn.pump_events(on_event)
        self.assertEqual(conn.next_event(timeout=0.05)['method'], 'Page.loadEventFired')


class CloseTest(unittest.TestCase):
    def test_idempotent(self):
        sock = FakeSock([json.dumps({'id': 1, 'result': {}})])
        conn = conn_for(sock)
        conn.call('Page.enable')
        conn.close()
        conn.close()
        self.assertTrue(sock.closed)


class DevToolsActivePortTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def _write(self, content):
        with open(os.path.join(self.dir, 'DevToolsActivePort'), 'w') as fh:
            fh.write(content)

    def test_valid(self):
        self._write('9222\n/devtools/browser/abc\n')
        self.assertEqual(cdp.read_devtools_active_port(self.dir), (9222, '/devtools/browser/abc'))

    def test_missing(self):
        self.assertIsNone(cdp.read_devtools_active_port(self.dir))

    def test_one_line(self):
        self._write('9222\n')
        self.assertIsNone(cdp.read_devtools_active_port(self.dir))

    def test_port_not_int(self):
        self._write('x\n/devtools/browser/abc\n')
        self.assertIsNone(cdp.read_devtools_active_port(self.dir))

    def test_port_zero(self):
        self._write('0\n/devtools/browser/abc\n')
        self.assertIsNone(cdp.read_devtools_active_port(self.dir))

    def test_wrong_path(self):
        self._write('9222\n/devtools/page/abc\n')
        self.assertIsNone(cdp.read_devtools_active_port(self.dir))

    def test_browser_ws_url(self):
        self._write('9222\n/devtools/browser/abc\n')
        self.assertEqual(cdp.browser_ws_url(self.dir), 'ws://127.0.0.1:9222/devtools/browser/abc')

    def test_browser_ws_url_none(self):
        self.assertIsNone(cdp.browser_ws_url(self.dir))


class NoTopLevelWebsocketTest(unittest.TestCase):
    def test_no_attribute(self):
        self.assertFalse(hasattr(cdp, 'websocket'))


class _FakeWS:
    def __init__(self, exc):
        self.exc = exc
        self.sent = []

    def send(self, data):
        self.sent.append(data)

    def settimeout(self, value):
        pass

    def close(self):
        pass

    def recv(self):
        raise self.exc


def _stub_websocket(exc_factory):
    class WebSocketException(Exception):
        pass

    class WebSocketTimeoutException(WebSocketException):
        pass

    class WebSocketConnectionClosedException(WebSocketException):
        pass

    mod = types.ModuleType('websocket')
    mod.WebSocketException = WebSocketException
    mod.WebSocketTimeoutException = WebSocketTimeoutException
    mod.WebSocketConnectionClosedException = WebSocketConnectionClosedException
    mod.create_connection = lambda url, timeout=None, suppress_origin=False: _FakeWS(exc_factory())
    return mod


class DefaultConnectorMappingTest(unittest.TestCase):
    def setUp(self):
        self._saved = sys.modules.get('websocket')

    def tearDown(self):
        if self._saved is None:
            sys.modules.pop('websocket', None)
        else:
            sys.modules['websocket'] = self._saved

    def test_timeout(self):
        sys.modules['websocket'] = _stub_websocket(
            lambda: sys.modules['websocket'].WebSocketTimeoutException())
        conn = cdp.CdpConnection('ws://127.0.0.1:0/x', timeout=0.05)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable', timeout=0.05)
        self.assertTrue(str(cm.exception).endswith('timeout'), str(cm.exception))
        self.assertIsNone(conn.next_event(timeout=0.05))
        self.assertIsNone(conn.wait_event('Page.x', timeout=0.05))

    def test_closed(self):
        sys.modules['websocket'] = _stub_websocket(
            lambda: sys.modules['websocket'].WebSocketConnectionClosedException())
        conn = cdp.CdpConnection('ws://127.0.0.1:0/x', timeout=0.05)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable', timeout=0.05)
        self.assertIn('connection closed', str(cm.exception))

    def test_other(self):
        sys.modules['websocket'] = _stub_websocket(
            lambda: sys.modules['websocket'].WebSocketException('handshake failed'))
        conn = cdp.CdpConnection('ws://127.0.0.1:0/x', timeout=0.05)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable', timeout=0.05)
        self.assertIn('handshake failed', str(cm.exception))


class ConnectFailureTest(unittest.TestCase):
    def setUp(self):
        self._saved = sys.modules.get('websocket')

    def tearDown(self):
        if self._saved is None:
            sys.modules.pop('websocket', None)
        else:
            sys.modules['websocket'] = self._saved

    def test_injected_oserror(self):
        def boom(url, t):
            raise OSError('no route')
        conn = cdp.CdpConnection('ws://127.0.0.1:0/x', connect=boom)
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable')
        self.assertTrue(str(cm.exception).startswith('connect:'), str(cm.exception))
        self.assertIn('no route', str(cm.exception))

    def test_default_bad_status(self):
        class WebSocketException(Exception):
            pass

        class WebSocketBadStatusException(WebSocketException):
            pass

        mod = types.ModuleType('websocket')
        mod.WebSocketException = WebSocketException
        mod.WebSocketTimeoutException = type('WebSocketTimeoutException', (WebSocketException,), {})
        mod.WebSocketConnectionClosedException = type(
            'WebSocketConnectionClosedException', (WebSocketException,), {})

        def boom(url, timeout=None, suppress_origin=False):
            raise WebSocketBadStatusException('bad status 404')

        mod.create_connection = boom
        sys.modules['websocket'] = mod
        conn = cdp.CdpConnection('ws://127.0.0.1:0/x')
        with self.assertRaises(cdp.CdpError) as cm:
            conn.call('Page.enable')
        self.assertTrue(str(cm.exception).startswith('connect:'), str(cm.exception))
        self.assertIn('bad status 404', str(cm.exception))


if __name__ == '__main__':
    unittest.main()
