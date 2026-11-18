"""Google search and real page reads in the bot's own Chrome over CDP.

The bot drives the desktop Chrome it started itself (``--remote-debugging-port=0``,
headful on the bot's Xvfb display) through the Chrome DevTools Protocol. Every run
gets its own target, which is closed again in ``finally``: the user's visible tab is
never touched and never activated. ``Runtime.enable`` is deliberately never called
(it is a detection vector); ``Runtime.evaluate`` works without it.

Page problems are never raised: every failure leaves this module as a wire response
``{"ok": False, "reason": ...}``.

Known gap: the ``Fetch`` interception only covers requests of this target's own
page. Out-of-process iframes and workers are not intercepted here; their requests
reach the network unchecked.
"""

from __future__ import annotations

import ipaddress
import json
import socket
import threading
import time
from typing import Any, Callable, Optional
from urllib.parse import parse_qsl, quote_plus, urlsplit

from cdp import CdpConnection, CdpError, browser_ws_url

STEALTH_JS_PATH = '/opt/grokbot/stealth.js'

SEARCH_BUDGET = 20.0
READ_BUDGET = 25.0

LOAD_WAIT = {'search': 10.0, 'read': 15.0, 'shot': 15.0}
SHOT_TIMEOUT = 10.0
SHOT_WIDTH = 1280
SHOT_HEIGHT = 1600
SHOT_QUALITY = 60
SETTLE_SECONDS = 1.5
POLL = 0.25
CHECK_WAIT = 6.0
CONSENT_SETTLE = 1.0
READ_TEXT_WAIT = 10.0
READ_TEXT_MIN = 1000
READ_STABLE = 1.5
NO_TEXT_MIN = 200
EVAL_TIMEOUT = 5.0
RETRY_WAIT = 0.25

MAX_RESULTS_DEFAULT = 5
MAX_CHARS_DEFAULT = 20000

CHECK_MARKERS = (
    'px-captcha',
    'press & hold',
    'verify you are human',
    'unusual traffic from your computer network',
    'are you a robot',
)

CONTEXT_LOST = ('cannot find context', 'execution context was destroyed', 'not attached')

TBS_BY_RANGE = {'day': 'qdr:d', 'month': 'qdr:m', 'year': 'qdr:y'}

# Google's markup changes without notice: these selectors are best effort and are
# checked against the live page by the operator.
SEARCH_JS = r"""(() => {
  const out = [];
  const seen = new Set();
  for (const h of document.querySelectorAll('#search a h3, #rso a h3')) {
    const a = h.closest('a');
    if (!a || !a.href) continue;
    let u;
    try { u = new URL(a.href); } catch (e) { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    const host = u.hostname.replace(/^www\./, '');
    if (host === 'webcache.googleusercontent.com' || host.indexOf('google.') === 0) continue;
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    const title = (h.innerText || '').trim();
    if (!title) continue;
    const box = a.closest('div[data-hveid], div.g, div[data-sokoban-container]')
      || a.parentElement.parentElement;
    let snippet = '';
    if (box) {
      const s = box.querySelector('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"]');
      snippet = s ? (s.innerText || '') : (box.innerText || '').replace(title, ' ');
    }
    snippet = snippet.replace(/\s+/g, ' ').trim().slice(0, 300);
    out.push({ title: title, url: u.href, snippet: snippet });
  }
  return JSON.stringify(out);
})()"""

DDG_JS = r"""(() => {
  const out = [];
  for (const a of document.querySelectorAll('a.result__a')) {
    const title = (a.innerText || '').trim();
    if (!title) continue;
    const href = a.href || '';
    if (!href) continue;
    let snippet = '';
    const box = a.closest('.result, .result__body') || a.parentElement;
    if (box) {
      const s = box.querySelector('.result__snippet');
      snippet = s ? (s.innerText || '') : '';
    }
    snippet = snippet.replace(/\s+/g, ' ').trim().slice(0, 300);
    out.push({ title: title, url: href, snippet: snippet });
  }
  return JSON.stringify(out);
})()"""

READ_JS = ("JSON.stringify({url: location.href, title: document.title, "
           "text: document.body ? document.body.innerText : ''})")

PAGE_JS = ("JSON.stringify({u: location.href, t: document.title, "
           "x: document.body ? document.body.innerText.slice(0, 4000) : ''})")

SEARCH_PROBE_JS = ("JSON.stringify({f: document.querySelector('#search, #rso') !== null, "
                   "u: location.href, t: document.title, "
                   "x: document.body ? document.body.innerText.slice(0, 4000) : ''})")

READY_JS = "JSON.stringify({r: document.readyState, n: document.body ? document.body.innerText.length : 0})"

TEXT_LEN_JS = "document.body ? document.body.innerText.length : 0"

ACCEPT_JS = r"""(() => {
  const re = /^(accept all|accept|i agree|agree)$/i;
  for (const b of document.querySelectorAll('button')) {
    if (re.test((b.innerText || '').trim())) { b.click(); return true; }
  }
  return false;
})()"""


def load_stealth_js(path: str = STEALTH_JS_PATH) -> Optional[str]:
    """Stealth script text, or None when the file is not there (never fatal)."""
    try:
        with open(path) as handle:
            return handle.read()
    except OSError:
        return None


def _split(url: str):
    try:
        return urlsplit(url)
    except (ValueError, AttributeError):
        return None


def _url_host(url: str) -> str:
    parts = _split(url)
    if parts is None:
        return ''
    try:
        return (parts.hostname or '').lower()
    except ValueError:
        return ''


def _url_path(url: str) -> str:
    parts = _split(url)
    return '' if parts is None else (parts.path or '')


def _is_google_host(host: str) -> bool:
    if host.startswith('www.'):
        host = host[4:]
    return host.startswith('google.')


RESOLVE_TIMEOUT = 2.0


def _resolve_infos(resolve: Callable[..., Any], host: str,
                   timeout: float = RESOLVE_TIMEOUT) -> Optional[list]:
    """Run ``resolve(host, None)`` in a worker thread; None on timeout or error."""
    box: dict = {}

    def worker() -> None:
        try:
            box['infos'] = resolve(host, None)
        except BaseException as exc:  # noqa: BLE001 - re-raised by the caller
            box['error'] = exc

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return None
    if 'error' in box:
        raise box['error']
    return box.get('infos')


def _ddg_search_url(req: dict) -> str:
    query = quote_plus(str(req.get('query') or ''))
    return f"https://html.duckduckgo.com/html/?q={query}&kl=ca-en"


def _ddg_target(href: str) -> str:
    """Real URL behind a DuckDuckGo /l/?uddg=<encoded> redirect, else the href."""
    parts = _split(href)
    if parts is None:
        return href
    for key, value in parse_qsl(parts.query):
        if key == 'uddg' and value:
            return value
    return href


def is_safe_url(url: str, resolve: Optional[Callable[..., Any]] = None) -> bool:
    """True only for http(s) URLs with a hostname, no userinfo and only public addresses."""
    if resolve is None:
        resolve = socket.getaddrinfo
    if not isinstance(url, str) or not url:
        return False
    parts = _split(url)
    if parts is None or parts.scheme not in ('http', 'https'):
        return False
    try:
        _port = parts.port
        host = parts.hostname
    except ValueError:
        return False
    if not host:
        return False
    if parts.username is not None or parts.password is not None:
        return False
    host = host.lower().rstrip('.')
    if not host:
        return False
    if host == 'localhost' or host.endswith(('.localhost', '.local', '.internal')):
        return False
    try:
        return ipaddress.ip_address(host).is_global
    except ValueError:
        pass
    try:
        infos = _resolve_infos(resolve, host)
    except Exception:
        return False
    if infos is None:
        return False
    found = False
    for info in infos or []:
        try:
            address = info[4][0]
        except (TypeError, IndexError):
            return False
        try:
            ip = ipaddress.ip_address(address)
        except (TypeError, ValueError):
            return False
        if not ip.is_global:
            return False
        found = True
    return found


def _cf_challenge_title(title: str) -> bool:
    title = (title or '').strip()
    return (title in ('Just a moment...', 'Just a moment…')
            or title.startswith('Attention Required! | Cloudflare'))


def _check_kind(url: str, title: str, text: str) -> Optional[str]:
    """Which bot-check signal the page shows, or None.

    ``challenge`` is the Cloudflare interstitial, which usually clears by itself;
    the other kinds are hard blocks.
    """
    if _is_google_host(_url_host(url)) and _url_path(url).startswith('/sorry/'):
        return 'sorry'
    if 'captcha-delivery.com' in (url or ''):
        return 'delivery'
    if _cf_challenge_title(title):
        return 'challenge'
    body = text or ''
    if len(body) < 2000:
        low = body.lower()
        for marker in CHECK_MARKERS:
            if marker in low:
                return 'marker'
    return None


def classify_page(url: str, title: str, text: str) -> Optional[str]:
    """'captcha' when the page is a bot check, else None."""
    return 'captcha' if _check_kind(url, title, text) else None


def is_consent_page(url: str, title: str, text: str) -> bool:
    """Google's cookie wall: not a captcha, it has an accept button."""
    if _url_host(url) == 'consent.google.com':
        return True
    body = text or ''
    return len(body) < 3000 and 'before you continue' in body.lower()


def _clamp(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, number))


def _search_url(req: dict) -> str:
    url = f"https://www.google.com/search?q={quote_plus(str(req.get('query') or ''))}&hl=en&gl=ca&pws=0"
    tbs = TBS_BY_RANGE.get(req.get('time_range'))
    if tbs:
        url = f"{url}&tbs={tbs}"
    return url


def _context_lost(text: str) -> bool:
    low = (text or '').lower()
    return any(marker in low for marker in CONTEXT_LOST)


def _normalize_text(text: str) -> str:
    lines = [' '.join(line.split()) for line in (text or '').splitlines()]
    kept = []
    blank = False
    for line in lines:
        if line:
            kept.append(line)
            blank = False
        elif not blank:
            kept.append('')
            blank = True
    return '\n'.join(kept).strip('\n')


class _Page:
    """One CDP session plus the deadline and the event pumping for one fetch.

    While ``Fetch`` interception is on, the main document and every subresource
    stall until answered, so no blocking call may wait without the paused handler
    attached: ``on_event`` answers ``Fetch.requestPaused`` frames with a plain
    ``send`` (never a blocking ``call``), and every wait routes events through
    ``pump``. Out-of-process iframes and workers are not intercepted (known gap).
    """

    def __init__(self, conn, session, resolve, clock, deadline) -> None:
        self.conn = conn
        self.session = session
        self.resolve = resolve
        self.clock = clock
        self.deadline = deadline
        self.blocked = 0
        self.consent_done = False
        self.loaded = False
        self.host_cache: dict = {}

    def remaining(self) -> float:
        return self.deadline - self.clock()

    def call_timeout(self) -> float:
        return min(EVAL_TIMEOUT, max(self.remaining(), 0.01))

    def safe_cached(self, url: str) -> bool:
        """is_safe_url with a per-fetch host -> bool cache (each host resolved once)."""
        parts = _split(url)
        if parts is None or parts.scheme not in ('http', 'https'):
            return is_safe_url(url, self.resolve)
        try:
            host = (parts.hostname or '').lower().rstrip('.')
            if parts.username is not None or parts.password is not None or not host:
                return False
        except ValueError:
            return False
        if host in self.host_cache:
            return self.host_cache[host]
        verdict = is_safe_url(url, self.resolve)
        self.host_cache[host] = verdict
        return verdict

    def on_event(self, event: dict) -> bool:
        """Handle one event; True when consumed (a paused request of this session)."""
        if event.get('method') != 'Fetch.requestPaused':
            return False
        if event.get('sessionId') != self.session:
            return False
        self._answer_paused(event)
        return True

    def _answer_paused(self, event: dict) -> None:
        params = event.get('params') or {}
        request_id = params.get('requestId')
        if request_id is None:
            return
        url = (params.get('request') or {}).get('url') or ''
        if url.startswith(('data:', 'blob:', 'about:')):
            allowed = True
        elif url.startswith(('http://', 'https://')):
            allowed = self.safe_cached(url)
        else:
            allowed = False
        try:
            if allowed:
                self.conn.send('Fetch.continueRequest', {'requestId': request_id},
                               session_id=self.session)
            else:
                self.blocked += 1
                self.conn.send('Fetch.failRequest',
                               {'requestId': request_id, 'errorReason': 'BlockedByClient'},
                               session_id=self.session)
        except (CdpError, OSError):
            pass

    def _next_event(self, timeout: float) -> Optional[dict]:
        """Next event, answering every Fetch.requestPaused met on the way.

        The deadline is re-checked before every re-loop so a stream of paused
        requests can never keep this spinning once the budget is spent.
        """
        answered = True
        while answered:
            answered = False
            self.conn.pump_events(self.on_event)
            event = self.conn.next_event(timeout=timeout)
            if event is not None and self.on_event(event):
                if self.remaining() <= 0:
                    return event
                answered = True
                timeout = 0.01
        return event

    def pump(self, timeout: float) -> Optional[dict]:
        """Drain queued Fetch.requestPaused events, then wait for the next event."""
        if timeout <= 0:
            self.conn.pump_events(self.on_event)
            return None
        deadline = self.clock() + timeout
        while True:
            event = self._next_event(POLL)
            if event is not None:
                return event
            if self.clock() >= deadline:
                return None

    def evaluate(self, expression: str) -> Any:
        """Runtime.evaluate with returnByValue, retrying a lost execution context."""
        attempts = 3
        while True:
            try:
                reply = self.conn.call(
                    'Runtime.evaluate',
                    {'expression': expression, 'returnByValue': True, 'awaitPromise': False},
                    session_id=self.session, timeout=self.call_timeout(),
                    on_event=self.on_event)
            except CdpError as exc:
                if attempts > 1 and self.remaining() > 0 and _context_lost(str(exc)):
                    attempts -= 1
                    self.pump(RETRY_WAIT)
                    continue
                raise
            details = reply.get('exceptionDetails')
            if details:
                text = json.dumps(details, default=str)
                if attempts > 1 and self.remaining() > 0 and _context_lost(text):
                    attempts -= 1
                    self.pump(RETRY_WAIT)
                    continue
                raise CdpError(f"Runtime.evaluate: {text[:200]}")
            return (reply.get('result') or {}).get('value')

    def evaluate_safe(self, expression: str) -> Any:
        try:
            return self.evaluate(expression)
        except (CdpError, OSError):
            return None

    def evaluate_json(self, expression: str) -> Any:
        """Evaluate a ``JSON.stringify(...)`` expression and parse its string value."""
        value = self.evaluate(expression)
        if not isinstance(value, str):
            return None
        try:
            return json.loads(value)
        except ValueError:
            return None

    def evaluate_json_safe(self, expression: str) -> Any:
        try:
            return self.evaluate_json(expression)
        except (CdpError, OSError):
            return None

    def wait_load(self, cap: float) -> bool:
        """Wait for Page.loadEventFired; a missing load event is not an error."""
        end = min(self.deadline, self.clock() + cap)
        while True:
            left = end - self.clock()
            if left <= 0:
                return False
            event = self.pump(min(left, POLL * 2))
            if event is None:
                continue
            if event.get('method') == 'Page.loadEventFired':
                self.loaded = True
                return True

    def settle(self, cap: float = SETTLE_SECONDS) -> None:
        """Give late-loading results a moment to stop growing."""
        end = min(self.deadline, self.clock() + cap)
        previous = None
        while self.clock() < end:
            state = self.evaluate_json_safe(READY_JS)
            if isinstance(state, dict):
                try:
                    size = int(state.get('n') or 0)
                except (TypeError, ValueError):
                    size = 0
                if state.get('r') == 'complete' and previous is not None and size <= previous:
                    return
                previous = size
            self.pump(POLL)

    def page_complete(self) -> bool:
        state = self.evaluate_json_safe(READY_JS)
        return isinstance(state, dict) and state.get('r') == 'complete'

    def page_info(self) -> Optional[dict]:
        info = self.evaluate_json_safe(PAGE_JS)
        if not isinstance(info, dict):
            return None
        return {'url': info.get('u') or '', 'title': info.get('t') or '', 'text': info.get('x') or ''}

    def interstitial(self, page: Optional[dict]) -> Optional[dict]:
        """Accept a cookie wall, wait out a Cloudflare interstitial.

        Returns the wire response to hand back when the page is a hard check.
        """
        if page is None:
            return None
        url, title, text = page['url'], page['title'], page['text']
        if is_consent_page(url, title, text) and not self.consent_done:
            self.consent_done = True
            self.evaluate_safe(ACCEPT_JS)
            self.pump(CONSENT_SETTLE)
            return None
        kind = _check_kind(url, title, text)
        if kind is None:
            return None
        if kind != 'challenge':
            return {'ok': False, 'reason': 'captcha', 'url': url}
        end = min(self.deadline, self.clock() + CHECK_WAIT)
        cleared = False
        while self.clock() < end:
            self.pump(POLL)
            page = self.page_info()
            if page is not None and _check_kind(page['url'], page['title'], page['text']) is None:
                cleared = True
                break
        if cleared:
            return None
        if self.remaining() <= 0:
            return {'ok': False, 'reason': 'timeout'}
        return {'ok': False, 'reason': 'captcha', 'url': url}

    def navigate(self, url: str) -> dict:
        return self.conn.call('Page.navigate', {'url': url}, session_id=self.session,
                              timeout=self.call_timeout(), on_event=self.on_event)

    def extract(self, script: str) -> list:
        data = self.evaluate_json_safe(script)
        if not isinstance(data, list):
            return []
        hits = []
        for item in data:
            if not isinstance(item, dict):
                continue
            title = str(item.get('title') or '').strip()
            link = str(item.get('url') or '')
            if not title or not link:
                continue
            hits.append({'title': title, 'url': link, 'snippet': str(item.get('snippet') or '')})
        return hits


def _ddg_hits(page: _Page, max_results: int) -> list:
    data = page.evaluate_json_safe(DDG_JS)
    if not isinstance(data, list):
        return []
    hits = []
    for item in data:
        if not isinstance(item, dict):
            continue
        title = str(item.get('title') or '').strip()
        link = _ddg_target(str(item.get('url') or ''))
        if not title or not link:
            continue
        hits.append({'title': title, 'url': link, 'snippet': str(item.get('snippet') or '')})
    return hits[:max_results]


def _ddg_fallback(page: _Page, req: dict, max_results: int, bad: dict) -> dict:
    """Google is blocked: rerun the query on DuckDuckGo's HTML endpoint in the same tab."""
    if page.remaining() <= 0:
        return bad
    try:
        page.navigate(_ddg_search_url(req))
    except (CdpError, OSError):
        return bad
    page.wait_load(LOAD_WAIT['search'])
    page.settle()
    hits = _ddg_hits(page, max_results)
    if hits:
        return {'ok': True, 'mode': 'search', 'results': hits}
    return bad


def _do_search(page: _Page, req: dict) -> dict:
    max_results = _clamp(req.get('max_results'), MAX_RESULTS_DEFAULT, 1, 10)
    found = False
    while page.remaining() > 0:
        probe = page.evaluate_json_safe(SEARCH_PROBE_JS)
        if isinstance(probe, dict):
            current = {'url': probe.get('u') or '', 'title': probe.get('t') or '',
                       'text': probe.get('x') or ''}
            bad = page.interstitial(current)
            if bad is not None:
                return _ddg_fallback(page, req, max_results, bad)
            if probe.get('f'):
                found = True
                break
            if not page.loaded and page.page_complete():
                break
        page.pump(POLL)
    if not found and not page.page_complete():
        return {'ok': False, 'reason': 'timeout'}
    hits = page.extract(SEARCH_JS)
    if not hits and page.remaining() > 1.0:
        page.pump(1.0)
        hits = page.extract(SEARCH_JS)
    return {'ok': True, 'mode': 'search', 'results': hits[:max_results]}


def _do_read(page: _Page, req: dict) -> dict:
    max_chars = _clamp(req.get('max_chars'), MAX_CHARS_DEFAULT, 1000, 60000)
    start = page.clock()
    end = min(page.deadline, start + READ_TEXT_WAIT)
    last_size = -1
    last_growth = start
    while page.clock() < end:
        size = page.evaluate_safe(TEXT_LEN_JS)
        size = int(size) if isinstance(size, (int, float)) else 0
        now = page.clock()
        if size > last_size:
            last_size = size
            last_growth = now
        if size >= READ_TEXT_MIN and now - last_growth >= READ_STABLE:
            break
        if page.remaining() <= 0:
            break
        page.pump(POLL)
    data = page.evaluate_json_safe(READ_JS)
    if not isinstance(data, dict):
        return {'ok': False, 'reason': 'error', 'detail': 'no page content'}
    url = data.get('url') or ''
    title = data.get('title') or ''
    text = data.get('text') or ''
    if not page.safe_cached(url):
        return {'ok': False, 'reason': 'unsafe_url', 'url': url}
    if classify_page(url, title, text):
        return {'ok': False, 'reason': 'captcha', 'url': url}
    text = _normalize_text(text)
    if len(text) < NO_TEXT_MIN:
        return {'ok': False, 'reason': 'error', 'detail': 'page rendered no text'}
    if len(text) > max_chars:
        text = f"{text[:max_chars]}\n[truncated]"
    return {'ok': True, 'mode': 'read', 'title': title, 'url': url, 'text': text}


def _do_shot(page: _Page, conn, session: str) -> dict:
    start = page.clock()
    end = min(page.deadline, start + READ_TEXT_WAIT)
    last_size = -1
    last_growth = start
    while page.clock() < end:
        size = page.evaluate_safe(TEXT_LEN_JS)
        size = int(size) if isinstance(size, (int, float)) else 0
        now = page.clock()
        if size > last_size:
            last_size = size
            last_growth = now
        if size >= READ_TEXT_MIN and now - last_growth >= READ_STABLE:
            break
        if page.remaining() <= 0:
            break
        page.pump(POLL)
    data = page.evaluate_json_safe(READ_JS)
    if not isinstance(data, dict):
        return {'ok': False, 'reason': 'error', 'detail': 'no page content'}
    url = data.get('url') or ''
    title = data.get('title') or ''
    text = data.get('text') or ''
    if not page.safe_cached(url):
        return {'ok': False, 'reason': 'unsafe_url', 'url': url}
    if classify_page(url, title, text):
        return {'ok': False, 'reason': 'captcha', 'url': url}
    conn.call('Emulation.setDeviceMetricsOverride',
              {'width': SHOT_WIDTH, 'height': SHOT_HEIGHT, 'deviceScaleFactor': 1, 'mobile': False},
              session_id=session, timeout=page.call_timeout(), on_event=page.on_event)
    page.pump(min(1.0, max(page.remaining(), 0)))
    args = {'format': 'jpeg', 'quality': SHOT_QUALITY}
    try:
        shot = conn.call('Page.captureScreenshot', args, session_id=session,
                         timeout=min(SHOT_TIMEOUT, page.call_timeout()), on_event=page.on_event)
    except CdpError:
        conn.call('Page.bringToFront', session_id=session, timeout=page.call_timeout(),
                  on_event=page.on_event)
        shot = conn.call('Page.captureScreenshot', args, session_id=session,
                         timeout=min(SHOT_TIMEOUT, page.call_timeout()), on_event=page.on_event)
    image = (shot or {}).get('data')
    if not isinstance(image, str) or not image:
        return {'ok': False, 'reason': 'error', 'detail': 'empty screenshot'}
    return {'ok': True, 'mode': 'shot', 'title': title, 'url': url, 'image': image}


def _fetch(conn, target_id: str, mode: str, url: str, req: dict,
           stealth_js: Optional[str], resolve, clock, deadline: float) -> dict:
    attached = conn.call('Target.attachToTarget', {'targetId': target_id, 'flatten': True},
                         timeout=min(EVAL_TIMEOUT, max(deadline - clock(), 0.01)))
    session = attached.get('sessionId')
    if not session:
        raise CdpError('attachToTarget: no sessionId')
    page = _Page(conn, session, resolve, clock, deadline)
    conn.call('Page.enable', session_id=session, timeout=page.call_timeout())
    conn.call('Emulation.setFocusEmulationEnabled', {'enabled': True}, session_id=session,
              timeout=page.call_timeout())
    conn.call('Fetch.enable', {'patterns': [{'urlPattern': '*', 'requestStage': 'Request'}]},
              session_id=session, timeout=page.call_timeout())
    source = stealth_js if stealth_js is not None else load_stealth_js()
    if source:
        conn.call('Page.addScriptToEvaluateOnNewDocument', {'source': source}, session_id=session,
                  timeout=page.call_timeout(), on_event=page.on_event)
    nav = conn.call('Page.navigate', {'url': url}, session_id=session,
                    timeout=page.call_timeout(), on_event=page.on_event)
    error_text = nav.get('errorText')
    if error_text:
        page.pump(0.5)
        if page.blocked:
            return {'ok': False, 'reason': 'unsafe_url', 'url': url}
        return {'ok': False, 'reason': 'error', 'detail': str(error_text)[:200], 'url': url}
    page.wait_load(LOAD_WAIT[mode])
    page.settle()
    if mode == 'search':
        return _do_search(page, req)
    bad = page.interstitial(page.page_info())
    if bad is not None:
        return bad
    if mode == 'shot':
        return _do_shot(page, conn, session)
    return _do_read(page, req)


def cdp_fetch(profile_dir: str, req: dict, *, stealth_js: Optional[str] = None,
              connect: Optional[Callable[[str, float], object]] = None,
              resolve: Optional[Callable[..., Any]] = None,
              clock: Callable[[], float] = time.monotonic,
              budget: Optional[float] = None) -> dict:
    """Search Google, read a page or screenshot it in a throwaway tab of the bot's Chrome.

    Never raises: any unexpected exception becomes ``{'ok': False, 'reason': 'error'}``.
    """
    try:
        mode = (req or {}).get('mode')
        if mode not in ('search', 'read', 'shot'):
            return {'ok': False, 'reason': 'error', 'detail': f'bad mode: {mode!r}'}

        limit = SEARCH_BUDGET if mode == 'search' else READ_BUDGET
        if budget is not None:
            limit = min(limit, float(budget))
        deadline = clock() + limit

        if mode in ('read', 'shot'):
            url = str((req or {}).get('url') or '')
            if not is_safe_url(url, resolve):
                return {'ok': False, 'reason': 'unsafe_url', 'url': url}
        else:
            url = _search_url(req)

        ws_url = browser_ws_url(profile_dir)
        if not ws_url:
            return {'ok': False, 'reason': 'no_chrome'}
        conn = CdpConnection(ws_url, timeout=5.0, connect=connect)
        target_id = None
        try:
            try:
                created = conn.call('Target.createTarget',
                                    {'url': 'about:blank', 'background': True},
                                    timeout=min(EVAL_TIMEOUT, max(deadline - clock(), 0.01)))
            except (CdpError, OSError):
                return {'ok': False, 'reason': 'no_chrome'}
            target_id = created.get('targetId')
            if not target_id:
                return {'ok': False, 'reason': 'no_chrome'}
            try:
                return _fetch(conn, target_id, mode, url, req, stealth_js, resolve, clock, deadline)
            except (CdpError, OSError) as exc:
                return {'ok': False, 'reason': 'error', 'detail': str(exc)[:200]}
        finally:
            if target_id is not None:
                try:
                    conn.call('Target.closeTarget', {'targetId': target_id}, timeout=2.0)
                except Exception:
                    pass
            conn.close()
    except Exception as exc:
        return {'ok': False, 'reason': 'error', 'detail': str(exc)[:200]}
