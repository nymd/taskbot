import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { appendRow } from '../src/store.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { canStartRun } from '../src/routine-limits.js';
import { fileItem, inboxApi, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';
import { createObjective, objectivesApi, updateObjectiveById } from '../src/objectives.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);

const app = new Hono().route('/api', api).route('/api/inbox', inboxApi).route('/api/objectives', objectivesApi);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

function seed(id: string, userId = `u_${id}`) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
}

/** Poll until `cond`, bounded so a broken test fails instead of hanging. */
async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function drain(botIds: string[]): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (botIds.some(isBotBusy) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const questionCall = call('ask_user', { question: 'Which one?', options: ['a', 'b'] }, 'q1');

/** The newest pending question card of the bot, or null. */
const pendingCard = (botId: string) => {
  const b = db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as any;
  const rows = db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' ORDER BY seq").all(botId, b.generation) as any[];
  for (const r of [...rows].reverse()) {
    try {
      const body = JSON.parse(r.body);
      if (body.type === 'card' && body.card === 'question' && body.status === 'pending') return { seq: r.seq, body };
    } catch { /* skip */ }
  }
  return null;
};
const cardBody = (botId: string, seq: number) => {
  const row = db.prepare("SELECT body FROM rows WHERE bot_id=? AND seq=?").get(botId, seq) as any;
  return JSON.parse(row.body);
};
const approvalStatus = (id: string) => (db.prepare('SELECT status FROM approvals WHERE id=?').get(id) as any)?.status;

/** Run a turn whose single model output is the given one, and wait for the queue to drain. */
async function turn(botId: string, output: any[], trigger: any): Promise<void> {
  let i = 0;
  setModelCallForTests(async () => ({ output: output[Math.min(i++, output.length - 1)] }));
  const p = enqueue(botId, trigger);
  await p.catch(() => undefined);
  await drain([botId]);
}

afterEach(async () => {
  const botIds = (db.prepare('SELECT id FROM bots').all() as any[]).map((r) => r.id);
  await drain(botIds);
  setModelCallForTests(null);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
  db.prepare('DELETE FROM objectives').run();
  setInboxClockForTests(null);
  setNotifyForTests(null);
});

// ---------- 1. a typed reply to a self question card escalates to a user turn ----------

test('a typed reply to a pending self question card continues with origin self; the next message is user; a user card stays user', async () => {
  const cookie = login('u_ff1');
  seed('b_ff1', 'u_ff1');
  await turn('b_ff1', [[questionCall], [done]], { type: 'system', text: 'go', origin: 'self' });
  assert.equal(pendingCard('b_ff1')?.body.origin, 'self');

  const res = await app.request('/api/bots/b_ff1/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'yes' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ff1']);
  const answer = db.prepare("SELECT body FROM rows WHERE bot_id='b_ff1' AND kind='message' ORDER BY seq DESC LIMIT 1").get() as any;
  // The typed message is recorded and the queued trigger escalates like the card-answer route: check the
  // bot's turn origin, which the last completed turn wrote.
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_ff1') as any).turn_origin, 'self', 'the reply to a self card keeps origin self');
  assert.ok(answer, 'the typed message row exists');

  const res2 = await app.request('/api/bots/b_ff1/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'and now' }),
  });
  assert.equal(res2.status, 200);
  await drain(['b_ff1']);
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_ff1') as any).turn_origin, 'user', 'after the card was answered the message is an ordinary user message');

  // A user question card: a typed reply is an ordinary user message.
  seed('b_ff1u', 'u_ff1');
  await turn('b_ff1u', [[questionCall], [done]], { type: 'user', text: 'do it' });
  assert.equal(pendingCard('b_ff1u')?.body.origin, 'user');
  const res3 = await app.request('/api/bots/b_ff1u/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'the second one' }),
  });
  assert.equal(res3.status, 200);
  await drain(['b_ff1u']);
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_ff1u') as any).turn_origin, 'user');
});

test('a typed reply to a self question card marks the card answered so later messages are ordinary', async () => {
  const cookie = login('u_ff1c');
  seed('b_ff1c', 'u_ff1c');
  await turn('b_ff1c', [[questionCall], [done]], { type: 'system', text: 'go', origin: 'self' });
  const card = pendingCard('b_ff1c')!;
  const res = await app.request('/api/bots/b_ff1c/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'yes' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ff1c']);
  assert.equal(pendingCard('b_ff1c'), null, 'the card is no longer pending');
  assert.equal(cardBody('b_ff1c', card.seq).status, 'answered');
  assert.equal(cardBody('b_ff1c', card.seq).answer, 'yes');
});

// ---------- 2. a pending self approval does not stop routines; user approvals still do ----------

/** Insert a parked pending_turns row for an origin, with one unexecuted call. */
function parkPending(botId: string, origin: string) {
  const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'c1', name: 'shell', label: 'Running a command', status: 'running', args: { command: 'true' } } as any);
  const state = { calls: [{ call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'true' }), rowSeq: row.seq }], outputs: [], approvalId: '', depth: 0, origin };
  db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(state));
}

test('a pending self approval lets a routine start, and the routine turn expires the approval and closes its inbox item', async () => {
  seed('b_ff2', 'u_b_ff2');
  // The shell call of the parked batch: stubbed so a resumed turn can never run anything real.
  const { toolMap } = await import('../src/agent/tools.js');
  const saved = toolMap.get('shell')!;
  const ran: string[] = [];
  toolMap.set('shell', { ...saved, impl: async (a: any) => { ran.push(String(a.command)); return { output: '{}', summary: 'ok' }; } });
  try {
    const approvalId = 'apr_ff2';
    parkPending('b_ff2', 'self');
    const row = db.prepare("SELECT seq FROM rows WHERE bot_id='b_ff2' AND kind='tool-call' ORDER BY seq DESC LIMIT 1").get() as any;
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run('b_ff2');
    const state = { calls: [{ call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'true' }), rowSeq: row.seq }], outputs: [], approvalId, depth: 0, origin: 'self' };
    db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_ff2', JSON.stringify(state));
    db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)").run(approvalId, 'b_ff2', row.seq, 'c1', '', 'pending', now(), 'self');
    const item = fileItem('u_b_ff2', { botId: 'b_ff2', kind: 'decision', priority: 'urgent', source: 'approval', dedupeKey: `approval:${approvalId}`, title: 'Allow shell?' });

    assert.deepEqual(canStartRun('b_ff2', 'r_ff2', 'u_b_ff2', false), { ok: true }, 'a self approval does not block a routine');

    setModelCallForTests(async () => ({ output: [done] }));
    await enqueue('b_ff2', { type: 'routine', routineId: 'r_ff2', name: 'Daily', prompt: 'do it' }).catch(() => undefined);
    await drain(['b_ff2']);
    await waitFor(() => approvalStatus(approvalId) === 'expired', 5000);
    assert.equal(approvalStatus(approvalId), 'expired', 'the routine turn expired the parked self approval');
    assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(item.item.id) as any).status, 'done', 'the approval inbox item is resolved');
    assert.deepEqual(ran, [], 'the expired call never runs');
  } finally {
    toolMap.set('shell', saved);
  }
});

test('a pending user approval still refuses a routine', () => {
  seed('b_ff2u', 'u_b_ff2u');
  parkPending('b_ff2u', 'user');
  assert.deepEqual(canStartRun('b_ff2u', 'r_ff2u', 'u_b_ff2u', false), { ok: false, reason: 'waiting for an approval' });
  db.prepare('DELETE FROM pending_turns').run();
  parkPending('b_ff2u', 'routine');
  assert.deepEqual(canStartRun('b_ff2u', 'r_ff2u', 'u_b_ff2u', false), { ok: false, reason: 'waiting for an approval' });
});

// ---------- 3. dismissing a self approval's inbox item denies the approval ----------

async function selfAsk(botId: string, userId: string) {
  seed(botId, userId);
  let i = 0;
  setModelCallForTests(async () => ({ output: i++ === 0 ? [call('shell', { command: 'true' }, 'c1')] : [done] }));
  await enqueue(botId, { type: 'system', text: 'go', origin: 'self' }).catch(() => undefined);
  await drain([botId]);
  const ap = db.prepare('SELECT id FROM approvals WHERE bot_id=? ORDER BY created_at DESC LIMIT 1').get(botId) as any;
  assert.ok(ap, 'an approval is pending');
  assert.equal(approvalStatus(ap.id), 'pending');
  return ap.id;
}

test('dismissing a self approval inbox item denies the approval and executes nothing; snoozing changes nothing', async () => {
  const cookie = login('u_ff3');
  const botId = 'b_ff3';
  const approvalId = await selfAsk(botId, 'u_ff3');
  const ran: string[] = [];
  const { toolMap } = await import('../src/agent/tools.js');
  const saved = toolMap.get('shell')!;
  toolMap.set('shell', { ...saved, impl: async (a: any) => { ran.push(String(a.command)); return { output: '{}', summary: 'ok' }; } });
  try {
    const item = fileItem('u_ff3', { botId, kind: 'decision', priority: 'urgent', source: 'approval', dedupeKey: `approval:${approvalId}`, title: 'Allow shell?' });

    const snoozed = await app.request(`/api/inbox/${item.item.id}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'snoozed', snoozedUntil: now() + 3_600_000 }),
    });
    assert.equal(snoozed.status, 200);
    assert.equal(approvalStatus(approvalId), 'pending', 'snoozing does not touch the approval');

    const res = await app.request(`/api/inbox/${item.item.id}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'dismissed' }),
    });
    assert.equal(res.status, 200);
    await drain([botId]);
    assert.equal(approvalStatus(approvalId), 'denied', 'dismissing the item denies the pending approval');
    assert.deepEqual(ran, [], 'nothing executed');
  } finally {
    toolMap.set('shell', saved);
  }
});

test('a dismiss of an inbox item whose approval key belongs to another user leaves that approval pending', async () => {
  const cookie = login('u_ff4');
  const botId = 'b_ff4';
  const approvalId = await selfAsk(botId, 'u_ff4');
  // The item is filed for u_ff4 but its key names a pending approval owned by another user.
  seed('u_other_ff4', 'u_other_ff4');
  const otherBot = 'b_ff4_other';
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(otherBot, 'u_other_ff4', 'B', now(), now());
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)').run(`apr_ff4x`, otherBot, 0, 'c9', '', 'pending', now(), 'self');
  const item = fileItem('u_ff4', { botId, kind: 'decision', priority: 'urgent', source: 'approval', dedupeKey: 'approval:apr_ff4x', title: 'Allow shell?' });
  const res = await app.request(`/api/inbox/${item.item.id}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'dismissed' }),
  });
  assert.equal(res.status, 200);
  assert.equal(approvalStatus('apr_ff4x'), 'pending', "another user's approval is untouched");
  assert.equal(approvalStatus(approvalId), 'pending', 'the real pending approval is untouched');
});

// ---------- 4. a new blocker is not hidden by an old dismissal ----------

test('blocked on A, dismiss, unblock, blocked on B files a new item; unblocking resolves it', () => {
  const t0 = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ff5', 'u_ff5@example.test', 'U', t0);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_ff5', 'u_ff5', 'B', t0, t0);
  const o = createObjective('u_ff5', 'b_ff5', { title: 'Ship it' }).objective!;

  updateObjectiveById('u_ff5', 'b_ff5', { id: o.id, status: 'blocked', blocker: 'need the VPN' });
  const items = () => (db.prepare("SELECT * FROM inbox_items WHERE user_id='u_ff5'").all() as any[]);
  assert.equal(items().length, 1);
  const first = items()[0];
  assert.equal(first.dedupe_key, `objective:${o.id}:${createHash('sha256').update('need the VPN').digest('hex').slice(0, 12)}`, 'the key carries a hash of the blocker');

  db.prepare("UPDATE inbox_items SET status='dismissed', updated_at=? WHERE id=?").run(now(), first.id);

  // Unblocking must not revive the dismissed incident; the dismissal stays as it is.
  updateObjectiveById('u_ff5', 'b_ff5', { id: o.id, status: 'active' });
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(first.id) as any).status, 'dismissed');

  updateObjectiveById('u_ff5', 'b_ff5', { id: o.id, status: 'blocked', blocker: 'the vendor is late' });
  const open = items().filter((r) => r.status === 'open');
  assert.equal(open.length, 1, 'a new blocker files a new open item');
  assert.notEqual(open[0].id, first.id);

  updateObjectiveById('u_ff5', 'b_ff5', { id: o.id, status: 'waiting' });
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(open[0].id) as any).status, 'done', 'unblocking resolves the new item');
});

// ---------- 5. a user with no inbox_settings row has no working-hours restriction ----------

test('an urgent item for a user with no settings row pushes at 03:00 UTC', async () => {
  const START = Date.parse('2026-03-05T03:00:00.000Z');
  setInboxClockForTests(() => START);
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ff6', 'u_ff6@example.test', 'U', START);
  const pushed: string[] = [];
  setNotifyForTests(async (userId) => { pushed.push(userId); });
  fileItem('u_ff6', { kind: 'problem', priority: 'urgent', title: 'Server on fire', dedupeKey: 'k1' });
  assert.deepEqual(pushed, ['u_ff6'], 'no settings row means always inside working hours');
});