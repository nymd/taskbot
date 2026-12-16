import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { backfillTaskAreas, db, now } from '../src/db.js';
import { areaForAccount, parseArea } from '../src/area.js';
import { env } from '../src/env.js';
import { hub } from '../src/lib/hub.js';
import type { ServerEvent } from '../src/types.js';
import { inboxApi, listItems } from '../src/inbox.js';
import { api } from '../src/routes.js';
import { TOOLS } from '../src/agent/tools.js';
import { INBOX_TOOLS } from '../src/agent/tools-inbox.js';
import { runMeetingOnce } from '../src/meetings/pipeline.js';
import { setAppToolRunnerForTests } from '../src/meetings/google.js';

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T18:00:00.000Z');
const dayOf = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

const app = new Hono().route('/api', api).route('/api/inbox', inboxApi);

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

function addTask(id: string, botId: string, note: string, area: string | null = null): void {
  const t = now();
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,area,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, botId, `Task ${id}`, 'todo', note, area, t, t);
}

function addMeeting(id: string, userId: string, title: string, calendarAccount: string | null, startedAt: number): void {
  const t = now();
  db.prepare('INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,title,status,attendees,speakers,segments,calendar_account,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, 'zoom', 'auto', startedAt, startedAt + 45 * 60_000, title, 'done', '[]', '{}', '[]', calendarAccount, t, t);
}

const taskArea = (id: string): string | null => (db.prepare('SELECT area FROM tasks WHERE id=?').get(id) as any).area;

// ---------- 1. areaForAccount / parseArea ----------

test('areaForAccount maps account aliases', () => {
  assert.equal(areaForAccount('work'), 'work');
  assert.equal(areaForAccount('WORK'), 'work');
  assert.equal(areaForAccount('main'), 'personal');
  assert.equal(areaForAccount('personal'), 'personal');
  assert.equal(areaForAccount('home'), 'personal');
  assert.equal(areaForAccount('Home'), 'personal');
  assert.equal(areaForAccount('main-2'), 'personal');
  assert.equal(areaForAccount('main-3'), 'personal');
  assert.equal(areaForAccount('MAIN-10'), 'personal');
  assert.equal(areaForAccount('work-2'), null);
  assert.equal(areaForAccount('slack'), null);
  assert.equal(areaForAccount(''), null);
  assert.equal(areaForAccount(null), null);
  assert.equal(areaForAccount(undefined), null);
});

test('parseArea accepts work, personal and null, rejects everything else', () => {
  assert.equal(parseArea('work'), 'work');
  assert.equal(parseArea('personal'), 'personal');
  assert.equal(parseArea(null), null);
  assert.equal(parseArea(undefined), undefined);
  assert.equal(parseArea('none'), undefined);
  assert.equal(parseArea('WORK'), undefined);
  assert.equal(parseArea(42), undefined);
  assert.equal(parseArea({}), undefined);
});

// ---------- 2/3. migration on an old database + backfill (subprocess: the test DB is :memory: at import time) ----------

const OLD_DB_SCRIPT = `
import Database from 'better-sqlite3';
const file = process.env.DB_PATH;
{
  const db = new Database(file);
  db.exec(\`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, created_at INTEGER);
        CREATE TABLE bots (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', is_primary INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'working', note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE meetings (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, calendar_account TEXT, status TEXT NOT NULL DEFAULT 'queued', saved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  \`);
  const S = \${JSON.stringify(START)};
  const day = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.TZDESK, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const note = (title, ms) => \`From "\${title}" (\${day(ms)}): "evidence"\`;
  const t = 1;
  const u = (id) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, id + '@e.test', 'A', t);
  const b = (id, uid) => db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, uid, 'B', t, t);
  const m = (id, uid, title, acc, at) => db.prepare('INSERT INTO meetings(id,user_id,title,started_at,ended_at,calendar_account,status,saved,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, uid, title, at, at + 1, acc, 'done', 1, t, t);
  const k = (id, bid, title, noteText) => db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, bid, title, 'todo', noteText, t, t);
  u('u_m1'); u('u_m2'); b('b_m1', 'u_m1'); b('b_m2', 'u_m2');
  m('m_a', 'u_m1', 'Team sync', 'work', S);
  m('m_b', 'u_m1', 'Life chat', 'main', S);
  m('m_c', 'u_m2', 'Team sync', 'personal', S);
  m('m_d', 'u_m1', '100%_review', 'work', S);
  m('m_e', 'u_m1', '100abc_review', 'personal', S);
  m('m_f', 'u_m2', 'Solo', 'work', S);
  m('m_g', 'u_m1', 'Review "Q4" plan', 'work', S);
  m('m_h', 'u_m1', 'Split sync', 'work', S);
  m('m_i', 'u_m1', 'Split sync', 'main', S);
  k('t_a', 'b_m1', 'A', note('Team sync', S));
  k('t_b', 'b_m1', 'B', note('Life chat', S));
  k('t_c', 'b_m1', 'C', note('Team sync', S + 365 * 24 * 3600_000)); // date does not match the meeting
  k('t_d', 'b_m1', 'D', note('Solo', S)); // only u_m2 has a "Solo" meeting
  k('t_e', 'b_m2', 'E', note('Team sync', S)); // u_m2's own meeting
  k('t_f', 'b_m1', 'F', note('100%_review', S));
  k('t_g', 'b_m1', 'G', note('100abc_review', S));
  k('t_h', 'b_m1', 'H', note('Review "Q4" plan', S));
  k('t_i', 'b_m1', 'I', note('Split sync', S));
  db.close();
}
const mod = await import(process.env.DB_TS);
const rows = mod.db.prepare('SELECT id, area FROM tasks ORDER BY id').all();
process.stdout.write(JSON.stringify(rows));
`;

test('the area column is added to an old tasks table and the backfill fills it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-old-'));
  const file = path.join(dir, 'old.db');
  const dbTs = fileURLToPath(new URL('../src/db.ts', import.meta.url));
  const script = OLD_DB_SCRIPT.replace('${JSON.stringify(START)}', String(START));
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, DB_PATH: file, DB_TS: pathToFileURL(dbTs).href, TZDESK: env.desktopTimezone },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const areas = Object.fromEntries((JSON.parse(out) as { id: string; area: string | null }[]).map((r) => [r.id, r.area]));
  assert.equal(areas.t_a, 'work', 'a work meeting gives work');
  assert.equal(areas.t_b, 'personal', 'a main meeting gives personal');
  assert.equal(areas.t_c, null, 'a date that does not match the meeting does not backfill');
  assert.equal(areas.t_d, null, 'another user\'s meeting with the same title does not match');
  assert.equal(areas.t_e, 'personal', 'the other user\'s own task backfills from their own meeting');
  assert.equal(areas.t_f, 'work', 'a title containing % and _ matches by string comparison');
  assert.equal(areas.t_g, 'personal', 'the exact-title meeting wins for a % title');
  assert.equal(areas.t_h, 'work', 'a title containing quotes is matched by prefix, not parsed out of the note');
  assert.equal(areas.t_i, null, 'matching meetings on different accounts leave the task NULL');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an invalid DESKTOP_TIMEZONE does not stop startup: the backfill failure is caught and logged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-tz-'));
  const file = path.join(dir, 'badtz.db');
  const dbTs = fileURLToPath(new URL('../src/db.ts', import.meta.url));
  const script = `
    import Database from 'better-sqlite3';
    {
      const db = new Database(process.env.DB_PATH);
      db.exec(\`
        CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, created_at INTEGER);
    CREATE TABLE bots (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', is_primary INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'working', note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE meetings (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, calendar_account TEXT, status TEXT NOT NULL DEFAULT 'queued', saved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      \`);
      db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_tz', 'u_tz@e.test', 'A', 1);
      db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_tz', 'u_tz', 'B', 1, 1);
      db.prepare('INSERT INTO meetings(id,user_id,title,started_at,ended_at,calendar_account,status,saved,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run('m_tz', 'u_tz', 'Sync', ${START}, ${START + 1}, 'work', 'done', 1, 1, 1);
      db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('t_tz', 'b_tz', 'T', 'todo', 'From "Sync" (${dayOf(START)}): "x"', 1, 1);
      db.close();
    }
    const mod = await import(process.env.DB_TS);
    process.stdout.write(JSON.stringify(mod.db.prepare('SELECT area FROM tasks WHERE id=?').get('t_tz')));
  `;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, DB_PATH: file, DB_TS: pathToFileURL(dbTs).href, DESKTOP_TIMEZONE: 'Mars/Olympus_Mons' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.deepEqual(JSON.parse(out), { area: null }, 'the backfill threw on the bad timezone but the database still loaded');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- backfill on the live-schema database ----------

test('backfillTaskAreas fills NULL areas from meetings and never overwrites', () => {
  db.prepare("INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES ('u_bf','u_bf@example.test','A',?)").run(now());
  makeBot('u_bf', 'b_bf');
  addMeeting('bf_m1', 'u_bf', 'Retro 100%', 'work', START);
  addMeeting('bf_m2', 'u_bf', 'Family call', 'main', START);
  addTask('bf_t1', 'b_bf', `From "Retro 100%" (${dayOf(START)}): "x"`);
  addTask('bf_t2', 'b_bf', `From "Family call" (${dayOf(START)}): "x"`);
  addTask('bf_t3', 'b_bf', `From "Retro 100%" (${dayOf(START + DAY)}): "x"`); // wrong date
  addTask('bf_t4', 'b_bf', `From "Retro 100%" (${dayOf(START)}): "x"`, 'personal'); // already set
  addTask('bf_t5', 'b_bf', `From "Retro 100%" (${dayOf(START)}): "x"`, 'none'); // user chose None
  addMeeting('bf_m3', 'u_bf', 'Review "Q4" plan', 'work', START);
  addTask('bf_t6', 'b_bf', `From "Review "Q4" plan" (${dayOf(START)}): "x"`);
  addMeeting('bf_m4', 'u_bf', 'Split sync', 'work', START);
  addMeeting('bf_m5', 'u_bf', 'Split sync', 'main', START);
  addTask('bf_t7', 'b_bf', `From "Split sync" (${dayOf(START)}): "x"`);
  backfillTaskAreas();
  assert.equal(taskArea('bf_t1'), 'work');
  assert.equal(taskArea('bf_t2'), 'personal');
  assert.equal(taskArea('bf_t3'), null);
  assert.equal(taskArea('bf_t4'), 'personal', 'a set area is never overwritten');
  assert.equal(taskArea('bf_t5'), 'none', 'None stays None after the backfill runs again');
  assert.equal(taskArea('bf_t6'), 'work', 'a title containing quotes is backfilled');
  assert.equal(taskArea('bf_t7'), null, 'meetings of one user matching on different accounts leave the task NULL');
  backfillTaskAreas();
  assert.equal(taskArea('bf_t5'), 'none', 'None stays None after the backfill runs again');
});

// ---------- 4. meeting save sets area ----------

test('a meeting save gives its tasks the meeting account\'s area', async () => {
  login('u_msave');
  makeBot('u_msave', 'b_msave', 1);
  const t = now();
  db.prepare('INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,title,status,attendees,speakers,segments,notes,calendar_account,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('mtg_area_1', 'u_msave', 'zoom', 'auto', START, START + 45 * 60_000, 'Area sync', 'saving', '[]', '{}', '[]',
      JSON.stringify({ title: 'Area sync', headline: '', summary: 's', decisions: [], facts: [], actionItems: [{ owner: 'A', task: 'Send the deck', due: null, mine: true, evidence: 'e' }], mentions: [] }),
      'work', t, t);
  setAppToolRunnerForTests((async (_u: string, slug: string) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docX' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  }) as any);
  await runMeetingOnce('mtg_area_1');
  const task = db.prepare("SELECT * FROM tasks WHERE bot_id='b_msave'").get() as any;
  assert.ok(task, 'the meeting created its task');
  assert.equal(task.area, 'work');
  assert.ok(task.note.startsWith(`From "Area sync" (${dayOf(START)})`));
});

// ---------- 5. create_task ----------

const ctxOf = (userId: string, botId: string) => ({ userId, botId, enqueueBotMessage: () => {}, depth: 0, origin: 'user' as const });

test('create_task defaults to working with no area, and todo dedupes by title', async () => {
  login('u_ct');
  makeBot('u_ct', 'b_ct');
  const create = TOOLS.find((t) => t.name === 'create_task')!;
  const first = JSON.parse((await create.impl({ title: 'Buy milk' }, ctxOf('u_ct', 'b_ct'))).output as string);
  const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(first.task_id) as any;
  assert.equal(row.state, 'working');
  assert.equal(row.area, null);
  const todo = JSON.parse((await create.impl({ title: 'Book the dentist', area: 'personal', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  const todoRow = db.prepare('SELECT * FROM tasks WHERE id=?').get(todo.task_id) as any;
  assert.equal(todoRow.state, 'todo');
  assert.equal(todoRow.area, 'personal');
  const again = JSON.parse((await create.impl({ title: '  book THE dentist  ', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  assert.equal(again.task_id, todo.task_id, 'a todo with the same trimmed, case-insensitive title is not inserted again');
  assert.equal((db.prepare("SELECT count(*) AS n FROM tasks WHERE bot_id='b_ct' AND state='todo'").get() as any).n, 1);
  const accented = JSON.parse((await create.impl({ title: 'Écrire à Marie', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  const accentedAgain = JSON.parse((await create.impl({ title: '  écrire à marie\n', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  assert.equal(accentedAgain.task_id, accented.task_id, 'accents are normalised in JS, which SQLite lower() does not do');
  const bank = JSON.parse((await create.impl({ title: 'Call bank\n', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  const bankAgain = JSON.parse((await create.impl({ title: 'call bank', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  assert.equal(bankAgain.task_id, bank.task_id, 'a trailing newline is normalised in JS, which SQLite trim() does not do');
  assert.equal((db.prepare("SELECT count(*) AS n FROM tasks WHERE bot_id='b_ct' AND state='todo'").get() as any).n, 3);
  db.prepare("UPDATE tasks SET state='done' WHERE id=?").run(todo.task_id);
  const afterDone = JSON.parse((await create.impl({ title: 'Book the dentist', state: 'todo' }, ctxOf('u_ct', 'b_ct'))).output as string);
  assert.notEqual(afterDone.task_id, todo.task_id, 'a done task no longer blocks a new todo');
});

// ---------- 6. file_finding keeps area on re-file ----------

test('file_finding stores area and a re-file without area keeps it', async () => {
  login('u_ff');
  makeBot('u_ff', 'b_ff');
  const file = INBOX_TOOLS.find((t) => t.name === 'file_finding')!;
  const first = JSON.parse((await file.impl({ kind: 'finding', title: 'Leak', dedupe_key: 'ff-1', area: 'work' }, ctxOf('u_ff', 'b_ff'))).output as string);
  assert.equal(first.created, true);
  assert.equal(listItems('u_ff').find((i) => i.id === first.id)!.area, 'work');
  const second = JSON.parse((await file.impl({ kind: 'finding', title: 'Leak update', dedupe_key: 'ff-1' }, ctxOf('u_ff', 'b_ff'))).output as string);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(listItems('u_ff').find((i) => i.id === first.id)!.area, 'work', 'a re-file without area keeps the stored area');
  const third = JSON.parse((await file.impl({ kind: 'finding', title: 'Leak update 2', dedupe_key: 'ff-1', area: 'personal' }, ctxOf('u_ff', 'b_ff'))).output as string);
  assert.equal(third.id, first.id);
  assert.equal(listItems('u_ff').find((i) => i.id === first.id)!.area, 'work', 'an automatic writer never overwrites a set area');
  db.prepare("UPDATE inbox_items SET status='done' WHERE id=?").run(first.id);
  const fourth = JSON.parse((await file.impl({ kind: 'finding', title: 'Leak again', dedupe_key: 'ff-1', area: 'personal' }, ctxOf('u_ff', 'b_ff'))).output as string);
  assert.equal(fourth.created, true, 'a re-file after the item is done starts a new item');
  assert.notEqual(fourth.id, first.id);
  assert.equal(listItems('u_ff').find((i) => i.id === fourth.id)!.area, 'work', 'the new row inherits the previous row\'s area, not the caller\'s');
  db.prepare("UPDATE inbox_items SET status='done', area='none' WHERE id=?").run(fourth.id);
  const fifth = JSON.parse((await file.impl({ kind: 'finding', title: 'Leak again 2', dedupe_key: 'ff-1', area: 'personal' }, ctxOf('u_ff', 'b_ff'))).output as string);
  assert.equal(fifth.created, true);
  assert.equal(listItems('u_ff').find((i) => i.id === fifth.id)!.area, null, 'a chosen None is inherited too and reads as null');
});

// ---------- 7/8. PATCH routes and GET mappers ----------

test('PATCH /api/tasks/:id/area and the task mappers', async () => {
  const cookie = login('u_pa');
  makeBot('u_pa', 'b_pa');
  login('u_pa2');
  makeBot('u_pa2', 'b_pa2');
  addTask('pa_t1', 'b_pa', '');
  addTask('pa_t2', 'b_pa2', '');
  const updatedBefore = (db.prepare('SELECT updated_at FROM tasks WHERE id=?').get('pa_t1') as any).updated_at;

  const events: ServerEvent[] = [];
  const off = hub.subscribe('u_pa', (ev) => events.push(ev));
  try {
    const ok = await app.request('/api/tasks/pa_t1/area', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'work' }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal(taskArea('pa_t1'), 'work');
    const after = (db.prepare('SELECT updated_at FROM tasks WHERE id=?').get('pa_t1') as any).updated_at;
    assert.equal(after, updatedBefore, 'the area change does not touch updated_at');
    assert.ok(events.some((e) => e.type === 'tasks' && (e as any).botId === 'b_pa'), 'the change emits the tasks hub event');

    const bad = await app.request('/api/tasks/pa_t1/area', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'nope' }) });
    assert.equal(bad.status, 400);
    const missing = await app.request('/api/tasks/pa_t1/area', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(missing.status, 400);
    const foreign = await app.request('/api/tasks/pa_t2/area', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'work' }) });
    assert.equal(foreign.status, 404);

    const none = await app.request('/api/tasks/pa_t1/area', { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: null }) });
    assert.equal(none.status, 200);
    assert.equal((db.prepare('SELECT area FROM tasks WHERE id=?').get('pa_t1') as any).area, 'none', 'None is stored as "none"');

    const list = await app.request('/api/tasks', { headers: { cookie } });
    assert.equal(list.status, 200);
    const listed = (await list.json() as any).tasks.find((t: any) => t.id === 'pa_t1');
    assert.ok(listed);
    assert.equal(listed.area, null, 'the mapper returns null for a chosen None');
    const botTasks = await app.request('/api/bots/b_pa/tasks', { headers: { cookie } });
    assert.equal(botTasks.status, 200);
    assert.equal((await botTasks.json() as any).tasks.find((t: any) => t.id === 'pa_t1').area, null);
  } finally {
    off();
  }
});

test('PATCH /api/inbox/:id/area and GET /api/inbox', async () => {
  const cookie = login('u_ia');
  db.prepare('DELETE FROM inbox_items WHERE user_id=?').run('u_ia');
  const first = JSON.parse((await INBOX_TOOLS.find((t) => t.name === 'file_finding')!.impl({ kind: 'finding', title: 'Note', dedupe_key: 'ia-1' }, ctxOf('u_ia', 'b_ia'))).output as string).id;
  const updatedBefore = (db.prepare('SELECT updated_at FROM inbox_items WHERE id=?').get(first) as any).updated_at;

  const events: ServerEvent[] = [];
  const off = hub.subscribe('u_ia', (ev) => events.push(ev));
  try {
    const ok = await app.request(`/api/inbox/${first}/area`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'personal' }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal((db.prepare('SELECT area FROM inbox_items WHERE id=?').get(first) as any).area, 'personal');
    const after = (db.prepare('SELECT updated_at FROM inbox_items WHERE id=?').get(first) as any).updated_at;
    assert.equal(after, updatedBefore, 'the area change does not touch updated_at');
    assert.ok(events.some((e) => e.type === 'inbox'), 'the change emits the inbox hub event');

    const bad = await app.request(`/api/inbox/${first}/area`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ area: 'school' }) });
    assert.equal(bad.status, 400);

    login('u_ia2');
    const foreign = await app.request(`/api/inbox/${first}/area`, { method: 'PATCH', headers: { cookie: 'grokbot_session=tok_u_ia2', 'content-type': 'application/json' }, body: JSON.stringify({ area: 'work' }) });
    assert.equal(foreign.status, 404);

    const list = await app.request('/api/inbox', { headers: { cookie } });
    assert.equal(list.status, 200);
    const item = (await list.json() as any).items.find((i: any) => i.id === first);
    assert.ok(item);
    assert.equal(item.area, 'personal');
  } finally {
    off();
  }
});