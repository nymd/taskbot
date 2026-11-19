import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  findCalendarEvent,
  findDocumentId,
  findFolderId,
  meetingFolderName,
  publishNotes,
  moveToNotesFolder,
  unwrapAppResult,
  setAppToolRunnerForTests,
  clearFolderCacheForTests,
  type AppToolRunner,
} from '../src/meetings/google.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';

beforeEach(() => {
  clearFolderCacheForTests();
});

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
    { name: 'B', email: 'b@x.test', self: false, response: null },
    { name: null, email: 'me@x.test', self: true, response: null },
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
  const r = await publishNotes('u_pubN', 'work', 'Series', 'Title', 'body');
  assert.deepEqual(r, { docId: 'docN', url: 'https://docs.google.com/document/d/docN/edit', moved: true });
});

test('publishNotes creates the doc, finds the folder and moves it', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'doc1' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folder1', name: 'Meeting notes' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'doc1' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pub1', 'work', 'Series', 'Title', 'body');
  assert.deepEqual(r, { docId: 'doc1', url: 'https://docs.google.com/document/d/doc1/edit', moved: true });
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
  const r = await publishNotes('u_pub2', null, 'Series', 'Title', 'body');
  assert.equal(r.docId, 'doc2');
  const create = calls.find((c) => c.slug === 'GOOGLEDRIVE_CREATE_FOLDER' && c.args.name === 'Meeting notes')!;
  assert.deepEqual(create.args, { name: 'Meeting notes' });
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
  const r = await publishNotes('u_pub3', 'work', 'Series', 'Title', 'body');
  assert.deepEqual(r, { docId: 'doc3', url: 'https://docs.google.com/document/d/doc3/edit', moved: false });
});

test('publishNotes with an empty create response finds the doc by title and recent createdTime', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return {};
    if (slug === 'GOOGLEDRIVE_FIND_FILE') return { files: [{ id: 'docF' }] };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderF' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docF' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pubF', 'work', 'Series', "Boss's 1:1", 'body');
  assert.deepEqual(r, { docId: 'docF', url: 'https://docs.google.com/document/d/docF/edit', moved: true });
  const find = calls.find((c) => c.slug === 'GOOGLEDRIVE_FIND_FILE')!;
  assert.ok(find.args.q.includes(`name = 'Boss\\'s 1:1'`), find.args.q);
  assert.ok(find.args.q.includes('mimeType = \'application/vnd.google-apps.document\''));
  assert.ok(find.args.q.includes('trashed = false'));
  assert.ok(find.args.q.includes('createdTime >'));
  assert.equal(find.args.fields, 'files(id,name,createdTime)');
  assert.equal(find.args.orderBy, 'createdTime desc');
});

test('publishNotes with an empty create response and no file found rejects', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return {};
    if (slug === 'GOOGLEDRIVE_FIND_FILE') return { files: [] };
    return {};
  });
  setAppToolRunnerForTests(runner);
  await assert.rejects(publishNotes('u_pubNF', 'work', 'Series', 'Title', 'body'), /no document id/);
});

test('publishNotes rejects when doc creation fails', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') throw new Error('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: create boom');
    return {};
  });
  setAppToolRunnerForTests(runner);
  await assert.rejects(publishNotes('u_pub4', 'work', 'Series', 'Title', 'body'), /create boom/);
});

test('moveToNotesFolder finds the folder and moves an existing doc', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderM' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docM' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  await moveToNotesFolder('u_mv1', 'work', 'docM', 'Series');
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.deepEqual(move.args, { file_id: 'docM', add_parents: 'folderM', remove_parents: 'root' });
});

test('findCalendarEvent carries attendee response status and organizer flag', async () => {
  setAccountsApiForTests(fakeAccounts([calAccount('ca_main', 'main')]));
  const { runner } = makeRunner((slug) => {
    if (slug !== 'GOOGLECALENDAR_EVENTS_LIST') return {};
    return {
      items: [ev('Team', T, T + 30 * MIN, [
        { email: 'a@x.test', displayName: 'A', responseStatus: 'declined' },
        { email: 'b@x.test', displayName: 'B', responseStatus: 'weird' },
        { email: 'c@x.test', displayName: 'C' },
        { email: 'o@x.test', displayName: 'O', organizer: true, responseStatus: 'accepted' },
      ])],
    };
  });
  setAppToolRunnerForTests(runner);
  const m = await findCalendarEvent('u_cal_resp', T, T + 60 * MIN);
  assert.ok(m);
  assert.deepEqual(m!.attendees, [
    { name: 'A', email: 'a@x.test', self: false, response: 'declined' },
    { name: 'B', email: 'b@x.test', self: false, response: null },
    { name: 'C', email: 'c@x.test', self: false, response: null },
    { name: 'O', email: 'o@x.test', self: false, response: 'accepted', organizer: true },
  ]);
});

test('meetingFolderName normalizes titles', () => {
  assert.equal(meetingFolderName('  Team  AI / sync '), 'Team AI - sync');
  assert.equal(meetingFolderName("Alex's 1:1"), 'Alex\u2019s 1:1');
  assert.equal(meetingFolderName(''), 'Unscheduled');
  assert.equal(meetingFolderName(null), 'Unscheduled');
  assert.equal(meetingFolderName('   '), 'Unscheduled');
  assert.equal(Array.from(meetingFolderName('x'.repeat(150))).length, 100);
});

test('publishNotes finds both folders and caches the series path', async () => {
  const { runner, calls } = makeRunner((slug, args) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docC' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return args.parent_folder_id === undefined ? { files: [{ id: 'rootC' }] } : { files: [{ id: 'seriesC' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docC' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_cache', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, true);
  const finds = calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER');
  assert.deepEqual(finds[0].args, { name_exact: 'Meeting notes' });
  assert.deepEqual(finds[1].args, { name_exact: 'Weekly', parent_folder_id: 'rootC' });
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.equal(move.args.add_parents, 'seriesC');
  const before = calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').length;
  await publishNotes('u_cache', 'work', 'Weekly', 'Title2', 'body');
  assert.equal(calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').length, before);
});

test('publishNotes with both folders found via files shape makes no CREATE_FOLDER call', async () => {
  const { runner, calls } = makeRunner((slug, args) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docBoth' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return args.parent_folder_id === undefined ? { files: [{ id: 'rootBoth' }] } : { files: [{ id: 'seriesBoth' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docBoth' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_both', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, true);
  assert.equal(calls.filter((c) => c.slug === 'GOOGLEDRIVE_CREATE_FOLDER').length, 0);
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.equal(move.args.add_parents, 'seriesBoth');
});

test('publishNotes creates the missing series folder under the root', async () => {
  const { runner, calls } = makeRunner((slug, args) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docS' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return args.parent_folder_id === undefined ? { files: [{ id: 'rootS' }] } : { files: [] };
    if (slug === 'GOOGLEDRIVE_CREATE_FOLDER') return { data: { folder_id: 'f9' } };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docS' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_series', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, true);
  const create = calls.find((c) => c.slug === 'GOOGLEDRIVE_CREATE_FOLDER')!;
  assert.deepEqual(create.args, { name: 'Weekly', parent_id: 'rootS' });
  const move = calls.find((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE')!;
  assert.equal(move.args.add_parents, 'f9');
});

test('publishNotes creates the missing root folder without parent_id or folder_name', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docR' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [] };
    if (slug === 'GOOGLEDRIVE_CREATE_FOLDER') return { id: 'rootNew' };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docR' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_root', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, true);
  const create = calls.find((c) => c.slug === 'GOOGLEDRIVE_CREATE_FOLDER' && c.args.name === 'Meeting notes')!;
  assert.deepEqual(create.args, { name: 'Meeting notes' });
});

test('publishNotes reports moved false when the move fails and drops the cache', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docF' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'rootF' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') throw new Error('move boom');
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_fail', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, false);
  assert.equal(r.url, 'https://docs.google.com/document/d/docF/edit');
  const before = calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').length;
  await publishNotes('u_fail', 'work', 'Weekly', 'Title2', 'body');
  assert.ok(calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').length > before);
});

test('moveToNotesFolder rejects when the move fails', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'rootMV' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') throw new Error('move boom');
    return {};
  });
  setAppToolRunnerForTests(runner);
  await assert.rejects(moveToNotesFolder('u_mvfail', 'work', 'docMV', 'Weekly'), /move boom/);
});

test('publishNotes reports moved false when the created folder has no id', async () => {
  const { runner } = makeRunner((slug, args) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docNI' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return args.parent_folder_id === undefined ? { files: [{ id: 'rootNI' }] } : { files: [] };
    if (slug === 'GOOGLEDRIVE_CREATE_FOLDER') return {};
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_noid', 'work', 'Weekly', 'Title', 'body');
  assert.equal(r.moved, false);
  assert.equal(r.docId, 'docNI');
});

test('every app tool call carries the account', async () => {
  const { runner, calls } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docAcc' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'rootAcc' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docAcc' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  await publishNotes('u_acct', 'work', 'Weekly', 'Title', 'body');
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.account === 'work'));
});

test('unwrapAppResult throws with the slug and inner error', () => {
  assert.throws(
    () => unwrapAppResult('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { data: { results: [{ response: { successful: false, error: 'x' } }] }, error: null }),
    /GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: x/,
  );
});

test('unwrapAppResult falls back to data_preview when data is absent', () => {
  assert.deepEqual(
    unwrapAppResult('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { data: { results: [{ response: { successful: true, data_preview: { documentId: 'D1' } } }] } }),
    { documentId: 'D1' },
  );
});

test('unwrapAppResult prefers data over data_preview', () => {
  assert.deepEqual(
    unwrapAppResult('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { data: { results: [{ response: { successful: true, data: { a: 1 }, data_preview: { a: 2 } } }] } }),
    { a: 1 },
  );
});

test('publishNotes resolves via FIND_FILE when create returns undefined', async () => {
  const { runner } = makeRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return undefined;
    if (slug === 'GOOGLEDRIVE_FIND_FILE') return { files: [{ id: 'F1' }] };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folder1' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'F1' };
    return {};
  });
  setAppToolRunnerForTests(runner);
  const r = await publishNotes('u_pubundef', 'work', 'Series', 'Title', 'body');
  assert.equal(r.docId, 'F1');
});
