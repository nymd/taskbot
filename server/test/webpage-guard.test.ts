import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  fetchPage,
  setLookupForTests,
  setAllowPrivateForTests,
  setPageDeadlineForTests,
  parseSearxResults,
  htmlToText,
  isBlockedAddress,
} from '../src/agent/websearch.js';

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

const SECRET_HTML = '<!doctype html><html><head><title>T</title></head><body><p>secret</p></body></html>';

test('webpage guard', async (t) => {
  let server: http.Server;
  let port: number;
  let redirectServer: http.Server;
  let redirectPort: number;
  let stallServer: http.Server;
  let stallPort: number;
  let badRedirectServer: http.Server;
  let badRedirectPort: number;
  let requests: string[];

  before(async () => {
    ({ server, port } = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(SECRET_HTML);
    }));
    requests = [];
    ({ server: redirectServer, port: redirectPort } = await startServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.url === '/r') {
        res.writeHead(302, { Location: `http://evil.test:${redirectPort}/secret` });
        res.end();
      } else if (req.url === '/ok') {
        res.writeHead(302, { Location: '/ok2' });
        res.end();
      } else if (req.url === '/ok2') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><html><head><title>Ok</title></head><body><p>fine</p></body></html>');
      } else {
        res.writeHead(404);
        res.end('nope');
      }
    }));
    ({ server: stallServer, port: stallPort } = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<p>start');
    }));
    ({ server: badRedirectServer, port: badRedirectPort } = await startServer((_req, res) => {
      res.writeHead(302, { Location: 'http://[' });
      res.end();
    }));
  });

  after(() => {
    setLookupForTests(null);
    setAllowPrivateForTests(null);
    setPageDeadlineForTests(null);
    server.close();
    redirectServer.close();
    stallServer.close();
    badRedirectServer.close();
  });

  await t.test('literal loopback IP is refused before any request', async () => {
    const r = await fetchPage(`http://127.0.0.1:${port}/`, 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
    assert.ok(!r.output.includes('secret'));
  });

  await t.test('localhost hostname is refused', async () => {
    const r = await fetchPage(`http://localhost:${port}/`, 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
    assert.ok(!r.output.includes('secret'));
  });

  await t.test('non-http(s) protocol is refused', async () => {
    const r = await fetchPage('ftp://example.com/', 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
  });

  await t.test('URL with credentials is refused', async () => {
    const r = await fetchPage('http://user:pw@example.com/', 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
  });

  await t.test('IPv4-mapped IPv6 loopback is refused', async () => {
    const r = await fetchPage(`http://[::ffff:127.0.0.1]:${port}/`, 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
    assert.ok(!r.output.includes('secret'));
  });

  await t.test('hostname resolving to loopback is refused before any connection', async () => {
    setLookupForTests(async (host) =>
      host === 'evil.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
    );
    requests = [];
    const r = await fetchPage(`http://evil.test:${port}/`, 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
    assert.deepEqual(requests, []);
    setLookupForTests(null);
  });

  await t.test('redirect to a private address is refused', async () => {
    setAllowPrivateForTests(['public.test']);
    setLookupForTests(async (host) => {
      if (host === 'public.test' || host === 'evil.test') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    });
    requests = [];
    const r = await fetchPage(`http://public.test:${redirectPort}/r`, 20000);
    assert.ok(r.output.startsWith('Refused:'), r.output);
    assert.deepEqual(requests, ['/r']);
    setLookupForTests(null);
    setAllowPrivateForTests(null);
  });

  await t.test('relative redirect to a public page is followed', async () => {
    setAllowPrivateForTests(['public.test']);
    setLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
    const r = await fetchPage(`http://public.test:${redirectPort}/ok`, 20000);
    assert.ok(r.output.includes('fine'), r.output);
    assert.ok(r.output.startsWith('Title: Ok'));
    setLookupForTests(null);
    setAllowPrivateForTests(null);
  });

  await t.test('parseSearxResults filters, dedupes, and normalizes entries', async () => {
    const body = {
      results: [
        { title: 'T', url: 'https://a', content: ' c ' },
        { url: 'https://a' },
        { url: 'ftp://b' },
        { title: 5, url: 'http://c', content: 'z'.repeat(400) },
      ],
    };
    const full = parseSearxResults(body, 10);
    assert.deepEqual(full, [
      { title: 'T', url: 'https://a', snippet: 'c' },
      { title: 'http://c', url: 'http://c', snippet: 'z'.repeat(300) },
    ]);
    assert.equal(parseSearxResults(body, 1).length, 1);
    assert.deepEqual(parseSearxResults(null, 10), []);
    assert.deepEqual(parseSearxResults({}, 10), []);
  });

  await t.test('htmlToText decodes entities, drops blocked tags, and collapses whitespace', async () => {
    assert.equal(htmlToText('<title>A &amp; B</title><p>x</p>').title, 'A & B');
    assert.ok(htmlToText('<p>a&nbsp;b</p>').text.includes('a b'));
    assert.equal(htmlToText('<p>&#65;&#x42;</p>').text, 'AB');
    const p = htmlToText(
      '<html><head><title>t</title><style>body{}</style><script>bad()</script><noscript>ns</noscript><svg><circle/></svg></head>' +
        '<body><h1>one</h1><p>two</p><div>three</div><ul><li>four</li></ul><br>five<tr>six</tr></body></html>',
    );
    for (const bad of ['body{}', 'bad()', 'ns', 'circle']) assert.ok(!p.text.includes(bad), p.text);
    assert.deepEqual(p.text.split('\n'), ['one', 'two', 'three', 'four', 'five', 'six']);
    assert.equal(htmlToText('<p>a   b\tc</p>').text, 'a b c');
    assert.ok(!htmlToText('<p>a\n\n\n\nb</p>').text.includes('\n\n\n'));
    assert.equal(htmlToText('  <p>  x  </p>  ').text, 'x');
  });

  await t.test('stalled body is cut off by the page deadline', async () => {
    setAllowPrivateForTests(['stall.test']);
    setLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
    setPageDeadlineForTests(500);
    try {
      const started = Date.now();
      const r = await fetchPage(`http://stall.test:${stallPort}/`, 20000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3000, `took ${elapsed}ms`);
      assert.ok(r.output.startsWith('Could not read'), r.output);
      assert.ok(r.output.includes('timed out'), r.output);
    } finally {
      setPageDeadlineForTests(null);
      setLookupForTests(null);
      setAllowPrivateForTests(null);
    }
  });

  await t.test('htmlToText keeps leading minus signs but strips list bullets', async () => {
    const p = htmlToText('<p>-5°C</p><ul><li>- item</li></ul>');
    assert.ok(p.text.includes('-5°C'), p.text);
    assert.ok(p.text.includes('item'), p.text);
    assert.ok(!p.text.includes('- item'), p.text);
  });

  await t.test('entities are decoded exactly once', async () => {
    assert.equal(htmlToText('<p>&amp;lt;b&amp;gt;</p>').text, '&lt;b&gt;');
  });

  await t.test('malformed redirect Location is reported, not thrown', async () => {
    setAllowPrivateForTests(['badredir.test']);
    setLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
    try {
      const r = await fetchPage(`http://badredir.test:${badRedirectPort}/`, 20000);
      assert.ok(r.output.startsWith('Could not read'), r.output);
    } finally {
      setLookupForTests(null);
      setAllowPrivateForTests(null);
    }
  });

  await t.test('isBlockedAddress handles embedded-IPv6 forms of IPv4 addresses', async () => {
    assert.equal(isBlockedAddress('::127.0.0.1'), true);
    assert.equal(isBlockedAddress('64:ff9b::7f00:1'), true);
    assert.equal(isBlockedAddress('2002:7f00:1::'), true);
    assert.equal(isBlockedAddress('64:ff9b::e000:1'), true);
    assert.equal(isBlockedAddress('2002:e000:1::'), true);
    assert.equal(isBlockedAddress('::e000:1'), true);
    assert.equal(isBlockedAddress('64:ff9b::808:808'), false);
    assert.equal(isBlockedAddress('2002:808:808::'), false);
    assert.equal(isBlockedAddress('2002:c0a8:0001::'), true);
    assert.equal(isBlockedAddress('2002:0808:0408::'), false);
    assert.equal(isBlockedAddress('2002:c000:0001::'), true);
  });
});
