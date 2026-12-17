import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { assignFile, cleanupUnassigned, createFile, deleteFile, filePath, getFile, readParts, replaceParts } from '../src/files/store.js';
import { isExtracting } from '../src/files/jobs.js';
import { sha256 } from '../src/lib/ids.js';

const app = createApp();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-api-'));
(env as any).filesDir = tmpDir;

function login(id: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${id}`, id, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${id}`;
}

const cookie = (id: string) => login(id);

function user(id: string) {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', now());
  return id;
}

function upload(cookieHeader: string, name: string, content: string, type = 'text/plain') {
  const fd = new FormData();
  fd.set('file', new File([content], name, { type }));
  return app.request('/api/files', { method: 'POST', headers: { Cookie: cookieHeader }, body: fd });
}

test('upload, get, content headers, delete removes bytes', async () => {
  const ck = cookie('fa');
  const res = await upload(ck, 'notes.txt', 'hello world');
  assert.equal(res.status, 200);
  const { file } = (await res.json()) as any;
  assert.equal(file.name, 'notes.txt');
  assert.equal(file.status, 'processing');
  assert.equal(file.summary, 'Reading…');
  assert.equal(file.kind, 'upload');

  const got = await app.request(`/api/files/${file.id}`, { headers: { Cookie: ck } });
  assert.equal(got.status, 200);
  assert.equal((await got.json() as any).file.id, file.id);

  const content = await app.request(`/api/files/${file.id}/content`, { headers: { Cookie: ck } });
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'application/octet-stream');
  assert.match(content.headers.get('content-disposition')!, /^attachment; filename=/);
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(content.headers.get('cache-control'), 'no-store');
  assert.equal(await content.text(), 'hello world');
  assert.ok(fs.existsSync(filePath(file.id)));

  const del = await app.request(`/api/files/${file.id}`, { method: 'DELETE', headers: { Cookie: ck } });
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), { ok: true });
  assert.ok(!fs.existsSync(filePath(file.id)));
});

test('signed out gets 401', async () => {
  const res = await app.request('/api/files', { method: 'POST', body: new FormData() });
  assert.equal(res.status, 401);
});

test('another user and unknown ids are 404', async () => {
  const ckA = cookie('fb-a');
  const ckB = cookie('fb-b');
  const up = await upload(ckA, 'a.txt', 'aaa');
  const { file } = (await up.json()) as any;
  for (const p of [`/api/files/${file.id}`, `/api/files/${file.id}/content`]) {
    assert.equal((await app.request(p, { headers: { Cookie: ckB } })).status, 404);
  }
  assert.equal((await app.request(`/api/files/${file.id}`, { method: 'DELETE', headers: { Cookie: ckB } })).status, 404);
  assert.equal((await app.request('/api/files/nope', { headers: { Cookie: ckA } })).status, 404);
});

test('cross-site and foreign Origin refused; same Origin and no Origin accepted', async () => {
  const ck = cookie('fc');
  const form = () => {
    const fd = new FormData();
    fd.set('file', new File(['x'], 'x.txt', { type: 'text/plain' }));
    return fd;
  };
  const crossSite = await app.request('/api/files', {
    method: 'POST',
    headers: { Cookie: ck, 'Sec-Fetch-Site': 'cross-site' },
    body: form(),
  });
  assert.equal(crossSite.status, 403);
  const foreign = await app.request('/api/files', {
    method: 'POST',
    headers: { Cookie: ck, Origin: 'https://evil.example' },
    body: form(),
  });
  assert.equal(foreign.status, 403);
  const same = await app.request('/api/files', {
    method: 'POST',
    headers: { Cookie: ck, Origin: (env as any).appUrl },
    body: form(),
  });
  assert.equal(same.status, 200);
  const none = await app.request('/api/files', { method: 'POST', headers: { Cookie: ck }, body: form() });
  assert.equal(none.status, 200);
});

test('missing or empty file is 400', async () => {
  const ck = cookie('fd');
  const missing = await app.request('/api/files', { method: 'POST', headers: { Cookie: ck }, body: new FormData() });
  assert.equal(missing.status, 400);
  const fd = new FormData();
  fd.set('file', new File([''], 'e.txt'));
  const empty = await app.request('/api/files', { method: 'POST', headers: { Cookie: ck }, body: fd });
  assert.equal(empty.status, 400);
});

test('over-limit upload is 413', async () => {
  const ck = cookie('fe');
  const prev = (env as any).fileMaxMb;
  (env as any).fileMaxMb = 1;
  try {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(2 * 1024 * 1024)], 'big.bin', { type: 'application/octet-stream' }));
    const res = await app.request('/api/files', { method: 'POST', headers: { Cookie: ck }, body: fd });
    assert.equal(res.status, 413);
    assert.ok((await res.json()).error);
  } finally {
    (env as any).fileMaxMb = prev;
  }
});

test('a traversal file name stays inside filesDir', async () => {
  const ck = cookie('ff');
  const up = await upload(ck, '../../evil.txt', 'x');
  assert.equal(up.status, 200);
  const { file } = (await up.json()) as any;
  assert.ok(!file.name.includes('/'));
  assert.equal(path.dirname(filePath(file.id)), path.resolve(tmpDir));
  assert.ok(fs.existsSync(filePath(file.id)));
});

test('assignFile reuses the id in the same scope and copies in another', () => {
  const info = createFile({ userId: user('fa2'), name: 'a.txt', mime: 'text/plain', bytes: Buffer.from('hello'), kind: 'upload' });
  assert.equal(info.botId, null);
  const to = { botId: 'b1', channelBotId: null as string | null, taskId: null as string | null };
  const first = assignFile('fa2', info.id, to);
  assert.equal(first, info.id);
  const again = assignFile('fa2', info.id, { botId: 'b1', channelBotId: null, taskId: 't1' });
  assert.equal(again, info.id);
  replaceParts(info.id, 'ready', [{ ord: 0, label: 'p', kind: 'text', text: 'x', status: 'ok', note: '' }]);
  const got = readParts('fa2', null, info.id, 0, 0);
  assert.ok(got);
  const after = db.prepare('SELECT bot_id,task_id FROM files WHERE id=?').get(info.id) as any;
  assert.equal(after.bot_id, 'b1');
  assert.equal(after.task_id, 't1');

  const copy = assignFile('fa2', info.id, { botId: 'b2', channelBotId: 'ch1', taskId: null });
  assert.notEqual(copy, info.id);
  const copied = readParts('fa2', 'ch1', copy!, 0, 0);
  assert.ok(copied);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM files').get()!.n >= 2, true);
  assert.equal(assignFile('fa2', 'missing', to), null);
});

test('assignFile queues a copied row that is still processing', () => {
  const info = createFile({ userId: user('fa8'), name: 'q.txt', mime: 'text/plain', bytes: Buffer.from('x'), kind: 'upload' });
  assert.equal(info.status, 'processing');
  const first = assignFile('fa8', info.id, { botId: 'b1', channelBotId: null, taskId: 't1' });
  assert.equal(first, info.id);
  const copy = assignFile('fa8', info.id, { botId: 'b2', channelBotId: 'ch1', taskId: null })!;
  assert.notEqual(copy, info.id);
  // The copy keeps the processing status and joins the queue instead of waiting for a restart.
  assert.equal((db.prepare('SELECT status FROM files WHERE id=?').get(copy) as any).status, 'processing');
  assert.equal(isExtracting(copy), true);
  // A copy of a finished row is not queued again.
  replaceParts(info.id, 'ready', [{ ord: 0, label: 'p', kind: 'text', text: 'x', status: 'ok', note: '' }]);
  const done = assignFile('fa8', info.id, { botId: 'b3', channelBotId: 'ch2', taskId: null })!;
  assert.notEqual(done, copy);
  assert.equal((db.prepare('SELECT status FROM files WHERE id=?').get(done) as any).status, 'ready');
  assert.equal(isExtracting(done), false);
});

test('readParts refuses unassigned and other-scope files and pages long text', () => {
  const info = createFile({ userId: user('fa3'), name: 'b.txt', mime: 'text/plain', bytes: Buffer.from('x'), kind: 'upload' });
  assert.equal(readParts('fa3', null, info.id), null);
  const long = 'a'.repeat(12_001);
  replaceParts(info.id, 'ready', [{ ord: 0, label: 'p1', kind: 'text', text: long, status: 'ok', note: '' }]);
  const assigned = assignFile('fa3', info.id, { botId: 'b1', channelBotId: null, taskId: 't1' });
  assert.equal(assigned, info.id);
  assert.equal(readParts('fa3', 'ch9', info.id), null);
  const page1 = readParts('fa3', null, info.id, 0, 0)!;
  assert.equal(page1.text.length, 12_000);
  assert.equal(page1.nextOffset, 12_000);
  assert.equal(page1.ord, 0);
  assert.equal(page1.parts, 1);
  const page2 = readParts('fa3', null, info.id, 0, 12_000)!;
  assert.equal(page2.text, 'a');
  assert.equal(page2.nextOffset, null);
  assert.equal(readParts('fa3', null, info.id, 7), null);
});

test('replaceParts sets the status and summary', () => {
  const info = createFile({ userId: user('fa4'), name: 'c.txt', mime: 'text/plain', bytes: Buffer.from('x'), kind: 'upload' });
  assert.equal(replaceParts('nope', 'ready', []), false);
  const ok = replaceParts(info.id, 'ready', [
    { ord: 0, label: 'a', kind: 'text', text: 'a', status: 'ok', note: '' },
    { ord: 1, label: 'b', kind: 'text', text: 'b', status: 'unclear', note: '' },
    { ord: 2, label: 'c', kind: 'text', text: 'c', status: 'skipped', note: '' },
  ]);
  assert.equal(ok, true);
  const got = db.prepare('SELECT status FROM files WHERE id=?').get(info.id) as any;
  assert.equal(got.status, 'ready');
  const listed = createFile({ userId: user('fa4'), name: 'z.txt', mime: 'text/plain', bytes: Buffer.from('x'), kind: 'upload' });
  replaceParts(listed.id, 'partial', []);
  const li = getFile('fa4', listed.id)!;
  assert.equal(li.parts.length, 0);
  assert.equal(li.summary, '0 read, 0 unclear, 0 skipped');
  assert.equal(readParts('fa4', null, assignFile('fa4', listed.id, { botId: 'b', channelBotId: null, taskId: null })!, 0, 0), null);
});

test('first assignment of a never-assigned upload assigns the file itself; same-scope reassignment keeps its bot', () => {
  const info = createFile({ userId: user('fa6'), name: 'd.txt', mime: 'text/plain', bytes: Buffer.from('hello'), kind: 'upload' });
  const first = assignFile('fa6', info.id, { botId: 'b9', channelBotId: 'chX', taskId: null });
  assert.equal(first, info.id);
  const row = db.prepare('SELECT assigned_at, channel_bot_id, bot_id, task_id FROM files WHERE id=?').get(info.id) as any;
  assert.ok(row.assigned_at);
  assert.equal(row.channel_bot_id, 'chX');
  assert.equal(row.bot_id, 'b9');
  const assignedAt = row.assigned_at;
  const again = assignFile('fa6', info.id, { botId: 'b10', channelBotId: 'chX', taskId: 't5' });
  assert.equal(again, info.id);
  const after = db.prepare('SELECT assigned_at, bot_id, task_id FROM files WHERE id=?').get(info.id) as any;
  assert.equal(after.bot_id, 'b9');
  assert.equal(after.task_id, 't5');
  assert.equal(after.assigned_at, assignedAt);
});

test('a long file name is never cut in the middle of a surrogate pair', () => {
  const info = createFile({ userId: user('fa7'), name: 'a'.repeat(199) + '\u{1F600}', mime: 'text/plain', bytes: Buffer.from('x'), kind: 'upload' });
  assert.equal(info.name.length, 199);
  const last = info.name.charCodeAt(info.name.length - 1);
  assert.ok(!(last >= 0xd800 && last <= 0xdbff));
});

test('a device request with a foreign Origin passes', async () => {
  const prev = process.env.TASKBOT_DEVICE_URL;
  const prevEmails = process.env.ALLOWED_EMAILS;
  process.env.TASKBOT_DEVICE_URL = 'https://phone.test';
  process.env.ALLOWED_EMAILS = 'fdev@example.test';
  try {
    const uid = user('fdev');
    db.prepare('INSERT INTO devices(id,user_id,name,token_hash,created_at) VALUES (?,?,?,?,?)').run('dev_fx', uid, 'P', sha256('devtok_fx'), now());
    const fd = new FormData();
    fd.set('file', new File(['x'], 'x.txt', { type: 'text/plain' }));
    const res = await app.request('/api/files', {
      method: 'POST',
      headers: { authorization: 'Bearer devtok_fx', Origin: 'https://evil.example' },
      body: fd,
    });
    assert.equal(res.status, 200);
  } finally {
    if (prev === undefined) delete process.env.TASKBOT_DEVICE_URL;
    else process.env.TASKBOT_DEVICE_URL = prev;
    if (prevEmails === undefined) delete process.env.ALLOWED_EMAILS;
    else process.env.ALLOWED_EMAILS = prevEmails;
  }
});

test('cleanup removes old unassigned uploads, keeps assigned files whose bot and task were deleted', () => {
  const t = now();
  const old = createFile({ userId: user('fa5'), name: 'old.txt', mime: 'text/plain', bytes: Buffer.from('old'), kind: 'upload' });
  db.prepare('UPDATE files SET created_at=? WHERE id=?').run(t - 48 * 3600 * 1000, old.id);
  const assigned = createFile({ userId: user('fa5'), name: 'keep.txt', mime: 'text/plain', bytes: Buffer.from('keep'), kind: 'upload' });
  assignFile('fa5', assigned.id, { botId: 'bx', channelBotId: null, taskId: 'tx' });
  db.prepare('UPDATE files SET created_at=? WHERE id=?').run(t - 48 * 3600 * 1000, assigned.id);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bx', 'fa5', 'B', t, t);
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('tx', 'bx', 'T', 'done', t, t);
  db.prepare('DELETE FROM bots WHERE id=?').run('bx');
  db.prepare('DELETE FROM tasks WHERE id=?').run('tx');

  const removed = cleanupUnassigned(t);
  assert.ok(removed >= 1);
  assert.equal(db.prepare('SELECT 1 FROM files WHERE id=?').get(old.id), undefined);
  assert.ok(!fs.existsSync(filePath(old.id)));
  const kept = db.prepare('SELECT * FROM files WHERE id=?').get(assigned.id) as any;
  assert.ok(kept);
  assert.equal(kept.bot_id, null);
  assert.equal(kept.task_id, null);
  assert.ok(fs.existsSync(filePath(assigned.id)));
  deleteFile('fa5', assigned.id);
});