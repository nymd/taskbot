import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { hub } from '../src/lib/hub.js';
import type { ServerEvent } from '../src/types.js';
import { fileItem, inboxApi, inboxTick, listItems, resolveByKey, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2026-03-05T10:00:00.000Z');

let t = START;
const pushed: string[] = [];

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ib', 'u_ib@example.test', 'U', START);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ib2', 'u_ib2@example.test', 'U2', START);
for (const [userId, tok] of [['u_ib', 'tok_u_ib'], ['u_ib2', 'tok_u_ib2']]) {
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, userId, now(), now() + 30 * DAY);
}
const cookie = (userId: string) => `taskbot_session=tok_${userId}`;

setInboxClockForTests(() => t);
setNotifyForTests(async (userId) => { pushed.push(userId); });

const events: ServerEvent[] = [];
const off = hub.subscribe('u_ib', (ev) => events.push(ev));
const inboxEvents = () => events.filter((e) => e.type === 'inbox').length;

const rowOf = (id: string) => db.prepare('SELECT * FROM inbox_items WHERE id=?').get(id) as any;
const rows = (userId: string) => (db.prepare('SELECT * FROM inbox_items WHERE user_id=?').all(userId) as any[]);
const dismissals = (userId: string, source: string) =>
  ((db.prepare('SELECT dismissals FROM inbox_sources WHERE user_id=? AND source=?').get(userId, source) as any)?.dismissals ?? 0);

/** Forget the events recorded so far (the clock is left alone). */
const forgetEvents = () => { events.length = 0; };

test.beforeEach(() => {
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
  // u_ib saves the default 09:00-18:00 window; u_ib2 stays without a settings row (always open).
  db.prepare('INSERT INTO inbox_settings(user_id,work_start,work_end,timezone) VALUES (?,?,?,?)').run('u_ib', '09:00', '18:00', 'UTC');
  t = START;
  pushed.length = 0;
  forgetEvents();
});

test.after(() => {
  off();
  setInboxClockForTests(null);
  setNotifyForTests(null);
});

test('the same key while open is one row and the second content wins', () => {
  const first = fileItem('u_ib', { kind: 'finding', title: 'First', body: 'old', dedupeKey: 'thread-1' });
  assert.equal(first.created, true);
  const second = fileItem('u_ib', { kind: 'finding', title: 'Second', body: 'new', recommendation: 'reply', dedupeKey: 'thread-1' });
  assert.equal(second.created, false);
  assert.equal(second.item.id, first.item.id);
  assert.equal(second.item.title, 'Second');
  assert.equal(second.item.body, 'new');
  assert.equal(second.item.recommendation, 'reply');
  assert.equal(rows('u_ib').length, 1);
  assert.ok(inboxEvents() >= 2, 'every change emits an inbox event');
});

test('an update keeps the fields the caller left out', () => {
  const first = fileItem('u_ib', {
    kind: 'followup', title: 'Call the dentist', body: 'twice', recommendation: 'book',
    priority: 'low', source: 'clinic', dueAt: START + DAY, dedupeKey: 'k',
  });
  db.prepare("UPDATE inbox_items SET status='snoozed', snoozed_until=?, updated_at=? WHERE id=?").run(t + HOUR, t, first.item.id);
  const second = fileItem('u_ib', { kind: 'followup', title: 'Call again', body: 'newer', priority: 'urgent', dedupeKey: 'k' });
  assert.equal(second.created, false);
  assert.equal(second.item.body, 'newer', 'body is one of the fields an update replaces');
  assert.equal(second.item.recommendation, 'book', 'a field the caller left out keeps its stored value');
  assert.equal(second.item.source, 'clinic');
  assert.equal(second.item.dueAt, START + DAY, 'a field the caller left out keeps its stored value');
  assert.equal(second.item.status, 'snoozed');
  assert.equal(second.item.snoozedUntil, t + HOUR);
  assert.equal(second.item.createdAt, first.item.createdAt);
  assert.equal(second.item.updatedAt, t);
  assert.equal(second.item.priority, 'urgent', 'the fields the caller named are replaced');
});

test('an update without a priority keeps a stored urgent and does not push again', () => {
  const first = fileItem('u_ib', { kind: 'problem', title: 'Urgent', priority: 'urgent', dedupeKey: 'keep' });
  assert.equal(pushed.join(), 'u_ib');
  t = START + 8 * HOUR; // outside the 09:00-18:00 window
  const second = fileItem('u_ib', { kind: 'problem', title: 'Still urgent', dedupeKey: 'keep' });
  assert.equal(second.created, false);
  assert.equal(second.item.priority, 'urgent');
  assert.equal(pushed.length, 1, 'an omitted priority is not a raise to urgent, so no push');
  assert.equal(rowOf(first.item.id).push_pending, 0);
});

test('the title and the text fields are clamped', () => {
  const item = fileItem('u_ib', { kind: 'finding', title: 'x'.repeat(500), body: 'y'.repeat(9000) }).item;
  assert.equal(item.title.length, 200);
  assert.equal(item.body.length, 4000);
});

test('a recent dismissal stays quiet, an old one files again, and done always files again', () => {
  const a = fileItem('u_ib', { kind: 'finding', title: 'Newsletter', dedupeKey: 'n' });
  db.prepare("UPDATE inbox_items SET status='dismissed' WHERE id=?").run(a.item.id);

  t = START + 6 * DAY;
  assert.equal(fileItem('u_ib', { kind: 'finding', title: 'Newsletter again', dedupeKey: 'n' }).created, false);
  assert.equal(rows('u_ib').length, 1);

  t = START + 8 * DAY;
  const stale = fileItem('u_ib', { kind: 'finding', title: 'Newsletter again', dedupeKey: 'n' });
  assert.equal(stale.created, true);
  assert.equal(rows('u_ib').length, 2);

  db.prepare("UPDATE inbox_items SET status='done' WHERE id=?").run(stale.item.id);
  assert.equal(fileItem('u_ib', { kind: 'finding', title: 'Newsletter once more', dedupeKey: 'n' }).created, true);
  assert.equal(rows('u_ib').length, 3);
});

test('an empty dedupe key always inserts', () => {
  const first = fileItem('u_ib', { kind: 'finding', title: 'One' });
  const second = fileItem('u_ib', { kind: 'finding', title: 'Two' });
  assert.equal(second.created, true);
  assert.notEqual(second.item.id, first.item.id);
  assert.equal(rows('u_ib').length, 2);
});

/** Dismiss an item through the API: that is what counts the source. */
async function dismiss(item: { id: string }): Promise<void> {
  const res = await inboxApi.request(`/${item.id}`, { method: 'PATCH', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ status: 'dismissed' }) });
  assert.equal(res.status, 200);
}

test('three dismissals silence a source, decisions are exempt, resolveByKey forgives nothing', async () => {
  for (let i = 0; i < 3; i++) {
    const r = fileItem('u_ib', { kind: 'finding', title: `News ${i}`, source: 'newsletter', dedupeKey: `nl-${i}` });
    await dismiss(r.item);
  }
  assert.equal(dismissals('u_ib', 'newsletter'), 3);

  assert.equal(fileItem('u_ib', { kind: 'finding', title: 'News 4', source: 'newsletter', dedupeKey: 'nl-4' }).item.priority, 'low');
  assert.equal(fileItem('u_ib', { kind: 'decision', title: 'Pick a vendor', source: 'newsletter', dedupeKey: 'dec-1' }).item.priority, 'normal');
  assert.equal(fileItem('u_ib', { kind: 'finding', title: 'Unrelated', source: 'changelog', dedupeKey: 'cl-1' }).item.priority, 'normal');

  const acted = fileItem('u_ib', { kind: 'finding', title: 'News 5', source: 'newsletter', dedupeKey: 'nl-5' });
  resolveByKey('u_ib', 'nl-5');
  assert.equal(rowOf(acted.item.id).status, 'done');
  assert.equal(dismissals('u_ib', 'newsletter'), 3, 'resolveByKey forgives nothing');
  assert.equal(fileItem('u_ib', { kind: 'finding', title: 'News 6', source: 'newsletter', dedupeKey: 'nl-6' }).item.priority, 'low');
});

test('an urgent item is pushed inside the window and held outside it', () => {
  const inside = fileItem('u_ib', { kind: 'problem', title: 'Down at 10:00', priority: 'urgent' });
  assert.equal(pushed.join(), 'u_ib');
  assert.equal(rowOf(inside.item.id).push_pending, 0);

  t = START + 8 * HOUR; // 18:00 is the end of the 09:00-18:00 window
  const outside = fileItem('u_ib', { kind: 'problem', title: 'Down at 18:00', priority: 'urgent' });
  assert.equal(rowOf(outside.item.id).push_pending, 1);
  assert.equal(pushed.length, 1);
});

test('raising an item to urgent outside the window sets push_pending', () => {
  const quiet = fileItem('u_ib', { kind: 'problem', title: 'Quiet', dedupeKey: 'raise' });
  t = START + 16 * HOUR; // 02:00 the next day
  const urgent = fileItem('u_ib', { kind: 'problem', title: 'Quiet', priority: 'urgent', dedupeKey: 'raise' });
  assert.equal(urgent.created, false);
  assert.equal(urgent.item.priority, 'urgent');
  assert.equal(rowOf(quiet.item.id).push_pending, 1);
  assert.equal(pushed.length, 0);
});

test('the tick flushes the deferred push once the window opens again', () => {
  t = START + 12 * HOUR; // 22:00
  const late = fileItem('u_ib', { kind: 'problem', title: 'Late', priority: 'urgent' });
  assert.equal(rowOf(late.item.id).push_pending, 1);
  inboxTick();
  assert.equal(rowOf(late.item.id).push_pending, 1, 'still outside the window');
  assert.equal(pushed.length, 0);

  t = START + 23 * HOUR; // 09:00 the next morning
  inboxTick();
  assert.equal(rowOf(late.item.id).push_pending, 0);
  assert.equal(pushed.length, 1, 'one push for the user, not one per item');
});

test('an urgent item older than newer low items still wins the limit', () => {
  fileItem('u_ib', { kind: 'problem', title: 'Old urgent', priority: 'urgent', dedupeKey: 'old' });
  t += 1000;
  for (let i = 0; i < 3; i++) fileItem('u_ib', { kind: 'finding', title: `low ${i}`, priority: 'low', dedupeKey: `l${i}` });
  assert.deepEqual(listItems('u_ib', { limit: 2 }).map((i) => i.title), ['Old urgent', 'low 2']);
});

test('a snoozed item raised to urgent waits for its window, then the tick pushes it once', () => {
  const item = fileItem('u_ib', { kind: 'problem', title: 'Snoozed', dedupeKey: 'snore' });
  db.prepare("UPDATE inbox_items SET status='snoozed', snoozed_until=?, updated_at=? WHERE id=?").run(t + 2 * HOUR, t, item.item.id);
  t = START + 12 * HOUR; // 22:00, outside the 09:00-18:00 window
  const raised = fileItem('u_ib', { kind: 'problem', title: 'Snoozed', priority: 'urgent', dedupeKey: 'snore' });
  assert.equal(raised.created, false);
  assert.equal(raised.item.priority, 'urgent');
  assert.equal(pushed.length, 0, 'a snoozed item is not pushed before it reopens');
  assert.equal(rowOf(item.item.id).push_pending, 1);

  t = START + 23 * HOUR; // 09:00 the next morning, the window is open and the snooze is past
  inboxTick();
  assert.equal(rowOf(item.item.id).status, 'open');
  assert.equal(rowOf(item.item.id).push_pending, 0);
  assert.equal(pushed.join(), 'u_ib', 'exactly one push once it reopens inside the window');
});

test('a snoozed item reopens on the tick', () => {
  const item = fileItem('u_ib', { kind: 'followup', title: 'Later', dedupeKey: 'snooze' });
  const until = t + 2 * HOUR;
  db.prepare("UPDATE inbox_items SET status='snoozed', snoozed_until=?, updated_at=? WHERE id=?").run(until, t, item.item.id);

  inboxTick();
  assert.equal(rowOf(item.item.id).status, 'snoozed');

  t = until + 1;
  forgetEvents();
  inboxTick();
  assert.equal(rowOf(item.item.id).status, 'open');
  assert.equal(rowOf(item.item.id).snoozed_until, null);
  assert.ok(inboxEvents() > 0, 'reopening an item emits an inbox event');
});

test('listItems orders urgent, normal and low, then newest first, and is scoped to the user', () => {
  fileItem('u_ib', { kind: 'finding', title: 'normal 1', dedupeKey: 'a' });
  t += 1000;
  fileItem('u_ib', { kind: 'finding', title: 'urgent', priority: 'urgent', dedupeKey: 'b' });
  t += 1000;
  fileItem('u_ib', { kind: 'finding', title: 'low', priority: 'low', dedupeKey: 'c' });
  t += 1000;
  fileItem('u_ib', { kind: 'finding', title: 'normal 2', dedupeKey: 'd' });

  assert.deepEqual(listItems('u_ib').map((i) => i.title), ['urgent', 'normal 2', 'normal 1', 'low']);
  assert.deepEqual(listItems('u_ib2'), []);
  assert.deepEqual(listItems('u_ib', { status: 'done' }), []);
  assert.equal(listItems('u_ib', { limit: 2 }).length, 2);
  assert.equal(listItems('u_ib', { limit: 'x' as unknown as number }).length, 4, 'a limit that is not a number means the default');
  assert.equal(listItems('u_ib', { limit: 0 }).length, 4, 'a limit below 1 means the default');
});

test('resolveByKey closes the item and leaves the source counts alone', () => {
  const item = fileItem('u_ib', { kind: 'decision', title: 'Choose', source: 'newsletter', dedupeKey: 'vote' });
  forgetEvents();
  resolveByKey('u_ib', 'vote');
  assert.equal(rowOf(item.item.id).status, 'done');
  assert.equal(dismissals('u_ib', 'newsletter'), 0);
  assert.ok(inboxEvents() > 0);

  forgetEvents();
  resolveByKey('u_ib', '');
  resolveByKey('u_ib', 'nope');
  assert.equal(inboxEvents(), 0, 'nothing to resolve emits nothing');
});

test('GET / lists this user\'s open items and rejects an unknown status', async () => {
  fileItem('u_ib', { kind: 'finding', title: 'Mine' });
  fileItem('u_ib2', { kind: 'finding', title: 'Theirs' });
  const res = await inboxApi.request('/', { headers: { cookie: cookie('u_ib') } });
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as any).items.map((i: any) => i.title), ['Mine']);
  assert.equal((await inboxApi.request('/?status=nope', { headers: { cookie: cookie('u_ib') } })).status, 400);
  assert.equal(((await (await inboxApi.request('/?status=open&limit=abc', { headers: { cookie: cookie('u_ib') } })).json()) as any).items.length, 1);
});

test('PATCH /:id updates the item and counts source dismissals', async () => {
  const item = fileItem('u_ib', { kind: 'finding', title: 'Triage', source: 'newsletter' }).item;
  const patch = (body: unknown) =>
    inboxApi.request(`/${item.id}`, { method: 'PATCH', headers: { cookie: cookie('u_ib') }, body: JSON.stringify(body) });

  const dismissed = await patch({ status: 'dismissed' });
  assert.equal(dismissed.status, 200);
  assert.equal(((await dismissed.json()) as any).item.status, 'dismissed');
  assert.equal(dismissals('u_ib', 'newsletter'), 1);

  const snoozed = await patch({ status: 'snoozed', snoozedUntil: t + HOUR });
  assert.equal(((await snoozed.json()) as any).item.snoozedUntil, t + HOUR);

  assert.equal((await patch({ status: 'done' })).status, 200);
  assert.equal(dismissals('u_ib', 'newsletter'), 0, 'dealing with an item forgives the source');

  assert.equal((await patch({ status: 'later' })).status, 400);
  assert.equal((await patch({ status: 'snoozed' })).status, 400);
  assert.equal((await patch({ status: 'snoozed', snoozedUntil: t - HOUR })).status, 400);
  assert.equal((await patch({ status: 'snoozed', snoozedUntil: 'tomorrow' })).status, 400);

  const theirs = fileItem('u_ib2', { kind: 'finding', title: 'Theirs' }).item;
  const foreign = await inboxApi.request(`/${theirs.id}`, { method: 'PATCH', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ status: 'done' }) });
  assert.equal(foreign.status, 404);
  assert.equal(rowOf(theirs.id).status, 'open');
  assert.equal((await inboxApi.request('/missing', { method: 'PATCH', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ status: 'done' }) })).status, 404);
});

test('settings keep their defaults and reject a bad hour or zone', async () => {
  assert.deepEqual(await (await inboxApi.request('/settings', { headers: { cookie: cookie('u_ib') } })).json(), {
    workStart: '09:00', workEnd: '18:00', timezone: 'UTC',
  });

  assert.equal((await inboxApi.request('/settings', { method: 'PUT', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ workStart: '25:00' }) })).status, 400);
  assert.equal((await inboxApi.request('/settings', { method: 'PUT', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ timezone: 'Not/AZone' }) })).status, 400);

  const ok = await inboxApi.request('/settings', {
    method: 'PUT', headers: { cookie: cookie('u_ib') }, body: JSON.stringify({ workStart: '22:00', workEnd: '06:00', timezone: 'Europe/Berlin' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { workStart: '22:00', workEnd: '06:00', timezone: 'Europe/Berlin' });

  // 23:30 is inside the 22:00-06:00 window, so the urgent item is pushed at once.
  t = Date.parse('2026-03-06T22:30:00.000Z');
  fileItem('u_ib', { kind: 'problem', title: 'Night', priority: 'urgent' });
  assert.equal(pushed.join(), 'u_ib');
});

test('nothing reads the wall clock', () => {
  const item = fileItem('u_ib', { kind: 'finding', title: 'Frozen' }).item;
  assert.equal(item.createdAt, START);
  assert.notEqual(item.createdAt, now());
});
