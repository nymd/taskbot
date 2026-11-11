import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchPage, setLookupForTests, setAllowPrivateForTests } from '../src/agent/websearch.js';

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
  });

  after(() => {
    setLookupForTests(null);
    setAllowPrivateForTests(null);
    server.close();
    redirectServer.close();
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
});
