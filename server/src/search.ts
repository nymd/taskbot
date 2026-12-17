import { Hono } from 'hono';
import { db } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { channelOfThread, channelScopeOrBroken } from './channels.js';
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

/** `%`, `_` and the escape character itself, escaped for `LIKE ? ESCAPE '\'`. The query itself is the
 *  pattern's content: every character is literal, so "follow-up", an email address or "C++" match
 *  whole and the metacharacters never widen the match. */
function likePattern(text: string): string {
  return `%${String(text).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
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
              json_extract(r.body,'$.from') AS from_json, coalesce(b.name,'') AS bot_name
       FROM rows_fts
       JOIN rows r ON r.bot_id = rows_fts.bot_id AND r.generation = rows_fts.generation AND r.seq = rows_fts.seq
       JOIN bots b ON b.id = r.bot_id
       WHERE ${where.join(' AND ')}
       ORDER BY r.created_at DESC, r.seq DESC
       LIMIT ?`;
  const rows = db.prepare(sql).all(...params, PER_KIND) as any[];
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
        messageTitle(r.role, r.from_json, String(r.bot_name || 'Bot'), String(r.text ?? '')),
        text,
        Number(r.created_at),
        own ?? null,
        target,
        q,
      ),
    );
  }
  return out;
}

/** The title of a message hit: the sender's name for a bot-to-bot or routine message, 'Task brief'
 *  for the brief a started task posts, otherwise 'You' for the user's own words and the Bot's name. */
function messageTitle(role: unknown, fromJson: unknown, botName: string, text: string): string {
  if (fromJson) {
    try {
      const from = typeof fromJson === 'string' ? JSON.parse(fromJson) : fromJson;
      const name = String((from as any)?.name ?? '').trim();
      if (name) return name;
    } catch { /* not JSON after all: fall through */ }
  }
  if (role === 'user' && text.startsWith('Work on this task.')) return 'Task brief';
  return role === 'user' ? 'You' : botName;
}

// ---------- tasks ----------

/** Tasks of the user, matching on title, description, summary, note, step titles and constraints —
 *  one ordered query over every source, newest first, scoped and deduplicated before the limit. */
export function taskHits(userId: string, q: string, scope: string | null, all: boolean): SearchHit[] {
  const like = likePattern(q);
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.bot_id AS bot_id, t.channel_bot_id AS channel_bot_id, t.title AS title,
              t.description AS description, t.summary AS summary, t.note AS note, t.updated_at AS updated_at
       FROM tasks t JOIN bots b ON b.id=t.bot_id
       WHERE b.user_id=?
         AND (t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.summary LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\'
              OR EXISTS (SELECT 1 FROM task_steps s WHERE s.task_id=t.id AND s.title LIKE ? ESCAPE '\\')
              OR EXISTS (SELECT 1 FROM task_constraints k WHERE k.task_id=t.id AND k.text LIKE ? ESCAPE '\\'))
       ORDER BY t.updated_at DESC, t.id ASC`,
    )
    .all(userId, like, like, like, like, like, like) as any[];
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (out.length >= PER_KIND) break;
    const own = taskScopeOf(r);
    if (!all && own !== scope) continue;
    if (seen.has(String(r.id))) continue;
    seen.add(String(r.id));
    const text = [r.title, r.description, r.summary, r.note].filter(Boolean).join(' ');
    out.push(hit('task', String(r.title), text, Number(r.updated_at), own ?? null, { taskId: String(r.id), botId: String(r.bot_id) }, q));
  }
  return out;
}

/** A task's scope: its own channel column, else the channel of the Bot it belongs to — a task thread
 *  carries its task's channel, a helper below a channel thread carries the channel. Null = the main
 *  chat; undefined = the Bot chain is broken, so the task shows only with `all=1`, like its messages. */
export function taskScopeOf(t: any): string | null | undefined {
  if (t.channel_bot_id != null) return String(t.channel_bot_id);
  return channelScopeOrBroken(t.bot_id == null ? null : String(t.bot_id));
}

// ---------- drafts ----------

/** Email drafts on the user's tasks: subject and body, discarded ones hidden. A draft is searched in
 *  the scope of its task, and every hit carries that scope — including under `all=1`. The snippet
 *  covers the match: the subject when the query is in it, otherwise the body. */
function draftHits(userId: string, q: string, scope: string | null, all: boolean): SearchHit[] {
  const like = likePattern(q);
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
    const subject = String(r.subject ?? '');
    const body = String(r.body ?? '');
    const source = subject.toLowerCase().includes(q.toLowerCase()) ? subject : body;
    out.push(hit('draft', String(r.title || r.subject), source, Number(r.updated_at), own ?? null, { taskId: String(r.task_id), botId: String(r.bot_id) }, q));
  }
  return out;
}

// ---------- documents ----------

/** Documents (deliverables) of the user: the newest version's title and text. */
function documentHits(userId: string, q: string, scope: string | null, all: boolean): SearchHit[] {
  const like = likePattern(q);
  const rows = db
    .prepare(
      `SELECT v.deliverable_id AS id, v.title AS title, v.text AS text, v.version AS version, v.created_at AS created_at,
              d.channel_bot_id AS channel_bot_id
       FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id=d.id
       WHERE d.user_id=? AND v.version=(SELECT MAX(v2.version) FROM deliverable_versions v2 WHERE v2.deliverable_id=d.id)
         AND (v.title LIKE ? ESCAPE '\\' OR v.text LIKE ? ESCAPE '\\')
       ORDER BY v.created_at DESC`,
    )
    .all(userId, like, like) as any[];
  const out: SearchHit[] = [];
  for (const r of rows) {
    if (out.length >= PER_KIND) break;
    const own = r.channel_bot_id == null ? null : String(r.channel_bot_id);
    if (!all && own !== scope) continue;
    out.push(hit('document', String(r.title), String(r.text), Number(r.created_at), own, { documentId: String(r.id) }, q));
  }
  return out;
}

// ---------- files ----------

/** Assigned files of the user: their name or any part's text; a file without parts is found by its
 *  name. Unassigned files stay hidden. Rows are grouped per file first, so the scope filter and the
 *  dedupe run before the limit and one hit comes back per file. */
function fileHits(userId: string, q: string, scope: string | null, all: boolean): SearchHit[] {
  const like = likePattern(q);
  const rows = db
    .prepare(
      `SELECT f.id AS id, f.name AS name, f.created_at AS created_at, f.channel_bot_id AS channel_bot_id,
              p.ord AS ord, p.text AS text
       FROM files f LEFT JOIN file_parts p ON p.file_id=f.id
       WHERE f.user_id=? AND f.assigned_at IS NOT NULL
         AND (f.name LIKE ? ESCAPE '\\' OR p.text LIKE ? ESCAPE '\\')
       ORDER BY f.created_at DESC, f.id ASC, p.ord ASC`,
    )
    .all(userId, like, like) as any[];
  const files = new Map<string, { name: string; at: number; own: string | null; parts: { ord: number; text: string }[] }>();
  for (const r of rows) {
    const id = String(r.id);
    if (!files.has(id)) {
      files.set(id, { name: String(r.name), at: Number(r.created_at), own: r.channel_bot_id == null ? null : String(r.channel_bot_id), parts: [] });
    }
    const file = files.get(id)!;
    if (r.ord != null) file.parts.push({ ord: Number(r.ord), text: String(r.text ?? '') });
  }
  const out: SearchHit[] = [];
  const needle = q.toLowerCase();
  for (const [id, file] of files) {
    if (out.length >= PER_KIND) break;
    if (!all && file.own !== scope) continue;
    // The matching part decides the target and the snippet; a name-only match falls back to the
    // file's first part, or to no part at all when the file has none.
    const matchPart = file.parts.find((p) => p.text.toLowerCase().includes(needle));
    const target: SearchTarget = { fileId: id };
    const part = matchPart ? matchPart.ord : file.parts.length ? file.parts[0].ord : undefined;
    if (part !== undefined) target.part = part;
    out.push(hit('file', file.name, matchPart ? matchPart.text : file.name, file.at, file.own, target, q));
  }
  return out;
}

// ---------- settings ----------

function settingHits(q: string): SearchHit[] {
  const words = (q.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toLowerCase()).filter((w) => w.length >= 3);
  const out: SearchHit[] = [];
  for (const s of SECTIONS) {
    const haystack = `${s.title} ${s.keywords}`.toLowerCase();
    if (!words.some((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${w}(\\s|$)`).test(haystack))) continue;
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
    console.warn('[search] meeting search failed');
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
  const want: Kind[] = kinds ?? KINDS;
  const hits: SearchHit[] = [];
  for (const kind of KINDS) {
    if (!want.includes(kind)) continue;
    if (kind === 'message') hits.push(...messageHits(user.id, q, scope, all));
    else if (kind === 'task') hits.push(...taskHits(user.id, q, scope, all));
    else if (kind === 'draft') hits.push(...draftHits(user.id, q, scope, all));
    else if (kind === 'document') hits.push(...documentHits(user.id, q, scope, all));
    else if (kind === 'file') hits.push(...fileHits(user.id, q, scope, all));
    // Meetings and settings belong to the main chat: they answer a main-scope search or `all=1` only.
    else if (kind === 'setting' && (all || scope === null)) hits.push(...settingHits(q));
    else if (kind === 'meeting' && match !== null && (all || scope === null)) hits.push(...meetingHits(user.id, q));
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
  // Ten message rows before and ten after the given seq, counted in rows: a gapped conversation still
  // gets ten rows each side, and the row at the given seq itself stays in the middle.
  const contextSql = `SELECT seq, created_at, json_extract(body,'$.role') AS role, json_extract(body,'$.text') AS text
       FROM rows WHERE bot_id=? AND generation=? AND kind='message'`;
  const before = db.prepare(`${contextSql} AND seq<? ORDER BY seq DESC LIMIT ?`).all(bot.id, gen, seq, CONTEXT_EACH) as any[];
  const anchor = db.prepare(`${contextSql} AND seq=?`).all(bot.id, gen, seq) as any[];
  const after = db.prepare(`${contextSql} AND seq>? ORDER BY seq ASC LIMIT ?`).all(bot.id, gen, seq, CONTEXT_EACH) as any[];
  const rows = [...before.reverse(), ...anchor, ...after];
  return c.json({
      rows: rows.map((r) => ({ seq: Number(r.seq), createdAt: Number(r.created_at), role: String(r.role ?? ''), text: String(r.text ?? '').slice(0, CONTEXT_TEXT) })),
  });
});
