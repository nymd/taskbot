import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';
import { areaForAccount, type Area } from './area.js';
import { PRIMARY_BOT, PRIMARY_BOT_OLD } from './bot-defaults.js';

fs.mkdirSync(path.dirname(env.dbPath), { recursive: true });
export const db = new Database(env.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
  id TEXT PRIMARY KEY,
  provisional_user_id TEXT NOT NULL,
  connected_account_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS computers (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  computer_id TEXT,
  status TEXT NOT NULL DEFAULT 'absent',
  error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS screens (
  bot_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  screen_id TEXT NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  avatar_shape TEXT NOT NULL DEFAULT 'blob',
  avatar_color TEXT NOT NULL DEFAULT 'blue',
  mode TEXT NOT NULL DEFAULT 'personal',
  is_primary INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  effort TEXT NOT NULL DEFAULT 'medium',
  generation INTEGER NOT NULL DEFAULT 1,
  next_seq INTEGER NOT NULL DEFAULT 1,
  rev INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rows (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  updated_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, generation, seq)
);
CREATE INDEX IF NOT EXISTS rows_rev ON rows(bot_id, updated_seq);
CREATE TABLE IF NOT EXISTS llm_items (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (bot_id, generation, idx)
);
CREATE TABLE IF NOT EXISTS pending_turns (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  row_seq INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE TABLE IF NOT EXISTS policies (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  mode TEXT NOT NULL,
  PRIMARY KEY (user_id, tool)
);
CREATE TABLE IF NOT EXISTS permission_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  account TEXT NOT NULL,
  recipient TEXT NOT NULL,
  mode TEXT NOT NULL,
  unattended INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'working',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS composio_sessions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app TEXT NOT NULL DEFAULT '', trigger TEXT NOT NULL DEFAULT 'auto',
  started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued', error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, failed_at INTEGER, failed_step TEXT,
  calendar_account TEXT, attendees TEXT NOT NULL DEFAULT '[]',
  speakers TEXT NOT NULL DEFAULT '{}', segments TEXT NOT NULL DEFAULT '[]', notes TEXT,
  saved INTEGER NOT NULL DEFAULT 0, doc_id TEXT, doc_url TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS meetings_user ON meetings(user_id, started_at);
CREATE TABLE IF NOT EXISTS voiceprints (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, embedding TEXT NOT NULL, meeting_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS voiceprints_user ON voiceprints(user_id, name);
`);

// One-time rename: the computers column was orgo_id while the Orgo cloud provider existed.
{
  const cols = db.prepare('PRAGMA table_info(computers)').all() as { name: string }[];
  if (cols.some((c) => c.name === 'orgo_id')) db.exec('ALTER TABLE computers RENAME COLUMN orgo_id TO computer_id');
}

// Idempotent column migrations for tables that predate a column.
function addColumn(table: string, col: string, ddl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}
addColumn('bots', 'voice', "TEXT NOT NULL DEFAULT 'luna'");
addColumn('bots', 'voice_speed', 'REAL NOT NULL DEFAULT 1');
addColumn('bots', 'voice_language', "TEXT NOT NULL DEFAULT 'auto'");
addColumn('llm_items', 'created_at', 'INTEGER');
addColumn('meetings', 'calendar_title', 'TEXT');
addColumn('meetings', 'indexed_at', 'INTEGER');
addColumn('meetings', 'doc_dirty', 'INTEGER NOT NULL DEFAULT 0');
addColumn('meetings', 'doc_rev', 'INTEGER NOT NULL DEFAULT 0');
addColumn('meetings', 'wait_reason', 'TEXT');
addColumn('bots', 'turn_origin', "TEXT NOT NULL DEFAULT 'user'");
// Subagent/task-thread lineage: added here so every database has them, not only ones that ran initSubagents.
addColumn('bots', 'parent_bot_id', 'TEXT');
addColumn('bots', 'hidden', 'INTEGER NOT NULL DEFAULT 0');
addColumn('meetings', 'model_retries', 'INTEGER NOT NULL DEFAULT 0');
// The origin that asked for the approval, read back on resolution: a cleared conversation orphans its
// cards, so the decision must never depend on the card's origin.
addColumn('approvals', 'origin', "TEXT NOT NULL DEFAULT 'user'");
addColumn('tasks', 'area', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS task_sources (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source_key)
);`);
// legacy marks a claim that predates message ids in source keys: a two-part `gmail:<thread>` (or a
// three-part `gdrive:<file>:<comment>`) claim. The first startup that adds the column marks every
// existing row 1; create_task then treats a more specific key over a legacy base claim as a rescan of
// an already-handled request.
{
  const cols = db.prepare('PRAGMA table_info(task_sources)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'legacy')) {
    db.exec('ALTER TABLE task_sources ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE task_sources SET legacy=1');
  }
}
addColumn('tasks', 'summary', "TEXT NOT NULL DEFAULT ''");
addColumn('tasks', 'description', "TEXT NOT NULL DEFAULT ''");
addColumn('tasks', 'due_at', 'INTEGER');
addColumn('tasks', 'source', 'TEXT');
addColumn('tasks', 'important', 'INTEGER NOT NULL DEFAULT 0');
addColumn('tasks', 'thread_bot_id', 'TEXT');

/**
 * Rename the primary Bot of users who signed up before it lost its old persona, but only while it still
 * holds every one of the old defaults: a Bot the owner has renamed, relabelled or redescribed is theirs.
 * Returns the number of Bots renamed, so the second startup run is a no-op.
 */
export function renameOldPrimaryBots(): number {
  return db
    .prepare(
      `UPDATE bots SET name=?, label=?, description=?
        WHERE is_primary=1 AND name=? AND label=? AND description=?`
    )
    .run(PRIMARY_BOT.name, PRIMARY_BOT.label, PRIMARY_BOT.description, PRIMARY_BOT_OLD.name, PRIMARY_BOT_OLD.label, PRIMARY_BOT_OLD.description).changes;
}
renameOldPrimaryBots();

db.exec(`
CREATE TABLE IF NOT EXISTS history_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,            -- 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'summary'
  name TEXT NOT NULL DEFAULT '', -- tool name for tool_call/tool_result
  call_id TEXT,
  text TEXT NOT NULL,
  at INTEGER,
  archived_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS history_archive_pos ON history_archive(bot_id, generation, ord);
CREATE VIRTUAL TABLE IF NOT EXISTS history_archive_fts USING fts5(text, content='history_archive', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS history_archive_ai AFTER INSERT ON history_archive BEGIN
  INSERT INTO history_archive_fts(rowid, text) VALUES (new.id, new.text); END;
CREATE TRIGGER IF NOT EXISTS history_archive_ad AFTER DELETE ON history_archive BEGIN
  INSERT INTO history_archive_fts(history_archive_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
CREATE TABLE IF NOT EXISTS meeting_text (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,            -- 'line' | 'notes'
  ord INTEGER NOT NULL,
  speaker TEXT NOT NULL DEFAULT '',
  at REAL,
  text TEXT NOT NULL,
  UNIQUE (meeting_id, kind, ord));
CREATE INDEX IF NOT EXISTS meeting_text_user ON meeting_text(user_id, meeting_id);
CREATE VIRTUAL TABLE IF NOT EXISTS meeting_text_fts USING fts5(text, content='meeting_text', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS meeting_text_ai AFTER INSERT ON meeting_text BEGIN
  INSERT INTO meeting_text_fts(rowid, text) VALUES (new.id, new.text); END;
CREATE TRIGGER IF NOT EXISTS meeting_text_ad AFTER DELETE ON meeting_text BEGIN
  INSERT INTO meeting_text_fts(meeting_text_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts USING fts5(text, bot_id UNINDEXED, generation UNINDEXED, seq UNINDEXED, tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS rows_fts_ai AFTER INSERT ON rows
  WHEN new.kind = 'message' AND coalesce(json_extract(new.body, '$.streaming'), 0) = 0 BEGIN
  INSERT INTO rows_fts(rowid, text, bot_id, generation, seq)
    VALUES (new.rowid, coalesce(json_extract(new.body, '$.text'), ''), new.bot_id, new.generation, new.seq); END;
CREATE TRIGGER IF NOT EXISTS rows_fts_au AFTER UPDATE OF body ON rows WHEN new.kind = 'message' BEGIN
  DELETE FROM rows_fts WHERE rowid = old.rowid;
  INSERT INTO rows_fts(rowid, text, bot_id, generation, seq)
    SELECT new.rowid, coalesce(json_extract(new.body, '$.text'), ''), new.bot_id, new.generation, new.seq
    WHERE coalesce(json_extract(new.body, '$.streaming'), 0) = 0; END;
CREATE TRIGGER IF NOT EXISTS rows_fts_ad AFTER DELETE ON rows WHEN old.kind = 'message' BEGIN
  DELETE FROM rows_fts WHERE rowid = old.rowid; END;
`);

// The rows_fts triggers only cover writes made after they were created, so rebuild the
// chat-message index once at startup when it drifted from the rows table.
export function rebuildRowsFtsIfStale(): boolean {
  const indexed = (db.prepare('SELECT count(*) AS n FROM rows_fts').get() as { n: number }).n;
  const final = (
    db.prepare("SELECT count(*) AS n FROM rows WHERE kind='message' AND coalesce(json_extract(body,'$.streaming'),0)=0").get() as { n: number }
  ).n;
  const mapped = (
    db
      .prepare(
        'SELECT count(*) AS n FROM rows_fts f JOIN rows r ON r.rowid = f.rowid AND r.bot_id = f.bot_id AND r.generation = f.generation AND r.seq = f.seq'
      )
      .get() as { n: number }
  ).n;
  if (indexed === final && mapped === indexed) return false;
  db.exec('DELETE FROM rows_fts');
  db.prepare(
    `INSERT INTO rows_fts(rowid, text, bot_id, generation, seq)
     SELECT rowid, coalesce(json_extract(body, '$.text'), ''), bot_id, generation, seq
     FROM rows
     WHERE kind='message' AND coalesce(json_extract(body,'$.streaming'),0)=0`
  ).run();
  return true;
}
rebuildRowsFtsIfStale();

// Backfill task areas from meeting notes: a task whose note starts with `From "<title>" (<YYYY-MM-DD>)`
// gets the area of the meeting with that exact title and date. Only fills NULL; never overwrites.
// When several of the user's meetings match the same note with different areas, the task stays NULL.
export function backfillTaskAreas(): void {
  const rows = db.prepare("SELECT id, bot_id, note FROM tasks WHERE area IS NULL AND note LIKE 'From \"%'").all() as { id: string; bot_id: string; note: string }[];
  if (rows.length === 0) return;
  const bot = db.prepare('SELECT user_id FROM bots WHERE id=?');
  const meetingsFor = db.prepare('SELECT title, started_at, calendar_account FROM meetings WHERE user_id=?');
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const set = db.prepare('UPDATE tasks SET area=? WHERE id=?');
  for (const r of rows) {
    const b = bot.get(r.bot_id) as { user_id: string } | undefined;
    if (!b) continue;
    const ms = meetingsFor.all(b.user_id) as { title: string; started_at: number; calendar_account: string | null }[];
    const areas = new Set<Area>();
    for (const mt of ms) {
      if (!r.note.startsWith(`From "${mt.title}" (${fmt.format(new Date(mt.started_at))})`)) continue;
      areas.add(areaForAccount(mt.calendar_account));
    }
    if (areas.size !== 1) continue;
    const area = areas.values().next().value as Area | undefined;
    if (area) set.run(area, r.id);
  }
}
try {
  backfillTaskAreas();
} catch (err) {
  console.warn('[taskbot] task area backfill failed:', err instanceof Error ? err.message : err);
}

/** Fill the task source of tasks that predate it: the key claimed in task_sources says gmail or gdrive
 *  from its prefix; a note the meeting pipeline wrote starts with `From "`. Only fills NULL; never
 *  overwrites a source a task already has. Idempotent: a second run finds nothing to do. */
export function backfillTaskSources(): void {
  const rows = db.prepare('SELECT id, note FROM tasks WHERE source IS NULL').all() as { id: string; note: string | null }[];
  if (rows.length === 0) return;
  // A task can claim several keys in one millisecond (the message key and its base), so order is not
  // enough; prefer a gdrive: key, since a Drive comment's task is never a Gmail thread.
  const keyFor = db.prepare("SELECT source_key FROM task_sources WHERE task_id=? ORDER BY CASE WHEN source_key LIKE 'gdrive:%' THEN 0 ELSE 1 END, created_at ASC LIMIT 1");
  const set = db.prepare('UPDATE tasks SET source=? WHERE id=? AND source IS NULL');
  for (const r of rows) {
    let source: string | null = null;
    if (typeof r.note === 'string' && r.note.startsWith('From "')) source = 'meeting';
    else {
      const k = keyFor.get(r.id) as { source_key: string } | undefined;
      if (k && k.source_key.startsWith('gmail:')) source = 'gmail';
      else if (k && k.source_key.startsWith('gdrive:')) source = 'gdrive';
    }
    if (source) set.run(source, r.id);
  }
}
try {
  backfillTaskSources();
} catch (err) {
  console.warn('[taskbot] task source backfill failed:', err instanceof Error ? err.message : err);
}

export const now = () => Date.now();
