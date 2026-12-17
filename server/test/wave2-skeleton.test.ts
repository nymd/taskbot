import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { db, now } from '../src/db.js';
import { toolMap } from '../src/agent/tools.js';

const appSrc = fs.readFileSync(fileURLToPath(new URL('../src/app.ts', import.meta.url)), 'utf8');

// ---------- 1. the six wave-2 routers are mounted before the /api catch-all ----------

const mounts = [
  ['/api/files', 'filesApi'],
  ['/api/missed', 'missedApi'],
  ['/api/day-plan', 'dayPlanApi'],
  ['/api/task-plan', 'taskPlanApi'],
  ['/api/review', 'reviewApi'],
  ['/api/search', 'searchApi'],
] as const;

const catchAllAt = appSrc.search(/app\.route\(\s*['"]\/api['"]\s*,\s*api\s*\)/);
assert.ok(catchAllAt >= 0, 'app.ts mounts app.route(\'/api\', api)');

for (const [p, name] of mounts) {
  test(`app.ts mounts ${p} on ${name} before route('/api', api)`, () => {
    const re = new RegExp(`\\.route\\(\\s*['"]${p}['"]\\s*,\\s*${name}\\s*\\)`);
    const at = appSrc.search(re);
    assert.ok(at >= 0, `app.ts contains app.route('${p}', ${name})`);
    assert.ok(at < catchAllAt, `the ${p} mount comes before the /api catch-all`);
  });
}

// ---------- 2. the wave-2 tables and columns exist ----------

const hasTable = (name: string) =>
  (db.prepare("SELECT 1 AS has FROM sqlite_master WHERE type='table' AND name=?").get(name) as { has: number } | undefined) !== undefined;

test('task_steps and task_constraints exist', () => {
  assert.ok(hasTable('task_steps'), 'task_steps table exists');
  assert.ok(hasTable('task_constraints'), 'task_constraints table exists');
});

test('the wave-2 columns exist', () => {
  const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  for (const c of ['origin_bot_id', 'reported_at', 'update_pending']) assert.ok(cols('tasks').has(c), `tasks.${c}`);
  assert.ok(cols('deliverables').has('task_id'), 'deliverables.task_id');
  assert.ok(cols('deliverable_versions').has('format'), 'deliverable_versions.format');
  assert.ok(cols('deliverable_versions').has('sources'), 'deliverable_versions.sources');
});

test('deliverable_versions.format defaults to markdown and sources to []', () => {
  const info = db.prepare('PRAGMA table_info(deliverable_versions)').all() as { name: string; dflt_value: string | null }[];
  const format = info.find((c) => c.name === 'format');
  const sources = info.find((c) => c.name === 'sources');
  assert.ok(format && (format.dflt_value === "'markdown'" || format.dflt_value === 'markdown'), 'format defaults to markdown');
  assert.ok(sources && (sources.dflt_value === "'[]'" || sources.dflt_value === '[]'), 'sources defaults to []');
});

// ---------- 3. migration of a database made before this change (child process) ----------

const OLD_DB_SCRIPT = `
import Database from 'better-sqlite3';
{
  const db = new Database(process.env.DB_PATH);
  db.pragma('foreign_keys = OFF');
  db.exec(\`
    CREATE TABLE deliverables (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE deliverable_versions (
      deliverable_id TEXT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('user','routine','self')),
      status TEXT NOT NULL CHECK (status IN ('proposed','accepted')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (deliverable_id, version)
    );
  \`);
  db.prepare('INSERT INTO deliverables(id,user_id,bot_id,created_at,updated_at) VALUES (?,?,?,?,?)').run('d_old', 'u_old', null, 0, 0);
  db.prepare('INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES (?,?,?,?,?,?,?)').run('d_old', 1, 'T', 'x', 'user', 'proposed', 0);
  db.close();
}
const { db } = await import(process.env.DB_JS);
await import(process.env.P2_JS);
const row = db.prepare('SELECT format, sources FROM deliverable_versions WHERE deliverable_id=?').get('d_old');
const cols = db.prepare('PRAGMA table_info(deliverables)').all().map((c) => c.name);
process.stdout.write(JSON.stringify({ row, cols }));
`;

test('an old database gains the new columns and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-old-'));
  const file = path.join(dir, 'old.db');
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', OLD_DB_SCRIPT], {
    env: {
      ...process.env,
      DB_PATH: file,
      DB_JS: pathToFileURL(fileURLToPath(new URL('../src/db.ts', import.meta.url))).href,
      P2_JS: pathToFileURL(fileURLToPath(new URL('../src/p2-schema.ts', import.meta.url))).href,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const parsed = JSON.parse(out) as { row: { format: string; sources: string }; cols: string[] };
  assert.deepEqual(parsed.row, { format: 'markdown', sources: '[]' }, 'the old version row survives with the new defaults');
  assert.ok(parsed.cols.includes('task_id'), 'deliverables gains task_id on an old database');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 4. create_task records origin_bot_id ----------

const create = toolMap.get('create_task')!;
const ctxOf = (userId: string, botId: string, origin: 'user' | 'self') =>
  ({ userId, botId, enqueueBotMessage: () => false, depth: 0, origin });
const taskRow = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as any;

for (const [userId, botId] of [['u_w2_user', 'b_w2_user'], ['u_w2_self', 'b_w2_self']] as const) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'A', t);
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'B', 1, t, t);
}

test('create_task with origin user stores origin_bot_id, with origin self it stays NULL', async () => {
  const a = JSON.parse(((await create.impl({ title: 'W2 user task' }, ctxOf('u_w2_user', 'b_w2_user', 'user'))).output) as string);
  const aRow = taskRow(a.task_id);
  assert.equal(aRow.origin_bot_id, 'b_w2_user', 'a user-origin task records the Bot that made it');
  const b = JSON.parse(((await create.impl({ title: 'W2 self task' }, ctxOf('u_w2_self', 'b_w2_self', 'self'))).output) as string);
  assert.equal(taskRow(b.task_id).origin_bot_id, null, 'a self-origin task records no origin Bot');
});