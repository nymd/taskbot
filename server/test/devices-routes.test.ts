import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { devicesApi } from '../src/devices-routes.js';
import { initSubagents } from '../src/agent/subagents.js';
import { mintCode, pairDevice } from '../src/devices.js';

initSubagents();

const DEVICE_URL = 'https://devices.example.com';
let savedUrl: string | undefined;
let savedAllowed: string | undefined;

/** Same mount order as index.ts: /api/devices before the /api catch-all. */
function makeApp(): Hono {
  const a = new Hono();
  a.route('/api/devices', devicesApi);
  a.route('/api', api);
  return a;
}

function sessionCookie(userId: string): string {
  const t = `dr_sess_${userId}_${now()}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + 3600_000);
  return `grokbot_session=${t}`;
}

async function pair(userId: string): Promise<string> {
  const codes = await makeApp().request('/api/devices/codes', { method: 'POST', headers: { cookie: sessionCookie(userId) } });
  assert.equal(codes.status, 200);
  const { url, code } = (await codes.json()) as { url: string; code: string };
  assert.equal(url, DEVICE_URL);
  assert.ok(code);
  const paired = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Phone' }),
  });
  assert.equal(paired.status, 200);
  return ((await paired.json()) as { token: string }).token;
}

before(() => {
  savedUrl = process.env.GROKBOT_DEVICE_URL;
  savedAllowed = process.env.ALLOWED_EMAILS;
  process.env.GROKBOT_DEVICE_URL = DEVICE_URL;
  process.env.ALLOWED_EMAILS = 'owner@ok.test,other@ok.test';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('dr_u1', 'owner@ok.test', 'Owner', Date.now());
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('dr_u2', 'other@ok.test', 'Other', Date.now());
});

after(() => {
  if (savedUrl === undefined) delete process.env.GROKBOT_DEVICE_URL;
  else process.env.GROKBOT_DEVICE_URL = savedUrl;
  if (savedAllowed === undefined) delete process.env.ALLOWED_EMAILS;
  else process.env.ALLOWED_EMAILS = savedAllowed;
});

test('pairing yields a token and GET /api/bots answers 200 with the bearer', async () => {
  const token = await pair('dr_u1');
  const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
});

test('a bearer is refused with 403 on POST /api/devices/codes', async () => {
  const token = await pair('dr_u1');
  const res = await makeApp().request('/api/devices/codes', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 403);
});

test('deleting another user\'s device id is 404', async () => {
  await pair('dr_u1');
  const list = await makeApp().request('/api/devices', { headers: { cookie: sessionCookie('dr_u1') } });
  assert.equal(list.status, 200);
  const devices = (await list.json()) as { devices: { id: string }[] };
  assert.ok(devices.devices.length >= 1);
  const res = await makeApp().request(`/api/devices/${devices.devices[0].id}`, { method: 'DELETE', headers: { cookie: sessionCookie('dr_u2') } });
  assert.equal(res.status, 404);
});

test('a revoked token is 401', async () => {
  const token = await pair('dr_u1');
  const me = await makeApp().request('/api/devices/me', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.status, 200);
  const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 401);
});

test('/api/auth/me with a bearer returns the user', async () => {
  const token = await pair('dr_u1');
  const res = await makeApp().request('/api/auth/me', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { user: { id: string; email: string } | null };
  assert.equal(body.user?.id, 'dr_u1');
  assert.equal(body.user?.email, 'owner@ok.test');
});

test('a bearer gets 403 on DELETE /api/policies/:tool', async () => {
  const token = await pair('dr_u1');
  const res = await makeApp().request('/api/policies/shell', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 403);
});

test('only the exact /api/apps/callback path is exempt from the session guard', async () => {
  const res = await makeApp().request('/api/apps/callback/extra');
  assert.equal(res.status, 401);
});

test('device tokens are refused while ALLOWED_EMAILS is empty', async () => {
  process.env.ALLOWED_EMAILS = '';
  try {
    const { code } = mintCode('dr_u1');
    const token = pairDevice(code, 'Phone')!.token;
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401);
  } finally {
    process.env.ALLOWED_EMAILS = 'owner@ok.test,other@ok.test';
  }
});

test('POST /api/devices/pair answers 429 after 20 failures and a valid code still succeeds', async () => {
  const codes = await makeApp().request('/api/devices/codes', { method: 'POST', headers: { cookie: sessionCookie('dr_u1') } });
  assert.equal(codes.status, 200);
  const { code } = (await codes.json()) as { code: string };
  const attempt = (code: string) =>
    makeApp().request('/api/devices/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'B' }),
    });
  for (let i = 0; i < 20; i++) assert.equal((await attempt('bogus')).status, 401);
  assert.equal((await attempt('bogus')).status, 429);
  assert.equal((await attempt(code)).status, 200);
});

test('with GROKBOT_DEVICE_URL unset the bearer is 401', async () => {
  const token = await pair('dr_u1');
  delete process.env.GROKBOT_DEVICE_URL;
  try {
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401);
  } finally {
    process.env.GROKBOT_DEVICE_URL = DEVICE_URL;
  }
});