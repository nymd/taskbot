import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backfillTaskSources, db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { TOOLS } from '../src/agent/tools.js';
import { setBriefingSettings } from '../src/briefings.js';
import { runMeetingOnce, setPollMsForTests, setTranscriberForTests, stopMeetingsForTests } from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests } from '../src/meetings/llm.js';
import { setAppToolRunnerForTests } from '../src/meetings/google.js';
import { setAccountsApiForTests } from '../src/composio.js';

const DAY = 24 * 3600_000;

env.meetingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-fields-'));
env.meetingsUserEmail = 'owner@example.test';
env.meetingsToken = 'sekret';
setPollMsForTests(0);
void stopMeetingsForTests();
setAccountsApiForTests({
  async list() { return []; },
  async authorize() { throw new Error('unused'); },
  async setAlias() {},
  async remove() {},
  async refresh() { return { redirectUrl: '' }; },
});

function login(userId: string): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'A', t);
}

function makeBot(userId: string, id: string): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', 1, t, t);
}

const create = TOOLS.find((t) => t.name === 'create_task')!;
const ctxOf = (userId: string, botId: string) =>
  ({ userId, botId, enqueueBotMessage: () => false, depth: 0, origin: 'user' });
const createTask = async (userId: string, botId: string, args: any) =>
  JSON.parse((await create.impl(args, ctxOf(userId, botId))).output as string);
const taskRow = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as any;

// ---------- 1. source derived from the key ----------

test('a gmail: key stores source gmail, a gdrive: key stores source gdrive, no key stores NULL', async () => {
  login('u_tf1');
  makeBot('u_tf1', 'b_tf1');
  const g = await createTask('u_tf1', 'b_tf1', { title: 'Reply to Sam about the lease', state: 'todo', source_key: 'gmail:thr-1' });
  assert.equal(taskRow(g.task_id).source, 'gmail');
  const d = await createTask('u_tf1', 'b_tf1', { title: 'Comment on the budget doc', state: 'todo', source_key: 'gdrive:f1:c1' });
  assert.equal(taskRow(d.task_id).source, 'gdrive');
  const plain = await createTask('u_tf1', 'b_tf1', { title: 'Buy milk', state: 'todo' });
  assert.equal(taskRow(plain.task_id).source, null);
});

// ---------- 2. description cleaning and cap ----------

test('a description is one clean line capped at 600 characters; no description stores an empty string', async () => {
  login('u_tf2');
  makeBot('u_tf2', 'b_tf2');
  const messy = 'Sam\u200b sent the\n\nlease\u0000\u001b[2m  and wants\n\nan answer by Friday  ' + 'x'.repeat(700);
  const made = await createTask('u_tf2', 'b_tf2', { title: 'Reply to Sam', state: 'todo', source_key: 'gmail:thr-2', description: messy });
  const row = taskRow(made.task_id);
  assert.ok(!row.description.includes('\n') && !row.description.includes('\u200b') && !row.description.includes('\u0000'), 'no control or format characters survive');
  assert.equal(row.description, 'Sam sent the lease [2m and wants an answer by Friday ' + 'x'.repeat(600 - 'Sam sent the lease [2m and wants an answer by Friday '.length));
  assert.equal(row.description.length, 600);
  const none = await createTask('u_tf2', 'b_tf2', { title: 'Buy milk', state: 'todo' });
  assert.equal(taskRow(none.task_id).description, '');
});

// ---------- 3. due: valid and invalid ----------

test('a due date is stored as epoch ms on the user\'s wall clock; an unparseable due is ignored', async () => {
  login('u_tf3');
  makeBot('u_tf3', 'b_tf3');
  // A bare date lands on the user's midnight, not UTC midnight: Vancouver in December is UTC-8.
  setBriefingSettings('u_tf3', { timezone: 'America/Vancouver' });
  const bare = await createTask('u_tf3', 'b_tf3', { title: 'File the taxes', state: 'todo', due: '2026-12-20' });
  assert.equal(taskRow(bare.task_id).due_at, Date.parse('2026-12-20T08:00:00.000Z'));
  const withTime = await createTask('u_tf3', 'b_tf3', { title: 'Call the bank', state: 'todo', due: '2026-12-21T14:00' });
  assert.equal(taskRow(withTime.task_id).due_at, Date.parse('2026-12-21T22:00:00.000Z'));
  const bad = await createTask('u_tf3', 'b_tf3', { title: 'Do the thing', state: 'todo', due: 'next friday-ish' });
  assert.equal(taskRow(bad.task_id).due_at, null, 'an unparseable due is ignored, not an error');
  const blank = await createTask('u_tf3', 'b_tf3', { title: 'Water the plants', state: 'todo', due: '  ' });
  assert.equal(taskRow(blank.task_id).due_at, null);
  const none = await createTask('u_tf3', 'b_tf3', { title: 'Buy milk', state: 'todo' });
  assert.equal(taskRow(none.task_id).due_at, null);
});

// ---------- 4. important ----------

test('important: true is stored as 1, anything else as 0', async () => {
  login('u_tf4');
  makeBot('u_tf4', 'b_tf4');
  const yes = await createTask('u_tf4', 'b_tf4', { title: 'Answer Priya today', state: 'todo', important: true });
  assert.equal(taskRow(yes.task_id).important, 1);
  const no = await createTask('u_tf4', 'b_tf4', { title: 'Read the doc', state: 'todo', important: false });
  assert.equal(taskRow(no.task_id).important, 0);
  const none = await createTask('u_tf4', 'b_tf4', { title: 'Buy milk', state: 'todo' });
  assert.equal(taskRow(none.task_id).important, 0);
});

// ---------- 5. dedupe does not modify the existing row ----------

test('dedupe claims the key on the existing task and leaves its fields untouched', async () => {
  login('u_tf5');
  makeBot('u_tf5', 'b_tf5');
  const first = await createTask('u_tf5', 'b_tf5', { title: 'Reply to Sam', state: 'todo' });
  const before = taskRow(first.task_id);
  const again = await createTask('u_tf5', 'b_tf5', { title: 'Reply to Sam', state: 'todo', description: 'A later note', due: '2026-12-20', important: true, source_key: 'gmail:thr-5' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  const after = taskRow(first.task_id);
  assert.equal(after.description, before.description, 'the description of the existing row is not modified');
  assert.equal(after.due_at, before.due_at);
  assert.equal(after.important, before.important);
  assert.equal(after.source, before.source, 'the dedupe path does not write the source either');
  const claimed = db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get('u_tf5', 'gmail:thr-5') as any;
  assert.equal(claimed.task_id, first.task_id, 'only the key claim happens');
});

// ---------- 6. meeting insert ----------

test('a meeting action item inserts a task with source meeting and the note as description', async () => {
  login('u_tf6');
  makeBot('u_tf6', 'b_tf6');
  const START = Date.parse('2026-03-05T18:00:00.000Z');
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(START));
  const t = now();
  db.prepare('INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,title,status,attendees,speakers,segments,notes,saved,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('mtg_tf6', 'u_tf6', 'zoom', 'auto', START, START + 45 * 60_000, 'Weekly sync', 'saving', '[]', '{}', '[]',
      JSON.stringify({ title: 'Weekly sync', summary: '', decisions: [], facts: [], actionItems: [{ owner: 'A', task: 'Send the deck', due: 'Friday', mine: true, evidence: "I'll send the deck Friday" }] }),
      0, t, t);
  setTranscriberForTests({ submit: async () => {}, status: async () => ({ status: 'done' }) });
  setMeetingsLlmForTests((async () => ({})) as any);
  setAppToolRunnerForTests((async (_u: string, slug: string, args: any) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docX' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  }) as any);
  await runMeetingOnce('mtg_tf6');
  const tasks = db.prepare("SELECT * FROM tasks WHERE bot_id='b_tf6'").all() as any[];
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].source, 'meeting');
  const note = `From "Weekly sync" (${date}), due Friday: "I'll send the deck Friday"`;
  assert.equal(tasks[0].description, note.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 600));
});

// ---------- 7. startup backfill ----------

function addBareTask(id: string, botId: string, note: string | null): void {
  const t = now();
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, botId, `Task ${id}`, 'todo', note ?? '', t, t);
}

test('backfillTaskSources fills gmail, gdrive and meeting sources and a second run is a no-op', () => {
  login('u_tf7');
  makeBot('u_tf7', 'b_tf7');
  addBareTask('tf_gmail', 'b_tf7', null);
  addBareTask('tf_gdrive', 'b_tf7', null);
  addBareTask('tf_meeting', 'b_tf7', 'From "Weekly sync" (2026-03-05): "evidence"');
  addBareTask('tf_plain', 'b_tf7', null);
  db.prepare('UPDATE tasks SET source=NULL WHERE id=?').run('tf_plain');
  const claim = (id: string, key: string) =>
    db.prepare('INSERT OR IGNORE INTO task_sources(user_id,source_key,task_id,created_at) VALUES (?,?,?,?)').run('u_tf7', key, id, now());
  claim('tf_gmail', 'gmail:thr-7b:msg-7b');
  claim('tf_gdrive', 'gdrive:f7b:c7b');
  // tf_meeting keeps a NULL source on purpose: the backfill must fill it from the "From \"" note.
  backfillTaskSources();
  assert.equal(taskRow('tf_gmail').source, 'gmail', 'a key with a gmail: prefix gives gmail');
  assert.equal(taskRow('tf_gdrive').source, 'gdrive', 'a key with a gdrive: prefix gives gdrive');
  assert.equal(taskRow('tf_meeting').source, 'meeting', 'a From-" note gives meeting');
  assert.equal(taskRow('tf_plain').source, null, 'a task with no key and no meeting note stays NULL');
  backfillTaskSources();
  assert.equal(taskRow('tf_gmail').source, 'gmail');
  assert.equal(taskRow('tf_gdrive').source, 'gdrive');
  assert.equal(taskRow('tf_plain').source, null, 'a second run changes nothing');
  // A non-NULL source is never overwritten, even by a later run.
  db.prepare("UPDATE tasks SET source='gdrive' WHERE id='tf_gmail'").run();
  backfillTaskSources();
  assert.equal(taskRow('tf_gmail').source, 'gdrive', 'a set source is never overwritten');
  // A source filled by an earlier run is also safe from the next run.
  db.prepare("UPDATE tasks SET source='gdrive' WHERE id='tf_gdrive'").run();
  backfillTaskSources();
  assert.equal(taskRow('tf_gdrive').source, 'gdrive', 'a filled source is never overwritten');
});