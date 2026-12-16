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
`);
