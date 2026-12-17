import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { devicesApi } from '../src/devices-routes.js';
import { initSubagents } from '../src/agent/subagents.js';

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
  const t = `ds_sess_${userId}_${now()}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + 3600_000);
  return `taskbot_session=${t}`;
}

async function pair(userId: string): Promise<string> {
  const codes = await makeApp().request('/api/devices/codes', { method: 'POST', headers: { cookie: sessionCookie(userId) } });
  assert.equal(codes.status, 200);
  const { code } = (await codes.json()) as { code: string };
  const paired = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Phone' }),
  });
  assert.equal(paired.status, 200);
  return ((await paired.json()) as { token: string }).token;
}

/** A read that gives up after `ms` so a stalled stream cannot hang the suite. */
async function readWithin<T>(read: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

before(() => {
  savedUrl = process.env.TASKBOT_DEVICE_URL;
  savedAllowed = process.env.ALLOWED_EMAILS;
  process.env.TASKBOT_DEVICE_URL = DEVICE_URL;
  process.env.ALLOWED_EMAILS = 'stream@ok.test';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('ds_u1', 'stream@ok.test', 'Stream', Date.now());
});

after(() => {
  if (savedUrl === undefined) delete process.env.TASKBOT_DEVICE_URL;
  else process.env.TASKBOT_DEVICE_URL = savedUrl;
  if (savedAllowed === undefined) delete process.env.ALLOWED_EMAILS;
  else process.env.ALLOWED_EMAILS = savedAllowed;
});

test('revoking the paired device ends its event stream', async () => {
  const token = await pair('ds_u1');
  const ac = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await makeApp().request('/api/events', {
      headers: { authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    reader = res.body!.getReader();
    const decoder = new TextDecoder();
    // The first event must arrive while the token is still valid.
    let first = '';
    const firstDeadline = Date.now() + 3000;
    while (!first.includes('\n\n')) {
      const chunk = await readWithin(reader.read(), Math.max(1, firstDeadline - Date.now()));
      assert.ok(chunk !== null, 'no event arrived within 3 seconds');
      assert.ok(!chunk.done, 'the stream ended before the first event');
      first += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(first.includes('"type":"hello"'), `the first event was not hello: ${first}`);
    // Revoke the device through the API.
    const del = await makeApp().request('/api/devices/me', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    assert.equal(del.status, 200);
    // The response body must end within 3 seconds of the revoke.
    const revokeAt = Date.now();
    for (;;) {
      const chunk = await readWithin(reader.read(), Math.max(1, revokeAt + 3000 - Date.now()));
      assert.ok(chunk !== null, 'the response body did not end within 3 seconds of the revoke');
      if (chunk.done) break;
    }
  } finally {
    ac.abort();
    await reader?.cancel().catch(() => {});
  }
});