"""Unit tests for the CDP search/read fetcher (desktop/cdpfetch.py)."""

import json
import os
import socket
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import cdp
import cdpfetch

SESSION = 'S1'
PUBLIC_INFO = [(2, 1, 6, '', ('93.184.216.34', 0))]

_PROFILE = None


def setUpModule():
    global _PROFILE
    _PROFILE = tempfile.mkdtemp()
    with open(os.path.join(_PROFILE, 'DevToolsActivePort'), 'w') as handle:
        handle.write('9222\n/devtools/browser/abc\n')


def public_resolve(host, port=None):
    return list(PUBLIC_INFO)


def private_resolve(host, port=None):
    return [(2, 1, 6, '', ('192.168.1.5', 0))]


def broken_resolve(host, port=None):
    raise OSError('dns down')


class FakeClock:
    """List-driven counter: pops the scripted values, then counts by step."""

    def __init__(self, values=(0.0,), step=1.0):
        self.values = list(values)
        self.step = step
        self.last = self.values[0] if self.values else 0.0

    def __call__(self):
        if self.values:
            self.last = self.values.pop(0)
        else:
            self.last += self.step
        return self.last


NO_REPLY = object()


class FakeSock:
    """Answers CDP frames from a {method: handler} map and records every request."""

    def __init__(self, handlers=None):
        self.handlers = dict(handlers or {})
        self.sent = []
        self.out = []
        self.closed = False

    def queue(self, *frames):
        self.out.extend(json.dumps(frame) for frame in frames)

    def send(self, data):
        frame = json.loads(data)
        self.sent.append(frame)
        self.last_id = frame['id']
        handler = self.handlers.get(frame['method'])
        answer = handler(frame.get('params'), self) if handler else {}
        if answer is NO_REPLY:
            return
        if isinstance(answer, dict) and 'error' in answer:
            self.out.append(json.dumps({'id': frame['id'], 'error': answer['error']}))
        else:
            self.out.append(json.dumps({'id': frame['id'], 'result': answer or {}}))

    def recv(self):
        if self.out:
            return self.out.pop(0)
        raise socket.timeout()

    def settimeout(self, value):
        pass

    def close(self):
        self.closed = True

    def methods(self):
        return [frame['method'] for frame in self.sent]

    def params_for(self, method):
        for frame in self.sent:
            if frame['method'] == method:
                return frame.get('params') or {}
        return None

    def calls_of(self, method):
        return [frame.get('params') or {} for frame in self.sent if frame['method'] == method]

    def evaluates(self):
        return [params.get('expression') for params in self.calls_of('Runtime.evaluate')]


STRINGIFY_EXPRS = frozenset({
    cdpfetch.SEARCH_JS, cdpfetch.DDG_JS, cdpfetch.READ_JS, cdpfetch.PAGE_JS,
    cdpfetch.SEARCH_PROBE_JS, cdpfetch.READY_JS,
})


class Evals:
    """Runtime.evaluate answers keyed by expression; a list is consumed in order.

    ``JSON.stringify`` expressions reply with the real CDP shape (a string value),
    ``TEXT_LEN_JS`` with a number; error/exception replies pass through untouched.
    """

    def __init__(self, table):
        self.table = dict(table)

    def handler(self, params, sock):
        expr = (params or {}).get('expression')
        value = self.table.get(expr, None)
        if isinstance(value, list):
            value = value.pop(0) if len(value) > 1 else value[0]
        if isinstance(value, dict) and 'error' in value:
            return value
        if isinstance(value, dict) and 'exceptionDetails' in value:
            return value
        if expr == cdpfetch.TEXT_LEN_JS:
            return {'result': {'type': 'number', 'value': value}}
        if expr in STRINGIFY_EXPRS:
            text = value if isinstance(value, str) else json.dumps(value)
            return {'result': {'type': 'string', 'value': text}}
        return {'result': {'value': value}}


def base_handlers(evals, load_event=True, navigate_result=None):
    def navigate(params, sock):
        if load_event:
            sock.queue({'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
        return dict(navigate_result or {'frameId': 'F1'})

    return {
        'Target.createTarget': lambda params, sock: {'targetId': 'T1'},
        'Target.attachToTarget': lambda params, sock: {'sessionId': SESSION},
        'Page.navigate': navigate,
        'Runtime.evaluate': evals.handler,
    }


def run_fetch(sock, req, clock=None, resolve=public_resolve, profile=None, **kwargs):
    return cdpfetch.cdp_fetch(profile if profile is not None else _PROFILE, req,
                              connect=lambda url, timeout: sock, resolve=resolve,
                              clock=clock or FakeClock(), **kwargs)


def search_req(**over):
    req = {'mode': 'search', 'bot_id': 'b1', 'query': 'a b', 'time_range': 'month'}
    req.update(over)
    return req


def read_req(url='https://example.com/a', **over):
    req = {'mode': 'read', 'bot_id': 'b1', 'url': url}
    req.update(over)
    return req


def results_probe(url='https://www.google.com/search?q=a+b&hl=en&gl=ca&pws=0&tbs=qdr:m'):
    return {'f': True, 'u': url, 't': 'a b - Google Search', 'x': 'ten blue links'}


HITS = [
    {'title': 'First', 'url': 'https://one.example/x', 'snippet': 'one snippet'},
    {'title': 'Second', 'url': 'https://two.example/y', 'snippet': 'two snippet'},
    {'title': 'Third', 'url': 'https://three.example/z', 'snippet': 'three snippet'},
]


class SafeUrlTest(unittest.TestCase):
    def test_public_host(self):
        self.assertTrue(cdpfetch.is_safe_url('https://example.com/a?b=1', public_resolve))

    def test_public_literal_ip(self):
        self.assertTrue(cdpfetch.is_safe_url('http://93.184.216.34/a', public_resolve))

    def test_not_http(self):
        self.assertFalse(cdpfetch.is_safe_url('file:///etc/passwd', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('ftp://x', public_resolve))

    def test_loopback(self):
        self.assertFalse(cdpfetch.is_safe_url('http://127.0.0.1', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://[::1]/', public_resolve))

    def test_private(self):
        self.assertFalse(cdpfetch.is_safe_url('http://10.0.0.5/', public_resolve))

    def test_link_local_and_metadata(self):
        self.assertFalse(cdpfetch.is_safe_url('http://169.254.169.254/', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://169.254.1.1/', public_resolve))

    def test_cgnat(self):
        self.assertFalse(cdpfetch.is_safe_url('http://100.64.0.1/', public_resolve))

    def test_localhost_names(self):
        self.assertFalse(cdpfetch.is_safe_url('http://localhost/', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://x.localhost/', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://box.local/', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://build.internal/', public_resolve))

    def test_userinfo(self):
        self.assertFalse(cdpfetch.is_safe_url('http://user:pw@example.com/', public_resolve))

    def test_resolves_private(self):
        self.assertFalse(cdpfetch.is_safe_url('http://intranet.example/', private_resolve))

    def test_resolution_error(self):
        self.assertFalse(cdpfetch.is_safe_url('http://gone.example/', broken_resolve))

    def test_bad_port(self):
        self.assertFalse(cdpfetch.is_safe_url('http://example.com:abc/', public_resolve))
        self.assertFalse(cdpfetch.is_safe_url('http://example.com:99999/', public_resolve))

    def test_no_host(self):
        self.assertFalse(cdpfetch.is_safe_url('http:///x', public_resolve))


class ClassifyPageTest(unittest.TestCase):
    def test_google_sorry(self):
        self.assertEqual(
            cdpfetch.classify_page('https://www.google.com/sorry/index?continue=x',
                                   'https://www.google.com', 'unusual traffic'),
            'captcha')

    def test_captcha_delivery_host(self):
        self.assertEqual(
            cdpfetch.classify_page('https://cts.cloudflare.com/captcha-delivery.com/tpl',
                                   'Check', 'checking'),
            'captcha')

    def test_cloudflare_title(self):
        self.assertEqual(cdpfetch.classify_page('https://shop.example/', 'Just a moment...', 'please wait'),
                         'captcha')
        self.assertEqual(cdpfetch.classify_page('https://shop.example/', 'Just a moment…', 'please wait'),
                         'captcha')
        self.assertEqual(
            cdpfetch.classify_page('https://shop.example/', 'Attention Required! | Cloudflare', 'wait'),
            'captcha')

    def test_short_text_marker(self):
        self.assertEqual(cdpfetch.classify_page('https://shop.example/', 'Hold', 'Press & Hold to confirm'),
                         'captcha')
        self.assertEqual(
            cdpfetch.classify_page('https://shop.example/', 'Robot',
                                   'Sorry, we have detected unusual traffic from your computer network.'),
            'captcha')

    def test_long_article_with_captcha_word(self):
        self.assertIsNone(cdpfetch.classify_page('https://news.example/a', 'News', 'captcha ' * 1000))

    def test_normal_results(self):
        self.assertIsNone(cdpfetch.classify_page(
            'https://www.google.com/search?q=a+b&hl=en', 'a b - Google Search', 'ten links ' * 400))

    def test_consent_page(self):
        self.assertTrue(cdpfetch.is_consent_page('https://consent.google.com/s?m=abc',
                                                 'Before you continue to Google',
                                                 'Before you continue we need your consent'))
        self.assertTrue(cdpfetch.is_consent_page('https://www.google.com/search?q=a',
                                                 'Google', 'Before you continue'))
        self.assertFalse(cdpfetch.is_consent_page('https://example.com/', 'Page', 'plain article'))


class SearchTest(unittest.TestCase):
    def test_happy_path(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(max_results=2), stealth_js='X')
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['mode'], 'search')
        self.assertEqual(res['results'], [{'title': h['title'], 'url': h['url'],
                                           'snippet': h['snippet']} for h in HITS[:2]])
        methods = sock.methods()
        self.assertIn('Target.createTarget', methods)
        self.assertIn('Target.attachToTarget', methods)
        self.assertIn('Page.enable', methods)
        self.assertIn('Emulation.setFocusEmulationEnabled', methods)
        self.assertIn('Fetch.enable', methods)
        self.assertIn('Page.addScriptToEvaluateOnNewDocument', methods)
        self.assertIn('Page.navigate', methods)
        self.assertEqual(methods[-1], 'Target.closeTarget')
        self.assertNotIn('Runtime.enable', methods)
        self.assertTrue(sock.closed)
        create = sock.params_for('Target.createTarget')
        self.assertEqual(create, {'url': 'about:blank', 'background': True})
        self.assertEqual(sock.params_for('Target.attachToTarget'),
                         {'targetId': 'T1', 'flatten': True})
        self.assertEqual(sock.params_for('Page.addScriptToEvaluateOnNewDocument'), {'source': 'X'})
        self.assertEqual(sock.params_for('Emulation.setFocusEmulationEnabled'), {'enabled': True})
        self.assertEqual(sock.params_for('Fetch.enable'),
                         {'patterns': [{'urlPattern': '*', 'requestStage': 'Request'}]})
        nav = sock.params_for('Page.navigate')['url']
        self.assertIn('q=a+b', nav)
        self.assertIn('hl=en', nav)
        self.assertIn('gl=ca', nav)
        self.assertIn('tbs=qdr:m', nav)

    def test_captcha_closes_target(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 300},
            cdpfetch.SEARCH_PROBE_JS: {'f': False, 'u': 'https://www.google.com/sorry/index?continue=x',
                                       't': 'https://www.google.com', 'x': 'unusual traffic'},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'captcha')
        self.assertIn('/sorry/', res['url'])
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_google_sorry_falls_back_to_duckduckgo(self):
        sorry = {'f': False, 'u': 'https://www.google.com/sorry/index?continue=x',
                 't': 'https://www.google.com',
                 'x': 'Our systems have detected unusual traffic from your computer network'}
        ddg = [
            {'title': 'First', 'url': 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fone.example%2Fx&rut=ab',
             'snippet': 'one snippet'},
            {'title': 'Second', 'url': 'https://two.example/y', 'snippet': 'two snippet'},
        ]
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: sorry,
            cdpfetch.DDG_JS: json.dumps(ddg),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(max_results=2), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['mode'], 'search')
        self.assertEqual(res['results'], [
            {'title': 'First', 'url': 'https://one.example/x', 'snippet': 'one snippet'},
            {'title': 'Second', 'url': 'https://two.example/y', 'snippet': 'two snippet'},
        ])
        navs = [params['url'] for params in sock.calls_of('Page.navigate')]
        self.assertIn('html.duckduckgo.com/html/', navs[-1])
        self.assertIn('q=a+b', navs[-1])
        self.assertIn('kl=ca-en', navs[-1])

    def test_no_load_event_still_extracts(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals, load_event=False))
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], True)
        self.assertEqual(len(res['results']), 3)

    def test_budget_exhausted_while_polling(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'loading', 'n': 10},
            cdpfetch.SEARCH_PROBE_JS: {'f': False, 'u': 'https://www.google.com/search?q=a+b',
                                       't': 'a b - Google Search', 'x': 'still loading'},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), clock=FakeClock(step=1.0))
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'timeout')

    def test_short_budget_shortens_the_deadline(self):
        def build():
            evals = Evals({
                cdpfetch.READY_JS: {'r': 'loading', 'n': 10},
                cdpfetch.SEARCH_PROBE_JS: {'f': False, 'u': 'https://www.google.com/search?q=a+b',
                                           't': 'a b - Google Search', 'x': 'still loading'},
            })
            return FakeSock(base_handlers(evals))

        short_sock = build()
        short = run_fetch(short_sock, search_req(), clock=FakeClock(step=1.0), budget=3)
        self.assertEqual(short['reason'], 'timeout')
        full_sock = build()
        full = run_fetch(full_sock, search_req(), clock=FakeClock(step=1.0))
        self.assertEqual(full['reason'], 'timeout')
        self.assertEqual(short_sock.evaluates().count(cdpfetch.SEARCH_PROBE_JS), 0)
        self.assertGreater(full_sock.evaluates().count(cdpfetch.SEARCH_PROBE_JS),
                           short_sock.evaluates().count(cdpfetch.SEARCH_PROBE_JS))

    def test_evaluate_retried_on_lost_context(self):
        lost = {'error': {'code': -32000, 'message': 'Cannot find context with specified id'}}
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: [lost, results_probe()],
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], True)
        self.assertEqual(sock.evaluates().count(cdpfetch.SEARCH_PROBE_JS), 2)

    def test_navigate_error_text(self):
        evals = Evals({cdpfetch.READY_JS: {'r': 'complete', 'n': 10}})
        sock = FakeSock(base_handlers(evals, navigate_result={
            'frameId': 'F1', 'errorText': 'net::ERR_NAME_NOT_RESOLVED'}))
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertIn('ERR_NAME_NOT_RESOLVED', res['detail'])
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_fetch_interception(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        handlers = base_handlers(evals)

        def navigate(params, sock):
            sock.queue(
                {'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                 'params': {'requestId': 'r1', 'request': {'url': 'http://169.254.169.254/'}}},
                {'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                 'params': {'requestId': 'r2', 'request': {'url': 'http://127.0.0.1:9/'}}},
                {'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                 'params': {'requestId': 'r3', 'request': {'url': 'https://example.com/a.css'}}},
                {'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
            return {'frameId': 'F1'}

        handlers['Page.navigate'] = navigate
        sock = FakeSock(handlers)
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], True)
        failed = sock.calls_of('Fetch.failRequest')
        self.assertEqual([params['requestId'] for params in failed], ['r1', 'r2'])
        for params in failed:
            self.assertEqual(params['errorReason'], 'BlockedByClient')
        for frame in sock.sent:
            if frame['method'] in ('Fetch.failRequest', 'Fetch.continueRequest'):
                self.assertEqual(frame.get('sessionId'), SESSION)
        continued = sock.calls_of('Fetch.continueRequest')
        self.assertEqual([params['requestId'] for params in continued], ['r3'])

    def test_consent_wall_accepted_once(self):
        consent = {'f': False, 'u': 'https://consent.google.com/s?continue=x',
                   't': 'Before you continue to Google', 'x': 'Before you continue'}
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: [consent, results_probe()],
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], True)
        self.assertEqual(sock.evaluates().count(cdpfetch.ACCEPT_JS), 1)

    def test_cloudflare_title_clears(self):
        challenge = {'f': False, 'u': 'https://shop.example/', 't': 'Just a moment...',
                     'x': 'Checking your browser'}
        cleared = {'f': True, 'u': 'https://www.google.com/search?q=a+b',
                   't': 'a b - Google Search', 'x': 'ten links'}
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: [challenge, cleared],
            cdpfetch.PAGE_JS: [challenge, cleared],
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        self.assertEqual(len(res['results']), 3)

    def test_cloudflare_title_persists(self):
        challenge = {'f': False, 'u': 'https://shop.example/', 't': 'Just a moment...',
                     'x': 'Checking your browser'}
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: challenge,
            cdpfetch.PAGE_JS: challenge,
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['reason'], 'captcha')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_navigate_reply_waits_for_continue_request(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        handlers = base_handlers(evals, load_event=False)
        state = {}

        def navigate(params, sock):
            state['nav_id'] = sock.last_id
            sock.queue({'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                        'params': {'requestId': 'doc',
                                   'request': {'url': 'https://www.google.com/search'}}})
            return NO_REPLY

        def continue_request(params, sock):
            if params and params.get('requestId') == 'doc':
                sock.queue({'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
                sock.queue({'id': state['nav_id'], 'result': {'frameId': 'F1'}})
            return NO_REPLY

        handlers['Page.navigate'] = navigate
        handlers['Fetch.continueRequest'] = continue_request
        sock = FakeSock(handlers)
        res = run_fetch(sock, search_req())
        self.assertEqual(res['ok'], True)
        self.assertEqual(len(res['results']), 3)
        methods = sock.methods()
        self.assertEqual(methods.index('Fetch.continueRequest'), methods.index('Page.navigate') + 1)
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_no_results_returns_ok_with_empty_list(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 900},
            cdpfetch.SEARCH_PROBE_JS: {'f': False, 'u': 'https://www.google.com/search?q=a+b',
                                       't': 'a b - Google Search', 'x': 'your search did not match any documents'},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), clock=FakeClock(step=0.5))
        self.assertEqual(res, {'ok': True, 'mode': 'search', 'results': []})
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')


    def test_cloudflare_wait_keeps_polling_when_page_info_is_lost(self):
        challenge = {'f': False, 'u': 'https://shop.example/', 't': 'Just a moment...',
                     'x': 'Checking your browser'}
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 400},
            cdpfetch.SEARCH_PROBE_JS: challenge,
            cdpfetch.PAGE_JS: None,
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['reason'], 'captcha')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_bad_budget_never_raises(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, search_req(), budget='oops')
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')


class InterceptionTest(unittest.TestCase):
    def handlers(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 4000},
            cdpfetch.SEARCH_PROBE_JS: results_probe(),
            cdpfetch.SEARCH_JS: json.dumps(HITS),
        })
        handlers = base_handlers(evals, load_event=False)

        def navigate(params, sock):
            for event in self.paused:
                sock.queue(event)
            sock.queue({'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
            return {'frameId': 'F1'}

        handlers['Page.navigate'] = navigate
        return handlers

    paused = []

    def test_in_browser_schemes_continue_other_schemes_fail(self):
        def paused_event(rid, url):
            return {'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                    'params': {'requestId': rid, 'request': {'url': url}}}

        self.paused = [paused_event('d1', 'data:text/html,<p>hi</p>'),
                       paused_event('b1', 'blob:https://example.com/abc'),
                       paused_event('a1', 'about:blank'),
                       paused_event('j1', 'javascript:void(0)')]
        try:
            sock = FakeSock(self.handlers())
            res = run_fetch(sock, search_req())
        finally:
            InterceptionTest.paused = []
        self.assertEqual(res['ok'], True)
        continued = [params['requestId'] for params in sock.calls_of('Fetch.continueRequest')]
        self.assertEqual(continued, ['d1', 'b1', 'a1'])
        failed = [params['requestId'] for params in sock.calls_of('Fetch.failRequest')]
        self.assertEqual(failed, ['j1'])

    def test_paused_event_of_other_session_ignored(self):
        def paused_event(rid, session):
            return {'method': 'Fetch.requestPaused', 'sessionId': session,
                    'params': {'requestId': rid, 'request': {'url': 'http://127.0.0.1/'}}}

        self.paused = [paused_event('x1', 'OTHER')]
        try:
            sock = FakeSock(self.handlers())
            res = run_fetch(sock, search_req())
        finally:
            InterceptionTest.paused = []
        self.assertEqual(res['ok'], True)
        self.assertEqual(sock.calls_of('Fetch.failRequest'), [])
        self.assertEqual(sock.calls_of('Fetch.continueRequest'), [])

    def test_host_resolved_once_per_fetch(self):
        calls = []

        def counting_resolve(host, port=None):
            calls.append(host)
            return list(PUBLIC_INFO)

        def paused_event(rid, url):
            return {'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                    'params': {'requestId': rid, 'request': {'url': url}}}

        self.paused = [paused_event('p1', 'https://example.com/a.css'),
                       paused_event('p2', 'https://example.com/b.css'),
                       paused_event('p3', 'https://example.com/c.css')]
        try:
            sock = FakeSock(self.handlers())
            res = run_fetch(sock, search_req(), resolve=counting_resolve)
        finally:
            InterceptionTest.paused = []
        self.assertEqual(res['ok'], True)
        self.assertEqual(calls.count('example.com'), 1)


class ReadTest(unittest.TestCase):
    def test_happy_path_truncates(self):
        body = 'Intro   line\n\n\n\n' + ('word ' * 400) + '\n\n\n\nTail\tline'
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': len(body)},
            cdpfetch.TEXT_LEN_JS: len(body),
            cdpfetch.READ_JS: {'url': 'https://example.com/final', 'title': 'Page title',
                               'text': body},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, read_req(max_chars=1000))
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['mode'], 'read')
        self.assertEqual(res['title'], 'Page title')
        self.assertEqual(res['url'], 'https://example.com/final')
        self.assertTrue(res['text'].endswith('\n[truncated]'))
        self.assertEqual(len(res['text']), 1000 + len('\n[truncated]'))
        self.assertTrue(res['text'].startswith('Intro line\n\nword word'))
        self.assertNotIn('\n\n\n', res['text'])
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_short_url_is_refused_before_connecting(self):
        attempts = []

        def connect(url, timeout):
            attempts.append(url)
            raise AssertionError('connect must not be used')

        res = cdpfetch.cdp_fetch(_PROFILE, read_req(url='http://127.0.0.1/'),
                                 connect=connect, resolve=public_resolve,
                                 clock=FakeClock())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'unsafe_url')
        self.assertEqual(res['url'], 'http://127.0.0.1/')
        self.assertEqual(attempts, [])

    def test_captcha_page(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 500},
            cdpfetch.TEXT_LEN_JS: 500,
            cdpfetch.PAGE_JS: {'u': 'https://shop.example/', 't': 'Just a moment...',
                               'x': 'Checking your browser'},
            cdpfetch.READ_JS: {'url': 'https://shop.example/', 'title': 'Just a moment...',
                               'text': 'Checking your browser before accessing'},
        })
        handlers = base_handlers(evals)

        def navigate(params, sock):
            sock.queue({'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
            return {'frameId': 'F1'}

        handlers['Page.navigate'] = navigate
        sock = FakeSock(handlers)
        res = run_fetch(sock, read_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['reason'], 'captcha')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')


    def test_read_evaluate_exception_is_error(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 500},
            cdpfetch.TEXT_LEN_JS: 500,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'text ' * 100},
            cdpfetch.READ_JS: {'exceptionDetails': {'text': 'Boom'}},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, read_req())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_read_waits_for_js_text_to_render(self):
        body = 'x' * 2400
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 2400},
            cdpfetch.TEXT_LEN_JS: [50, 600, 2400, 2400],
            cdpfetch.READ_JS: {'url': 'https://example.com/shop', 'title': 'Shop', 'text': body},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, read_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['mode'], 'read')
        self.assertEqual(len(res['text']), 2400)
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_read_no_text_after_wait(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 30},
            cdpfetch.TEXT_LEN_JS: 30,
            cdpfetch.READ_JS: {'url': 'https://example.com/spa', 'title': 'SPA', 'text': 'x' * 30},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, read_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertEqual(res['detail'], 'page rendered no text')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_read_stable_page_returns_early(self):
        body = 'x' * 5000
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.READ_JS: {'url': 'https://example.com/big', 'title': 'Big', 'text': body},
        })
        sock = FakeSock(base_handlers(evals))
        res = run_fetch(sock, read_req(), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        self.assertEqual(len(res['text']), 5000)
        self.assertLessEqual(sock.evaluates().count(cdpfetch.TEXT_LEN_JS), 4)


class ShotTest(unittest.TestCase):
    def shot_handlers(self, evals, capture=None):
        if capture is None:
            capture = lambda params, sock: {'data': 'QUJD'}
        handlers = base_handlers(evals)
        handlers['Emulation.setDeviceMetricsOverride'] = lambda params, sock: {}
        handlers['Page.captureScreenshot'] = capture
        return handlers

    def test_success(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        sock = FakeSock(self.shot_handlers(evals))
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res, {'ok': True, 'mode': 'shot', 'title': 'Page',
                               'url': 'https://example.com/a', 'image': 'QUJD'})
        self.assertEqual(sock.params_for('Page.captureScreenshot'), {'format': 'jpeg', 'quality': 60})
        metrics = sock.params_for('Emulation.setDeviceMetricsOverride')
        self.assertEqual(metrics['width'], 1280)
        self.assertEqual(metrics['height'], 1600)
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_capture_times_out_once(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        shots = [NO_REPLY, {'data': 'QUJD'}]

        def capture(params, sock):
            return shots.pop(0)

        handlers = self.shot_handlers(evals, capture=capture)
        handlers['Page.bringToFront'] = lambda params, sock: {}
        sock = FakeSock(handlers)
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['image'], 'QUJD')
        self.assertEqual(sock.calls_of('Page.bringToFront'), [{}])
        self.assertEqual(len(sock.calls_of('Page.captureScreenshot')), 2)

    def test_capture_fails_twice(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        handlers = self.shot_handlers(evals, capture=lambda params, sock: NO_REPLY)
        handlers['Page.bringToFront'] = lambda params, sock: {}
        sock = FakeSock(handlers)
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertEqual(sock.methods()[-1], 'Target.closeTarget')

    def test_empty_data(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        sock = FakeSock(self.shot_handlers(evals, capture=lambda params, sock: {'data': ''}))
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertEqual(res['detail'], 'empty screenshot')

    def test_captcha_page(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 500},
            cdpfetch.TEXT_LEN_JS: 500,
            cdpfetch.PAGE_JS: {'u': 'https://shop.example/', 't': 'Just a moment...',
                               'x': 'Checking your browser'},
            cdpfetch.READ_JS: {'url': 'https://shop.example/', 'title': 'Just a moment...',
                               'text': 'Checking your browser before accessing'},
        })
        handlers = self.shot_handlers(evals)

        def navigate(params, sock):
            sock.queue({'method': 'Page.loadEventFired', 'sessionId': SESSION, 'params': {}})
            return {'frameId': 'F1'}

        handlers['Page.navigate'] = navigate
        sock = FakeSock(handlers)
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['reason'], 'captcha')
        self.assertEqual(sock.calls_of('Page.captureScreenshot'), [])

    def test_captcha_found_only_by_shot(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 50},
            cdpfetch.TEXT_LEN_JS: 50,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://shop.example/', 'title': 'Just a moment...',
                               'text': 'Checking your browser before accessing'},
        })
        sock = FakeSock(self.shot_handlers(evals))
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['reason'], 'captcha')
        self.assertEqual(res['url'], 'https://shop.example/')
        self.assertEqual(sock.calls_of('Page.captureScreenshot'), [])

    def test_paused_request_during_capture(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        handlers = self.shot_handlers(evals, capture=lambda params, sock: {'data': 'QUJD'})

        def capture(params, sock):
            sock.queue({'method': 'Fetch.requestPaused', 'sessionId': SESSION,
                        'params': {'requestId': 'R1', 'request': {'url': 'https://example.com/a.css'}}})
            return {'data': 'QUJD'}

        handlers['Page.captureScreenshot'] = capture
        sock = FakeSock(handlers)
        req = read_req()
        req['mode'] = 'shot'
        res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], True)
        answered = [params['requestId'] for params in sock.calls_of('Fetch.continueRequest')]
        answered += [params['requestId'] for params in sock.calls_of('Fetch.failRequest')]
        self.assertIn('R1', answered)

    def test_unsafe_url(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 5000},
            cdpfetch.TEXT_LEN_JS: 5000,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 5000},
        })
        sock = FakeSock(self.shot_handlers(evals))
        res = run_fetch(sock, read_req(url='http://127.0.0.1/', mode='shot'), clock=FakeClock(step=0.25))
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'unsafe_url')
        self.assertEqual(sock.calls_of('Page.navigate'), [])

    def test_shot_does_not_wait_full_read_budget_on_small_text(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 30},
            cdpfetch.TEXT_LEN_JS: 30,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 30},
        })
        sock = FakeSock(self.shot_handlers(evals))
        req = read_req()
        req['mode'] = 'shot'
        clock = FakeClock(step=0.25)
        res = run_fetch(sock, req, clock=clock)
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['image'], 'QUJD')
        self.assertLessEqual(
            sock.evaluates().count(cdpfetch.TEXT_LEN_JS),
            cdpfetch.SHOT_TEXT_WAIT / 0.25 + 2)
        self.assertGreater(len(sock.calls_of('Page.captureScreenshot')), 0)

    def test_shot_capture_timeout_capped_at_remaining(self):
        evals = Evals({
            cdpfetch.READY_JS: {'r': 'complete', 'n': 30},
            cdpfetch.TEXT_LEN_JS: 30,
            cdpfetch.PAGE_JS: {'u': 'https://example.com/a', 't': 'Page', 'x': 'x' * 200},
            cdpfetch.READ_JS: {'url': 'https://example.com/a', 'title': 'Page', 'text': 'x' * 30},
        })
        timeouts = []
        orig_call = cdp.CdpConnection.call

        def logging_call(self, method, params=None, session_id=None, timeout=None, on_event=None):
            if method == 'Page.captureScreenshot':
                timeouts.append(timeout)
            return orig_call(self, method, params, session_id, timeout, on_event)

        cdp.CdpConnection.call = logging_call
        try:
            sock = FakeSock(self.shot_handlers(evals))
            req = read_req()
            req['mode'] = 'shot'
            res = run_fetch(sock, req, clock=FakeClock(step=0.25))
        finally:
            cdp.CdpConnection.call = orig_call
        self.assertEqual(res['ok'], True)
        self.assertEqual(len(timeouts), 1)
        self.assertEqual(timeouts[0], cdpfetch.SHOT_TIMEOUT)
        self.assertGreater(timeouts[0], cdpfetch.EVAL_TIMEOUT)

    def test_bad_mode(self):
        res = cdpfetch.cdp_fetch(_PROFILE, {'mode': 'shots', 'bot_id': 'b1',
                                            'url': 'https://example.com/'},
                                 connect=lambda u, t: FakeSock(),
                                 resolve=public_resolve, clock=FakeClock())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')
        self.assertIn('shots', res['detail'])


class NoChromeTest(unittest.TestCase):
    def test_missing_devtools_active_port(self):
        empty = tempfile.mkdtemp()
        attempts = []

        def connect(url, timeout):
            attempts.append(url)
            raise AssertionError('connect must not be used')

        res = cdpfetch.cdp_fetch(empty, search_req(), connect=connect,
                                 resolve=public_resolve, clock=FakeClock())
        self.assertEqual(res, {'ok': False, 'reason': 'no_chrome'})
        self.assertEqual(attempts, [])

    def test_refused_connection(self):
        def connect(url, timeout):
            raise ConnectionRefusedError('stale port file')

        res = cdpfetch.cdp_fetch(_PROFILE, search_req(), connect=connect,
                                 resolve=public_resolve, clock=FakeClock())
        self.assertEqual(res, {'ok': False, 'reason': 'no_chrome'})

    def test_bad_mode(self):
        res = cdpfetch.cdp_fetch(_PROFILE, {'mode': 'nope'}, connect=lambda u, t: FakeSock(),
                                 resolve=public_resolve, clock=FakeClock())
        self.assertEqual(res['ok'], False)
        self.assertEqual(res['reason'], 'error')


class StealthJsTest(unittest.TestCase):
    def test_missing_file(self):
        self.assertIsNone(cdpfetch.load_stealth_js(os.path.join(tempfile.mkdtemp(), 'nope.js')))

    def test_reads_file(self):
        path = os.path.join(tempfile.mkdtemp(), 'stealth.js')
        with open(path, 'w') as handle:
            handle.write('window.x = 1;')
        self.assertEqual(cdpfetch.load_stealth_js(path), 'window.x = 1;')


if __name__ == '__main__':
    unittest.main()
