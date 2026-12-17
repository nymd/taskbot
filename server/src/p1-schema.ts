import { db } from './db.js';

/** Create the phase 1 tables at module load. */
db.exec(`
CREATE TABLE IF NOT EXISTS shared_memories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('person','org','project','preference','fact')),
  subject TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','proposed','outdated')),
  replaces_id TEXT,
  source_bot_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('by_user','to_user')),
  counterparty TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  due_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('proposed','open','done','dropped')),
  notified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS briefing_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  morning_enabled INTEGER NOT NULL DEFAULT 0,
  morning_time TEXT NOT NULL DEFAULT '07:30',
  evening_enabled INTEGER NOT NULL DEFAULT 0,
  evening_time TEXT NOT NULL DEFAULT '18:00',
  weekly_enabled INTEGER NOT NULL DEFAULT 0,
  weekly_day INTEGER NOT NULL DEFAULT 5,
  weekly_time TEXT NOT NULL DEFAULT '16:00',
  prep_enabled INTEGER NOT NULL DEFAULT 0,
  prep_lead_min INTEGER NOT NULL DEFAULT 30,
  conflicts_enabled INTEGER NOT NULL DEFAULT 0,
  followup_enabled INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'UTC'
);
CREATE TABLE IF NOT EXISTS p1_slots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, slot_key)
);
`);

// Idempotent column migration for commitments, which this module creates after db.ts has loaded.
// channel_bot_id is the Bot of the channel thread a commitment was proposed in, or NULL for the
// user's main scope.
{
  const cols = db.prepare('PRAGMA table_info(commitments)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'channel_bot_id')) db.exec('ALTER TABLE commitments ADD COLUMN channel_bot_id TEXT');
}
