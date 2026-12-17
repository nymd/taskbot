import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { appendRow } from '../src/store.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { fileItem, inboxTick, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';
import { policyFor } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);

const app = new Hono().route('/api', api);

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
  // A real turn's system prompt reads bots.hidden; the column is added by initSubagents() above.
  db.prepare('DELETE FROM policies WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(userId);
}

function policy(userId: string, tool: string, mode: string) {
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(userId, tool, mode);
}

function rule(userId: string, slug: string, mode: string) {
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(`pr_${userId}_${slug}_${mode}_${Math.random().toString(36).slice(2)}`, userId, slug, '*', '*', mode, 0, now());
}

const sendCall = (account?: string) => ({ tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', ...(account ? { account } : {}), arguments: { recipient_email: 'alice@x.test', subject: 'hi' } }] });

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const questionCall = { type: 'function_call', call_id: 'q1', name: 'ask_user', arguments: JSON.stringify({ question: 'Which one?', options: ['a', 'b'] }) };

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

/** Run a turn whose model output is scripted, and wait for the queue to drain. */
async function turn(botId: string, outputs: any[], trigger: any): Promise<void> {
  let i = 0;
  setModelCallForTests(async () => ({ output: outputs[Math.min(i++, outputs.length - 1)] }));
  const p = enqueue(botId, trigger);
  await p.catch(() => undefined);
  await drain([botId]);
}

const cardBody = (botId: string, seq: number) => {
  const row = db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(botId, seq) as any;
  return JSON.parse(row.body);
};

const turnOrigin = (botId: string) => (db.prepare('SELECT turn_origin FROM bots WHERE id=?').get(botId) as any).turn_origin;

/** Insert a pending self question card as the newest row of the bot's current generation. */
function seedSelfQuestionCard(botId: string, createdOffsetMs = 0) {
  const row = appendRow(botId, 'card', { type: 'card', card: 'question', question: 'Proceed?', options: ['yes', 'no'], status: 'pending', origin: 'self' });
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND seq=?').run(now() + createdOffsetMs, botId, row.seq);
  return row;
}

afterEach(async () => {
  const botIds = (db.prepare('SELECT id FROM bots').all() as any[]).map((r) => r.id);
  await drain(botIds);
  setModelCallForTests(null);
  setInboxClockForTests(null);
  setNotifyForTests(null);
  const users = db.prepare('SELECT id FROM users').all() as any[];
  for (const u of users) setPaused(u.id, false);
});

// ---------- 1. a blocked bare-slug policy row does not override an account-specific one ----------

test('policyFor: with no rule, an account row beats a blocked bare-slug row (the base decision stands)', () => {
  seed('b_ff7', 'u_ff7');
  policy('u_ff7', 'GMAIL_SEND_EMAIL', 'blocked');
  policy('u_ff7', 'GMAIL_SEND_EMAIL@work', 'needs_approval');
  assert.equal(policyFor('u_ff7', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff7' }).decision, 'ask');
  policy('u_ff7', 'GMAIL_SEND_EMAIL@work', 'always_allow');
  assert.equal(policyFor('u_ff7', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff7' }).decision, 'allow');
});

test('policyFor: an unrelated needs_approval rule still yields ask, not block', () => {
  seed('b_ff8', 'u_ff8');
  policy('u_ff8', 'GMAIL_SEND_EMAIL', 'blocked');
  policy('u_ff8', 'GMAIL_SEND_EMAIL@work', 'needs_approval');
  rule('u_ff8', 'X_UNRELATED_THING', 'needs_approval');
  assert.equal(policyFor('u_ff8', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff8' }).decision, 'ask');
});

test('policyFor: bare blocked with no account row still blocks; an account row that is blocked blocks that account', () => {
  seed('b_ff9', 'u_ff9');
  policy('u_ff9', 'GMAIL_SEND_EMAIL', 'blocked');
  assert.equal(policyFor('u_ff9', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff9' }).decision, 'block');
  policy('u_ff9', 'GMAIL_SEND_EMAIL@work', 'always_allow');
  assert.equal(policyFor('u_ff9', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff9' }).decision, 'allow');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_ff9');
  policy('u_ff9', 'GMAIL_SEND_EMAIL@work', 'blocked');
  policy('u_ff9', 'GMAIL_SEND_EMAIL', 'always_allow');
  assert.equal(policyFor('u_ff9', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall('work'), { origin: 'user', botId: 'b_ff9' }).decision, 'block');
});

// ---------- 2. an old self question card no longer captures any later typed message ----------

test('a fresh self question card that is the last row still continues with origin self', async () => {
  const cookie = login('u_ffa');
  seed('b_ffa', 'u_ffa');
  seedSelfQuestionCard('b_ffa');
  setModelCallForTests(async () => ({ output: [done] }));
  const res = await app.request('/api/bots/b_ffa/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'yes' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ffa']);
  assert.equal(turnOrigin('b_ffa'), 'self', 'the fresh card continues as a self turn');
});

test('a self card followed by another assistant message does not capture the typed text, and it is dismissed', async () => {
  const cookie = login('u_ffb');
  seed('b_ffb', 'u_ffb');
  const card = seedSelfQuestionCard('b_ffb');
  appendRow('b_ffb', 'message', { type: 'message', role: 'assistant', text: 'Something else happened.' });
  setModelCallForTests(async () => ({ output: [done] }));
  const res = await app.request('/api/bots/b_ffb/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ffb']);
  assert.equal(turnOrigin('b_ffb'), 'user', 'the typed message is an ordinary user turn');
  assert.equal(cardBody('b_ffb', card.seq).status, 'dismissed', 'the stale card is dismissed so it cannot capture later messages');
});

test('a self question card older than 30 minutes does not capture the typed text', async () => {
  const cookie = login('u_ffc');
  seed('b_ffc', 'u_ffc');
  seedSelfQuestionCard('b_ffc', -31 * 60_000);
  setModelCallForTests(async () => ({ output: [done] }));
  const res = await app.request('/api/bots/b_ffc/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'yes' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ffc']);
  assert.equal(turnOrigin('b_ffc'), 'user', 'a stale card does not continue');
});

test('a fresh self card on a paused user becomes a user turn that reaches the model', async () => {
  const cookie = login('u_ffd');
  seed('b_ffd', 'u_ffd');
  setPaused('u_ffd', true);
  const card = seedSelfQuestionCard('b_ffd');
  let reached = false;
  setModelCallForTests(async () => { reached = true; return { output: [done] }; });
  const res = await app.request('/api/bots/b_ffd/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'yes' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ffd']);
  await waitFor(() => reached);
  assert.equal(turnOrigin('b_ffd'), 'user', 'a paused user gets an ordinary user turn');
  assert.equal(cardBody('b_ffd', card.seq).status, 'dismissed');
});

test('a user question card behaves as today: a typed reply is an ordinary user message', async () => {
  const cookie = login('u_ffe');
  seed('b_ffe', 'u_ffe');
  await turn('b_ffe', [[questionCall], [done]], { type: 'user', text: 'do it' });
  const res = await app.request('/api/bots/b_ffe/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'the second one' }),
  });
  assert.equal(res.status, 200);
  await drain(['b_ffe']);
  assert.equal(turnOrigin('b_ffe'), 'user');
});

// ---------- 3. a deferred push for a snoozed item survives the tick ----------

test('the tick clears push_pending only for open items; a reopened snooze pushes again later', () => {
  const START = Date.parse('2026-03-05T10:00:00.000Z');
  const HOUR = 3_600_000;
  let t = START;
  setInboxClockForTests(() => t);
  const pushed: string[] = [];
  setNotifyForTests(async (userId) => { pushed.push(userId); });
  seed('b_ffg', 'u_ffg');
  db.prepare('INSERT INTO inbox_settings(user_id,work_start,work_end,timezone) VALUES (?,?,?,?)').run('u_ffg', '09:00', '18:00', 'UTC');

  const open = fileItem('u_ffg', { botId: 'b_ffg', kind: 'finding', title: 'Open one', dedupeKey: 'k-open' });
  const snoozed = fileItem('u_ffg', { botId: 'b_ffg', kind: 'finding', title: 'Snoozed one', dedupeKey: 'k-snoozed' });
  db.prepare("UPDATE inbox_items SET priority='urgent', push_pending=1 WHERE id IN (?,?)").run(open.item.id, snoozed.item.id);

  t = START + 24 * HOUR + 30 * 60_000; // 10:30 on 2026-03-06: window open, snooze still due
  db.prepare("UPDATE inbox_items SET status='snoozed', snoozed_until=?, updated_at=? WHERE id=?").run(t + 2 * HOUR, t, snoozed.item.id);
  inboxTick();
  assert.deepEqual(pushed, ['u_ffg'], 'the open item pushes once');
  assert.equal((db.prepare('SELECT push_pending FROM inbox_items WHERE id=?').get(open.item.id) as any).push_pending, 0, 'the open flag is cleared');
  assert.equal((db.prepare('SELECT push_pending FROM inbox_items WHERE id=?').get(snoozed.item.id) as any).push_pending, 1, 'the snoozed row keeps its flag');
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(snoozed.item.id) as any).status, 'snoozed', 'the snooze is not yet due, so it stays snoozed');

  // Later the snooze is due: the tick reopens it, and because the item is open when the push loop
  // picks the user up, the deferred push is delivered — and exactly once.
  t = START + 27 * HOUR;
  inboxTick();
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(snoozed.item.id) as any).status, 'open', 'the due snooze reopened');
  assert.deepEqual(pushed, ['u_ffg', 'u_ffg'], 'the reopened snoozed item pushes its deferred notification');
  assert.equal((db.prepare('SELECT push_pending FROM inbox_items WHERE id=?').get(snoozed.item.id) as any).push_pending, 0);
});