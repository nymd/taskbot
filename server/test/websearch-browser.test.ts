import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import {
  BROWSER_HEADERS,
  WEB_TOOLS,
  fetchPage,
  fetchPageDetailed,
  setAllowPrivateForTests,
  setBrowserForTests,
  setLookupForTests,
  setWebFetch,
} from '../src/agent/websearch.js';
import type { SearchHit } from '../src/agent/browserfetch.js';

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

const LONG_TEXT = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod '.repeat(20);
const PLAIN_HTML = `<!doctype html><html><head><title>Enc</title></head><body><p>decoded-marker</p><p>${LONG_TEXT}</p></body></html>`;

function searxResponse(hits: { title: string; url: string; content: string }[]): Response {
  return new Response(JSON.stringify({ results: hits }), { status: 200 });
}

test('websearch browser fallbacks', async (t) => {
  let hdrPort = 0;
  let encPort = 0;
  let statusPort = 0;
  let servers: http.Server[] = [];
  let seenHeaders: http.IncomingHttpHeaders[] = [];

  before(async () => {
    const hdr = await startServer((req, res) => {
      seenHeaders.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>H</title></head><body><p>${LONG_TEXT}</p></body></html>`);
    });
    const enc = await startServer((req, res) => {
      const body = Buffer.from(PLAIN_HTML, 'utf8');
      if (req.url === '/gzip') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync(body));
      } else if (req.url === '/deflate') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'deflate' });
        res.end(zlib.deflateSync(body));
      } else if (req.url === '/br') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'br' });
        res.end(zlib.brotliCompressSync(body));
      } else if (req.url === '/zstd') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'zstd' });
        res.end(body);
      } else if (req.url === '/bomb') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.alloc(10 * 1024 * 1024)));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const status = await startServer((req, res) => {
      if (req.url === '/403') {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<html><body>blocked</body></html>');
      } else if (req.url === '/404') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html><body>gone</body></html>');
      } else if (req.url === '/short') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>tiny body</body></html>');
      } else if (req.url === '/long') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><head><title>L</title></head><body><p>${LONG_TEXT}</p></body></html>`);
      } else if (req.url === '/json403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"nope"}');
      } else if (req.url === '/destroy') {
        req.socket.destroy();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>ok</body></html>');
      }
    });
    servers = [hdr.server, enc.server, status.server];
    hdrPort = hdr.port;
    encPort = enc.port;
    statusPort = status.port;
    setAllowPrivateForTests(['hdr.test', 'enc.test', 'status.test']);
    setLookupForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
  });

  after(() => {
    setLookupForTests(null);
    setAllowPrivateForTests(null);
    setBrowserForTests(null);
    setWebFetch(null);
    for (const s of servers) s.close();
  });

  await t.test('plain fetch sends the Chrome headers', async () => {
    seenHeaders = [];
    const r = await fetchPage(`http://hdr.test:${hdrPort}/`, 20000);
    assert.ok(r.output.includes('lorem ipsum'), r.output);
    assert.equal(seenHeaders.length, 1);
    const h = seenHeaders[0];
    for (const [k, v] of Object.entries(BROWSER_HEADERS)) {
      assert.equal(h[k.toLowerCase()], v, k);
    }
    assert.ok(String(h['user-agent']).includes('Chrome/157'));
    assert.equal(h['accept-language'], 'en-US,en;q=0.9');
    assert.equal(h['accept-encoding'], 'gzip, deflate, br');
    assert.equal(h['sec-ch-ua-platform'], '"Linux"');
  });

  await t.test('gzip, deflate and brotli bodies are decoded', async () => {
    for (const path of ['/gzip', '/deflate', '/br']) {
      const r = await fetchPage(`http://enc.test:${encPort}${path}`, 20000);
      assert.ok(r.output.includes('decoded-marker'), `${path}: ${r.output.slice(0, 120)}`);
      assert.ok(r.output.includes('lorem ipsum'), path);
    }
  });

  await t.test('an unknown content-encoding is reported as a failure', async () => {
    const r = await fetchPage(`http://enc.test:${encPort}/zstd`, 20000);
    assert.ok(r.output.startsWith('Could not read'), r.output);
    assert.ok(!r.output.includes('decoded-marker'));
  });

  await t.test('a gzip bomb is capped at the body limit without hanging', async () => {
    const started = Date.now();
    const r = await fetchPage(`http://enc.test:${encPort}/bomb`, 20000);
    assert.ok(Date.now() - started < 15000, `took ${Date.now() - started}ms`);
    assert.ok(r.output.endsWith('[truncated]'), r.output.slice(-40));
  });

  await t.test('fetchPageDetailed reports blocked, status and finalUrl', async () => {
    const blocked = await fetchPageDetailed(`http://status.test:${statusPort}/403`, 20000);
    assert.equal(blocked.blocked, true, blocked.output);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.finalUrl, `http://status.test:${statusPort}/403`);

    const gone = await fetchPageDetailed(`http://status.test:${statusPort}/404`, 20000);
    assert.equal(gone.blocked, false);
    assert.equal(gone.status, 404);

    const tiny = await fetchPageDetailed(`http://status.test:${statusPort}/short`, 20000);
    assert.equal(tiny.blocked, true, tiny.output);
    assert.equal(tiny.status, 200);

    const long = await fetchPageDetailed(`http://status.test:${statusPort}/long`, 20000);
    assert.equal(long.blocked, false, long.output);

    const json = await fetchPageDetailed(`http://status.test:${statusPort}/json403`, 20000);
    assert.equal(json.blocked, false, json.output);

    const refused = await fetchPageDetailed(`http://127.0.0.1:${statusPort}/403`, 20000);
    assert.equal(refused.blocked, false);
    assert.equal(refused.finalUrl, null);
    assert.ok(refused.output.startsWith('Refused:'), refused.output);

    const dead = await fetchPageDetailed(`http://status.test:${statusPort}/destroy`, 20000);
    assert.equal(dead.blocked, true, dead.output);
  });

  await t.test('read_webpage reads a blocked page through the browser', async () => {
    let readCalls: { url: string; maxChars: number }[] = [];
    setBrowserForTests({
      browserRead: async (_ctx, url, maxChars) => {
        readCalls.push({ url, maxChars });
        return { ok: true, value: { title: 'T', url: 'https://x/y', text: 'hello' } };
      },
    });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/403` }, {} as any);
    assert.equal(readCalls.length, 1);
    assert.equal(readCalls[0].url, `http://status.test:${statusPort}/403`);
    assert.ok(String(r.output).startsWith('Title: T\nURL: https://x/y'), String(r.output));
    assert.ok(String(r.output).endsWith('hello'), String(r.output));
    assert.ok(String(r.summary).endsWith('(browser)'), String(r.summary));
    setBrowserForTests(null);
  });

  await t.test('read_webpage keeps the original output on a browser captcha', async () => {
    setBrowserForTests({ browserRead: async () => ({ ok: false, reason: 'captcha' }) });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/403` }, {} as any);
    assert.ok(String(r.output).includes('Could not read'), String(r.output));
    assert.ok(String(r.output).includes('bot check'), String(r.output));
    setBrowserForTests(null);
  });

  await t.test('read_webpage reads a network-blocked page through the browser', async () => {
    setBrowserForTests({
      browserRead: async () => ({ ok: true, value: { title: 'T', url: 'https://x/y', text: 'browser text' } }),
    });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/destroy` }, {} as any);
    assert.ok(String(r.output).startsWith('Title: T\nURL: https://x/y'), String(r.output));
    assert.ok(String(r.output).includes('browser text'), String(r.output));
    assert.ok(String(r.summary).endsWith('(browser)'), String(r.summary));
    setBrowserForTests(null);
  });

  await t.test('a throwing browserRead seam degrades to the original output', async () => {
    setBrowserForTests({
      browserRead: async () => {
        throw new Error('seam exploded');
      },
    });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/403` }, {} as any);
    assert.ok(String(r.output).includes('Could not read'), String(r.output));
    assert.ok(!String(r.output).includes('seam exploded'), String(r.output));
    setBrowserForTests(null);
  });

  await t.test('a throwing browserSearch seam keeps the SearXNG results', async () => {
    setWebFetch(async () => searxResponse([{ title: 'S1', url: 'https://s1', content: 'c' }]));
    setBrowserForTests({
      browserSearch: async () => {
        throw new Error('seam exploded');
      },
    });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    const parsed = JSON.parse(String(r.output)) as { results: SearchHit[] };
    assert.equal(parsed.results.length, 1);
    assert.equal(r.summary, '1 results');
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('read_webpage does not call the browser for a normal page', async () => {
    let calls = 0;
    setBrowserForTests({
      browserRead: async () => {
        calls += 1;
        return { ok: true, value: { title: 'T', url: 'https://x/y', text: 'no' } };
      },
    });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/long` }, {} as any);
    assert.equal(calls, 0);
    assert.ok(String(r.output).includes('lorem ipsum'), String(r.output));
    setBrowserForTests(null);
  });

  await t.test('browser text is cut to max_chars', async () => {
    setBrowserForTests({
      browserRead: async () => ({ ok: true, value: { title: 'T', url: 'https://x/y', text: 'x'.repeat(1500) } }),
    });
    const r = await WEB_TOOLS[1].impl({ url: `http://status.test:${statusPort}/403`, max_chars: 1000 }, {} as any);
    const out = String(r.output);
    assert.ok(out.endsWith('[truncated]'), out.slice(-40));
    assert.equal(out.slice('Title: T\nURL: https://x/y\n\n'.length, -'\n[truncated]'.length).length, 1000);
    setBrowserForTests(null);
  });

  await t.test('search_web skips the browser when SearXNG is rich enough', async () => {
    let calls = 0;
    setWebFetch(async () =>
      searxResponse(
        [1, 2, 3, 4, 5].map((i) => ({ title: `S${i}`, url: `https://s${i}`, content: `c${i}` })),
      ),
    );
    setBrowserForTests({
      browserSearch: async () => {
        calls += 1;
        return { ok: true, value: [] };
      },
    });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    assert.equal(calls, 0);
    assert.equal(r.summary, '5 results');
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web merges thin SearXNG results with Google hits', async () => {
    const hits: SearchHit[] = [
      { title: 'G1', url: 'https://s1/', snippet: 'dup' },
      { title: 'G2', url: 'https://g2', snippet: 'b' },
      { title: 'G3', url: 'https://g3', snippet: 'c' },
      { title: 'G4', url: 'https://g4', snippet: 'd' },
    ];
    let seamMax = 0;
    setWebFetch(async () => searxResponse([{ title: 'S1', url: 'https://s1', content: 'c' }]));
    setBrowserForTests({
      browserSearch: async (_ctx, _q, max) => {
        seamMax = max;
        return { ok: true, value: hits };
      },
    });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    const parsed = JSON.parse(String(r.output)) as { results: SearchHit[] };
    assert.equal(seamMax, 5);
    assert.equal(parsed.results.length, 4);
    assert.equal(parsed.results[0].url, 'https://s1');
    assert.deepEqual(parsed.results.map((h) => h.url), ['https://s1', 'https://g2', 'https://g3', 'https://g4']);
    assert.equal(r.summary, '4 results (Google)');
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web falls back to Google when SearXNG fails', async () => {
    setWebFetch(async () => new Response('nope', { status: 502 }));
    setBrowserForTests({
      browserSearch: async () => ({ ok: true, value: [{ title: 'G', url: 'https://g', snippet: 's' }] }),
    });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    const parsed = JSON.parse(String(r.output)) as { results: SearchHit[] };
    assert.deepEqual(parsed.results, [{ title: 'G', url: 'https://g', snippet: 's' }]);
    assert.equal(r.summary, '1 results (Google)');
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web reports the SearXNG error when the browser is unavailable', async () => {
    setWebFetch(async () => new Response('nope', { status: 502 }));
    setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'unavailable' }) });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    assert.ok(String(r.output).startsWith('Search failed:'), String(r.output));
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web notes a Google captcha on partial results', async () => {
    setWebFetch(async () => searxResponse([{ title: 'S1', url: 'https://s1', content: 'c' }]));
    setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'captcha' }) });
    const r = await WEB_TOOLS[0].impl({ query: 'q' }, {} as any);
    const parsed = JSON.parse(String(r.output)) as { results: SearchHit[]; note?: string };
    assert.equal(parsed.results.length, 1);
    assert.ok(String(parsed.note).includes('bot check'), String(parsed.note));
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web with max_results 1 does not call the browser', async () => {
    let calls = 0;
    setWebFetch(async () => searxResponse([{ title: 'S1', url: 'https://s1', content: 'c' }]));
    setBrowserForTests({
      browserSearch: async () => {
        calls += 1;
        return { ok: true, value: [] };
      },
    });
    const r = await WEB_TOOLS[0].impl({ query: 'q', max_results: 1 }, {} as any);
    assert.equal(calls, 0);
    assert.equal(r.summary, '1 results');
    setWebFetch(null);
    setBrowserForTests(null);
  });

  await t.test('search_web passes time_range through to the browser', async () => {
    let seen: unknown = null;
    setWebFetch(async () => searxResponse([{ title: 'S1', url: 'https://s1', content: 'c' }]));
    setBrowserForTests({
      browserSearch: async (_ctx, _q, _max, timeRange) => {
        seen = timeRange;
        return { ok: false, reason: 'unavailable' };
      },
    });
    await WEB_TOOLS[0].impl({ query: 'q', time_range: 'month' }, {} as any);
    assert.equal(seen, 'month');
    setWebFetch(null);
    setBrowserForTests(null);
  });
});
