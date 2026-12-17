import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import http2 from 'node:http2';
import { writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { devicesApi } from '../src/devices-routes.js';
import { revokeDevice } from '../src/devices.js';
import { initSubagents } from '../src/agent/subagents.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { toolMap } from '../src/agent/tools.js';
import { fileItem, inboxTick, listItems } from '../src/inbox.js';
import { createTask, ensureTaskThread, taskTurnSettled } from '../src/task-threads.js';
import { notifyDevices, resetApnsForTests, setApnsTransportForTests, setApnsOriginForTests, defaultTransport, type ApnsRequest, type ApnsTransport } from '../src/apns.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

const KEY_FILE = fileURLToPath(new URL('./.apns-key-test.pem', import.meta.url));
const KEY_ID = 'kid123';
const TEAM_ID = 'team123';
const TOPIC = 'app.taskbot.push';
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

/** The shell stub, so a self approval can exist without touching the machine. */
const savedProbe = toolMap.get('shell')!;
toolMap.set('shell', { ...savedProbe, impl: async () => ({ output: '{"exit_code":0}', summary: 'exit 0' }) });

let savedEnv: Record<string, string | undefined> = {};
let sent: ApnsRequest[] = [];
let responder: (req: ApnsRequest) => { status: number; body: string } = () => ({ status: 200, body: '{}' });
const recorder: ApnsTransport = async (req) => {
  sent.push(req);
  return responder(req);
};

before(() => {
  writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  savedEnv = {
    APNS_KEY_PATH: process.env.APNS_KEY_PATH,
    APNS_KEY_ID: process.env.APNS_KEY_ID,
    APNS_TEAM_ID: process.env.APNS_TEAM_ID,
    APNS_TOPIC: process.env.APNS_TOPIC,
    ALLOWED_EMAILS: process.env.ALLOWED_EMAILS,
    TASKBOT_DEVICE_URL: process.env.TASKBOT_DEVICE_URL,
  };
  process.env.TASKBOT_DEVICE_URL = 'https://devices.example.com';
  process.env.APNS_KEY_PATH = KEY_FILE;
  process.env.APNS_KEY_ID = KEY_ID;
  process.env.APNS_TEAM_ID = TEAM_ID;
  process.env.APNS_TOPIC = TOPIC;
  const userIds = ['u_apns_c', 'u_apns_jwt', 'u_apns_h', 'u_apns_w', 'u_apns_x1', 'u_apns_x2', 'u_apns_r', 'u_apns_m', 'u_apns_v', 'u_apns_410', 'u_apns_400', 'u_apns_b', 'u_apns_p', 'u_apns_t', 'u_apns_ah', 'u_apns_s', 'u_apns_q1', 'u_apns_q2', 'u_apns_tr', 'u_apns_i', 'u_apns_d', 'u_apns_e', 'u_apns_lc', 'u_apns_2'];
  process.env.ALLOWED_EMAILS = userIds.map((id) => `${id}@example.test`).join(',');
  setApnsTransportForTests(recorder);
});

after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetApnsForTests();
  rmSync(KEY_FILE, { force: true });
});

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
  db.prepare('DELETE FROM devices').run();
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM device_codes').run();
  responder = () => ({ status: 200, body: '{}' });
  sent = [];
});

// ---------- helpers ----------

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

const botQueue = (botId: string) => (isBotBusy(botId) ? new Promise<void>((resolve) => {
  const poll = () => (isBotBusy(botId) ? setTimeout(poll, 5) : resolve());
  poll();
}) : Promise.resolve());

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
}

/** Fire-and-forget sends need a moment to land in the recorder. */
const flush = async (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

const payloads = () => sent.map((s) => JSON.parse(s.body) as any);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let seq = 0;

function addUser(userId: string) {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', now());
}

function addBot(id: string, userId: string, primary = false) {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
  if (primary) db.prepare('UPDATE bots SET is_primary=1 WHERE id=?').run(id);
}

/** A paired device row. Its bearer token is `devtok_<id>`; the APNs token is a separate string. */
function addDevice(userId: string, apnsToken: string, environment: 'sandbox' | 'production' = 'production'): string {
  const id = `dev_apns_${++seq}`;
  db.prepare('INSERT INTO devices(id,user_id,name,token_hash,created_at,apns_token,apns_env) VALUES (?,?,?,?,?,?,?)')
    .run(id, userId, 'Phone', sha(`devtok_${id}`), now(), apnsToken, environment);
  return id;
}

const deviceBearer = (id: string) => `Bearer devtok_${id}`;
const apnsRow = (id: string) => db.prepare('SELECT apns_token, apns_env FROM devices WHERE id=?').get(id) as any;

function sessionCookie(userId: string): string {
  const t = `apns_sess_${userId}_${now()}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + 3600_000);
  return `taskbot_session=${t}`;
}

/** A working-hours window around the real UTC hour, safe across an hour boundary: the inside
 *  window spans the current and the next hour; the outside window can contain neither. */
function setWorkHours(userId: string, inside: boolean) {
  const h = new Date().getUTCHours();
  const f = (x: number) => `${String(((x % 24) + 24) % 24).padStart(2, '0')}:00`;
  const start = inside ? f(h - 1) : f(h + 2);
  const end = inside ? f(h + 2) : f(h + 3);
  db.prepare(
    `INSERT INTO inbox_settings(user_id,work_start,work_end,timezone) VALUES (?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET work_start=excluded.work_start, work_end=excluded.work_end, timezone=excluded.timezone`,
  ).run(userId, start, end, 'UTC');
}

/** An inbox row inserted directly, without any push side effects. */
function addInboxItem(userId: string, priority: string, status: string): string {
  const t = now();
  const id = `inb_apns_${++seq}`;
  db.prepare(
    `INSERT INTO inbox_items(id,user_id,bot_id,kind,priority,title,body,recommendation,source,dedupe_key,due_at,status,snoozed_until,area,push_pending,created_at,updated_at)
     VALUES (?,?,?,?,?,?, '', '', '', '', NULL,?,NULL,NULL,0,?,?)`,
  ).run(id, userId, null, 'finding', priority, 'T', status, t, t);
  return id;
}

/** Same mount order as index.ts: /api/devices before the /api catch-all. */
function makeApp(): Hono {
  const a = new Hono();
  a.route('/api/devices', devicesApi);
  a.route('/api', api);
  return a;
}

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

const approvalsOf = (botId: string) => db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[];
const approvalItems = (userId: string) => listItems(userId).filter((i) => i.source === 'approval');

/** Run one user-origin turn that asks for one GMAIL_SEND_EMAIL call; returns the pending approval. */
async function askUserApproval(botId: string, args: any) {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  script([call('GMAIL_SEND_EMAIL', args, 'c1')], [done]);
  const savedFetch = offlineCatalog();
  try {
    await botQueue(botId);
    const turn = enqueue(botId, { type: 'user', text: 'do it' });
    await waitFor(() => approvalsOf(botId).some((r) => !before.has(r.id)));
    await turn.catch(() => undefined);
    return approvalsOf(botId).find((r) => !before.has(r.id))!;
  } finally {
    globalThis.fetch = savedFetch;
  }
}

/** Run one self-origin turn that asks for one shell call; returns the pending approval. */
async function askSelfApproval(botId: string) {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  script([call('shell', { command: 'true' }, 'c1')], [done]);
  await botQueue(botId);
  const turn = enqueue(botId, { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => approvalsOf(botId).some((r) => !before.has(r.id)));
  await turn.catch(() => undefined);
  return approvalsOf(botId).find((r) => !before.has(r.id))!;
}

/** Run one turn whose single tool call is ask_user, and wait for the queue to drain. */
async function questionTurn(botId: string, origin: 'user' | 'self') {
  script([call('ask_user', { question: 'Which one?', options: ['a', 'b'] }, 'q1')], [done]);
  await botQueue(botId);
  const turn = enqueue(botId, origin === 'self' ? { type: 'system', text: 'go', origin: 'self' } : { type: 'user', text: 'do it' });
  await turn.catch(() => undefined);
  await botQueue(botId);
}

// ---------- 1. configuration ----------

test('unconfigured APNs sends nothing: no config and an unreadable key are both no-ops', async () => {
  addUser('u_apns_c');
  addDevice('u_apns_c', 'a'.repeat(64));
  const saved = { path: process.env.APNS_KEY_PATH, id: process.env.APNS_KEY_ID };
  try {
    process.env.APNS_KEY_PATH = '';
    notifyDevices('u_apns_c', { kind: 'inbox', id: 'inb_c' });
    await flush();
    assert.equal(sent.length, 0, 'an empty key path sends nothing');

    process.env.APNS_KEY_ID = '';
    process.env.APNS_KEY_PATH = KEY_FILE;
    notifyDevices('u_apns_c', { kind: 'inbox', id: 'inb_c' });
    await flush();
    assert.equal(sent.length, 0, 'a missing key id sends nothing');

    process.env.APNS_KEY_ID = KEY_ID;
    process.env.APNS_KEY_PATH = fileURLToPath(new URL('./.apns-missing-key.pem', import.meta.url));
    notifyDevices('u_apns_c', { kind: 'inbox', id: 'inb_c' });
    await flush();
    assert.equal(sent.length, 0, 'an unreadable key file sends nothing');
  } finally {
    process.env.APNS_KEY_PATH = saved.path;
    process.env.APNS_KEY_ID = saved.id;
  }
});

// ---------- 2. the request itself ----------

test('the provider JWT is an ES256 token that verifies against the public key, and the request is shaped right', async () => {
  addUser('u_apns_jwt');
  addDevice('u_apns_jwt', 'b'.repeat(64));
  notifyDevices('u_apns_jwt', { kind: 'inbox', id: 'inb_jwt' });
  await flush();
  assert.equal(sent.length, 1);
  const req = sent[0];
  assert.equal(req.host, 'api.push.apple.com');
  assert.equal(req.path, `/3/device/${'b'.repeat(64)}`);
  assert.equal(req.headers['apns-topic'], TOPIC);
  assert.equal(req.headers['apns-push-type'], 'alert');
  assert.equal(req.headers['apns-priority'], '10');
  assert.ok(req.headers.authorization.startsWith('bearer '), 'bearer auth header');
  const jwt = req.headers.authorization.slice('bearer '.length);
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  assert.equal(header.alg, 'ES256');
  assert.equal(header.kid, KEY_ID);
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(claims.iss, TEAM_ID);
  assert.ok(
    verify('sha256', Buffer.from(`${h}.${p}`, 'utf8'), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')),
    'the signature verifies against the public key',
  );
  const payload = payloads()[0];
  assert.equal(payload.kind, 'inbox');
  assert.equal(payload.id, 'inb_jwt');
  assert.equal(payload.aps.alert.title, 'Needs your attention');
  assert.equal(payload.aps.sound, 'default');
});

test('the host follows the device environment: sandbox and production differ', async () => {
  addUser('u_apns_h');
  const sandboxDev = addDevice('u_apns_h', 'c'.repeat(64), 'sandbox');
  const prodDev = addDevice('u_apns_h', 'd'.repeat(64), 'production');
  notifyDevices('u_apns_h', { kind: 'task', id: 'task_h' });
  await flush();
  assert.equal(sent.length, 2);
  const hostOf = new Map(sent.map((s) => [s.path, s.host]));
  assert.equal(hostOf.get(`/3/device/${'c'.repeat(64)}`), 'api.sandbox.push.apple.com', 'the sandbox device goes to the sandbox host');
  assert.equal(hostOf.get(`/3/device/${'d'.repeat(64)}`), 'api.push.apple.com', 'the production device goes to the production host');
  assert.ok(sandboxDev && prodDev);
});

test('the real transport puts POST and the device path on the wire, with the apns headers and body', async () => {
  const captured: { method?: string; path?: string; headers: http2.IncomingHttpHeaders; body: string }[] = [];
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    stream.on('end', () => {
      captured.push({ method: headers[':method'], path: headers[':path'], headers, body });
      stream.respond({ ':status': 200 });
      stream.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  setApnsOriginForTests(`http://127.0.0.1:${port}`);
  setApnsTransportForTests(defaultTransport);
  try {
    addUser('u_apns_w');
    addDevice('u_apns_w', 'b6'.repeat(32), 'sandbox');
    notifyDevices('u_apns_w', { kind: 'inbox', id: 'inb_w' });
    await waitFor(() => captured.length === 1);
    assert.equal(captured[0].method, 'POST', 'the stream goes out as POST, not the default GET');
    assert.equal(captured[0].path, `/3/device/${'b6'.repeat(32)}`, 'the device path is on the wire');
    assert.equal(captured[0].headers['apns-topic'], TOPIC);
    assert.equal(captured[0].headers['apns-push-type'], 'alert');
    assert.equal(captured[0].headers['apns-priority'], '10');
    assert.ok(String(captured[0].headers.authorization).startsWith('bearer '), 'bearer auth header');
    const body = JSON.parse(captured[0].body);
    assert.equal(body.kind, 'inbox');
    assert.equal(body.id, 'inb_w');
    assert.equal(body.aps.alert.title, 'Needs your attention');
  } finally {
    setApnsTransportForTests(recorder);
    setApnsOriginForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a timed-out request cancels the stream and destroys the session, leaving no socket behind', async () => {
  let sessionClosed = false;
  let acceptedStreams = 0;
  const server = http2.createServer();
  server.on('session', (session) => session.on('close', () => { sessionClosed = true; }));
  server.on('stream', () => { acceptedStreams++; /* accepts the stream and never answers */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  setApnsOriginForTests(`http://127.0.0.1:${port}`);
  try {
    await assert.rejects(
      () => defaultTransport({ host: 'api.push.apple.com', path: '/3/device/x', headers: {}, body: '{}' }, 150),
      /timed out/,
      'the short injectable timeout rejects the request',
    );
    assert.equal(acceptedStreams, 1, 'the server did receive the stream');
    await waitFor(() => sessionClosed, 2000);
    assert.ok(sessionClosed, 'destroying the session on failure closes it, so no socket leaks');
  } finally {
    setApnsOriginForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('another user\'s devices get nothing', async () => {
  addUser('u_apns_x1');
  addUser('u_apns_x2');
  const dev1 = addDevice('u_apns_x1', 'a1'.repeat(32));
  addDevice('u_apns_x2', 'b2'.repeat(32));
  notifyDevices('u_apns_x1', { kind: 'inbox', id: 'inb_x' });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, `/3/device/${'a1'.repeat(32)}`);
  assert.ok(dev1);
});

// ---------- 3. the registration route ----------

test('PUT /api/devices/me/apns: bearer only, own row, validated token and environment', async () => {
  addUser('u_apns_r');
  const dev1 = addDevice('u_apns_r', 'e'.repeat(64));
  const dev2 = addDevice('u_apns_r', 'f'.repeat(64));
  const app = makeApp();
  const put = (headers: Record<string, string>, body: any) =>
    app.request('/api/devices/me/apns', { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const unauth = await put({}, { token: 'a'.repeat(64), environment: 'production' });
  assert.equal(unauth.status, 401, 'no credentials is 401');

  const cookie = await put({ cookie: sessionCookie('u_apns_r') }, { token: 'a'.repeat(64), environment: 'production' });
  assert.equal(cookie.status, 403, 'a cookie session is forbidden');

  const unknown = await put({ authorization: 'Bearer not-a-device-token' }, { token: 'a'.repeat(64), environment: 'production' });
  assert.equal(unknown.status, 401, 'an unknown device token is 401');

  const short = await put({ authorization: deviceBearer(dev1) }, { token: 'a'.repeat(31), environment: 'production' });
  assert.equal(short.status, 400, 'a 31-char token is 400');
  const long = await put({ authorization: deviceBearer(dev1) }, { token: 'a'.repeat(201), environment: 'production' });
  assert.equal(long.status, 400, 'a 201-char token is 400');
  const nonHex = await put({ authorization: deviceBearer(dev1) }, { token: 'z'.repeat(64), environment: 'production' });
  assert.equal(nonHex.status, 400, 'a non-hex token is 400');
  const badEnv = await put({ authorization: deviceBearer(dev1) }, { token: 'a'.repeat(64), environment: 'staging' });
  assert.equal(badEnv.status, 400, 'an unknown environment is 400');
  assert.equal(apnsRow(dev1).apns_token, 'e'.repeat(64), 'rejected registrations leave the row alone');

  const ok = await put({ authorization: deviceBearer(dev1) }, { token: 'a'.repeat(64), environment: 'sandbox' });
  assert.equal(ok.status, 200, 'a valid registration succeeds');
  assert.equal(apnsRow(dev1).apns_token, 'a'.repeat(64), 'the caller\'s row is updated');
  assert.equal(apnsRow(dev1).apns_env, 'sandbox');
  assert.equal(apnsRow(dev2).apns_token, 'f'.repeat(64), 'the other device row is untouched');
});

test('a token moves to the device that registers it and clears from the others', async () => {
  addUser('u_apns_m');
  const dev1 = addDevice('u_apns_m', '1'.repeat(64));
  const dev2 = addDevice('u_apns_m', '2'.repeat(64));
  const res = await makeApp().request('/api/devices/me/apns', {
    method: 'PUT',
    headers: { authorization: deviceBearer(dev2), 'content-type': 'application/json' },
    body: JSON.stringify({ token: '1'.repeat(64), environment: 'production' }),
  });
  assert.equal(res.status, 200);
  assert.equal(apnsRow(dev1).apns_token, null, 'the old row loses the token');
  assert.equal(apnsRow(dev1).apns_env, null);
  assert.equal(apnsRow(dev2).apns_token, '1'.repeat(64));
  assert.equal(apnsRow(dev2).apns_env, 'production');
});

test('the APNs token is stored lower-case: one phone cannot sit on two rows', async () => {
  addUser('u_apns_lc');
  const dev1 = addDevice('u_apns_lc', 'a7'.repeat(32));
  const dev2 = addDevice('u_apns_lc', 'b8'.repeat(32));
  const put = (dev: string, token: string) =>
    makeApp().request('/api/devices/me/apns', {
      method: 'PUT',
      headers: { authorization: deviceBearer(dev), 'content-type': 'application/json' },
      body: JSON.stringify({ token, environment: 'production' }),
    });

  const mixed = 'F0'.repeat(32);
  const res = await put(dev1, mixed);
  assert.equal(res.status, 200);
  assert.equal(apnsRow(dev1).apns_token, mixed.toLowerCase(), 'a mixed-case token is stored lower-case');

  // The same phone token, spelled lower-case, registers on the other device: the row holding the
  // upper-case spelling must be recognised and cleared, not left behind as a second row.
  const res2 = await put(dev2, mixed.toLowerCase());
  assert.equal(res2.status, 200);
  assert.equal(apnsRow(dev1).apns_token, null, 'the earlier row holding the same token is cleared');
  assert.equal(apnsRow(dev1).apns_env, null);
  assert.equal(apnsRow(dev2).apns_token, mixed.toLowerCase());
});

test('a revoked device gets nothing', async () => {
  addUser('u_apns_v');
  const dev = addDevice('u_apns_v', '7'.repeat(64));
  assert.ok(revokeDevice('u_apns_v', dev));
  notifyDevices('u_apns_v', { kind: 'inbox', id: 'inb_v' });
  await flush();
  assert.equal(sent.length, 0, 'a revoked device row sends nothing');
});

// ---------- 4. token cleanup on rejection ----------

test('a 410 response clears the device token', async () => {
  responder = () => ({ status: 410, body: '' });
  addUser('u_apns_410');
  const dev = addDevice('u_apns_410', '8'.repeat(64));
  notifyDevices('u_apns_410', { kind: 'inbox', id: 'inb_410' });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(apnsRow(dev).apns_token, null, 'the 410 clears the token');
  assert.equal(apnsRow(dev).apns_env, null);
});

test('a 400 BadDeviceToken clears the token; any other 400 reason does not', async () => {
  addUser('u_apns_400');
  const bad = addDevice('u_apns_400', '9'.repeat(64));
  const other = addDevice('u_apns_400', 'a0'.repeat(32));

  responder = () => ({ status: 400, body: JSON.stringify({ reason: 'BadDeviceToken' }) });
  notifyDevices('u_apns_400', { kind: 'inbox', id: 'inb_400' });
  await flush();
  assert.equal(sent.length, 2);
  assert.equal(apnsRow(bad).apns_token, null, 'the exact BadDeviceToken reason clears');
  assert.equal(apnsRow(other).apns_token, null, 'every device that answers BadDeviceToken is cleared');

  responder = () => ({ status: 400, body: JSON.stringify({ reason: 'TopicTooLong' }) });
  const topic = addDevice('u_apns_400', 'a2'.repeat(32));
  notifyDevices('u_apns_400', { kind: 'inbox', id: 'inb_400b' });
  await flush();
  assert.equal(sent.length, 3);
  assert.equal(apnsRow(topic).apns_token, 'a2'.repeat(32), 'another 400 reason keeps the token');

  responder = () => ({ status: 400, body: JSON.stringify({ reason: 'baddevicetoken' }) });
  const caseMiss = addDevice('u_apns_400', 'a3'.repeat(32));
  notifyDevices('u_apns_400', { kind: 'inbox', id: 'inb_400c' });
  await flush();
  assert.equal(sent.length, 5, 'the topic device (still holding its token) and the new one both receive the send');
  assert.equal(apnsRow(caseMiss).apns_token, 'a3'.repeat(32), 'the reason match is exact, not case-insensitive');
  assert.equal(apnsRow(topic).apns_token, 'a2'.repeat(32), 'the earlier device keeps its token too');
});

// ---------- 5. the badge ----------

test('the badge counts open urgent and normal items, and nothing else', async () => {
  addUser('u_apns_b');
  addDevice('u_apns_b', 'c0'.repeat(32));
  addInboxItem('u_apns_b', 'urgent', 'open');
  addInboxItem('u_apns_b', 'normal', 'open');
  addInboxItem('u_apns_b', 'normal', 'open');
  addInboxItem('u_apns_b', 'low', 'open');
  addInboxItem('u_apns_b', 'urgent', 'done');
  notifyDevices('u_apns_b', { kind: 'inbox', id: 'inb_b' });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(payloads()[0].aps.badge, 3, 'two urgent and one normal open items count; low and done do not');
});

// ---------- 6. the payload leaks nothing ----------

test('the payload carries no tool arguments and no task title, only the fixed title', async () => {
  sent = [];
  addUser('u_apns_p');
  addDevice('u_apns_p', 'd0'.repeat(32));
  addBot('b_apns_p', 'u_apns_p', true);

  const MARKER_ARG = 'marker-arg-needle';
  await askUserApproval('b_apns_p', { to: `${MARKER_ARG}@example.test`, subject: `re: ${MARKER_ARG}`, body: MARKER_ARG });
  await flush();
  const approvalSend = sent[0];
  assert.ok(approvalSend, 'the approval turn pushed');

  const MARKER_TITLE = 'marker-title-needle';
  const created = createTask('u_apns_p', MARKER_TITLE);
  assert.ok(created.ok);
  const thread = ensureTaskThread(created.task.id);
  db.prepare("UPDATE tasks SET state='working' WHERE id=?").run(created.task.id);
  taskTurnSettled(thread, { lastText: 'finished', errored: false, queued: false });
  await flush();
  const taskSend = sent[1];
  assert.ok(taskSend, 'the ready transition pushed');

  for (const s of sent) {
    assert.ok(!s.body.includes(MARKER_ARG), 'no tool arguments in the payload');
    assert.ok(!s.body.includes(MARKER_TITLE), 'no task title in the payload');
  }
  const approvalPayload = JSON.parse(approvalSend.body);
  assert.equal(approvalPayload.kind, 'approval');
  assert.equal(approvalPayload.aps.alert.title, 'Approval needed');
  assert.equal(approvalPayload.id, approvalItems('u_apns_p')[0].id, 'the approval id is the inbox item id');
  const taskPayload = JSON.parse(taskSend.body);
  assert.equal(taskPayload.kind, 'task');
  assert.equal(taskPayload.aps.alert.title, 'Task ready');
  assert.equal(taskPayload.id, created.task.id);
});

// ---------- 7. a throwing transport never fails the turn ----------

test('a transport that throws does not fail the turn', async () => {
  const throwing: ApnsTransport = async () => {
    throw new Error('socket exploded');
  };
  setApnsTransportForTests(throwing);
  try {
    addUser('u_apns_t');
    addDevice('u_apns_t', 'e0'.repeat(32));
    addBot('b_apns_t', 'u_apns_t');
    const approval = await askUserApproval('b_apns_t', { to: 'x@example.test', subject: 'hi', body: 'yo' });
    assert.ok(approval, 'the approval was still filed');
    assert.equal(approval.status, 'pending');
  } finally {
    setApnsTransportForTests(recorder);
  }
});

// ---------- 8. the event table ----------

test('a user-origin approval is pushed even outside working hours', async () => {
  addUser('u_apns_ah');
  addDevice('u_apns_ah', 'f0'.repeat(32));
  addBot('b_apns_ah', 'u_apns_ah');
  setWorkHours('u_apns_ah', false);
  await askUserApproval('b_apns_ah', { to: 'x@example.test', subject: 'hi', body: 'yo' });
  await flush();
  assert.equal(sent.length, 1, 'the user-origin approval pushes regardless of the window');
  assert.equal(payloads()[0].kind, 'approval');
  assert.equal(payloads()[0].aps.alert.title, 'Approval needed');
  assert.equal(payloads()[0].id, approvalItems('u_apns_ah')[0].id);
});

test('a self approval produces exactly one send, with the approval kind', async () => {
  addUser('u_apns_s');
  addDevice('u_apns_s', 'a4'.repeat(32));
  addBot('b_apns_s', 'u_apns_s');
  await askSelfApproval('b_apns_s');
  await flush();
  assert.equal(sent.length, 1, 'exactly one send: loop.ts stays silent, the urgent inbox item pushes once');
  assert.equal(payloads()[0].kind, 'approval', 'the source maps to the approval kind');
  assert.equal(payloads()[0].aps.alert.title, 'Approval needed');
  assert.equal(payloads()[0].id, approvalItems('u_apns_s')[0].id);
});

test('a question pushes for user origin always, for self origin only inside working hours', async () => {
  // user origin, outside hours: sends
  addUser('u_apns_q1');
  addDevice('u_apns_q1', 'b4'.repeat(32));
  addBot('b_apns_q1', 'u_apns_q1');
  setWorkHours('u_apns_q1', false);
  await questionTurn('b_apns_q1', 'user');
  await flush();
  assert.equal(sent.length, 1, 'the user-origin question pushes outside hours');
  assert.equal(payloads()[0].kind, 'question');
  assert.equal(payloads()[0].aps.alert.title, 'Question for you');
  assert.equal(payloads()[0].id, 'b_apns_q1');
  sent = [];

  // self origin, outside hours: nothing
  addUser('u_apns_q2');
  addDevice('u_apns_q2', 'c4'.repeat(32));
  addBot('b_apns_q2', 'u_apns_q2');
  setWorkHours('u_apns_q2', false);
  await questionTurn('b_apns_q2', 'self');
  await flush();
  assert.equal(sent.length, 0, 'the self-origin question outside hours is dropped');
  sent = [];

  // self origin, inside hours: sends
  setWorkHours('u_apns_q2', true);
  await questionTurn('b_apns_q2', 'self');
  await flush();
  assert.equal(sent.length, 1, 'the self-origin question inside hours pushes');
  assert.equal(payloads()[0].kind, 'question');
});

test('a task becoming ready pushes once inside working hours, and nothing outside', async () => {
  addUser('u_apns_tr');
  addDevice('u_apns_tr', 'd4'.repeat(32));
  addBot('b_apns_tr', 'u_apns_tr', true);
  const task = createTask('u_apns_tr', 'Ship it');
  assert.ok(task.ok);
  const thread = ensureTaskThread(task.task.id);
  db.prepare("UPDATE tasks SET state='working' WHERE id=?").run(task.task.id);
  taskTurnSettled(thread, { lastText: 'done', errored: false, queued: false });
  await flush();
  assert.equal(sent.length, 1, 'the transition into ready pushes');
  assert.equal(payloads()[0].kind, 'task');
  assert.equal(payloads()[0].aps.alert.title, 'Task ready');
  assert.equal(payloads()[0].id, task.task.id);

  // Already ready: a second settle is not a transition.
  taskTurnSettled(thread, { lastText: 'still done', errored: false, queued: false });
  await flush();
  assert.equal(sent.length, 1, 'a second ready settle pushes nothing');

  // Outside the window: dropped.
  setWorkHours('u_apns_tr', false);
  const task2 = createTask('u_apns_tr', 'Later');
  assert.ok(task2.ok);
  const thread2 = ensureTaskThread(task2.task.id);
  db.prepare("UPDATE tasks SET state='working' WHERE id=?").run(task2.task.id);
  taskTurnSettled(thread2, { lastText: 'done', errored: false, queued: false });
  await flush();
  assert.equal(sent.length, 1, 'a ready transition outside working hours is dropped');
});

test('an urgent inbox item outside working hours sends nothing until the tick releases it', async () => {
  addUser('u_apns_i');
  addDevice('u_apns_i', 'e4'.repeat(32));
  setWorkHours('u_apns_i', false);

  // A fresh urgent item is deferred, not pushed.
  const fresh = fileItem('u_apns_i', { kind: 'finding', priority: 'urgent', title: 'New urgent', source: 'scanner' });
  assert.ok(fresh.created);
  await flush();
  assert.equal(sent.length, 0, 'a fresh urgent item outside hours waits');
  assert.equal((db.prepare('SELECT push_pending FROM inbox_items WHERE id=?').get(fresh.item.id) as any).push_pending, 1, 'it is flagged deferred');

  // An escalation of an existing open item is deferred too.
  const first = fileItem('u_apns_i', { kind: 'finding', priority: 'normal', title: 'Watch', source: 'scanner', dedupeKey: 'watch:1' });
  await flush();
  assert.equal(sent.length, 0, 'a normal item never pushes outside hours');
  fileItem('u_apns_i', { kind: 'finding', priority: 'urgent', title: 'Watch', source: 'scanner', dedupeKey: 'watch:1' });
  await flush();
  assert.equal(sent.length, 0, 'the escalation outside hours waits');
  assert.equal((db.prepare('SELECT push_pending FROM inbox_items WHERE id=?').get(first.item.id) as any).push_pending, 1, 'the escalation is flagged deferred');

  // The window opens: the tick releases both, one send each, with the inbox kind.
  setWorkHours('u_apns_i', true);
  inboxTick();
  await flush();
  assert.equal(sent.length, 2, 'the tick releases exactly the two deferred items');
  const ids = new Set(payloads().map((p) => p.id));
  assert.ok(ids.has(fresh.item.id));
  assert.ok(ids.has(first.item.id));
  for (const p of payloads()) {
    assert.equal(p.kind, 'inbox');
    assert.equal(p.aps.alert.title, 'Needs your attention');
  }
  assert.equal(
    (db.prepare('SELECT COUNT(*) n FROM inbox_items WHERE push_pending=1').get() as any).n,
    0,
    'the flags are cleared',
  );
});

test('an immediate inside-hours send clears the deferral flag: the tick does not send the item again', async () => {
  addUser('u_apns_d');
  addDevice('u_apns_d', 'a6'.repeat(32));
  setWorkHours('u_apns_d', false);

  // The item escalates to urgent outside the window: deferred, nothing sent, flag set.
  fileItem('u_apns_d', { kind: 'finding', priority: 'normal', title: 'Watch', source: 'scanner', dedupeKey: 'watch:9' });
  fileItem('u_apns_d', { kind: 'finding', priority: 'urgent', title: 'Watch', source: 'scanner', dedupeKey: 'watch:9' });
  await flush();
  assert.equal(sent.length, 0, 'the escalation outside hours waits');

  // The window opens, and the item escalates again before the tick: it pushes immediately now, and
  // the immediate send must clear the leftover deferral flag.
  setWorkHours('u_apns_d', true);
  fileItem('u_apns_d', { kind: 'finding', priority: 'low', title: 'Watch', source: 'scanner', dedupeKey: 'watch:9' });
  fileItem('u_apns_d', { kind: 'finding', priority: 'urgent', title: 'Watch', source: 'scanner', dedupeKey: 'watch:9' });
  await flush();
  assert.equal(sent.length, 1, 'the re-escalation inside hours pushes once');

  // The tick finds no deferred flag and sends nothing for this item: exactly one send in total.
  inboxTick();
  await flush();
  assert.equal(sent.length, 1, 'the tick does not repeat an item that already pushed immediately');
});

test('an urgent escalation of an open item inside working hours pushes immediately, kind by source', async () => {
  addUser('u_apns_e');
  addDevice('u_apns_e', 'b7'.repeat(32));
  setWorkHours('u_apns_e', true);

  // A scanner source escalates inside the window: one immediate send with the inbox kind.
  fileItem('u_apns_e', { kind: 'finding', priority: 'normal', title: 'Watch', source: 'scanner', dedupeKey: 'esc:1' });
  await flush();
  assert.equal(sent.length, 0, 'the normal item itself never pushes');
  fileItem('u_apns_e', { kind: 'finding', priority: 'urgent', title: 'Watch', source: 'scanner', dedupeKey: 'esc:1' });
  await flush();
  assert.equal(sent.length, 1, 'the escalation inside hours pushes immediately');
  assert.equal(payloads()[0].kind, 'inbox');
  assert.equal(payloads()[0].aps.alert.title, 'Needs your attention');
  assert.equal(payloads()[0].id, (db.prepare("SELECT id FROM inbox_items WHERE dedupe_key='esc:1'").get() as any).id);

  // An approval source escalates to the approval kind and title.
  fileItem('u_apns_e', { kind: 'decision', priority: 'normal', title: 'Approve me', source: 'approval', dedupeKey: 'esc:2' });
  fileItem('u_apns_e', { kind: 'decision', priority: 'urgent', title: 'Approve me', source: 'approval', dedupeKey: 'esc:2' });
  await flush();
  assert.equal(sent.length, 2, 'the approval-source escalation pushes immediately too');
  assert.equal(payloads()[1].kind, 'approval');
  assert.equal(payloads()[1].aps.alert.title, 'Approval needed');
});

test('two events within the web-push throttle window both send: APNs has no throttle', async () => {
  addUser('u_apns_2');
  addDevice('u_apns_2', 'f4'.repeat(32));
  fileItem('u_apns_2', { kind: 'finding', priority: 'urgent', title: 'First', source: 'scanner' });
  fileItem('u_apns_2', { kind: 'finding', priority: 'urgent', title: 'Second', source: 'scanner' });
  await flush();
  assert.equal(sent.length, 2, 'both urgent items push immediately inside working hours');
  const titles = payloads().map((p) => p.id);
  assert.equal(new Set(titles).size, 2, 'each item carries its own id');
});