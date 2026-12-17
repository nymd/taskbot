import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { TOOLS } from '../src/agent/tools.js';

const ctxOf = (userId: string, botId: string) =>
  ({ userId, botId, enqueueBotMessage: () => false, depth: 0, origin: 'user' as const });

function login(userId: string): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'A', t);
}

function makeBot(userId: string, id: string): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', 1, t, t);
}

const create = TOOLS.find((t) => t.name === 'create_task')!;
const createTask = async (userId: string, botId: string, args: any) =>
  JSON.parse((await create.impl(args, ctxOf(userId, botId))).output as string);

const taskCount = (userId: string) =>
  (db.prepare('SELECT count(*) AS n FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=?').get(userId) as any).n as number;

const claimOf = (userId: string, key: string) =>
  (db.prepare('SELECT task_id FROM task_sources WHERE user_id=? AND source_key=?').get(userId, key) as { task_id: string } | undefined)?.task_id;

// ---------- Gmail: thread:<message id> keys ----------

test('gmail: same thread and message twice gives one task', async () => {
  login('u_t1'); makeBot('u_t1', 'b_t1');
  const first = await createTask('u_t1', 'b_t1', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-1:m1' });
  assert.ok(first.task_id);
  const again = await createTask('u_t1', 'b_t1', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-1:m1' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(taskCount('u_t1'), 1);
  assert.equal(claimOf('u_t1', 'gmail:thr-1:m1'), first.task_id);
});

test('gmail: a new message while the task is open makes no new task and claims its key', async () => {
  login('u_t2'); makeBot('u_t2', 'b_t2');
  const first = await createTask('u_t2', 'b_t2', { title: 'Review the budget', state: 'todo', area: 'work', source_key: 'gmail:thr-2:m1' });
  assert.equal(claimOf('u_t2', 'gmail:thr-2'), first.task_id, 'the thread key is claimed alongside the message key');
  const second = await createTask('u_t2', 'b_t2', { title: 'Follow up on the budget numbers', state: 'todo', area: 'work', source_key: 'gmail:thr-2:m2' });
  assert.equal(second.already, true);
  assert.equal(second.id, first.task_id);
  assert.equal(taskCount('u_t2'), 1, 'one open task per thread');
  assert.equal(claimOf('u_t2', 'gmail:thr-2:m2'), first.task_id, 'the new key is recorded against the open task');
  const same = await createTask('u_t2', 'b_t2', { title: 'Follow up on the budget numbers', state: 'todo', area: 'work', source_key: 'gmail:thr-2:m2' });
  assert.equal(same.already, true);
  assert.equal(same.id, first.task_id);
});

test('gmail: a new message after the task is done makes a new task that claims both keys', async () => {
  login('u_t3'); makeBot('u_t3', 'b_t3');
  const first = await createTask('u_t3', 'b_t3', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-3:m1' });
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const second = await createTask('u_t3', 'b_t3', { title: 'Approve the renewal', state: 'todo', area: 'personal', source_key: 'gmail:thr-3:m2' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id, 'a done task does not absorb the new ask');
  assert.equal(second.already, undefined);
  assert.equal(taskCount('u_t3'), 2);
  assert.equal(claimOf('u_t3', 'gmail:thr-3:m2'), second.task_id);
});

test('gmail: a new message after the task row is deleted makes a new task', async () => {
  login('u_t4'); makeBot('u_t4', 'b_t4');
  const first = await createTask('u_t4', 'b_t4', { title: 'Call the bank', state: 'todo', area: 'personal', source_key: 'gmail:thr-4:m1' });
  db.prepare('DELETE FROM tasks WHERE id=?').run(first.task_id);
  assert.equal(taskCount('u_t4'), 0);
  const second = await createTask('u_t4', 'b_t4', { title: 'Confirm the transfer', state: 'todo', area: 'personal', source_key: 'gmail:thr-4:m2' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id);
  assert.equal(second.already, undefined);
  assert.equal(taskCount('u_t4'), 1);
  assert.equal(claimOf('u_t4', 'gmail:thr-4:m2'), second.task_id);
});

test('gmail: the OLD message again after done still gives the done task, no new task', async () => {
  login('u_t5'); makeBot('u_t5', 'b_t5');
  const first = await createTask('u_t5', 'b_t5', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-5:m1' });
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const again = await createTask('u_t5', 'b_t5', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-5:m1' });
  assert.equal(again.already, true, 'the exact key stays claimed to the same task');
  assert.equal(again.id, first.task_id);
  assert.equal(again.state, 'done');
  assert.equal(taskCount('u_t5'), 1);
});

test('gmail: a two-part thread key still works alongside three-part keys', async () => {
  login('u_t6'); makeBot('u_t6', 'b_t6');
  const threadKey = await createTask('u_t6', 'b_t6', { title: 'Fix the deck', state: 'todo', area: 'work', source_key: 'gmail:thr-6' });
  assert.ok(threadKey.task_id);
  const again = await createTask('u_t6', 'b_t6', { title: 'Fix the deck', state: 'todo', area: 'work', source_key: 'gmail:thr-6' });
  assert.equal(again.already, true);
  assert.equal(again.id, threadKey.task_id);
  assert.equal(taskCount('u_t6'), 1, 'a thread key with no message part is a single key');
  const sameKeyAnotherTitle = await createTask('u_t6', 'b_t6', { title: 'Sign the deck', state: 'todo', area: 'work', source_key: 'gmail:thr-6' });
  assert.equal(sameKeyAnotherTitle.already, true, 'an exact key match comes before title dedupe');
  assert.equal(sameKeyAnotherTitle.id, threadKey.task_id);
  assert.equal(taskCount('u_t6'), 1);
});

test('gmail: a three-part key on an unclaimed thread inserts its own task', async () => {
  login('u_t7'); makeBot('u_t7', 'b_t7');
  const out = await createTask('u_t7', 'b_t7', { title: 'Answer the RFP', state: 'todo', area: 'work', source_key: 'gmail:thr-7:m9' });
  assert.ok(out.task_id);
  assert.equal(out.already, undefined);
  assert.equal(taskCount('u_t7'), 1);
  assert.equal(claimOf('u_t7', 'gmail:thr-7:m9'), out.task_id);
  assert.equal(claimOf('u_t7', 'gmail:thr-7'), out.task_id, 'the thread key is claimed alongside');
});

// ---------- legacy two-part claims from before message ids joined the keys ----------

const legacyOf = (userId: string, key: string) =>
  (db.prepare('SELECT legacy FROM task_sources WHERE user_id=? AND source_key=?').get(userId, key) as { legacy: number } | undefined)?.legacy;

test('legacy: a rescan with a three-part key over a done legacy claim makes no new task', async () => {
  login('u_t13'); makeBot('u_t13', 'b_t13');
  // An old database: the two-part claim and the task it owns predate the legacy column.
  const first = await createTask('u_t13', 'b_t13', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-13' });
  assert.ok(first.task_id);
  db.prepare('UPDATE task_sources SET legacy=1 WHERE user_id=? AND source_key=?').run('u_t13', 'gmail:thr-13');
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  // The rescan finds the message that started the task again: the legacy base claim absorbs it.
  const rescan = await createTask('u_t13', 'b_t13', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-13:m1' });
  assert.equal(rescan.already, true, 'a legacy base claim reports the old task whatever its state');
  assert.equal(rescan.id, first.task_id);
  assert.equal(rescan.state, 'done');
  assert.equal(taskCount('u_t13'), 1, 'no new task for a request the user already handled');
  assert.equal(claimOf('u_t13', 'gmail:thr-13:m1'), first.task_id, 'the new key is recorded against the old task');
  assert.equal(legacyOf('u_t13', 'gmail:thr-13'), 0, 'the legacy marker is retired');
});

test('legacy: the next new message after the rescan makes a new task that takes the base claim', async () => {
  login('u_t14'); makeBot('u_t14', 'b_t14');
  const first = await createTask('u_t14', 'b_t14', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-14' });
  db.prepare('UPDATE task_sources SET legacy=1 WHERE user_id=? AND source_key=?').run('u_t14', 'gmail:thr-14');
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const rescan = await createTask('u_t14', 'b_t14', { title: 'Reply to Sam about the lease', state: 'todo', area: 'personal', source_key: 'gmail:thr-14:m1' });
  assert.equal(rescan.already, true);
  assert.equal(rescan.id, first.task_id);
  // A genuinely new ask in the thread: a new task, and the base claim moves to it.
  const second = await createTask('u_t14', 'b_t14', { title: 'Approve the renewal', state: 'todo', area: 'personal', source_key: 'gmail:thr-14:m2' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id);
  assert.equal(second.already, undefined);
  assert.equal(taskCount('u_t14'), 2);
  assert.equal(claimOf('u_t14', 'gmail:thr-14'), second.task_id, 'the base claim points at the new task');
});

test('gdrive: a three-part comment key over a done legacy comment claim makes no new task', async () => {
  login('u_t15'); makeBot('u_t15', 'b_t15');
  const first = await createTask('u_t15', 'b_t15', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1' });
  db.prepare('UPDATE task_sources SET legacy=1 WHERE user_id=? AND source_key=?').run('u_t15', 'gdrive:f1:c1');
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const rescan = await createTask('u_t15', 'b_t15', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.equal(rescan.already, true);
  assert.equal(rescan.id, first.task_id);
  assert.equal(taskCount('u_t15'), 1);
  assert.equal(claimOf('u_t15', 'gdrive:f1:c1:r1'), first.task_id);
  assert.equal(legacyOf('u_t15', 'gdrive:f1:c1'), 0);
});

test('gdrive: a three-part comment key with no legacy marker still follows the open-task rule', async () => {
  login('u_t16'); makeBot('u_t16', 'b_t16');
  const first = await createTask('u_t16', 'b_t16', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.equal(legacyOf('u_t16', 'gdrive:f1:c1'), 0, 'a base claim made now is not legacy');
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const second = await createTask('u_t16', 'b_t16', { title: 'Explain the projection model', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r2' });
  assert.ok(second.task_id, 'a non-legacy done base claim does not absorb the new ask');
  assert.equal(claimOf('u_t16', 'gdrive:f1:c1'), second.task_id, 'the base claim moves to the new task');
});

// ---------- Drive: file:<comment id>:<reply id> keys ----------

test('gdrive: same file, comment and reply twice gives one task', async () => {
  login('u_t8'); makeBot('u_t8', 'b_t8');
  const first = await createTask('u_t8', 'b_t8', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.ok(first.task_id);
  const again = await createTask('u_t8', 'b_t8', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(taskCount('u_t8'), 1);
  assert.equal(claimOf('u_t8', 'gdrive:f1:c1:r1'), first.task_id);
});

test('gdrive: a new reply while the task is open makes no new task', async () => {
  login('u_t9'); makeBot('u_t9', 'b_t9');
  const first = await createTask('u_t9', 'b_t9', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.equal(claimOf('u_t9', 'gdrive:f1:c1'), first.task_id, 'the comment key is claimed alongside the reply key');
  const second = await createTask('u_t9', 'b_t9', { title: 'Fix the chart axis too', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r2' });
  assert.equal(second.already, true);
  assert.equal(second.id, first.task_id);
  assert.equal(taskCount('u_t9'), 1);
  assert.equal(claimOf('u_t9', 'gdrive:f1:c1:r2'), first.task_id);
});

test('gdrive: a new reply after done makes a new task; the old reply stays with the done one', async () => {
  login('u_t10'); makeBot('u_t10', 'b_t10');
  const first = await createTask('u_t10', 'b_t10', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  db.prepare('UPDATE tasks SET state=? WHERE id=?').run('done', first.task_id);
  const second = await createTask('u_t10', 'b_t10', { title: 'Explain the projection model', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r2' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id);
  assert.equal(second.already, undefined);
  assert.equal(taskCount('u_t10'), 2);
  assert.equal(claimOf('u_t10', 'gdrive:f1:c1:r2'), second.task_id);
  const old = await createTask('u_t10', 'b_t10', { title: 'Fix the chart', state: 'todo', area: 'work', source_key: 'gdrive:f1:c1:r1' });
  assert.equal(old.already, true);
  assert.equal(old.id, first.task_id);
  assert.equal(taskCount('u_t10'), 2, 'the old reply adds nothing');
});

test('gdrive: a new reply after the task row is deleted makes a new task', async () => {
  login('u_t11'); makeBot('u_t11', 'b_t11');
  const first = await createTask('u_t11', 'b_t11', { title: 'Review clause 4', state: 'todo', area: 'work', source_key: 'gdrive:f2:c2:r1' });
  db.prepare('DELETE FROM tasks WHERE id=?').run(first.task_id);
  assert.equal(taskCount('u_t11'), 0);
  const second = await createTask('u_t11', 'b_t11', { title: 'Answer the new comment', state: 'todo', area: 'work', source_key: 'gdrive:f2:c2:r2' });
  assert.ok(second.task_id);
  assert.notEqual(second.task_id, first.task_id);
  assert.equal(second.already, undefined);
  assert.equal(taskCount('u_t11'), 1);
});

test('gdrive: a three-part comment key with no reply part still works', async () => {
  login('u_t12'); makeBot('u_t12', 'b_t12');
  const first = await createTask('u_t12', 'b_t12', { title: 'Sign the contract', state: 'todo', area: 'work', source_key: 'gdrive:f3:c3' });
  assert.ok(first.task_id);
  const again = await createTask('u_t12', 'b_t12', { title: 'Sign the contract', state: 'todo', area: 'work', source_key: 'gdrive:f3:c3' });
  assert.equal(again.already, true);
  assert.equal(again.id, first.task_id);
  assert.equal(taskCount('u_t12'), 1);
  assert.equal(claimOf('u_t12', 'gdrive:f3:c3'), first.task_id);
});