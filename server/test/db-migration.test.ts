import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Each startup runs in a child process: the test process already imported src/db.ts against :memory:.
function startup(file: string): { cols: string[]; rows: { user_id: string; computer_id: string | null; status: string }[] } {
  const dbTs = fileURLToPath(new URL('../src/db.ts', import.meta.url));
  const out = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', `
      const mod = await import(process.env.DB_TS);
      const cols = mod.db.prepare('PRAGMA table_info(computers)').all().map((c) => c.name);
      const rows = mod.db.prepare('SELECT user_id, computer_id, status FROM computers ORDER BY user_id').all();
      process.stdout.write(JSON.stringify({ cols, rows }));
    `],
    {
      env: { ...process.env, DB_PATH: file, DB_TS: pathToFileURL(dbTs).href, SESSION_SECRET: 'test-secret', LLM_BASE_URL: 'http://127.0.0.1:8000/v1' },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  return JSON.parse(out);
}

const OLD_DB = `
import Database from 'better-sqlite3';
{
  const db = new Database(process.env.DB_PATH);
  db.exec(\`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, created_at INTEGER);
    CREATE TABLE computers (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      orgo_id TEXT,
      status TEXT NOT NULL DEFAULT 'absent',
      error TEXT,
      updated_at INTEGER NOT NULL
    );
  \`);
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_old', 'u_old@e.test', 'Old', 1);
  db.prepare("INSERT INTO computers(user_id,orgo_id,status,updated_at) VALUES ('u_old','c_old','running',1)").run();
  db.close();
}
`;

function oldDbFile(dir: string): string {
  const file = path.join(dir, 'old.db');
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', OLD_DB], {
    env: { ...process.env, DB_PATH: file },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return file;
}

test('an old database with the orgo_id column is renamed to computer_id and keeps its values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mig-'));
  try {
    const file = oldDbFile(dir);
    const { cols, rows } = startup(file);
    assert.deepEqual(cols, ['user_id', 'computer_id', 'status', 'error', 'updated_at']);
    assert.deepEqual(rows, [{ user_id: 'u_old', computer_id: 'c_old', status: 'running' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the rename is idempotent: a second startup changes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mig2-'));
  try {
    const file = oldDbFile(dir);
    startup(file);
    const { cols, rows } = startup(file);
    assert.deepEqual(cols, ['user_id', 'computer_id', 'status', 'error', 'updated_at']);
    assert.deepEqual(rows, [{ user_id: 'u_old', computer_id: 'c_old', status: 'running' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh database is created with the computer_id column', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mig3-'));
  try {
    const { cols, rows } = startup(path.join(dir, 'fresh.db'));
    assert.deepEqual(cols, ['user_id', 'computer_id', 'status', 'error', 'updated_at']);
    assert.deepEqual(rows, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});