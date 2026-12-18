import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthVars } from '../src/lib/auth.js';
import { db, now } from '../src/db.js';
import { signFileToken, verifyFileToken, desktopFilesApi, setFileDeps } from '../src/desktop/files.js';
import { ComputerError, type AgentEndpoint } from '../src/computer-types.js';

const COMPUTER = 'taskbot-desktop-abc';
const FILE = '/root/taskbot/files/b/x.html';

function makeApp() {
  const app = new Hono<AuthVars>();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u1' } as any);
    await next();
  });
  app.route('/f', desktopFilesApi);
  return app;
}

test('sign then verify returns computerId and path', () => {
  const t = signFileToken(COMPUTER, FILE, 60_000);
  assert.deepEqual(verifyFileToken(t), { computerId: COMPUTER, path: FILE });
});

test('verify returns expired after the ttl', () => {
  const t = signFileToken(COMPUTER, FILE, 10_000);
  const p = JSON.parse(Buffer.from(t.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  assert.equal(verifyFileToken(t, p.e + 1), 'expired');
});

test('verify returns null for a tampered signature', () => {
  const t = signFileToken(COMPUTER, FILE, 60_000);
  const [payload, sig] = t.split('.');
  const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  assert.equal(verifyFileToken(`${payload}.${flipped}`), null);
});

test('verify returns null when the payload is swapped but the signature is kept', () => {
  const t = signFileToken(COMPUTER, FILE, 60_000);
  const other = signFileToken('other', FILE, 60_000);
  assert.equal(verifyFileToken(`${other.split('.')[0]}.${t.split('.')[1]}`), null);
});

test('verify returns null for bad formats', () => {
  assert.equal(verifyFileToken(''), null);
  assert.equal(verifyFileToken('a'), null);
  assert.equal(verifyFileToken('a.b.c'), null);
});

test('route serves the file with forced attachment headers', async () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.com', 'U1', now());
  db.prepare('INSERT INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u1', COMPUTER, 'running', now());
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => ({ host: 'h', token: 't' }),
    fileStream: async () => new Response('<script>x</script>', { status: 200, headers: { 'Content-Disposition': 'inline' } }),
  });
  const app = makeApp();
  const res = await app.request(`/f/${signFileToken(COMPUTER, FILE, 60_000)}`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<script>x</script>');
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const disp = res.headers.get('content-disposition') ?? '';
  assert.ok(disp.startsWith('attachment'), disp);
  assert.ok(disp.includes('filename="x.html"'), disp);
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route wakes the computer before the endpoint', async () => {
  const calls: unknown[][] = [];
  setFileDeps({
    ensure: async (userId: string) => { calls.push(['ensure', userId]); return COMPUTER; },
    endpoint: async () => { calls.push(['endpoint']); return { host: 'h', token: 't' }; },
    fileStream: async () => new Response('x', { status: 200 }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, FILE, 60_000)}`);
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['ensure', 'u1'], ['endpoint']]);
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route forwards upstream Content-Length', async () => {
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => ({ host: 'h', token: 't' }),
    fileStream: async () =>
      new Response('abcd', { status: 200, headers: { 'Content-Length': '4', 'Content-Disposition': 'attachment; filename="y.txt"' } }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, '/root/taskbot/files/b/y.txt', 60_000)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '4');
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route sanitises a basename with a quote and newline in the fallback header', async () => {
  const p = '/root/taskbot/files/b/we"ird\r\nname.txt';
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => ({ host: 'h', token: 't' }),
    fileStream: async () => new Response('x', { status: 200, headers: { 'Content-Disposition': 'inline' } }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, p, 60_000)}`);
  assert.equal(res.status, 200);
  const disp = res.headers.get('content-disposition') ?? '';
  assert.ok(disp.startsWith('attachment'), disp);
  assert.ok(disp.includes('filename="we_irdname.txt"'), disp);
  assert.ok(disp.includes("filename*=UTF-8''we%22irdname.txt"), disp);
  assert.ok(!disp.includes('"we"') && !disp.includes('\r') && !disp.includes('\n'), disp);
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route builds a UTF-8 disposition for a non-ASCII name without an upstream header', async () => {
  const p = '/root/taskbot/files/b/报告.md';
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => ({ host: 'h', token: 't' }),
    fileStream: async () => new Response('x', { status: 200 }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, p, 60_000)}`);
  assert.equal(res.status, 200);
  const disp = res.headers.get('content-disposition') ?? '';
  assert.ok(disp.startsWith('attachment'), disp);
  assert.ok(disp.includes("filename*=UTF-8''%E6%8A%A5%E5%91%8A.md"), disp);
  assert.ok(disp.includes('filename="'), disp);
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route 403 for an invalid token', async () => {
  setFileDeps({ ensure: async () => COMPUTER });
  const res = await makeApp().request('/f/not.a.token');
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'invalid link' });
});

test('route 410 for an expired token', async () => {
  setFileDeps({ ensure: async () => COMPUTER });
  const t = signFileToken(COMPUTER, FILE, -1000);
  const res = await makeApp().request(`/f/${t}`);
  assert.equal(res.status, 410);
  assert.deepEqual(await res.json(), { error: 'link expired' });
});

test('route 404 for a computer owned by another user', async () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u2', 'u2@example.com', 'U2', now());
  db.prepare('INSERT INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u2', 'taskbot-desktop-other', 'running', now());
  setFileDeps({ ensure: async () => COMPUTER });
  const res = await makeApp().request(`/f/${signFileToken('taskbot-desktop-other', FILE, 60_000)}`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not found' });
});

test('route 404 when the computer row is unknown', async () => {
  setFileDeps({ ensure: async () => COMPUTER });
  const res = await makeApp().request(`/f/${signFileToken('taskbot-desktop-nobody', FILE, 60_000)}`);
  assert.equal(res.status, 404);
});

test('route propagates upstream download errors', async () => {
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => ({ host: 'h', token: 't' } as AgentEndpoint),
    fileStream: async () => new Response('{"error":"missing"}', { status: 404 }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, FILE, 60_000)}`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'missing' });
  setFileDeps({ ensure: async () => COMPUTER });
});

test('route propagates endpoint ComputerError status', async () => {
  setFileDeps({
    ensure: async () => COMPUTER,
    endpoint: async () => {
      throw new ComputerError(409, 'conflict', 'desktop is busy');
    },
    fileStream: async () => new Response('x', { status: 200 }),
  });
  const res = await makeApp().request(`/f/${signFileToken(COMPUTER, FILE, 60_000)}`);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'desktop is busy' });
  setFileDeps({ ensure: async () => COMPUTER });
});
