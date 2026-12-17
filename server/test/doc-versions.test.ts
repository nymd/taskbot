import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { DeliverableError, editDeliverable, getDeliverable, restoreVersion } from '../src/deliverables.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { initChannels } from '../src/channels.js';

const app = createApp();
const T0 = now();

// createFile writes the bytes next to the row; keep them inside the worktree, not the repo data dir.
(env as any).filesDir = `${process.env.TMPDIR ?? '/tmp'}/doc-versions-files-${process.pid}`;

const USERS = ['u_dv_a', 'u_dv_b'];
for (const u of USERS) {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(u, `${u}@example.test`, u.toUpperCase(), T0);
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${u}-bot`, u, 'Bot', T0, T0);
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${u}`, u, T0, T0 + 30 * 86_400_000);
}
initChannels();
for (const u of USERS) {
  db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(`${u}-ch`, u, 'Channel A', 'Channel', 1, null, T0, T0);
  db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(`${u}-th`, u, `Task ${u}`, 'Task', 1, null, T0, T0);
}
db.prepare("INSERT OR IGNORE INTO tasks(id,bot_id,title,state,thread_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
  .run('task_dv_a', 'u_dv_a-bot', 'The task', 'working', 'u_dv_a-th', T0, T0);
db.prepare("INSERT OR IGNORE INTO tasks(id,bot_id,title,state,thread_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
  .run('task_dv_b', 'u_dv_b-bot', 'Task B', 'working', 'u_dv_b-th', T0, T0);

const cookie = (u: string) => `taskbot_session=tok_${u}`;
const req = (userId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(`/api/deliverables${path}`, { method, headers: { Cookie: cookie(userId), 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response) => (await res.json()) as any;

const call = async (name: string, userId: string, botId: string, args: any, origin?: 'user' | 'routine' | 'self') => {
  const ctx = { userId, botId, depth: 0, origin, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  return toolMap.get(name)!.impl(args, ctx);
};
const out = (r: any) => JSON.parse(String(r.output));

/** A file row for `userId`, assigned in `scope` when scope !== undefined; null channel is the main scope. */
function seedFile(userId: string, id: string, opts: { scope?: string | null; assigned?: boolean } = {}) {
  const { scope = null, assigned = true } = opts;
  db.prepare('INSERT OR REPLACE INTO files(id,user_id,channel_bot_id,bot_id,task_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, scope, scope === undefined ? null : scope, null, assigned ? T0 : null, 'f.txt', 'text/plain', 4, 'x'.repeat(4), 'upload', 'ready', T0);
  return id;
}
const versionRow = (id: string, version: number) =>
  (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? AND version=?').get(id, version) as any) ?? null;
const docRow = (id: string) => db.prepare('SELECT * FROM deliverables WHERE id=?').get(id) as any;

beforeEach(() => {
  db.prepare("DELETE FROM deliverables WHERE user_id IN ('u_dv_a','u_dv_b')").run();
  db.prepare('DELETE FROM deliverable_versions').run();
  db.prepare("DELETE FROM files WHERE user_id IN ('u_dv_a','u_dv_b')").run();
});

test('the owner edits a document into a new accepted version', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  const res = await req('u_dv_a', 'POST', `/${saved.id}/versions`, { baseVersion: 1, title: 'two', text: 'b' });
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { id: saved.id, version: 2 });
  const v2 = versionRow(saved.id, 2);
  assert.equal(v2.title, 'two');
  assert.equal(v2.text, 'b');
  assert.equal(v2.origin, 'user');
  assert.equal(v2.status, 'accepted');
  assert.equal(docRow(saved.id).updated_at >= T0, true);
  assert.equal(versionRow(saved.id, 1).status, 'accepted', 'the old version is untouched');
});

test('the owner restores an older version with its title, text, format and sources', async () => {
  seedFile('u_dv_a', 'file_dv_a', { scope: null });
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a', format: 'csv', sources: [{ file_id: 'file_dv_a', label: 'The data' }] }, 'user'));
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { id: saved.id, base_version: 1, title: 'two', text: 'b' }, 'user');
  const res = await req('u_dv_a', 'POST', `/${saved.id}/versions/1/restore`, { baseVersion: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { id: saved.id, version: 3 });
  const v3 = versionRow(saved.id, 3);
  assert.equal(v3.title, 'one');
  assert.equal(v3.text, 'a');
  assert.equal(v3.format, 'csv');
  assert.equal(v3.status, 'accepted');
  assert.equal(v3.origin, 'user');
  assert.deepEqual(JSON.parse(v3.sources), [{ fileId: 'file_dv_a', label: 'The data' }]);
  assert.equal(versionRow(saved.id, 1).status, 'accepted', 'the restored version keeps its own status');
});

test('a stale baseVersion is refused with 409 and writes nothing', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  const edit = await req('u_dv_a', 'POST', `/${saved.id}/versions`, { baseVersion: 0, title: 'two', text: 'b' });
  assert.equal(edit.status, 409);
  const restore = await req('u_dv_a', 'POST', `/${saved.id}/versions/1/restore`, { baseVersion: 7 });
  assert.equal(restore.status, 409);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM deliverable_versions WHERE deliverable_id=?').get(saved.id) as any).n, 1);
  assert.equal((await req('u_dv_a', 'POST', `/${saved.id}/versions`, { title: 'two', text: 'b' })).status, 409, 'a missing baseVersion is stale too');
});

test('another user or an unknown document or version is a 404 everywhere', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  for (const res of [
    await req('u_dv_b', 'POST', `/${saved.id}/versions`, { baseVersion: 1, title: 'x', text: 'y' }),
    await req('u_dv_b', 'POST', `/${saved.id}/versions/1/restore`, { baseVersion: 1 }),
    await req('u_dv_a', 'POST', `/dlv_missing/versions`, { baseVersion: 1, title: 'x', text: 'y' }),
    await req('u_dv_a', 'POST', `/dlv_missing/versions/1/restore`, { baseVersion: 1 }),
    await req('u_dv_a', 'POST', `/${saved.id}/versions/9/restore`, { baseVersion: 1 }),
  ]) {
    assert.equal(res.status, 404);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM deliverable_versions WHERE deliverable_id=?').get(saved.id) as any).n, 1);
  assert.equal((await req('u_dv_a', 'POST', `/${saved.id}/versions/abc/restore`, { baseVersion: 1 })).status, 404);
});

test('an invalid body is a 400', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  const bad = await app.request(`/api/deliverables/${saved.id}/versions`, { method: 'POST', headers: { Cookie: cookie('u_dv_a'), 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal((await req('u_dv_a', 'POST', `/${saved.id}/versions`, { baseVersion: 1, title: '  ', text: 'b' })).status, 400, 'a bad title is 400');
  assert.equal((await req('u_dv_a', 'POST', `/${saved.id}/versions`, { baseVersion: 1, title: 't', text: 'x'.repeat(40_001) })).status, 400, 'too much text is 400');
  assert.equal((await req('u_dv_a', 'POST', `/${saved.id}/versions`, [1, 2])).status, 400);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM deliverable_versions WHERE deliverable_id=?').get(saved.id) as any).n, 1);
});

test('a cross-site or foreign-Origin write is 403, a same-origin one passes', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  const cross = await app.request(`/api/deliverables/${saved.id}/versions`, {
    method: 'POST',
    headers: { Cookie: cookie('u_dv_a'), 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ baseVersion: 1, title: 'x', text: 'y' }),
  });
  assert.equal(cross.status, 403);
  const evil = await app.request(`/api/deliverables/${saved.id}/versions/1/restore`, {
    method: 'POST',
    headers: { Cookie: cookie('u_dv_a'), 'content-type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ baseVersion: 1 }),
  });
  assert.equal(evil.status, 403);
  const same = await req('u_dv_a', 'POST', `/${saved.id}/versions`, { baseVersion: 1, title: 'x', text: 'y' }, { Origin: (env as any).appUrl });
  assert.equal(same.status, 200);
  assert.equal((await app.request(`/api/deliverables/${saved.id}`, { headers: { Cookie: cookie('u_dv_a') } })).status, 200, 'GET needs no same-origin check');
});

test('a body over 512 KiB is refused with 413 before the handler runs', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  const big = JSON.stringify({ baseVersion: 1, title: 'x', text: 'y'.repeat(600 * 1024) });
  const res = await app.request(`/api/deliverables/${saved.id}/versions`, {
    method: 'POST',
    headers: { Cookie: cookie('u_dv_a'), 'content-type': 'application/json' },
    body: big,
  });
  assert.equal(res.status, 413);
  const chunked = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ baseVersion: 1, title: 'x' })));
      controller.enqueue(new TextEncoder().encode(' '.repeat(600 * 1024)));
      controller.close();
    },
  });
  const hidden = await app.request(`/api/deliverables/${saved.id}/versions/1/restore`, {
    method: 'POST',
    headers: { Cookie: cookie('u_dv_a'), 'content-type': 'application/json' },
    // @ts-expect-error a stream body is deliberately not a string
    body: chunked,
    duplex: 'half',
  });
  assert.equal(hidden.status, 413);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM deliverable_versions WHERE deliverable_id=?').get(saved.id) as any).n, 1);
});

test('a channel document keeps its channel after an owner edit and restore', async () => {
  const ch = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-ch', { title: 'ch doc', text: 'a' }, 'user'));
  assert.equal(docRow(ch.id).channel_bot_id, 'u_dv_a-ch');
  const edited = editDeliverable('u_dv_a', ch.id, { baseVersion: 1, title: 'ch edited', text: 'b' });
  assert.equal(edited.version, 2);
  assert.equal(docRow(ch.id).channel_bot_id, 'u_dv_a-ch', 'an edit never moves the document out of its channel');
  assert.equal(docRow(ch.id).bot_id, 'u_dv_a-ch');
  const restored = restoreVersion('u_dv_a', ch.id, 1, 2);
  assert.equal(restored.version, 3);
  assert.equal(docRow(ch.id).channel_bot_id, 'u_dv_a-ch', 'a restore never moves the document out of its channel');
  assert.equal(docRow(ch.id).bot_id, 'u_dv_a-ch');
  assert.equal(versionRow(ch.id, 3).text, 'a');
});

test('format and sources inherit from the previous version and default on a new document', async () => {
  seedFile('u_dv_a', 'file_dv_a', { scope: null });
  const first = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a', format: 'csv', sources: [{ file_id: 'file_dv_a', label: 'Data' }] }, 'user'));
  assert.equal(versionRow(first.id, 1).format, 'csv');
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { id: first.id, base_version: 1, title: 'two', text: 'b' }, 'user');
  assert.equal(versionRow(first.id, 2).format, 'csv', 'the format inherits');
  assert.deepEqual(JSON.parse(versionRow(first.id, 2).sources), [{ fileId: 'file_dv_a', label: 'Data' }], 'the sources inherit');

  const plain = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'plain', text: 'x' }, 'user'));
  assert.equal(versionRow(plain.id, 1).format, 'markdown', 'a new document defaults to markdown');
  assert.deepEqual(JSON.parse(versionRow(plain.id, 1).sources), [], 'a new document defaults to no sources');
  const csv = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'sheet', text: 'a,b', format: 'csv' }, 'user'));
  assert.equal(versionRow(csv.id, 1).format, 'csv');
  // A csv document saved again without format stays csv.
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { id: csv.id, base_version: 1, title: 'sheet 2', text: 'c,d' }, 'user');
  assert.equal(versionRow(csv.id, 2).format, 'csv');
  const edited = getDeliverable('u_dv_a', csv.id)!;
  assert.equal(edited.versions[0].format, 'csv');
  assert.deepEqual(edited.versions[0].sources, []);
});

test('each source rule: at most 20, one-line labels of 1-100 characters, own assigned file in the same scope', async () => {
  seedFile('u_dv_a', 'file_a_main', { scope: null });
  seedFile('u_dv_a', 'file_a_ch', { scope: 'u_dv_a-ch' });
  seedFile('u_dv_a', 'file_a_unassigned', { scope: null, assigned: false });
  seedFile('u_dv_b', 'file_b_main', { scope: null });
  const many = Array.from({ length: 21 }, (_, i) => ({ file_id: 'file_a_main', label: `f${i}` }));
  for (const [sources, why] of [
    [many, 'more than 20 sources'],
    [[{ file_id: 'file_a_main', label: '' }], 'an empty label'],
    [[{ file_id: 'file_a_main', label: '   ' }], 'a whitespace-only label'],
    [[{ file_id: 'file_a_main', label: 'a\u2028b' }], 'a label with U+2028'],
    [[{ file_id: 'file_a_main', label: 'a\u2029b' }], 'a label with U+2029'],
    [[{ file_id: 'file_a_main', label: 'x'.repeat(101) }], 'a 101-character label'],
    [[{ file_id: 'file_a_main', label: 'two\nlines' }], 'a label over two lines'],
    [[{ file_id: 'file_b_main', label: 'x' }], "another user's file"],
    [[{ file_id: 'file_a_unassigned', label: 'x' }], 'an unassigned upload'],
    [[{ file_id: 'file_missing', label: 'x' }], 'an unknown file'],
  ] as const) {
    const res = String((await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 't', text: 'x', sources }, 'user')).output);
    assert.match(res.toLowerCase(), /source|label|file/, why);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM deliverables WHERE user_id='u_dv_a'").get() as any).n, 0, `${why} writes nothing`);
  }
  // A file from another channel, and the right file from this channel, both from the channel scope.
  assert.match(String((await call('save_deliverable', 'u_dv_a', 'u_dv_a-ch', { title: 't', text: 'x', sources: [{ file_id: 'file_a_main', label: 'x' }] }, 'user')).output), /source/i, "a main-scope file is not in the channel scope");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM deliverables WHERE user_id='u_dv_a'").get() as any).n, 0);
  const ok = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-ch', { title: 'ch', text: 'x', sources: [{ file_id: 'file_a_ch', label: 'Channel data' }] }, 'user'));
  assert.deepEqual(JSON.parse(versionRow(ok.id, 1).sources), [{ fileId: 'file_a_ch', label: 'Channel data' }]);
  // An inherited source is not re-validated: editing the channel document without sources keeps them.
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-ch', { id: ok.id, base_version: 1, title: 'ch 2', text: 'y' }, 'user');
  assert.deepEqual(JSON.parse(versionRow(ok.id, 2).sources), [{ fileId: 'file_a_ch', label: 'Channel data' }]);
});

test('the task id comes from the thread and is stored only once', async () => {
  const first = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-th', { title: 'task doc', text: 'a' }, 'user'));
  assert.equal(docRow(first.id).task_id, 'task_dv_a');
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-th', { id: first.id, base_version: 1, title: 'task doc 2', text: 'b' }, 'user');
  assert.equal(docRow(first.id).task_id, 'task_dv_a');
  const main = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'main doc', text: 'a' }, 'user'));
  assert.equal(docRow(main.id).task_id, null, 'a document from a non-thread Bot has no task');
  assert.equal((await json(await req('u_dv_a', 'GET', `/${first.id}`))).item.taskId, 'task_dv_a');
  assert.equal((await json(await req('u_dv_a', 'GET', `/${main.id}`))).item.taskId, null);
});

test('the tool takes format and sources and says where figures came from', async () => {
  const save = toolMap.get('save_deliverable')!;
  assert.deepEqual(Object.keys((save.parameters as any).properties).sort(), ['base_version', 'format', 'id', 'sources', 'text', 'title']);
  assert.deepEqual((save.parameters as any).properties.format.enum, ['markdown', 'csv']);
  assert.equal((save.parameters as any).properties.sources.items.properties.label.type, 'string');
  assert.ok(save.description.includes('sources'), 'the description points figures to sources');
  assert.ok(save.description.toLowerCase().includes('csv'), 'the description names the csv format');
  assert.ok(save.description.includes('spreadsheet'), 'the description says csv is for spreadsheets');
});

test('a self-turn version stays a proposal', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'self'));
  assert.equal(versionRow(saved.id, 1).status, 'proposed');
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { id: saved.id, base_version: 1, title: 'two', text: 'b' }, 'self');
  assert.equal(versionRow(saved.id, 2).status, 'proposed');
  // The owner's own edit and restore are user-origin and accepted even on a document a self turn wrote.
  const edited = editDeliverable('u_dv_a', saved.id, { baseVersion: 2, title: 'two', text: 'c' });
  assert.equal(edited.status, 'accepted');
  assert.equal(versionRow(saved.id, 3).status, 'accepted');
  const restored = restoreVersion('u_dv_a', saved.id, 1, 3);
  assert.equal(restored.status, 'accepted');
  assert.equal(versionRow(saved.id, 4).status, 'accepted');
});

test('old rows read as markdown and no sources', async () => {
  db.prepare("INSERT INTO deliverables(id,user_id,created_at,updated_at) VALUES ('dlv_old','u_dv_a',?,?)").run(T0, T0);
  db.prepare("INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES ('dlv_old',1,'old','text','user','proposed',?)").run(T0);
  const found = getDeliverable('u_dv_a', 'dlv_old')!;
  assert.equal(found.versions[0].format, 'markdown');
  assert.deepEqual(found.versions[0].sources, []);
  assert.equal(found.item.taskId, null);
  // Corrupt sources JSON reads as [] too.
  db.prepare("UPDATE deliverable_versions SET sources='not json' WHERE deliverable_id='dlv_old'").run();
  assert.deepEqual(getDeliverable('u_dv_a', 'dlv_old')!.versions[0].sources, []);
  db.prepare("DELETE FROM deliverables WHERE id='dlv_old'").run();
});

test('a present but invalid format or sources is refused, not silently dropped', async () => {
  for (const [args, why] of [
    [{ title: 't', text: 'x', format: 'CSV' }, 'an uppercase format'],
    [{ title: 't', text: 'x', format: 'pdf' }, 'an unknown format'],
    [{ title: 't', text: 'x', sources: 'not a list' }, 'sources as a JSON string'],
    [{ title: 't', text: 'x', sources: { file_id: 'f', label: 'l' } }, 'sources as a single object'],
  ] as const) {
    const res = String((await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', args, 'user')).output);
    assert.match(res, /format must be markdown or csv|sources must be a list/, why);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM deliverables WHERE user_id='u_dv_a'").get() as any).n, 0, `${why} writes nothing`);
  }
  // A valid csv save followed by one without the fields still inherits.
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a', format: 'csv' }, 'user'));
  await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { id: saved.id, base_version: 1, title: 'two', text: 'b' }, 'user');
  assert.equal(versionRow(saved.id, 2).format, 'csv');
});

test('the owner functions return synchronously and throw the documented errors', async () => {
  const saved = out(await call('save_deliverable', 'u_dv_a', 'u_dv_a-bot', { title: 'one', text: 'a' }, 'user'));
  assert.throws(() => editDeliverable('u_dv_b', saved.id, { baseVersion: 1, title: 'x', text: 'y' }), (e: any) => e instanceof DeliverableError && e.message === 'not found');
  assert.throws(() => editDeliverable('u_dv_a', 'dlv_missing', { baseVersion: 1, title: 'x', text: 'y' }), (e: any) => e instanceof DeliverableError && e.message === 'not found');
  assert.throws(() => editDeliverable('u_dv_a', saved.id, { baseVersion: 99, title: 'x', text: 'y' }), (e: any) => e instanceof DeliverableError && e.message.startsWith('stale base_version'));
  assert.throws(() => restoreVersion('u_dv_a', saved.id, 9, 99), (e: any) => e instanceof DeliverableError && e.message.startsWith('stale base_version'));
  assert.throws(() => restoreVersion('u_dv_a', saved.id, 9, 1), (e: any) => e instanceof DeliverableError && e.message === 'not found');
  assert.throws(() => editDeliverable('u_dv_a', saved.id, { baseVersion: 1, title: '   ', text: 'y' }), (e: any) => e instanceof DeliverableError && /title/.test(e.message));
  assert.equal(versionRow(saved.id, 2), null, 'a failed edit writes nothing');
});