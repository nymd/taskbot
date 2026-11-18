import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  findCalendarEvent,
  findDocumentId,
  publishNotes,
  moveToNotesFolder,
  unwrapAppResult,
  setAppToolRunnerForTests,
  type AppToolRunner,
} from '../src/meetings/google.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';

after(() => {
  setAppToolRunnerForTests(null);
  setAccountsApiForTests(null);
});

const T = Date.parse('2026-01-01T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function calAccount(id: string, alias: string | null): any {
  return { id, alias, status: 'ACTIVE', toolkit: { slug: 'googlecalendar' } };
}

function fakeAccounts(items: any[]): AccountsApi {
  return {
    async list() { return items.map((i) => ({ ...i })); },
    async authorize() { throw new Error('unused'); },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: '' }; },
  };
}

interface Call { slug: string; args: any; account?: string }
function makeRunner(impl: (slug: string, args: any, account?: string) => any) {
  const calls: Call[] = [];
  const runner: AppToolRunner = async (_u, slug, args, account) => {
    calls.push({ slug, args, account });
    return impl(slug, args, account);
  };
  return { runner, calls };
}

const ev = (summary: string, start: number, end: number, attendees: any[] = [], status = 'confirmed'): any => ({
  summary,
  status,
  start: { dateTime: iso(start) },
  end: { dateTime: iso(end) },
  attendees,
});

test('findCalendarEvent picks the larger overlap across accounts and carries each account', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main'), calAccount('ca_work', 'work')]));
  const { runner, calls } = makeRunner((slug, _args, account) => {
    if (slug !== 'GOOGLECALENDAR_EVENTS_LIST') return {};
    if (account === 'main') return { items: [ev('Main sync', T, T + 10 * MIN, [{ email: 'a@x.test', displayName: 'A' }])] };
    return { items: [ev('Work sync', T, T + 50 * MIN, [{ email: 'b@x.test', displayName: 'B' }, { email: 'me@x.test', self: true }])] };
  });
  setAppToolRunnerForTests(runner);
  const m = await findCalendarEvent('u_cal1', T, T + 60 * MIN);
  assert.ok(m);
  assert.equal(m!.account, 'work');
  assert.equal(m!.title, 'Work sync');
  assert.deepEqual(m!.attendees, [
    { name: 'B', email: 'b@x.test', self: false },
    { name: null, email: 'me@x.test', self: true },
  ]);
  const calCalls = calls.filter((c) => c.slug === 'GOOGLECALENDAR_EVENTS_LIST');
  assert.deepEqual(calCalls.map((c) => c.account).sort(), ['main', 'work']);
  const args = calCalls[0].args;
  assert.equal(args.calendarId, 'primary');
  assert.equal(args.singleEvents, true);
  assert.equal(args.timeMin, iso(T - 30 * MIN));
  assert.equal(args.timeMax, iso(T + 60 * MIN));
});

test('findCalendarEvent ignores all-day, cancelled and declined events', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main')]));
  const { runner } = makeRunner((slug) => {
    if (slug !== 'GOOGLECALENDAR_EVENTS_LIST') return {};
    return {
      items: [
        { summary: 'All day', status: 'confirmed', start: { date: '2026-01-01' }, end: { date: '2026-01-02' }, attendees: [] },
        ev('Gone', T, T + 30 * MIN, [], 'cancelled'),
        ev('Declined', T, T + 30 * MIN, [{ email: 'me@x.test', self: true, responseStatus: 'declined' }]),
      ],
    };
  });
  setAppToolRunnerForTests(runner);
  assert.equal(await findCalendarEvent('u_cal2', T, T + 60 * MIN), null);
});

test('findCalendarEvent returns null when nothing overlaps', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main')]));
  const { runner } = makeRunner((slug) => (slug === 'GOOGLECALENDAR_EVENTS_LIST' ? { items: [ev('Later', T + 120 * MIN, T + 180 * MIN)] } : {}));
  setAppToolRunnerForTests(runner);
  assert.equal(await findCalendarEvent('u_cal3', T, T + 60 * MIN), null);
});

test('findCalendarEvent keeps going when one account errors', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main'), calAccount('ca_work', 'work')]));
  const { runner } = makeRunner((slug, _args, account) => {
    if (slug !== 'GOOGLECALENDAR_EVENTS_LIST') return {};
    if (account === 'main') throw new Error('boom');
    return { items: [ev('Work only', T, T + 20 * MIN, [{ email: 'w@x.test' }])] };
  });
  setAppToolRunnerForTests(runner);
  const m = await findCalendarEvent('u_cal4', T, T + 60 * MIN);
  assert.ok(m);
  assert.equal(m!.account, 'work');
  assert.equal(m!.title, 'Work only');
});

test('findCalendarEvent tie on overlap prefers more attendees', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main'), calAccount('ca_work', 'work')]));
  const { runner } = makeRunner((slug, _args, account) => {
    if (slug !== 'GOOGLECALENDAR_EVENTS_LIST') return {};
    if (account === 'main') return { items: [ev('Few', T, T + 30 * MIN, [{ email: 'a@x.test' }])] };
    return { items: [ev('Many', T, T + 30 * MIN, [{ email: 'b@x.test' }, { email: 'c@x.test' }])] };
  });
  setAppToolRunnerForTests(runner);
  const m = await findCalendarEvent('u_cal5', T, T + 60 * MIN);
  assert.ok(m);
  assert.equal(m!.title, 'Many');
  assert.equal(m!.account, 'work');
});

test('findDocumentId finds the id wherever it is nested', () => {
  assert.equal(findDocumentId({ document_id: 'a' }), 'a');
  assert.equal(findDocumentId({ data: { document_id: 'b' } }), 'b');
  assert.equal(findDocumentId({ response_data: { documentId: 'c' } }), 'c');
  assert.equal(findDocumentId({ data: { data: { document_id: 'd' } } }), 'd');
  assert.equal(findDocumentId({ x: 1 }), null);
});

test('publishNotes finds the id in a doubly nested response', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { data: { data: { document_id: 'docN' } } };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderN' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docN' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pubN', 'work', 'Title', 'body');
  assert.deepEqual(r, { docId: 'docN', url: 'https://docs.google.com/document/d/docN/edit' });
});

test('publishNotes creates the doc, finds the folder and moves it', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'doc1' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folder1', name: 'Meeting notes' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'doc1' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pub1', 'work', 'Title', 'body');
  assert.deepEqual(r, { docId: 'doc1', url: 'https://docs.google.com/document/d/doc1/edit' });
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.deepEqual(move.args, { file_id: 'doc1', add_parents: 'folder1', remove_parents: 'root' });
  assert.ok(calls.every((c) => c.account === 'work'));
});

test('publishNotes creates the folder when missing', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { documentId: 'doc2' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [] };
    if (slug === 'GOOGLEDRIVE_CREATE_FOLDER') return { id: 'newfolder' };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'doc2' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pub2', null, 'Title', 'body');
  assert.equal(r.docId, 'doc2');
  const create = calls.find((c) => c.slug === 'GOOGLEDRIVE_CREATE_FOLDER')!;
  assert.equal(create.args.folder_name, 'Meeting notes');
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.equal(move.args.add_parents, 'newfolder');
});

test('publishNotes still returns the URL when the move fails', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'doc3' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folder3' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') throw new Error('move boom');
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pub3', 'work', 'Title', 'body');
  assert.deepEqual(r, { docId: 'doc3', url: 'https://docs.google.com/document/d/doc3/edit' });
});

test('publishNotes rejects when doc creation fails', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') throw new Error('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: create boom');
    return {};
  });
  setAppToolRunnerForTests(runner);
  await assert.rejects(publishNotes('u_pub4', 'work', 'Title', 'body'), /create boom/);
});

test('moveToNotesFolder finds the folder and moves an existing doc', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderM' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docM' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  await moveToNotesFolder('u_mv1', 'work', 'docM');
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.deepEqual(move.args, { file_id: 'docM', add_parents: 'folderM', remove_parents: 'root' });
});

test('unwrapAppResult throws with the slug and inner error', () => {
  assert.throws(
    () => unwrapAppResult('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { data: { results: [{ response: { successful: false, error: 'x' } }] }, error: null }),
    /GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: x/,
  );
});
