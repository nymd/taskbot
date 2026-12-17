import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { commitmentsApi, commitmentsTick, createCommitment, listCommitments, updateCommitment } from '../src/commitments.js';
import { channelRootOf, channelScopeOf, deleteChannel, initChannels } from '../src/channels.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { inboxApi, setInboxClockForTests } from '../src/inbox.js';

const T0 = Date.parse('2026-03-05T10:00:00.000Z');
const DAY = 86_400_000;
let t = T0;

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_cmt_a', 'u_cmt_a@example.test', 'A', T0);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_cmt_b', 'u_cmt_b@example.test', 'B', T0);
// A channel thread and a helper below it, for the scoping tests below.
initChannels();
for (const userId of ['u_cmt_a', 'u_cmt_b']) {
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, now(), now() + 30 * DAY);
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(`${userId}-ch`, userId, 'Channel A', 'Channel', 1, null, T0, T0);
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(`${userId}-ch-helper`, userId, 'Helper', `${userId}-ch`, T0, T0);
  db.prepare('INSERT OR IGNORE INTO channels(id,user_id,name,slug,icon,color,purpose,thread_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(`chn_${userId}`, userId, 'Channel A', `a-${userId}`, 'topic', 'blue', '', `${userId}-ch`, T0, T0);
}

/** Run a tool as the named Bot, so a channel thread or its helper can be the caller. */
const callAs = async (name: string, userId: string, botId: string, args: any, origin: 'user' | 'routine' | 'self' = 'self') => {
  const ctx = { userId, botId, depth: 0, origin, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  return toolMap.get(name)!.impl(args, ctx);
};
const cookie = (u: string) => `grokbot_session=tok_${u}`;

setInboxClockForTests(() => t);

const itemsOf = (userId: string) => (db.prepare('SELECT * FROM inbox_items WHERE user_id=?').all(userId) as any[]);
const openItems = (userId: string) => itemsOf(userId).filter((r) => r.status === 'open');
const itemRow = (id: string) => db.prepare('SELECT * FROM inbox_items WHERE id=?').get(id) as any;
const cmtRow = (id: string) => db.prepare('SELECT * FROM commitments WHERE id=?').get(id) as any;

function req(userId: string, method: string, path: string, body?: unknown) {
  return commitmentsApi.request(path, {
    method,
    headers: { cookie: cookie(userId), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A raw (non-JSON.stringify) body with a valid session, for the non-object and unparsable cases. */
function rawReq(method: string, path: string, body: string) {
  return commitmentsApi.request(path, { method, headers: { cookie: cookie('u_cmt_a') }, body });
}

const json = async (res: Response) => (await res.json()) as any;

beforeEach(() => {
  db.prepare("DELETE FROM commitments WHERE user_id IN ('u_cmt_a','u_cmt_b')").run();
  db.prepare("DELETE FROM inbox_items WHERE user_id IN ('u_cmt_a','u_cmt_b')").run();
  t = T0;
});

after(() => {
  setInboxClockForTests(null);
});

test('the api requires a session', async () => {
  assert.equal((await commitmentsApi.request('/')).status, 401);
});

test('CRUD through the router', async () => {
  const created = await req('u_cmt_a', 'POST', '/', { direction: 'by_user', counterparty: '  Alice  ', summary: '  send the report  ', dueAt: T0 + DAY });
  assert.equal(created.status, 200);
  const item = (await json(created)).item as any;
  assert.equal(item.status, 'open');
  assert.equal(item.direction, 'by_user');
  assert.equal(item.counterparty, 'Alice', 'the counterparty is stored trimmed');
  assert.equal(item.summary, 'send the report', 'the summary is stored trimmed');
  assert.equal(item.dueAt, T0 + DAY);

  const patched = await req('u_cmt_a', 'PATCH', `/${item.id}`, { summary: 'send it now', status: 'done' });
  assert.equal(patched.status, 200);
  const patchedItem = (await json(patched)).item as any;
  assert.equal(patchedItem.summary, 'send it now');
  assert.equal(patchedItem.status, 'done');
  assert.equal(patchedItem.counterparty, 'Alice', 'a patch keeps the fields it does not name');
  assert.equal(cmtRow(item.id).notified_at, null);

  const deleted = await req('u_cmt_a', 'DELETE', `/${item.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await json(deleted), { ok: true });
  assert.equal((await req('u_cmt_a', 'DELETE', `/${item.id}`)).status, 404, 'deleting twice is 404');
  assert.equal((await req('u_cmt_a', 'GET', '/')).status, 200);
  assert.deepEqual((await json(await req('u_cmt_a', 'GET', '/'))).items, []);
});

test('GET lists newest first and only the user rows', async () => {
  const first = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'to_user', summary: 'one' }))).item as any;
  const second = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'to_user', summary: 'two' }))).item as any;
  const ids = (await json(await req('u_cmt_a', 'GET', '/'))).items.map((i: any) => i.id);
  assert.deepEqual(ids, [second.id, first.id], 'newest first');
  assert.deepEqual((await json(await req('u_cmt_b', 'GET', '/'))).items, [], 'the other user sees nothing');
});

test('a foreign id is 404 on patch and delete', async () => {
  const item = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'by_user', summary: 'x' }))).item as any;
  assert.equal((await req('u_cmt_b', 'PATCH', `/${item.id}`, { status: 'done' })).status, 404);
  assert.equal((await req('u_cmt_b', 'DELETE', `/${item.id}`)).status, 404);
  assert.equal(cmtRow(item.id).status, 'open', 'the foreign patch changed nothing');
  assert.equal((await req('u_cmt_a', 'PATCH', '/missing', { status: 'done' })).status, 404);
});

test('POST ignores status and botId and always creates open', async () => {
  const item = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'by_user', summary: 'x', status: 'done', botId: 'bot_x' }))).item as any;
  assert.equal(item.status, 'open');
  assert.equal(cmtRow(item.id).bot_id, null);
});

test('invalid input is a 400 with a readable error', async () => {
  const bad: any[] = [
    { direction: 'both', summary: 'x' },
    { summary: 'x' },
    { direction: 'by_user' },
    { direction: 'by_user', summary: '   ' },
    { direction: 'by_user', summary: 'x'.repeat(501) },
    { direction: 'by_user', summary: 'x', counterparty: 'x'.repeat(201) },
    { direction: 'by_user', summary: 'x', dueAt: 0 },
    { direction: 'by_user', summary: 'x', dueAt: -5 },
    { direction: 'by_user', summary: 'x', dueAt: 1.5 },
    { direction: 'by_user', summary: 'x', dueAt: 'tomorrow' },
  ];
  for (const b of bad) {
    const res = await req('u_cmt_a', 'POST', '/', b);
    assert.equal(res.status, 400, JSON.stringify(b));
    const error = (await json(res)).error;
    assert.equal(typeof error, 'string');
    assert.ok((error as string).length > 0);
  }
  assert.equal((await rawReq('POST', '/', '[1,2]')).status, 400, 'an array body');
  assert.equal((await rawReq('POST', '/', '"str"')).status, 400, 'a string body');
  assert.equal((await rawReq('POST', '/', 'null')).status, 400, 'a null body');
  assert.equal((await rawReq('POST', '/', '{oops')).status, 400, 'unparsable JSON');
  const item = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'by_user', summary: 'x' }))).item as any;
  for (const patch of [{ status: 'bogus' }, { summary: 5 }, { dueAt: 0 }, { direction: 'sideways' }]) {
    const res = await req('u_cmt_a', 'PATCH', `/${item.id}`, patch);
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.ok(((await json(res)).error as string).length > 0);
  }
  const edge = (await json(await req('u_cmt_a', 'POST', '/', { direction: 'by_user', summary: 'x'.repeat(500), counterparty: 'y'.repeat(200), dueAt: 1 }))).item as any;
  assert.equal(edge.summary.length, 500);
  assert.equal(edge.counterparty.length, 200);
  assert.equal(edge.dueAt, 1);
});

test('the tick files one open due commitment once and never again', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', counterparty: 'Alice', summary: 'S'.repeat(250), dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const rows = itemsOf('u_cmt_a');
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.kind, 'commitment');
  assert.equal(r.priority, 'normal');
  assert.equal(r.source, 'commitment');
  assert.equal(r.status, 'open');
  assert.equal(r.bot_id, null);
  assert.equal(r.dedupe_key, `commitment:${c.id}:${T0 + DAY}:${t}`);
  assert.equal(r.title, ('Due: ' + 'S'.repeat(250)).slice(0, 200), 'the title is clamped to 200');
  assert.ok(r.body.includes('S'.repeat(250)), 'the body carries the full summary');
  assert.ok(r.body.includes('by_user'));
  assert.ok(r.body.includes('Alice'));
  assert.equal(cmtRow(c.id).notified_at, t);

  t += DAY;
  commitmentsTick(t);
  assert.equal(itemsOf('u_cmt_a').length, 1, 'a second tick files nothing');
  assert.equal(cmtRow(c.id).notified_at, T0 + DAY, 'the notified_at stays');
});

test('a third tick files nothing after the user marks the item done', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const first = itemsOf('u_cmt_a')[0];
  const res = await inboxApi.request(`/${first.id}`, { method: 'PATCH', headers: { cookie: cookie('u_cmt_a') }, body: JSON.stringify({ status: 'done' }) });
  assert.equal(res.status, 200);
  t += DAY;
  commitmentsTick(t);
  assert.equal(itemsOf('u_cmt_a').length, 1, 'notified_at keeps a done item from being re-filed');
});

test('proposed, done and not-yet-due rows file nothing', async () => {
  const proposed = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'p', dueAt: T0 - DAY }, 'proposed');
  const done = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'd', dueAt: T0 - DAY }, 'done');
  const future = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'f', dueAt: T0 + DAY }, 'open');
  t = T0;
  commitmentsTick(t);
  assert.deepEqual(itemsOf('u_cmt_a'), []);
  assert.equal(cmtRow(proposed.id).notified_at, null);
  assert.equal(cmtRow(done.id).notified_at, null);
  assert.equal(cmtRow(future.id).notified_at, null);
});

test('moving dueAt later then passing it files again', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', counterparty: 'Alice', summary: 'pay rent', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const first = itemsOf('u_cmt_a')[0];
  assert.equal(first.dedupe_key, `commitment:${c.id}:${T0 + DAY}:${T0 + DAY}`);

  const later = T0 + 3 * DAY;
  t = later;
  const patched = await req('u_cmt_a', 'PATCH', `/${c.id}`, { dueAt: later });
  assert.equal(patched.status, 200);
  assert.equal(cmtRow(c.id).due_at, later);
  assert.equal(cmtRow(c.id).notified_at, null, 'a new due time clears the notification');
  assert.equal(itemRow(first.id).status, 'done', 'the old item is resolved');

  commitmentsTick(later);
  const rows = itemsOf('u_cmt_a');
  assert.equal(rows.length, 2);
  const second = rows.find((r) => r.dedupe_key === `commitment:${c.id}:${later}:${later}`);
  assert.ok(second, 'the new due time files again');
  assert.equal(second!.status, 'open');
  assert.equal(cmtRow(c.id).notified_at, later);
});

test('reopening a done or dropped commitment with a past due date notifies again', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  assert.equal(itemsOf('u_cmt_a').length, 1);
  t += DAY;
  const closed = await req('u_cmt_a', 'PATCH', `/${c.id}`, { status: 'done' });
  assert.equal(closed.status, 200);
  assert.equal(cmtRow(c.id).notified_at, T0 + DAY, 'done keeps notified_at');
  const reopened = await req('u_cmt_a', 'PATCH', `/${c.id}`, { status: 'open' });
  assert.equal(reopened.status, 200);
  assert.equal((await json(reopened)).item.status, 'open');
  assert.equal(cmtRow(c.id).notified_at, null, 'reopening clears notified_at');
  commitmentsTick(t);
  const rows = itemsOf('u_cmt_a');
  assert.equal(rows.length, 2, 'the reopened commitment files again');
  assert.equal(openItems('u_cmt_a').length, 1);
  assert.equal(cmtRow(c.id).notified_at, t);

  const dropped = await req('u_cmt_a', 'PATCH', `/${c.id}`, { status: 'dropped' });
  assert.equal(dropped.status, 200);
  const reopened2 = await req('u_cmt_a', 'PATCH', `/${c.id}`, { status: 'open' });
  assert.equal(reopened2.status, 200);
  assert.equal(cmtRow(c.id).notified_at, null, 'dropping then reopening clears notified_at');
  commitmentsTick(t + DAY);
  assert.equal(itemsOf('u_cmt_a').length, 3, 'the dropped-then-reopened commitment files again');
});

test('a summary-only patch does not reset notified_at', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  assert.equal(itemsOf('u_cmt_a').length, 1);
  t += DAY;
  const patched = await req('u_cmt_a', 'PATCH', `/${c.id}`, { summary: 'y' });
  assert.equal(patched.status, 200);
  assert.equal(cmtRow(c.id).notified_at, T0 + DAY, 'a summary-only patch keeps notified_at');
  commitmentsTick(t);
  assert.equal(itemsOf('u_cmt_a').length, 1, 'no second item files');
});

test('completing the commitment closes its open item', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'to_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const item = itemsOf('u_cmt_a')[0];
  const closed = await req('u_cmt_a', 'PATCH', `/${c.id}`, { status: 'done' });
  assert.equal(closed.status, 200);
  assert.equal(itemRow(item.id).status, 'done');
  assert.equal(openItems('u_cmt_a').length, 0);

  const c2 = await createCommitment('u_cmt_a', { direction: 'to_user', summary: 'y', dueAt: T0 + DAY }, 'open');
  t += DAY;
  commitmentsTick(t);
  const dropped = await req('u_cmt_a', 'PATCH', `/${c2.id}`, { status: 'dropped' });
  assert.equal(dropped.status, 200);
  assert.equal(openItems('u_cmt_a').length, 0, 'dropping also closes the item');
});

test('a dismissed item does not block the next due time: a new open item exists', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const first = itemsOf('u_cmt_a')[0];
  const dismissed = await inboxApi.request(`/${first.id}`, { method: 'PATCH', headers: { cookie: cookie('u_cmt_a') }, body: JSON.stringify({ status: 'dismissed' }) });
  assert.equal(dismissed.status, 200);

  const later = T0 + 2 * DAY;
  t = later;
  const patched = await req('u_cmt_a', 'PATCH', `/${c.id}`, { dueAt: later });
  assert.equal(patched.status, 200);
  commitmentsTick(later);
  const rows = itemsOf('u_cmt_a');
  assert.equal(rows.length, 2);
  const second = rows.find((r) => r.dedupe_key === `commitment:${c.id}:${later}:${later}`);
  assert.ok(second, 'the new due time files a new item');
  assert.equal(second!.status, 'open');
  assert.equal(itemRow(first.id).status, 'dismissed', 'the dismissed item stays dismissed');
});

test('moving dueAt while the item is open resolves it; the later tick leaves exactly one open item', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const first = itemsOf('u_cmt_a')[0];
  const later = T0 + 2 * DAY;
  t = later;
  const patched = await req('u_cmt_a', 'PATCH', `/${c.id}`, { dueAt: later });
  assert.equal(patched.status, 200);
  assert.equal(itemRow(first.id).status, 'done', 'the open item is resolved by the move');
  commitmentsTick(later);
  assert.equal(itemsOf('u_cmt_a').length, 2);
  assert.equal(openItems('u_cmt_a').length, 1);
});

test('a trigger aborting one key keeps notified_at NULL; dropping it files on the next tick', async () => {
  const a = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'a', dueAt: T0 + DAY }, 'open');
  const b = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'b', dueAt: T0 + DAY }, 'open');
  const keyA = `commitment:${a.id}:${T0 + DAY}:${T0 + DAY}`;
  db.exec(`CREATE TRIGGER cmt_abort BEFORE INSERT ON inbox_items WHEN NEW.dedupe_key='${keyA}' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
  try {
    t = T0 + DAY;
    commitmentsTick(t);
    assert.equal(cmtRow(a.id).notified_at, null, 'the aborted row keeps notified_at NULL');
    assert.equal(cmtRow(b.id).notified_at, t, 'the other due row is filed');
    assert.deepEqual(itemsOf('u_cmt_a').map((r) => r.dedupe_key), [`commitment:${b.id}:${T0 + DAY}:${T0 + DAY}`]);
  } finally {
    db.exec('DROP TRIGGER cmt_abort');
  }
  t += DAY;
  commitmentsTick(t);
  assert.equal(cmtRow(a.id).notified_at, t, 'the next tick files the row that stayed unnotified');
  assert.equal(itemsOf('u_cmt_a').length, 2);
  assert.ok(itemsOf('u_cmt_a').some((r) => r.dedupe_key === `commitment:${a.id}:${T0 + DAY}:${t}`), 'the retry files under the new tick key');
});

test('moving dueAt back to a dismissed due time files again', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const first = itemsOf('u_cmt_a')[0];
  const dismissed = await inboxApi.request(`/${first.id}`, { method: 'PATCH', headers: { cookie: cookie('u_cmt_a') }, body: JSON.stringify({ status: 'dismissed' }) });
  assert.equal(dismissed.status, 200);

  const later = T0 + 2 * DAY;
  t = later;
  assert.equal((await req('u_cmt_a', 'PATCH', `/${c.id}`, { dueAt: later })).status, 200);
  assert.equal(cmtRow(c.id).notified_at, null);
  t += DAY;
  assert.equal((await req('u_cmt_a', 'PATCH', `/${c.id}`, { dueAt: T0 + DAY })).status, 200);
  assert.equal(cmtRow(c.id).notified_at, null);

  commitmentsTick(t);
  const rows = itemsOf('u_cmt_a');
  assert.equal(rows.length, 2, 'the dismissed item stays and a new one is filed');
  assert.ok(rows.some((r) => r.status === 'open' && r.dedupe_key === `commitment:${c.id}:${T0 + DAY}:${t}`), 'the returned-to due time files again');
  assert.equal(itemRow(first.id).status, 'dismissed');
  assert.equal(cmtRow(c.id).notified_at, t);
});

test('a patch key present with undefined leaves the field unchanged; null still clears dueAt', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', counterparty: 'Alice', summary: 'x', dueAt: T0 + DAY }, 'open');
  const unchanged = updateCommitment('u_cmt_a', c.id, { direction: undefined, counterparty: undefined, summary: undefined, dueAt: undefined, status: undefined });
  assert.equal(unchanged!.direction, 'by_user');
  assert.equal(unchanged!.counterparty, 'Alice');
  assert.equal(unchanged!.summary, 'x');
  assert.equal(unchanged!.dueAt, T0 + DAY);
  assert.equal(unchanged!.status, 'open');
  const cleared = updateCommitment('u_cmt_a', c.id, { dueAt: null });
  assert.equal(cleared!.dueAt, null);
});

test('deleting a commitment with an open item closes the item', async () => {
  const c = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'x', dueAt: T0 + DAY }, 'open');
  t = T0 + DAY;
  commitmentsTick(t);
  const item = itemsOf('u_cmt_a')[0];
  const deleted = await req('u_cmt_a', 'DELETE', `/${c.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(itemRow(item.id).status, 'done');
  assert.equal(openItems('u_cmt_a').length, 0);
});

test('a commitment tracked in a channel is listed only from that channel', async () => {
  const tracked = await callAs('track_commitment', 'u_cmt_a', 'u_cmt_a-ch', { direction: 'by_user', summary: 'send the brief' });
  assert.ok(!String(tracked.output).includes('error'), String(tracked.output));
  const row = db.prepare("SELECT * FROM commitments WHERE user_id='u_cmt_a' AND summary='send the brief'").get() as any;
  assert.equal(row.channel_bot_id, 'u_cmt_a-ch');

  // Track it as accepted so list_commitments shows it.
  db.prepare("UPDATE commitments SET status='open' WHERE id=?").run(row.id);

  const listed = JSON.parse(String((await callAs('list_commitments', 'u_cmt_a', 'u_cmt_a-ch', {})).output));
  assert.deepEqual(listCommitments('u_cmt_a', 'open', 'u_cmt_a-ch').map((c) => c.id), [row.id]);
  // A helper below the channel thread is in the same channel: its scope is the thread's id.
  assert.deepEqual(listCommitments('u_cmt_a', 'open', channelScopeOf('u_cmt_a-ch-helper')).map((c) => c.id), [row.id]);

  // The main chat and another channel see nothing.
  assert.deepEqual(listCommitments('u_cmt_a', 'open'), [], 'the main scope sees nothing');
  assert.deepEqual(listCommitments('u_cmt_a', 'open', 'u_cmt_b-ch'), [], 'another channel sees nothing');
  assert.deepEqual(JSON.parse(String((await callAs('list_commitments', 'u_cmt_a', 'u_cmt_a-bot', {})).output)), [], 'the main chat tool sees nothing');
});

test('the owner HTTP routes keep returning every commitment whatever its channel', async () => {
  await callAs('track_commitment', 'u_cmt_a', 'u_cmt_a-ch', { direction: 'by_user', summary: 'channel one' });
  db.prepare("UPDATE commitments SET status='open' WHERE user_id='u_cmt_a'").run();
  const res = await req('u_cmt_a', 'GET', '/');
  const items = (await json(res)).items as any[];
  assert.deepEqual(items.map((i) => i.summary).sort(), ['channel one']);
});

test('deleting a channel leaves its commitments in the main scope instead of orphaning them', async () => {
  const made = await createCommitment('u_cmt_a', { direction: 'by_user', summary: 'channel one', botId: 'u_cmt_a-ch' }, 'open');
  assert.equal(made.id, (db.prepare("SELECT id FROM commitments WHERE user_id='u_cmt_a' AND summary='channel one'").get() as any).id);

  deleteChannel('u_cmt_a', db.prepare('SELECT * FROM channels WHERE id=?').get('chn_u_cmt_a') as any);

  const row = db.prepare("SELECT * FROM commitments WHERE user_id='u_cmt_a' AND summary='channel one'").get() as any;
  assert.equal(row.channel_bot_id, null, 'the commitment is now in the main scope');
  assert.deepEqual(listCommitments('u_cmt_a', 'open').map((c) => c.id), [row.id], 'the main chat lists it again');
});
