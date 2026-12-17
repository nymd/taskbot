import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { resolveByKey } from './inbox.js';
import type { Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { Cron } from 'croner';

// ---------- bots ----------

export function toBot(r: any): Bot {
  const last = db
    .prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 1")
    .get(r.id, r.generation) as any;
  let lastPreview: string | null = null;
  if (last) {
    const b = JSON.parse(last.body) as RowBody;
    lastPreview =
      b.type === 'message' ? b.text : b.type === 'card' ? (b.card === 'approval' ? `Waiting for you: ${b.title}` : b.card === 'question' ? b.question : b.card === 'connect' ? `Connect ${b.toolkitName}` : 'Draft') : b.type === 'event' ? b.text : null;
  }
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarColor: r.avatar_color,
    mode: r.mode,
    isPrimary: !!r.is_primary,
    kind: r.kind === 'room' ? 'room' : 'agent',
    pinned: !!r.pinned,
    effort: r.effort,
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: last?.created_at ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
export const getBot = (id: string) => {
  const r = getBotRow(id);
  return r ? toBot(r) : null;
};
export const listBots = (userId: string) =>
  (db.prepare('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC').all(userId) as any[]).map(toBot);

export function emitBot(botId: string) {
  const r = getBotRow(botId);
  // Task threads and channel threads never enter the bot list: the user works on them from the task
  // or the channel, not the sidebar.
  if (r && !(Number(r.hidden ?? 0) === 1 && !r.parent_bot_id && (r.label === 'Task' || r.label === 'Channel'))) hub.emit(r.user_id, { type: 'bot', bot: toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row {
  return { botId: r.bot_id, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind: r.kind, body: JSON.parse(r.body), createdAt: r.created_at };
}

function bumpRev(botId: string): number {
  db.prepare('UPDATE bots SET rev = rev + 1, updated_at=? WHERE id=?').run(now(), botId);
  return (db.prepare('SELECT rev FROM bots WHERE id=?').get(botId) as any).rev;
}

/** A row was asked for a bot that has been deleted (its channel or task thread went away mid-turn). */
export class BotGoneError extends Error {
  constructor(readonly botId: string) {
    super(`bot ${botId} is gone`);
    this.name = 'BotGoneError';
  }
}

/**
 * Insert a new row in the caller's context: no transaction of its own and no
 * hub emit, so it is safe to call inside an outer db.transaction (better-sqlite3
 * nests as savepoints). Returns the user id and the row.
 */
export function insertRow(botId: string, kind: RowKind, body: RowBody): { userId: string; row: Row } {
  const b = db.prepare('SELECT user_id, generation, next_seq FROM bots WHERE id=?').get(botId) as any;
  if (!b) throw new BotGoneError(botId);
  const seq = b.next_seq;
  db.prepare('UPDATE bots SET next_seq = next_seq + 1 WHERE id=?').run(botId);
  const rev = bumpRev(botId);
  const t = now();
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(botId, b.generation, seq, rev, kind, JSON.stringify(body), t);
  return { userId: b.user_id as string, row: { botId, generation: b.generation, seq, updatedSeq: rev, kind, body, createdAt: t } as Row };
}

/** Append a new row in its own transaction and emit it. Returns its seq. */
export function appendRow(botId: string, kind: RowKind, body: RowBody): Row {
  const { userId, row } = db.transaction(() => insertRow(botId, kind, body))();
  hub.emit(userId, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export function updateRow(botId: string, seq: number, body: RowBody): Row | null {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation FROM bots WHERE id=?').get(botId) as any;
    const existing = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq) as any;
    if (!existing) return null;
    const rev = bumpRev(botId);
    db.prepare('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?').run(JSON.stringify(body), rev, botId, b.generation, seq);
    return { userId: b.user_id as string, row: { ...toRow(existing), body, updatedSeq: rev } as Row };
  });
  const res = tx();
  if (!res) return null;
  hub.emit(res.userId, { type: 'rows', botId, generation: res.row.generation, rows: [res.row] });
  return res.row;
}

export function getRow(botId: string, seq: number): Row | null {
  const b = getBotRow(botId);
  const r = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq);
  return r ? toRow(r) : null;
}

export function listRows(botId: string, opts: { beforeSeq?: number; limit?: number; afterRev?: number } = {}): Row[] {
  const b = getBotRow(botId);
  if (!b) return [];
  if (opts.afterRev !== undefined) {
    return (db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq ASC').all(botId, b.generation, opts.afterRev) as any[]).map(toRow);
  }
  // Clamp to 1..500: a negative LIMIT means unlimited in SQLite, and NaN binds as NULL (also unlimited / error).
  const limit = Math.min(Math.max(Math.trunc(Number(opts.limit ?? 200)) || 200, 1), 500);
  const rows = (opts.beforeSeq
    ? db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, opts.beforeSeq, limit)
    : db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, limit)) as any[];
  return rows.reverse().map(toRow);
}

/** Close every pending approval of a bot whose cards are about to disappear: status `expired`, inbox item done. */
export function expirePendingApprovals(botId: string): void {
  const b = getBotRow(botId);
  if (!b) return;
  const t = now();
  const rows = db.prepare("SELECT id FROM approvals WHERE bot_id=? AND status='pending'").all(botId) as { id: string }[];
  for (const { id } of rows) {
    db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?").run(t, id);
    resolveByKey(b.user_id, `approval:${id}`);
  }
}

export function clearConversation(botId: string) {
  const b = getBotRow(botId);
  // A cleared conversation keeps no cards, so a pending approval can never be answered again: expire it and
  // close its inbox item, before the generation moves under it.
  expirePendingApprovals(botId);
  const rowsGen = (db.prepare('SELECT MAX(generation) g FROM rows WHERE bot_id=?').get(botId) as any).g ?? 0;
  const llmGen = (db.prepare('SELECT MAX(generation) g FROM llm_items WHERE bot_id=?').get(botId) as any).g ?? 0;
  const generation = Math.max(b.generation, rowsGen, llmGen) + 1;
  db.prepare('UPDATE bots SET generation = ?, next_seq = 1 WHERE id=?').run(generation, botId);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  hub.emit(b.user_id, { type: 'cleared', botId, generation });
}

// ---------- LLM history (Responses API input items) ----------

export function loadHistory(botId: string): any[] {
  const b = getBotRow(botId);
  if (!b) return [];
  return (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC').all(botId, b.generation) as any[]).map((r) => JSON.parse(r.item));
}

export function appendHistory(botId: string, items: any[]) {
  if (!items.length) return;
  const b = getBotRow(botId);
  if (!b) return;
  const start = ((db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(botId, b.generation) as any).m ?? -1) + 1;
  const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item,created_at) VALUES (?,?,?,?,?)');
  db.transaction(() => items.forEach((it, i) => ins.run(botId, b.generation, start + i, JSON.stringify(it), now())))();
}

// ---------- self-origin scrubbing ----------

/** Stored in place of a tool result produced during taskbot's own background work. */
export const SELF_OMITTED_OUTPUT = '[omitted: read during taskbot\'s own background work]';

/** Stored in place of the user-message trigger that started a self turn. */
export const SELF_TRIGGER_PLACEHOLDER = '[taskbot background work started]';

/**
 * Rewrite one stored history item for readers other than the self turn that produced it: the trigger
 * becomes a placeholder, tool outputs and arguments lose their raw content, reasoning is dropped.
 * Items without the `__self` marker are returned unchanged. Returns null for items that carry no
 * useful content once scrubbed (reasoning), which callers treat as "remove".
 */
export function scrubSelfItem(item: any): any | null {
  if (!item || !item.__self) return item;
  const { __self, __ran, ...rest } = item;
  if (item.type === 'function_call_output') {
    const ran = __ran === true ? ' (the call ran)' : __ran === false ? ' (the call did not run)' : '';
    return { ...rest, output: `${SELF_OMITTED_OUTPUT}${ran}` };
  }
  if (item.type === 'function_call') return { ...rest, arguments: '{}' };
  if (item.role === 'user') {
    return { role: 'user', content: item.__answer ? `[Answer to a question from taskbot's background work] ${item.__answer}` : SELF_TRIGGER_PLACEHOLDER };
  }
  if (item.type === 'reasoning') return null;
  // Fail closed: anything we do not recognise is dropped rather than kept raw.
  if (item.role === 'assistant' || (item.type === 'message' && item.role === 'assistant')) return { ...rest };
  return null;
}

/**
 * Scrub every `__self`-marked item of a bot's stored history in place, in every generation: from now on
 * the model, the transcript and search_history only see the scrubbed form of the self turn's content,
 * including in older generations left raw by a cleared conversation. Idempotent and a no-op when
 * nothing is marked.
 */
export function scrubSelfHistory(botId: string): void {
  const b = getBotRow(botId);
  if (!b) return;
  const rows = db.prepare('SELECT generation, idx, item FROM llm_items WHERE bot_id=? ORDER BY generation ASC, idx ASC').all(botId) as { generation: number; idx: number; item: string }[];
  const up = db.prepare('UPDATE llm_items SET item=? WHERE bot_id=? AND generation=? AND idx=?');
  const del = db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=? AND idx=?');
  const plan: { generation: number; idx: number; item: string | null }[] = [];
  for (const r of rows) {
    let item: any;
    try { item = JSON.parse(r.item); } catch { continue; }
    if (!item || !item.__self) continue;
    const scrubbed = scrubSelfItem(item);
    plan.push({ generation: r.generation, idx: r.idx, item: scrubbed === null ? null : JSON.stringify(scrubbed) });
  }
  if (!plan.length) return;
  db.transaction(() => {
    for (const { generation, idx, item } of plan) {
      if (item === null) del.run(botId, generation, idx);
      else up.run(item, botId, generation, idx);
    }
  })();
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = getBotRow(botId);
  if (b) hub.emit(b.user_id, { type: 'live', state: next });
}

/** Drop every in-memory trace of a bot that has been deleted: its live state goes with it. */
export function clearLive(botId: string) {
  live.delete(botId);
}

export const allLive = (userId: string) => listBots(userId).map((b) => getLive(b.id));

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
  };
}

export const listRoutines = (botId: string) => (db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map(toRoutine);

export const toTask = (r: any): Task => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, area: r.area === 'work' || r.area === 'personal' ? r.area : null, updatedAt: r.updated_at, summary: r.summary ?? '', description: r.description ?? '', dueAt: r.due_at ?? null, source: r.source === 'gmail' || r.source === 'gdrive' || r.source === 'meeting' ? r.source : null, important: !!r.important, threadBotId: r.thread_bot_id ?? null, createdAt: r.created_at ?? r.updated_at });
export const listTasks = (botId: string) => (db.prepare('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
