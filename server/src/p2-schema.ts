import { db } from './db.js';

/** Create the phase 2 tables at module load. */
db.exec(`
CREATE TABLE IF NOT EXISTS deliverables (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliverable_versions (
  deliverable_id TEXT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('user','routine','self')),
  status TEXT NOT NULL CHECK (status IN ('proposed','accepted')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (deliverable_id, version)
);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT,
  run_bot_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('user','routine','self')),
  executor TEXT NOT NULL CHECK (executor IN ('subagent','claude-code','codex')),
  project TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('waiting','running','review','accepted','rejected','failed')),
  result TEXT NOT NULL DEFAULT '',
  approval_id TEXT UNIQUE,
  started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_waits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  site TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL CHECK (origin IN ('user','routine','self')),
  status TEXT NOT NULL CHECK (status IN ('open','done','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_budget_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  per_day INTEGER NOT NULL DEFAULT 100 CHECK (typeof(per_day) = 'integer' AND per_day >= 0)
);
CREATE TABLE IF NOT EXISTS self_turn_log (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS self_turn_log_user_at ON self_turn_log(user_id, at);
CREATE TABLE IF NOT EXISTS task_steps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('todo','doing','done','blocked','recheck')),
  blocked_on TEXT,
  resumes_when TEXT,
  checked_at INTEGER,
  PRIMARY KEY (task_id, id)
);
CREATE TABLE IF NOT EXISTS task_constraints (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  replaced_at INTEGER
);
`);

// Idempotent column migration for deliverables, which this module creates after db.ts has loaded.
// channel_bot_id is the Bot of the channel thread a document was written in, or NULL for the user's
// main scope: documents and commitments stay in the channel they were made in.
{
  const cols = db.prepare('PRAGMA table_info(deliverables)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'channel_bot_id')) db.exec('ALTER TABLE deliverables ADD COLUMN channel_bot_id TEXT');
}

// Idempotent columns for the wave-2 task planner and deliverable sources: added here so every
// database has them, not only ones created after this change.
{
  const addColumn = (table: string, col: string, ddl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  addColumn('tasks', 'origin_bot_id', 'TEXT');
  addColumn('tasks', 'reported_at', 'INTEGER');
  addColumn('tasks', 'update_pending', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('deliverables', 'task_id', 'TEXT');
  addColumn('deliverable_versions', 'format', "TEXT NOT NULL DEFAULT 'markdown'");
  addColumn('deliverable_versions', 'sources', "TEXT NOT NULL DEFAULT '[]'");
}
