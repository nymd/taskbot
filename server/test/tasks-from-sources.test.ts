import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { api } from '../src/routes.js';
import { inboxApi } from '../src/inbox.js';
import { TOOLS, strictReadOnly } from '../src/agent/tools.js';
import { setAccountsApiForTests, setComposioExecuteForTests } from '../src/composio.js';
import { setPaused, setSelfEnqueue } from '../src/agent/origin.js';
import { enqueueSelfTurn, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { setScanItemsForTests, runScan } from '../src/scanner.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const app = new Hono().route('/api', api).route('/api/inbox', inboxApi);
const DAY = 24 * 3600_000;

const ctxOf = (userId: string, botId: string, origin: 'user' | 'self' = 'user') =>
  ({ userId, botId, enqueueBotMessage: () => false, depth: 0, origin });

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'A', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * DAY);
  return `grokbot_session=tok_${userId}`;
}

function makeBot(userId: string, id: string, primary = 1): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', primary, t, t);
}

const create = TOOLS.find((t) => t.name === 'create_task')!;
const update = TOOLS.find((t) => t.name === 'update_task')!;
const createTask = async (userId: string, botId: string, args: any, origin: 'user' | 'self' = 'user') =>
  JSON.parse((await create.impl(args, ctxOf(userId, botId, origin))).output as string);

const taskCount = (userId: string) =>
  (db.prepare('SELECT count(*) AS n FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=?').get(userId) as any).n as number;

setAccountsApiForTests({
  async list() { return []; },
  async authorize() { throw new Error('unused'); },
  async setAlias() {},
  async remove() {},
  async refresh() { throw new Error('unused'); },
});

after(() => {
  setComposioExecuteForTests(null);
  setComposioToolsForTests(null);
  setModelCallForTests(null);
  setContextTokensForTests(undefined);
  setAccountsApiForTests(null);
  setScanItemsForTests(null);
  setSelfEnqueue(null);
});

// ---------- 1. source_key dedupe ----------

test('create with source_key twice gives one row', async () => {
  login('u_sk1');
  makeBot('u_sk1', 'b_sk1');
  const first = await createTask('u_sk1', 'b_sk1', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-1' });
  assert.ok(first.task_id);
  const again = await createTask('u_sk1', 'b_sk1', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-1' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(taskCount('u_sk1'), 1);
});

test('the same key after the task is set done gives no new row', async () => {
  login('u_sk2');
  makeBot('u_sk2', 'b_sk2');
  const first = await createTask('u_sk2', 'b_sk2', { title: 'Review the budget', state: 'todo', area: 'work', source_key: 'gmail:thr-2' });
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const again = await createTask('u_sk2', 'b_sk2', { title: 'Review the budget', state: 'todo', area: 'work', source_key: 'gmail:thr-2' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(again.state, 'done');
  assert.equal(taskCount('u_sk2'), 1);
});

test('deleting the task row keeps the key claimed: create again inserts nothing', async () => {
  login('u_sk3');
  makeBot('u_sk3', 'b_sk3');
  const first = await createTask('u_sk3', 'b_sk3', { title: 'Call the bank', state: 'todo', area: 'personal', source_key: 'gdrive:f1:c1' });
  db.prepare('DELETE FROM tasks WHERE id=?').run(first.task_id);
  assert.equal(taskCount('u_sk3'), 0);
  const again = await createTask('u_sk3', 'b_sk3', { title: 'Call the bank', state: 'todo', area: 'personal', source_key: 'gdrive:f1:c1' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(again.state, 'done', 'a deleted task reports its state as done');
  assert.equal(taskCount('u_sk3'), 0, 'no new row was inserted');
});

test('the same key from another bot of the same user gives no new row', async () => {
  login('u_sk4');
  makeBot('u_sk4', 'b_sk4a');
  makeBot('u_sk4', 'b_sk4b');
  const first = await createTask('u_sk4', 'b_sk4a', { title: 'Approve the invoice', state: 'todo', area: 'work', source_key: 'gmail:thr-4' });
  const again = await createTask('u_sk4', 'b_sk4b', { title: 'Approve the invoice', state: 'todo', area: 'work', source_key: 'gmail:thr-4' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(taskCount('u_sk4'), 1);
});

test('the same key for another user does insert', async () => {
  login('u_sk5');
  makeBot('u_sk5', 'b_sk5');
  login('u_sk6');
  makeBot('u_sk6', 'b_sk6');
  const first = await createTask('u_sk5', 'b_sk5', { title: 'Reply to Sam', state: 'todo', area: 'personal', source_key: 'gmail:thr-5' });
  const other = await createTask('u_sk6', 'b_sk6', { title: 'Reply to Sam', state: 'todo', area: 'personal', source_key: 'gmail:thr-5' });
  assert.ok(other.task_id);
  assert.notEqual(other.task_id, first.task_id);
  assert.equal(taskCount('u_sk6'), 1);
});

test('the keyless title dedupe stays per bot: two bots each keep their own "Buy milk"', async () => {
  login('u_sk5b');
  makeBot('u_sk5b', 'b_sk5b1');
  makeBot('u_sk5b', 'b_sk5b2');
  const one = await createTask('u_sk5b', 'b_sk5b1', { title: 'Buy milk', state: 'todo' });
  const two = await createTask('u_sk5b', 'b_sk5b2', { title: 'Buy milk', state: 'todo' });
  assert.ok(one.task_id);
  assert.ok(two.task_id);
  assert.notEqual(two.task_id, one.task_id, 'another bot of the same user is not blocked by this bot\'s open todo');
  assert.equal(taskCount('u_sk5b'), 2);
});

// ---------- 2. source_key composes with the title dedupe ----------

test('a keyless todo of the same title is claimed instead of inserting a second task', async () => {
  login('u_sk7');
  makeBot('u_sk7', 'b_sk7');
  const keyless = await createTask('u_sk7', 'b_sk7', { title: 'Reply to Sam', state: 'todo', area: 'personal' });
  const keyed = await createTask('u_sk7', 'b_sk7', { title: 'Reply to Sam', state: 'todo', area: 'personal', source_key: 'gmail:thr-7' });
  assert.equal(keyed.already, true);
  assert.equal(keyed.id, keyless.task_id);
  assert.equal(taskCount('u_sk7'), 1, 'no second task was inserted');
  const claimed = db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get('u_sk7', 'gmail:thr-7') as any;
  assert.equal(claimed.task_id, keyless.task_id);
});

test('a keyless task marked done no longer absorbs a new key, and the same key again gives no new row', async () => {
  login('u_sk8');
  makeBot('u_sk8', 'b_sk8');
  const keyless = await createTask('u_sk8', 'b_sk8', { title: 'Book the dentist', state: 'todo', area: 'personal' });
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', keyless.task_id);
  const keyed = await createTask('u_sk8', 'b_sk8', { title: 'Book the dentist', state: 'todo', area: 'personal', source_key: 'gmail:thr-8' });
  assert.ok(keyed.task_id);
  assert.notEqual(keyed.task_id, keyless.task_id, 'a done keyless task does not absorb the key');
  const claimed = db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get('u_sk8', 'gmail:thr-8') as any;
  assert.equal(claimed.task_id, keyed.task_id);
  const again = await createTask('u_sk8', 'b_sk8', { title: 'Book the dentist', state: 'todo', area: 'personal', source_key: 'gmail:thr-8' });
  assert.equal(again.already, true);
  assert.equal(again.id, keyed.task_id);
  assert.equal(taskCount('u_sk8'), 2, 'only the one keyed task was added');
});

test('a same-titled task that already has a different key gets a new task', async () => {
  login('u_sk9');
  makeBot('u_sk9', 'b_sk9');
  const first = await createTask('u_sk9', 'b_sk9', { title: 'Reply to Sam', state: 'todo', area: 'personal', source_key: 'gmail:thr-9a' });
  const second = await createTask('u_sk9', 'b_sk9', { title: 'Reply to Sam', state: 'todo', area: 'personal', source_key: 'gmail:thr-9b' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id, 'two threads can both be "Reply to Sam"');
  assert.equal(taskCount('u_sk9'), 2);
});

// ---------- 3. no source_key behaves as before ----------

test('create_task without source_key behaves as before', async () => {
  login('u_sk10');
  makeBot('u_sk10', 'b_sk10');
  const first = await createTask('u_sk10', 'b_sk10', { title: 'Buy milk' });
  assert.ok(first.task_id);
  assert.equal(first.already, undefined);
  const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(first.task_id) as any;
  assert.equal(row.state, 'working');
  assert.equal(row.area, null);
  const again = await createTask('u_sk10', 'b_sk10', { title: '  Buy Milk\n', state: 'todo' });
  assert.equal(again.task_id, first.task_id, 'the title dedupe still applies');
  const claimed = db.prepare('SELECT count(*) AS n FROM task_sources WHERE user_id=?').get('u_sk10') as any;
  assert.equal(claimed.n, 0, 'nothing is claimed without a source_key');
  const blank = await createTask('u_sk10', 'b_sk10', { title: 'Other', state: 'todo', source_key: '   ' });
  assert.ok(blank.task_id);
  assert.equal((db.prepare('SELECT count(*) AS n FROM task_sources WHERE user_id=?').get('u_sk10') as any).n, 0, 'a blank key claims nothing');
});

test('a source_key with no state is stored as todo', async () => {
  login('u_sk11a');
  makeBot('u_sk11a', 'b_sk11a');
  const out = await createTask('u_sk11a', 'b_sk11a', { title: 'Review the contract', source_key: 'gdrive:f9:c9' });
  assert.ok(out.task_id);
  const row = db.prepare('SELECT state FROM tasks WHERE id=?').get(out.task_id) as any;
  assert.equal(row.state, 'todo');
  const claimed = db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get('u_sk11a', 'gdrive:f9:c9') as any;
  assert.equal(claimed.task_id, out.task_id);
});

test('a too-long source_key is refused with a message, not treated as no key', async () => {
  login('u_sk11');
  makeBot('u_sk11', 'b_sk11');
  const long = 'x'.repeat(301);
  const out = await create.impl({ title: 'Thing', state: 'todo', source_key: long }, ctxOf('u_sk11', 'b_sk11')) as any;
  assert.ok(typeof out.output === 'string' && out.output.includes('300'), 'the model is told: ' + out.output);
  assert.equal(taskCount('u_sk11'), 0, 'no task is created for a refused key');
  assert.equal((db.prepare('SELECT count(*) AS n FROM task_sources WHERE user_id=?').get('u_sk11') as any).n, 0);
});

// ---------- 4. note cleaning ----------

test('a self-origin update_task note is stored as one clean line', async () => {
  login('u_sk11n');
  makeBot('u_sk11n', 'b_sk11n');
  const made = await createTask('u_sk11n', 'b_sk11n', { title: 'File the tax return', state: 'todo' });
  await update.impl({ task_id: made.task_id, state: 'working', note: 'Sam\u200b sent the\n\nnumbers\u0000  ' + 'y'.repeat(200) }, ctxOf('u_sk11n', 'b_sk11n', 'self'));
  const selfRow = db.prepare('SELECT note FROM tasks WHERE id=?').get(made.task_id) as any;
  assert.equal(selfRow.note, 'Sam sent the numbers ' + 'y'.repeat(120 - 'Sam sent the numbers '.length));
  assert.ok(selfRow.note.length <= 120);
  assert.ok(!selfRow.note.includes('\n') && !selfRow.note.includes('\u200b') && !selfRow.note.includes('\u0000'));
  await update.impl({ task_id: made.task_id, state: 'working', note: 'typed by the\nuser' }, ctxOf('u_sk11n', 'b_sk11n', 'user'));
  const userRow = db.prepare('SELECT note FROM tasks WHERE id=?').get(made.task_id) as any;
  assert.equal(userRow.note, 'typed by the\nuser', 'a user-origin note is stored as typed');
});

// ---------- 5. title cleaning ----------

test('a sourced title is stored as one clean line, capped at 120 characters', async () => {
  login('u_sk12');
  makeBot('u_sk12', 'b_sk12');
  const messy = 'Reply to Sam\u200b\nabout the\u0000lease\u001b[2m  and\n\nsign  ' + 'x'.repeat(200);
  const out = await createTask('u_sk12', 'b_sk12', { title: messy, state: 'todo', area: 'work', source_key: 'gmail:thr-12' });
  const row = db.prepare('SELECT title FROM tasks WHERE id=?').get(out.task_id) as any;
  assert.equal(row.title, 'Reply to Sam about the lease [2m and sign ' + 'x'.repeat(120 - 'Reply to Sam about the lease [2m and sign '.length), 'the ESC leaves only its printable [2m text');
  assert.ok(row.title.length <= 120);
  assert.ok(!row.title.includes('\n') && !row.title.includes('\u200b') && !row.title.includes('\u0000') && !row.title.includes('\u001b'), 'no control or format characters survive');
});

test('a self-origin title without a key is cleaned too; a user-origin title without a key is kept', async () => {
  login('u_sk13');
  makeBot('u_sk13', 'b_sk13');
  const selfMade = await createTask('u_sk13', 'b_sk13', { title: 'Call Mom\n\nnow', state: 'todo' }, 'self');
  const selfRow = db.prepare('SELECT title FROM tasks WHERE id=?').get(selfMade.task_id) as any;
  assert.equal(selfRow.title, 'Call Mom now');
  const userMade = await createTask('u_sk13', 'b_sk13', { title: 'Call Dad\n\nnow', state: 'todo' }, 'user');
  const userRow = db.prepare('SELECT title FROM tasks WHERE id=?').get(userMade.task_id) as any;
  assert.equal(userRow.title, 'Call Dad\n\nnow', 'an ordinary user-origin title is stored as typed');
});

// ---------- 5. the scan text ----------

test('the scan text names Gmail and Drive comments and both key formats', async () => {
  login('u_sk14');
  makeBot('u_sk14', 'b_sk14');
  setAccountsApiForTests({
    async list() { return [{ id: 'ca_1', toolkit: { slug: 'gmail' }, alias: null, status: 'ACTIVE' }]; },
    async authorize() { throw new Error('unused'); },
    async setAlias() {},
    async remove() {},
    async refresh() { throw new Error('unused'); },
  });
  setScanItemsForTests(() => []);
  const calls: { botId: string; text: string }[] = [];
  setSelfEnqueue((botId, text) => { calls.push({ botId, text }); return true; });
  const started = await runScan('u_sk14', { manual: true });
  assert.equal(started, true);
  const text = calls[0].text;
  assert.ok(text.includes('Gmail'));
  assert.ok(text.includes('Drive'));
  assert.ok(text.includes('gmail:<thread id>'));
  assert.ok(text.includes('gdrive:<file id>:<comment id>'));
  assert.ok(text.includes('GOOGLEDRIVE_LIST_COMMENTS'));
  assert.ok(text.includes('COMPOSIO_SEARCH_TOOLS'));
  assert.ok(text.includes('COMPOSIO_MULTI_EXECUTE_TOOL'));
  setScanItemsForTests(null);
  setSelfEnqueue(null);
});

// ---------- 6. read-only slugs ----------

test('strictReadOnly accepts GOOGLEDRIVE_LIST_COMMENTS', () => {
  assert.equal(strictReadOnly('GOOGLEDRIVE_LIST_COMMENTS'), true);
  assert.equal(strictReadOnly('GOOGLEDRIVE_LIST_COMMENTS'.toLowerCase()), true);
});

// ---------- 7. a real self-origin turn end to end ----------

function seedSelf(id: string) {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', 1, t, t);
  return userId;
}

const doneMsg = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };

/** Wait for `check`, bounded so a broken test fails instead of hanging. */
async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.ok(check(), 'the condition never became true');
}

/** Run the test script with email sends off (the test script sets ALLOW_EMAIL_SEND=1) so the run proves a
 *  scan works under drafts-only, then restore the flag whatever the test does. */
async function withEmailSendsOff(run: () => Promise<void>): Promise<void> {
  const had = process.env.ALLOW_EMAIL_SEND;
  delete process.env.ALLOW_EMAIL_SEND;
  try {
    await run();
  } finally {
    if (had === undefined) delete process.env.ALLOW_EMAIL_SEND;
    else process.env.ALLOW_EMAIL_SEND = had;
  }
}

test('a self turn with a read-only Gmail fetch and Drive comments batch and create_task needs no approval and the task lands', async () => {
  await withEmailSendsOff(async () => {
    setComposioToolsForTests(async () => []);
    setContextTokensForTests(null);
    setSelfEnqueue(enqueueSelfTurn);
    const botId = 'b_src_self1';
    const userId = seedSelf(botId);
    setAccountsApiForTests({
      async list() { return [{ id: 'ca_1', toolkit: { slug: 'googledrive' }, alias: null, status: 'ACTIVE' }]; },
      async authorize() { throw new Error('unused'); },
      async setAlias() {},
      async remove() {},
      async refresh() { throw new Error('unused'); },
    });
    const executed: { name: string; args: any }[] = [];
    setComposioExecuteForTests(async (_u, name, args) => {
      executed.push({ name, args });
      if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
        const slugs = ((args?.tools ?? []) as any[]).map((t) => t?.tool_slug);
        if (slugs.includes('GOOGLEDRIVE_LIST_COMMENTS')) return { data: { results: [{ tool_slug: 'GOOGLEDRIVE_LIST_COMMENTS', index: 0, comments: [{ id: 'c1', isResolved: false }] }] }, resultType: 'completed' };
        return { data: { results: [{ tool_slug: 'GMAIL_FETCH_EMAILS', index: 0, threads: [] }] }, resultType: 'completed' };
      }
      return { data: {}, resultType: 'completed' };
    });

    const gmailCall = {
      type: 'function_call',
      call_id: 'c0',
      name: 'COMPOSIO_MULTI_EXECUTE_TOOL',
      arguments: JSON.stringify({ tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', account: 'work', arguments: { q: 'newer_than:7d -category:promotions -category:social', max_results: 25 } }] }),
    };
    const multiCall = {
      type: 'function_call',
      call_id: 'c1',
      name: 'COMPOSIO_MULTI_EXECUTE_TOOL',
      arguments: JSON.stringify({ tools: [{ tool_slug: 'GOOGLEDRIVE_LIST_COMMENTS', account: 'work', arguments: { file_id: 'file1', fields: 'comments(id,resolved,replies,author)' } }] }),
    };
    const taskCall = {
      type: 'function_call',
      call_id: 'c2',
      name: 'create_task',
      arguments: JSON.stringify({ title: 'Reply to Priya\n\non the budget doc', state: 'todo', area: 'work', source_key: 'gdrive:file1:c1' }),
    };
    let step = 0;
    setModelCallForTests(async () => { step++; return { output: step === 1 ? [gmailCall] : step === 2 ? [multiCall] : step === 3 ? [taskCall] : [doneMsg] }; });

    const ok = enqueueSelfTurn(botId, '[proactive scan] drive check');
    assert.equal(ok, true);
    await waitFor(() => !isBotBusy(botId));
    await waitFor(() => !db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId));

    assert.equal(executed.length, 2, 'both multi-executes ran without asking');
    assert.ok(executed.every((e) => JSON.stringify(e.args.tools ?? []).includes('GMAIL_FETCH_EMAILS') || JSON.stringify(e.args.tools ?? []).includes('GOOGLEDRIVE_LIST_COMMENTS')));
    const approvals = (db.prepare('SELECT * FROM approvals WHERE bot_id=?').all(botId) as any[]);
    assert.equal(approvals.length, 0, 'no approval was created');

    const login2 = login(userId);
    const res = await app.request('/api/tasks', { headers: { cookie: login2 } });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    const rowsDb = db.prepare('SELECT id,title,state FROM tasks WHERE bot_id=?').all(botId);
    assert.equal(body.tasks.length, 1, 'the task is listed: ' + JSON.stringify(body) + ' rows=' + JSON.stringify(rowsDb));
    assert.equal(body.tasks[0].title, 'Reply to Priya on the budget doc');
    assert.equal(body.tasks[0].state, 'todo');
    assert.equal(body.tasks[0].area, 'work');
    const claimed = db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get(userId, 'gdrive:file1:c1') as any;
    assert.equal(claimed.task_id, body.tasks[0].id);

    for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await waitFor(() => !isBotBusy(b.id));
    setModelCallForTests(null);
    setComposioExecuteForTests(null);
    setComposioToolsForTests(null);
    setSelfEnqueue(null);
  });
});
