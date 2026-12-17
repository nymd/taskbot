import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { initSubagents } from '../src/agent/subagents.js';
import { mintCode, pairDevice } from '../src/devices.js';
import { resetPairFailures } from '../src/devices-routes.js';
import { setComposioToolsForTests, setModelCallForTests, enqueue, isBotBusy } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { toolMap } from '../src/agent/tools.js';
import { setAccountsApiForTests, setComposioExecuteForTests } from '../src/composio.js';
import { createTask, ensureTaskThread } from '../src/task-threads.js';
import { proposeEmailDraft } from '../src/task-drafts.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

const DEVICE_URL = 'https://devices.example.com';
let savedUrl: string | undefined;
let savedAllowed: string | undefined;

/** The shell stub, so an approved call runs without touching the machine. */
const savedProbe = toolMap.get('shell')!;
toolMap.set('shell', { ...savedProbe, impl: async () => ({ output: '{"exit_code":0}', summary: 'exit 0' }) });

/** The composed app from src/app.ts: the same mounts, in the same order, as index.ts. */
function makeApp() {
  return createApp();
}

function sessionCookie(userId: string): string {
  const t = `dr_sess_${userId}_${now()}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + 3600_000);
  return `taskbot_session=${t}`;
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

/** The bot's serial queue: nothing new starts until the promise it holds settles. */
const botQueue = (botId: string) => (isBotBusy(botId) ? new Promise<void>((resolve) => {
  const poll = () => (isBotBusy(botId) ? setTimeout(poll, 5) : resolve());
  poll();
}) : Promise.resolve());

/** Wait for `check`, bounded so a broken test fails instead of hanging. */
async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
}

const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);

/** A user turn that asks for one shell call naming a coding CLI (always an ask); returns the pending approval. */
async function shellApproval(botId: string): Promise<any> {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  let i = 0;
  const call = { type: 'function_call', call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'claude --version' }) };
  const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
  setModelCallForTests(async () => ({ output: [[call], [done]][Math.min(i++, 1)] }));
  await botQueue(botId);
  const turn = enqueue(botId, { type: 'user', text: 'do it' });
  await waitFor(() => approvalsOf(botId).some((r) => !before.has(r.id)));
  await turn.catch(() => undefined);
  return approvalsOf(botId).find((r) => !before.has(r.id))!;
}

function addBot(id: string, userId: string) {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', now(), now());
}

function clearTurns() {
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM inbox_items').run();
}

before(() => {
  savedUrl = process.env.TASKBOT_DEVICE_URL;
  savedAllowed = process.env.ALLOWED_EMAILS;
  process.env.TASKBOT_DEVICE_URL = DEVICE_URL;
  process.env.ALLOWED_EMAILS = 'owner@ok.test,other@ok.test';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('dr_u1', 'owner@ok.test', 'Owner', Date.now());
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('dr_u2', 'other@ok.test', 'Other', Date.now());
});

after(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setAccountsApiForTests(null);
  setComposioExecuteForTests(null);
  toolMap.set('shell', savedProbe);
  env.devLogin = false;
  if (savedUrl === undefined) delete process.env.TASKBOT_DEVICE_URL;
  else process.env.TASKBOT_DEVICE_URL = savedUrl;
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

test('device tokens answer 503 while ALLOWED_EMAILS is empty, a revoked token stays 401', async () => {
  process.env.ALLOWED_EMAILS = '';
  try {
    const { code } = mintCode('dr_u1');
    const token = pairDevice(code, 'Phone')!.token;
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 503);
    db.prepare('DELETE FROM devices').run();
    const revoked = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(revoked.status, 401);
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

test('with TASKBOT_DEVICE_URL unset a live device answers 503, a revoked token 401', async () => {
  const token = await pair('dr_u1');
  delete process.env.TASKBOT_DEVICE_URL;
  try {
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 503);
    db.prepare('DELETE FROM devices WHERE token_hash=?').run(crypto.createHash('sha256').update(token).digest('hex'));
    const revoked = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(revoked.status, 401);
    const bogus = await makeApp().request('/api/bots', { headers: { authorization: 'Bearer nope' } });
    assert.equal(bogus.status, 401);
  } finally {
    process.env.TASKBOT_DEVICE_URL = DEVICE_URL;
  }
});

test('a bearer is refused with 503 while DEV_LOGIN is on', async () => {
  const token = await pair('dr_u1');
  env.devLogin = true;
  try {
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 503);
    const bogus = await makeApp().request('/api/bots', { headers: { authorization: 'Bearer nope' } });
    assert.equal(bogus.status, 401);
  } finally {
    env.devLogin = false;
  }
});

test('a /pair body over 4 KB is refused with 413, and a large body without Content-Length too', async () => {
  const big = JSON.stringify({ code: 'x'.repeat(5 * 1024), name: 'P' });
  const declared = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: big,
  });
  assert.equal(declared.status, 413);
  resetPairFailures();
  const hidden = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '10' },
    body: big,
  });
  assert.equal(hidden.status, 413);
  const chunkedBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ code: 'x', name: 'P' })));
      controller.enqueue(new TextEncoder().encode(' '.repeat(5 * 1024)));
      controller.close();
    },
  });
  const chunked = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // @ts-expect-error a stream body is deliberately not a string
    body: chunkedBody,
    duplex: 'half',
  });
  assert.equal(chunked.status, 413);
  const ok = await makeApp().request('/api/devices/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'x', name: 'P' }),
  });
  assert.equal(ok.status, 401);
});
test('a bearer answering "always" on an approval is stored as a one-off allow', async () => {
  clearTurns();
  addBot('dr_b1', 'dr_u1');
  const token = await pair('dr_u1');
  const ap = await shellApproval('dr_b1');
  const res = await makeApp().request(`/api/approvals/${ap.id}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'always' }),
  });
  assert.equal(res.status, 200);
  assert.equal((db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id) as any).status, 'allowed');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM policies WHERE user_id=?').get('dr_u1') as any).n, 0, 'no standing policy row is written');
});

test('a bearer is refused with 403 on POST and DELETE /api/permissions', async () => {
  const token = await pair('dr_u1');
  const post = await makeApp().request('/api/permissions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ slug: 'GMAIL_SEND_EMAIL', account: '*', recipient: 'a@b.test', mode: 'needs_approval', unattended: false }),
  });
  assert.equal(post.status, 403);
  const del = await makeApp().request('/api/permissions/pr_x', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal(del.status, 403);
});

test('a bearer is refused with 403 on the push routes', async () => {
  const token = await pair('dr_u1');
  const post = await makeApp().request('/api/push/subscribe', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/aaaa' }),
  });
  assert.equal(post.status, 403);
  const del = await makeApp().request('/api/push/subscribe', {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/aaaa' }),
  });
  assert.equal(del.status, 403);
});

test('a bearer is refused with 403 on GET /api/devices and DELETE /api/devices/:id', async () => {
  const token = await pair('dr_u1');
  const list = await makeApp().request('/api/devices', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(list.status, 403);
  const del = await makeApp().request('/api/devices/dev_x', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal(del.status, 403);
});

test('a user removed from a non-empty ALLOWED_EMAILS with a valid token is refused', async () => {
  const token = await pair('dr_u1');
  process.env.ALLOWED_EMAILS = 'other@ok.test';
  try {
    const res = await makeApp().request('/api/bots', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401);
  } finally {
    process.env.ALLOWED_EMAILS = 'owner@ok.test,other@ok.test';
  }
});

test('POST /api/devices/pair answers 404 while TASKBOT_DEVICE_URL is unset', async () => {
  delete process.env.TASKBOT_DEVICE_URL;
  try {
    const res = await makeApp().request('/api/devices/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'x', name: 'P' }),
    });
    assert.equal(res.status, 404);
    resetPairFailures();
  } finally {
    process.env.TASKBOT_DEVICE_URL = DEVICE_URL;
  }
});

test('minting answers 409 and pairing refuses a live code while DEV_LOGIN is on', async () => {
  const { code } = mintCode('dr_u1');
  env.devLogin = true;
  try {
    const codes = await makeApp().request('/api/devices/codes', { method: 'POST', headers: { cookie: sessionCookie('dr_u1') } });
    assert.equal(codes.status, 409);
    const res = await makeApp().request('/api/devices/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'Phone' }),
    });
    assert.equal(res.status, 401);
    resetPairFailures();
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    assert.ok(db.prepare('SELECT 1 FROM device_codes WHERE code_hash=?').get(hash), 'the live code was not consumed');
  } finally {
    env.devLogin = false;
    db.prepare('DELETE FROM device_codes WHERE user_id=?').run('dr_u1');
  }
});

test('a draft send works with a bearer token', async () => {
  setAccountsApiForTests({
    async list() { return [{ id: 'ca_g', toolkit: { slug: 'gmail' }, alias: null, status: 'ACTIVE' }]; },
    async authorize() { throw new Error('no'); },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: '' }; },
  });
  const calls: any[] = [];
  setComposioExecuteForTests(async (_u, name, args) => { calls.push({ name, args }); return { data: { results: [{ response: { successful: true } }] } }; });
  addBot('dr_b2', 'dr_u1');
  db.prepare('UPDATE bots SET is_primary=1 WHERE id=?').run('dr_b2');
  const task = createTask('dr_u1', 'Ship it');
  assert.ok(task.ok);
  const thread = ensureTaskThread(task.task.id);
  const prop = await proposeEmailDraft.impl({ to: ['a@b.test'], cc: [], bcc: [], subject: 'Hi', body: 'There' }, { userId: 'dr_u1', botId: thread });
  assert.ok((prop.output as string).includes('"ok":true'), prop.output);
  const token = await pair('dr_u1');
  const drafts = (await (await makeApp().request(`/api/tasks/${task.task.id}/drafts`, { headers: { authorization: `Bearer ${token}` } })).json()) as { drafts: { id: string; rev: number; attempt: number; accountId: string | null }[] };
  assert.equal(drafts.drafts.length, 1);
  const send = await makeApp().request(`/api/task-drafts/${drafts.drafts[0].id}/send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ rev: drafts.drafts[0].rev, attempt: drafts.drafts[0].attempt, accountId: drafts.drafts[0].accountId }),
  });
  assert.equal(send.status, 200);
  assert.equal((await send.json() as any).draft.status, 'sent');
  assert.equal(calls.length, 1);
});
