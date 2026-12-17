import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { appendRow, clearConversation, updateRow } from '../src/store.js';
import { describeSelfArgs, resolveApproval } from '../src/agent/loop.js';
import { setPaused, type Origin } from '../src/agent/origin.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

function seedBot(id: string, userId: string) {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
}

/** Seed an approval and its matching pending card, exactly as the agent loop stores them. */
function seedApproval(opts: { botId: string; approvalId: string; origin: Origin; args: unknown; detail?: string; status?: string }) {
  const t = now();
  const card = appendRow(opts.botId, 'card', {
    type: 'card', card: 'approval', approvalId: opts.approvalId,
    title: 'Allow B to run a command?', detail: opts.detail ?? 'stored detail', tool: 'shell', args: opts.args, status: 'pending',
    ...(opts.origin === 'user' ? {} : { origin: opts.origin }),
  });
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run(opts.approvalId, opts.botId, card.seq, 'c1', 'shell', opts.status ?? 'pending', t, opts.origin);
  return card.seq;
}

async function getApproval(cookie: string, id: string) {
  return app.request(`/api/approvals/${id}`, { headers: { cookie } });
}

afterEach(() => {
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
  db.prepare('DELETE FROM approvals').run();
});

test('GET returns the approval with its card title, tool and recomputed detail', async () => {
  const cookie = login('u_ag_own');
  seedBot('b_ag_own', 'u_ag_own');
  const args = { command: 'ls' };
  const seq = seedApproval({ botId: 'b_ag_own', approvalId: 'apr_ag_own', origin: 'user', args, detail: 'a short different string' });
  assert.equal(seq, 1);
  const res = await getApproval(cookie, 'apr_ag_own');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.id, 'apr_ag_own');
  assert.equal(approval.botId, 'b_ag_own');
  assert.equal(approval.status, 'pending');
  assert.equal(approval.origin, 'user');
  assert.equal(approval.title, 'Allow B to run a command?');
  assert.equal(approval.tool, 'shell');
  assert.equal(approval.detail, describeSelfArgs(args));
  assert.equal(approval.paused, false);
});

test('GET of another user\'s approval id is 404', async () => {
  const cookie = login('u_ag_intruder');
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ag_owner', 'u_ag_owner@example.test', 'O', now());
  seedBot('b_ag_foreign', 'u_ag_owner');
  seedApproval({ botId: 'b_ag_foreign', approvalId: 'apr_ag_foreign', origin: 'user', args: { command: 'ls' } });
  const res = await getApproval(cookie, 'apr_ag_foreign');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of an unknown id is 404', async () => {
  const cookie = login('u_ag_unknown');
  const res = await getApproval(cookie, 'apr_ag_nope');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET without a session is 401', async () => {
  const res = await app.request('/api/approvals/apr_ag_anon');
  assert.equal(res.status, 401);
});

test('GET of an approval whose row now holds a different approval\'s card is 404', async () => {
  const cookie = login('u_ag_reuse');
  seedBot('b_ag_reuse', 'u_ag_reuse');
  const seq = seedApproval({ botId: 'b_ag_reuse', approvalId: 'apr_ag_reuse_a', origin: 'user', args: { command: 'ls' } });
  updateRow('b_ag_reuse', seq, { type: 'card', card: 'approval', approvalId: 'apr_ag_reuse_b', title: 'Other?', detail: 'other', tool: 'shell', args: { command: 'rm' }, status: 'pending' });
  const res = await getApproval(cookie, 'apr_ag_reuse_a');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of an approval whose generation was cleared is 404', async () => {
  const cookie = login('u_ag_cleared');
  seedBot('b_ag_cleared', 'u_ag_cleared');
  seedApproval({ botId: 'b_ag_cleared', approvalId: 'apr_ag_cleared', origin: 'user', args: { command: 'ls' } });
  clearConversation('b_ag_cleared');
  const res = await getApproval(cookie, 'apr_ag_cleared');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of an approval whose row holds a message row is 404', async () => {
  const cookie = login('u_ag_msg');
  seedBot('b_ag_msg', 'u_ag_msg');
  const seq = seedApproval({ botId: 'b_ag_msg', approvalId: 'apr_ag_msg', origin: 'user', args: { command: 'ls' } });
  updateRow('b_ag_msg', seq, { type: 'message', role: 'assistant', text: 'hi' });
  const res = await getApproval(cookie, 'apr_ag_msg');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of an approval whose row holds a question card is 404', async () => {
  const cookie = login('u_ag_quest');
  seedBot('b_ag_quest', 'u_ag_quest');
  const seq = seedApproval({ botId: 'b_ag_quest', approvalId: 'apr_ag_quest', origin: 'user', args: { command: 'ls' } });
  updateRow('b_ag_quest', seq, { type: 'card', card: 'question', question: 'Which one?', options: ['a', 'b'], status: 'pending' });
  const res = await getApproval(cookie, 'apr_ag_quest');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET returns describeSelfArgs of nested args, not the stored truncated detail', async () => {
  const cookie = login('u_ag_nested');
  seedBot('b_ag_nested', 'u_ag_nested');
  const args = { files: ['a.txt', 'b.txt'], note: 'x'.repeat(400) };
  seedApproval({ botId: 'b_ag_nested', approvalId: 'apr_ag_nested', origin: 'user', args, detail: 'command: ls' });
  const res = await getApproval(cookie, 'apr_ag_nested');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.detail, describeSelfArgs(args));
  assert.notEqual(approval.detail, 'command: ls');
});

test('GET of an approval whose args describe longer than the limit is 404', async () => {
  const cookie = login('u_ag_big');
  seedBot('b_ag_big', 'u_ag_big');
  seedApproval({ botId: 'b_ag_big', approvalId: 'apr_ag_big', origin: 'user', args: { command: 'x'.repeat(20_001) }, detail: 'short' });
  const res = await getApproval(cookie, 'apr_ag_big');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of a self approval while paused reports paused true', async () => {
  const cookie = login('u_ag_self');
  seedBot('b_ag_self', 'u_ag_self');
  seedApproval({ botId: 'b_ag_self', approvalId: 'apr_ag_self', origin: 'self', args: { command: 'ls' } });
  setPaused('u_ag_self', true);
  const res = await getApproval(cookie, 'apr_ag_self');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.origin, 'self');
  assert.equal(approval.paused, true);
});

test('GET of a user approval while paused reports paused false', async () => {
  const cookie = login('u_ag_user');
  seedBot('b_ag_user', 'u_ag_user');
  seedApproval({ botId: 'b_ag_user', approvalId: 'apr_ag_user', origin: 'user', args: { command: 'ls' } });
  setPaused('u_ag_user', true);
  const res = await getApproval(cookie, 'apr_ag_user');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.paused, false);
});

test('GET of an approval denied through the answer route reports denied', async () => {
  const cookie = login('u_ag_deny');
  seedBot('b_ag_deny', 'u_ag_deny');
  seedApproval({ botId: 'b_ag_deny', approvalId: 'apr_ag_deny', origin: 'user', args: { command: 'ls' } });
  resolveApproval('u_ag_deny', 'apr_ag_deny', 'deny');
  const res = await getApproval(cookie, 'apr_ag_deny');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.status, 'denied');
});