import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';

const app = new Hono().route('/api', api);

const T0 = now();
const USER = 'u_tdr_a';
const OTHER = 'u_tdr_b';
db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(USER, 'a@example.test', 'A', T0);
db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(OTHER, 'b@example.test', 'B', T0);
for (const u of [USER, OTHER]) {
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${u}`, u, T0, T0 + 30 * 86_400_000);
}
db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,'Primary',1,?,?)").run('b_tdr_a', USER, T0, T0);
db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,'Primary',1,?,?)").run('b_tdr_b', OTHER, T0, T0);

function addTask(id: string, botId: string): void {
  db.prepare('INSERT OR IGNORE INTO tasks(id,bot_id,title,state,note,area,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, botId, `Task ${id}`, 'todo', '', 'none', T0, T0);
}

let draftSeq = 0;
function addDraft(taskId: string, userId: string, status: string): void {
  const id = `tdr_draft_${++draftSeq}`;
  db.prepare('INSERT INTO task_drafts(id,task_id,user_id,to_json,cc_json,bcc_json,subject,body,rev,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, taskId, userId, '["x@example.test"]', '[]', '[]', 'Subject', 'Body', 1, status, T0, T0);
}

const cookie = (u: string) => `taskbot_session=tok_${u}`;
const listTasks = async (u: string) => {
  const res = await app.request('/api/tasks', { headers: { cookie: cookie(u) } });
  assert.equal(res.status, 200);
  return ((await res.json()) as any).tasks as any[];
};

for (const t of ['tdr_a1', 'tdr_a2', 'tdr_a3', 'tdr_a4', 'tdr_a5', 'tdr_a6', 'tdr_a7', 'tdr_b1']) addTask(t, t.endsWith('_b1') ? 'b_tdr_b' : 'b_tdr_a');

addDraft('tdr_a1', USER, 'draft');
addDraft('tdr_a2', USER, 'failed');
addDraft('tdr_a3', USER, 'unknown');
addDraft('tdr_a4', USER, 'sent');
addDraft('tdr_a5', USER, 'discarded');
addDraft('tdr_a6', USER, 'sending');
addDraft('tdr_a7', OTHER, 'draft');
addDraft('tdr_b1', OTHER, 'draft');

test('GET /api/tasks carries draftReady for every task, from one draft rule', async () => {
  const tasks = await listTasks(USER);
  const byId = Object.fromEntries(tasks.map((t) => [t.id, t]));
  assert.equal(byId.tdr_a1.draftReady, true, 'a draft status counts');
  assert.equal(byId.tdr_a2.draftReady, true, 'a failed draft counts');
  assert.equal(byId.tdr_a3.draftReady, true, 'an unknown draft counts');
  assert.equal(byId.tdr_a4.draftReady, false, 'a sent draft does not count');
  assert.equal(byId.tdr_a5.draftReady, false, 'a discarded draft does not count');
  assert.equal(byId.tdr_a6.draftReady, false, 'a sending draft does not count');
  assert.equal(byId.tdr_a7.draftReady, false, "another user's draft on my task does not count");
  assert.equal(byId.tdr_b1, undefined, "another user's task is not in my list at all");
});

test('GET /api/bots/:id/tasks carries the same draftReady', async () => {
  const res = await app.request('/api/bots/b_tdr_a/tasks', { headers: { cookie: cookie(USER) } });
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(((await res.json()) as any).tasks.map((t: any) => [t.id, t]));
  assert.equal(byId.tdr_a1.draftReady, true);
  assert.equal(byId.tdr_a4.draftReady, false);
  assert.equal(byId.tdr_a7.draftReady, false, "another user's draft on my task does not count");
  const other = await app.request('/api/bots/b_tdr_b/tasks', { headers: { cookie: cookie(OTHER) } });
  assert.equal(other.status, 200);
  assert.equal(((await other.json()) as any).tasks.find((t: any) => t.id === 'tdr_b1').draftReady, true, 'the draft counts for its own user');
});