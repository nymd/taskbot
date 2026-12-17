import { Hono } from 'hono';
import { db } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { channelOfThread, channelRootOf, channelScopeOrBroken } from './channels.js';
import { ftsQuery } from './agent/history-search.js';
import { searchMeetings, type MeetingHit } from './meetings/search.js';
import type { SearchHit, SearchTarget } from './types.js';

/**
 * Search over everything the user can see: chat messages, tasks, meetings, drafts, documents, files
 * and settings. Two routes: `GET /` returns hits grouped by kind, `GET /context` returns the rows
 * around a message. Read-only — searching never switches the conversation.
 */

export const searchApi = new Hono<AuthVars>();
searchApi.use('*', requireUser);

type Kind = SearchHit['kind'];

const KINDS: Kind[] = ['message', 'task', 'meeting', 'draft', 'document', 'file', 'setting'];
const PER_KIND = 20;
const SNIPPET = 200;
const Q_MIN = 2;
const Q_MAX = 200;
const CONTEXT_EACH = 10;
const CONTEXT_TEXT = 4000;
/** FTS rows read per batch while filtering out of scope, so a channel with older matches does not
 *  hide newer in-scope ones behind the limit. */
const FTS_BATCH = 200;
const FTS_BATCHES = 10;

/** The settings sections a query can point at: static, so search matches on title and keywords. */
const SECTIONS: { section: string; title: string; keywords: string }[] = [
  { section: 'apps', title: 'Connected apps', keywords: 'apps apps integrations connect accounts gmail calendar slack drive notion tools' },
  { section: 'autonomy', title: 'Pause and autonomy', keywords: 'pause autonomy budget self activity paused allow ask block unattended' },
  { section: 'briefings', title: 'Briefings', keywords: 'briefing briefings digest morning daily schedule' },
  { section: 'permissions', title: 'Permissions', keywords: 'permissions rules policy approval always allow block recipient account' },
  { section: 'routines', title: 'Routines', keywords: 'routines routine schedule cron trigger recurring' },
  { section: 'memory', title: 'Memory', keywords: 'memory memories remember forget compaction consolidation skills' },
  { section: 'bot', title: 'Bot settings', keywords: 'bot bots settings name persona voice effort instructions pinned avatar' },
  { section: 'iphone', title: 'iPhone', keywords: 'iphone ios phone device pair push apns mobile' },
];

/** `%`, `_` and the escape character itself, escaped for `LIKE ? ESCAPE '\'`. */
function likePattern(text: string): string {
  return `%${String(text).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

/** The query words as a LIKE pattern, or null when the query has no word left to match on. */
function likeOf(q: string): string | null {
  const tokens = q.match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return null;
  return likePattern(tokens.join(' '));
}

function oneLine(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** One line of at most SNIPPET characters, centred on the first match of `needle` in `text`. */
function snippetOf(text: string, needle: string | null): string {
  const flat = oneLine(text);
  if (needle) {
    const at = flat.toLowerCase().indexOf(needle.toLowerCase());
    if (at >= 0) {
      const start = Math.max(0, at - Math.floor((SNIPPET - needle.length) / 2));
      return flat.slice(start, start + SNIPPET).trim();
    }
  }
  return flat.slice(0, SNIPPET);
}

const hit = (kind: Kind, title: string, text: string, at: number | null, channelId: string | null, target: SearchTarget, needle: string | null): SearchHit => ({
  kind,
  title: oneLine(title).slice(0, SNIPPET),
  snippet: snippetOf(text, needle),
  at,
  channelId,
  target,
});

/** The ids of the user's Bots that are in `scope` (null = the main chat, a channel id = that channel):
 *  the channel thread itself, every helper below it, and a task thread whose task belongs to the
 *  channel. A Bot whose chain is broken (a row above it is missing) belongs to no scope. */
function botIdsInScope(userId: string, scope: string | null): string[] {
  const out: string[] = [];
  for (const r of db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as any[]) {
    if (scopeOfBot(String(r.id)) === scope) out.push(String(r.id));
  }
  return out;
}

/**
 * The scope of a Bot: its channel thread, null for the main chat, undefined when a Bot row is missing
 * above it (a broken chain). A task thread in a channel belongs to that channel through its task, and
 * every helper below a channel thread belongs to the channel too.
 */
export function scopeOfBot(botId: string): string | null | undefined {
  return channelScopeOrBroken(botId);
}

// ---------- messages ----------

/** Message hits in the user's own Bots, in `scope` (null = main chat, all = every scope), newest first.
 *  Reads rows_fts and rows only: no model history, no archive, no tool output. */
export function messageHits(userId: string, q: string, scope: string | null | undefined, all: boolean): SearchHit[] {
  const match = ftsQuery(q, 'and');
  if (match === null) return [];
  const where = ['b.user_id=?', "r.kind='message'", 'rows_fts MATCH ?'];
  const params: any[] = [userId, match];
  if (!all) {
    // The asked scope as a Bot id list, so a channel search also reaches the helpers, subagents and
    // task threads below the channel. Only `all=1` reaches a Bot whose chain is broken.
    const ids = botIdsInScope(userId, scope ?? null);
    where.push(ids.length ? `r.bot_id IN (${ids.map(() => '?').join(',')})` : '0');
    params.push(...ids);
  }
  const sql = `SELECT r.bot_id AS bot_id, r.generation AS generation, r.seq AS seq, r.created_at AS created_at,
              json_extract(r.body,'$.role') AS role, json_extract(r.body,'$.text') AS text,
              coalesce(b.name,'') AS bot_name, bm25(rows_fts) AS rank
       FROM rows_fts
       JOIN rows r ON r.bot_id = rows_fts.bot_id AND r.generation = rows_fts.generation AND r.seq = rows_fts.seq
       JOIN bots b ON b.id = r.bot_id
       WHERE ${where.join(' AND ')}
       ORDER BY rank, r.created_at DESC, r.seq DESC
       LIMIT ?`;
  const rows = db.prepare(sql).all(...params, PER_KIND * FTS_BATCHES) as any[];
  const needle = (q.match(/[\p{L}\p{N}]+/gu) ?? [])[0] ?? null;
  const taskOfThread = new Map<string, string | null>();
  const taskIdFor = (botId: string): string | null => {
    if (!taskOfThread.has(botId)) {
      const t = db.prepare('SELECT id FROM tasks WHERE thread_bot_id=?').get(botId) as any;
      taskOfThread.set(botId, t ? String(t.id) : null);
    }
    return taskOfThread.get(botId) ?? null;
  };
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (out.length >= PER_KIND) break;
    // The row's own scope decides; a broken chain (undefined) matches no scope, only `all=1` shows it.
    const own = scopeOfBot(String(r.bot_id));
    const inScope = all ? true : own === (scope ?? null);
    if (!inScope) continue;
    const key = `${r.bot_id}:${r.generation}:${r.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = oneLine(r.text);
    const target: SearchTarget = { botId: String(r.bot_id), generation: Number(r.generation), seq: Number(r.seq) };
    const taskId = taskIdFor(String(r.bot_id));
    if (taskId) target.taskId = taskId;
    out.push(
      hit(
        'message',
        r.role === 'user' ? 'You' : String(r.bot_name || 'Bot'),
        text,
        Number(r.created_at),
        own ?? null,
        target,
        needle,
      ),
    );
  }
  return out;
}

// ---------- tasks ----------

/** Tasks of the user, matching on title, description, summary, note, step titles and constraints. */
export function taskHits(userId: string, like: string | null, scope: string | null, all: boolean): SearchHit[] {
  if (like === null) return [];
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  const add = (r: any) => {
    const taskScope = taskScopeOf(r);
    if (!all && taskScope !== scope) return;
    if (seen.has(r.id) || out.length >= PER_KIND) return;
    seen.add(r.id);
    const text = [r.title, r.description, r.summary, r.note].filter(Boolean).join(' ');
    out.push(hit('task', String(r.title), text, Number(r.updated_at), taskScope, { taskId: String(r.id), botId: String(r.bot_id) }, likeWord(text)));
  };
  const base =
    'SELECT t.id AS id, t.bot_id AS bot_id, t.channel_bot_id AS channel_bot_id, t.title AS title, t.description AS description, t.summary AS summary, t.note AS note, t.updated_at AS updated_at ' +
    'FROM tasks t JOIN bots b ON b.id=t.bot_id';
  const byField = (sql: string, n: number) => {
    for (const r of db.prepare(`${base} WHERE b.user_id=? AND ${sql} ORDER BY t.updated_at DESC, t.id ASC LIMIT ?`).all(userId, ...Array(n).fill(like), PER_KIND * 3) as any[]) add(r);
  };
  byField("(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.summary LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\')", 4);
  byField("EXISTS (SELECT 1 FROM task_steps s WHERE s.task_id=t.id AND s.title LIKE ? ESCAPE '\\')", 1);
  byField("EXISTS (SELECT 1 FROM task_constraints k WHERE k.task_id=t.id AND k.text LIKE ? ESCAPE '\\')", 1);
  return out.slice(0, PER_KIND);
}

/** A task's scope: its own channel column, else the channel of the Bot it belongs to — a task thread
 *  carries its task's channel, a helper below a channel thread carries the channel. Null = the main
 *  chat, including for a task whose Bot chain is broken. */
export function taskScopeOf(t: any): string | null {
  if (t.channel_bot_id != null) return String(t.channel_bot_id);
  return channelRootOf(t.bot_id == null ? null : String(t.bot_id));
}

// ---------- drafts ----------

/** Email drafts on the user's tasks: subject and body, discarded ones hidden. A draft is searched in
 *  the scope of its task, and every hit carries that scope — including under `all=1`. */
function draftHits(userId: string, like: string | null, scope: string | null, all: boolean): SearchHit[] {
  if (like === null) return [];
  const rows = db
    .prepare(
      `SELECT d.id AS id, d.subject AS subject, d.body AS body, d.updated_at AS updated_at, d.task_id AS task_id,
              t.title AS title, t.bot_id AS bot_id, t.channel_bot_id AS channel_bot_id
       FROM task_drafts d JOIN tasks t ON t.id=d.task_id JOIN bots b ON b.id=t.bot_id
       WHERE d.user_id=? AND b.user_id=? AND d.status<>'discarded'
         AND (d.subject LIKE ? ESCAPE '\\' OR d.body LIKE ? ESCAPE '\\')
       ORDER BY d.updated_at DESC, d.id ASC`,
    )
    .all(userId, userId, like, like) as any[];
  const out: SearchHit[] = [];
  for (const r of rows) {
    if (out.length >= PER_KIND) break;
    const own = taskScopeOf(r);
    if (!all && own !== scope) continue;
    out.push(hit('draft', String(r.title || r.subject), String(r.subject), Number(r.updated_at), own, { taskId: String(r.task_id), botId: String(r.bot_id) }, likeWord(String(r.subject))));
  }
  return out;
}

function likeWord(text: string): string | null {
  return (text.match(/[\p{L}\p{N}]+/gu) ?? [])[0] ?? null;
}

// ---------- documents ----------

/** Documents (deliverables) of the user: the newest version's title and text. */
function documentHits(userId: string, like: string | null, scope: string | null, all: boolean): SearchHit[] {
  if (like === null) return [];
  const rows = db
    .prepare(
      `SELECT v.deliverable_id AS id, v.title AS title, v.text AS text, v.version AS version, v.created_at AS created_at,
              d.channel_bot_id AS channel_bot_id
       FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id=d.id
       WHERE d.user_id=? AND v.version=(SELECT MAX(v2.version) FROM deliverable_versions v2 WHERE v2.deliverable_id=d.id)
         AND (v.title LIKE ? ESCAPE '\\' OR v.text LIKE ? ESCAPE '\\')
       ORDER BY v.created_at DESC LIMIT ?`,
    )
    .all(userId, like, like, PER_KIND * 3) as any[];
  const out: SearchHit[] = [];
  for (const r of rows) {
    const own = r.channel_bot_id == null ? null : String(r.channel_bot_id);
    if (!all && own !== scope) continue;
    if (out.length >= PER_KIND) break;
    out.push(hit('document', String(r.title), String(r.text), Number(r.created_at), own, { documentId: String(r.id) }, likeWord(`${String(r.title)} ${String(r.text)}`)));
  }
  return out;
}

// ---------- files ----------

/** Assigned files of the user: their name or any part's text. Unassigned files stay hidden. */
function fileHits(userId: string, like: string | null, scope: string | null, all: boolean): SearchHit[] {
  if (like === null) return [];
  const rows = db
    .prepare(
      `SELECT f.id AS id, f.name AS name, f.created_at AS created_at, f.channel_bot_id AS channel_bot_id,
              p.ord AS ord, p.label AS label, p.text AS text
       FROM files f JOIN file_parts p ON p.file_id=f.id
       WHERE f.user_id=? AND f.assigned_at IS NOT NULL
         AND (f.name LIKE ? ESCAPE '\\' OR p.text LIKE ? ESCAPE '\\')
       ORDER BY f.created_at DESC LIMIT ?`,
    )
    .all(userId, like, like, PER_KIND * 5) as any[];
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (out.length >= PER_KIND) break;
    if (seen.has(r.id)) continue;
    const own = r.channel_bot_id == null ? null : String(r.channel_bot_id);
    if (!all && own !== scope) continue;
    seen.add(r.id);
    out.push(hit('file', String(r.name), `${String(r.name)} ${String(r.label ?? '')} ${String(r.text)}`, Number(r.created_at), own, { fileId: String(r.id), part: Number(r.ord) }, likeWord(`${String(r.name)} ${String(r.text)}`)));
  }
  return out;
}

// ---------- settings ----------

function settingHits(q: string): SearchHit[] {
  const words = (q.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toLowerCase());
  const out: SearchHit[] = [];
  for (const s of SECTIONS) {
    const haystack = `${s.title} ${s.keywords}`.toLowerCase();
    if (!words.some((w) => haystack.includes(w))) continue;
    out.push({ kind: 'setting', title: s.title, snippet: s.keywords, at: null, channelId: null, target: { section: s.section } });
  }
  return out.slice(0, PER_KIND);
}

// ---------- meetings ----------

/** Meeting hits: searchMeetings' own order, one hit per meeting, its time and target from the meeting row. */
function meetingHits(userId: string, q: string): SearchHit[] {
  let found: MeetingHit[];
  try {
    found = searchMeetings(userId, { query: q, limit: PER_KIND });
  } catch {
    return [];
  }
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  const atOf = (id: string): number | null => {
    const m = db.prepare('SELECT started_at FROM meetings WHERE id=?').get(id) as any;
    return m ? Number(m.started_at) : null;
  };
  for (const h of found) {
    if (seen.has(h.meetingId)) continue;
    seen.add(h.meetingId);
    if (out.length >= PER_KIND) break;
    out.push({
      kind: 'meeting',
      title: oneLine(h.meeting) || 'Meeting',
      snippet: oneLine(h.snippet).slice(0, SNIPPET),
      at: atOf(h.meetingId),
      channelId: null,
      target: { meetingId: String(h.meetingId) },
    });
  }
  return out;
}

// ---------- routes ----------

function parseKinds(raw: string | undefined): { kinds: Kind[] | null; error: string | null } {
  const text = String(raw ?? '').trim();
  if (text === '') return { kinds: null, error: null };
  const out: Kind[] = [];
  for (const piece of text.split(',')) {
    const k = piece.trim();
    if (k === '') continue;
    if (!KINDS.includes(k as Kind)) return { kinds: null, error: `"${k}" is not a kind to search; use ${KINDS.join(', ')}` };
    if (!out.includes(k as Kind)) out.push(k as Kind);
  }
  if (out.length === 0) return { kinds: null, error: null };
  return { kinds: out, error: null };
}

function boolParam(raw: string | undefined): boolean {
  return String(raw ?? '').trim() === '1';
}

searchApi.get('/', (c) => {
  const user = c.get('user');
  const q = String(c.req.query('q') ?? '').trim();
  if (q.length < Q_MIN || q.length > Q_MAX) return c.json({ error: `q must be ${Q_MIN}-${Q_MAX} characters` }, 400);
  const { kinds, error } = parseKinds(c.req.query('kinds'));
  if (error) return c.json({ error }, 400);
  const all = boolParam(c.req.query('all'));
  const channelId = String(c.req.query('channelId') ?? '').trim();
  let scope: string | null | undefined = null;
  if (channelId) {
    const ch = channelOfThread(channelId);
    if (!ch || ch.user_id !== user.id) return c.json({ error: 'not found' }, 404);
    scope = channelId;
  }
  const match = ftsQuery(q, 'and');
  const like = likeOf(q);
  const want: Kind[] = kinds ?? KINDS;
  const hits: SearchHit[] = [];
  for (const kind of KINDS) {
    if (!want.includes(kind)) continue;
    if (kind === 'message') hits.push(...messageHits(user.id, q, scope, all));
    else if (kind === 'task') hits.push(...taskHits(user.id, like, scope, all));
    else if (kind === 'draft') hits.push(...draftHits(user.id, like, scope, all));
    else if (kind === 'document') hits.push(...documentHits(user.id, like, scope, all));
    else if (kind === 'file') hits.push(...fileHits(user.id, like, scope, all));
    // Meetings and settings belong to the main chat: they answer a main-scope search or `all=1` only.
    else if (kind === 'setting' && (all || scope === null)) hits.push(...settingHits(q));
    else if (kind === 'meeting' && like !== null && match !== null && (all || scope === null)) hits.push(...meetingHits(user.id, q));
  }
  return c.json({ hits });
});

searchApi.get('/context', (c) => {
  const user = c.get('user');
  const botId = String(c.req.query('botId') ?? '').trim();
  const gen = Number(c.req.query('generation'));
  const seq = Number(c.req.query('seq'));
  if (!Number.isInteger(gen) || !Number.isInteger(seq)) return c.json({ error: 'generation and seq must be integers' }, 400);
  const bot = db.prepare('SELECT id, user_id, generation FROM bots WHERE id=?').get(botId) as any;
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const found = db
    .prepare(
      `SELECT seq, created_at, json_extract(body,'$.role') AS role, json_extract(body,'$.text') AS text
       FROM rows WHERE bot_id=? AND generation=? AND kind='message' AND seq>=? ORDER BY seq ASC LIMIT ?`,
    )
    .all(bot.id, gen, seq - CONTEXT_EACH, CONTEXT_EACH * 2 + 1) as any[];
  // The message itself plus 10 before and 10 after: at most 21 rows, never more.
  const rows = found.slice(0, CONTEXT_EACH * 2 + 1);
  return c.json({
    rows: rows.map((r) => ({ seq: Number(r.seq), createdAt: Number(r.created_at), role: String(r.role ?? ''), text: oneLine(r.text).slice(0, CONTEXT_TEXT) })),
  });
});
