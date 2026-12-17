import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { appendRow } from '../src/store.js';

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

/** Seed an approval with a card body; the card carries no args key when opts.args is omitted. */
function seedApproval(opts: { botId: string; approvalId: string; args?: unknown; detail?: string }) {
  const t = now();
  const body: Record<string, unknown> = {
    type: 'card', card: 'approval', approvalId: opts.approvalId,
    title: 'Allow B to run a command?', detail: opts.detail ?? 'stored detail', tool: 'shell', status: 'pending',
  };
  if (opts.args !== undefined) body.args = opts.args;
  const card = appendRow(opts.botId, 'card', body);
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run(opts.approvalId, opts.botId, card.seq, 'c1', 'shell', 'pending', t, 'user');
  return card.seq;
}

async function getApproval(cookie: string, id: string) {
  return app.request(`/api/approvals/${id}`, { headers: { cookie } });
}

afterEach(() => {
  db.prepare('DELETE FROM approvals').run();
});

test('GET of an approval whose card row has no args key is 404', async () => {
  const cookie = login('u_ag_noargs');
  seedBot('b_ag_noargs', 'u_ag_noargs');
  seedApproval({ botId: 'b_ag_noargs', approvalId: 'apr_ag_noargs' });
  const res = await getApproval(cookie, 'apr_ag_noargs');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not found');
});

test('GET of an approval whose card row has args returns 200', async () => {
  const cookie = login('u_ag_withargs');
  seedBot('b_ag_withargs', 'u_ag_withargs');
  seedApproval({ botId: 'b_ag_withargs', approvalId: 'apr_ag_withargs', args: { a: 1 } });
  const res = await getApproval(cookie, 'apr_ag_withargs');
  assert.equal(res.status, 200);
  const { approval } = await res.json() as any;
  assert.equal(approval.id, 'apr_ag_withargs');
});