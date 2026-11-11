import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { openUpstream } from '../src/vnc-upstream.js';
import type { Upstream } from '../src/vnc-upstream.js';

const GREETING = Buffer.from('RFB 003.008\n');

const servers: { close: () => void }[] = [];
after(() => {
  for (const s of servers) s.close();
});

/** Bounded wait for a condition, so a missing event fails instead of hanging. */
function waitUntil(cond: () => boolean, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - t0 >= ms) return reject(new Error('timeout waiting for condition'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((res) => s.listen(0, '127.0.0.1', res));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((res) => s.close(() => res()));
  return port;
}

/** TCP echo server: writes the RFB greeting on connect, echoes everything else. */
function tcpEchoServer(onEnd?: () => void): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      sock.write(GREETING);
      sock.on('data', (b) => sock.write(b));
      sock.on('end', () => onEnd?.());
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      const close = () => server.close();
      servers.push({ close });
      resolve({ port, close });
    });
  });
}

/** WebSocket echo server: sends the 12-byte greeting as a binary frame, echoes the rest. */
function wsEchoServer(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', (ws) => {
      ws.send(GREETING, { binary: true });
      ws.on('message', (data) => ws.send(data, { binary: true }));
    });
    wss.on('listening', () => {
      const port = (wss.address() as net.AddressInfo).port;
      const close = () => wss.close();
      servers.push({ close });
      resolve({ port, close });
    });
  });
}

/** Assert the full upstream contract against a running echo server. */
async function assertUpstream(u: Upstream, chunks: Buffer[], sawEnd: () => Promise<void>, closeServer: () => void) {
  await waitUntil(() => Buffer.concat(chunks).length >= GREETING.length);
  assert.equal(Buffer.concat(chunks).subarray(0, GREETING.length).toString(), 'RFB 003.008\n');

  const before = Buffer.concat(chunks).length;
  u.send(Buffer.from('hello'));
  await waitUntil(() => Buffer.concat(chunks).length >= before + 5);
  assert.equal(Buffer.concat(chunks).subarray(before, before + 5).toString(), 'hello');

  assert.equal(u.isOpen(), true);
  u.close();
  assert.equal(u.isOpen(), false);
  await sawEnd();
  closeServer();
}

test('openUpstream tcp: greeting, echo, isOpen, close', async () => {
  let endCalled = false;
  const { port, close } = await tcpEchoServer(() => { endCalled = true; });
  const chunks: Buffer[] = [];
  const u = await openUpstream(
    { kind: 'local', host: '127.0.0.1', port, password: 'x' },
    (b) => chunks.push(b),
    () => {},
    () => {},
  );
  await assertUpstream(u, chunks, async () => { await waitUntil(() => endCalled); }, close);
});

test('openUpstream tcp: rejects on a port with nothing listening', async () => {
  const port = await freePort();
  await assert.rejects(
    () => openUpstream(
      { kind: 'local', host: '127.0.0.1', port, password: 'x' },
      () => {},
      () => {},
      () => {},
    ),
  );
});

test('openUpstream ws: greeting, echo, isOpen, close', async () => {
  const { port, close } = await wsEchoServer();
  const chunks: Buffer[] = [];
  const u = await openUpstream(
    { kind: 'ws', url: `ws://127.0.0.1:${port}`, password: 'x' },
    (b) => chunks.push(b),
    () => {},
    () => {},
  );
  await assertUpstream(u, chunks, async () => {}, close);
});
