import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { fileItem, resolveByPrefix } from './inbox.js';
import './p1-schema.js';

export type CommitmentDirection = 'by_user' | 'to_user';
export type CommitmentStatus = 'proposed' | 'open' | 'done' | 'dropped';
export interface Commitment { id: string; direction: CommitmentDirection; counterparty: string; summary: string; dueAt: number | null; status: CommitmentStatus; createdAt: number; updatedAt: number }
export interface CommitmentInput { direction: CommitmentDirection; counterparty?: string; summary: string; dueAt?: number | null; botId?: string | null; channelBotId?: string | null }
export interface CommitmentPatch { direction?: CommitmentDirection; counterparty?: string; summary?: string; dueAt?: number | null; status?: CommitmentStatus }

const SUMMARY_MAX = 500;
const COUNTERPARTY_MAX = 200;

function toCommitment(r: any): Commitment {
  return { id: r.id, direction: r.direction, counterparty: r.counterparty, summary: r.summary, dueAt: r.due_at ?? null, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at };
}

/**
 * The Bot id of the channel thread a Bot's writes belong to, or null for the user's main chat. Loaded
 * on first use: a static import here would close channels -> agent/loop -> tools -> this module.
 */
let scopeOf: ((botId: string | null | undefined) => string | null) | null = null;
async function channelScopeOf(botId: string | null | undefined): Promise<string | null> {
  if (!scopeOf) scopeOf = (await import('./channels.js')).channelScopeOf;
  return scopeOf(botId);
}

const rowById = (id: string) => db.prepare('SELECT * FROM commitments WHERE id=?').get(id) as any;

function pickDirection(v: unknown): CommitmentDirection {
  if (v === 'by_user' || v === 'to_user') return v;
  throw new Error('direction must be by_user or to_user');
}

function pickSummary(v: unknown): string {
  if (typeof v !== 'string') throw new Error('summary must be a string');
  const s = v.trim();
  if (!s || s.length > SUMMARY_MAX) throw new Error(`summary must be 1 to ${SUMMARY_MAX} characters`);
  return s;
}

function pickCounterparty(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error('counterparty must be a string');
  const s = v.trim();
  if (s.length > COUNTERPARTY_MAX) throw new Error(`counterparty must be at most ${COUNTERPARTY_MAX} characters`);
  return s;
}

function pickDueAt(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new Error('dueAt must be null or a positive integer');
  return v;
}

function pickStatus(v: unknown): CommitmentStatus {
  if (v === 'proposed' || v === 'open' || v === 'done' || v === 'dropped') return v;
  throw new Error('status must be proposed, open, done or dropped');
}

/** Pass this for "no restriction at all": the owner's HTTP routes and owner-facing reminders see every row. */
export const ALL_SCOPES: unique symbol = Symbol('all scopes');

const scopeClause = (scope: string | null | typeof ALL_SCOPES): { sql: string; args: any[] } =>
  scope === ALL_SCOPES
    ? { sql: '', args: [] }
    : scope === null
      ? { sql: ' AND channel_bot_id IS NULL', args: [] }
      : { sql: ' AND channel_bot_id IS ?', args: [scope] };

export function listCommitments(userId: string, status?: CommitmentStatus, scope: string | null | typeof ALL_SCOPES = null): Commitment[] {
  const s = scopeClause(scope);
  const where = `WHERE user_id=?${s.sql}`;
  const all = db.prepare(`SELECT * FROM commitments ${where}${status ? ' AND status=?' : ''} ORDER BY created_at DESC, rowid DESC`);
  const rows = (status ? all.all(userId, ...s.args, status) : all.all(userId, ...s.args)) as any[];
  return rows.map(toCommitment);
}

export async function createCommitment(userId: string, input: CommitmentInput, status: CommitmentStatus): Promise<Commitment> {
  const direction = pickDirection(input?.direction);
  const summary = pickSummary(input?.summary);
  const counterparty = pickCounterparty(input?.counterparty);
  const dueAt = pickDueAt(input?.dueAt);
  const st = pickStatus(status);
  const t = now();
  const id = newId('cmt');
  const scope = await channelScopeOf(input?.botId);
  db.prepare('INSERT INTO commitments(id,user_id,bot_id,direction,counterparty,summary,due_at,status,channel_bot_id,notified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, input?.botId ?? null, direction, counterparty, summary, dueAt, st, scope, null, t, t);
  return toCommitment(rowById(id));
}

export function updateCommitment(userId: string, id: string, patch: CommitmentPatch): Commitment | null {
  const row = db.prepare('SELECT * FROM commitments WHERE id=? AND user_id=?').get(id, userId) as any;
  if (!row) return null;
  const sets: string[] = [];
  const vals: any[] = [];
  let dueChanged = false;
  let notifyReset = false;
  if (patch && 'direction' in patch && patch.direction !== undefined) { sets.push('direction=?'); vals.push(pickDirection(patch.direction)); }
  if (patch && 'counterparty' in patch && patch.counterparty !== undefined) { sets.push('counterparty=?'); vals.push(pickCounterparty(patch.counterparty)); }
  if (patch && 'summary' in patch && patch.summary !== undefined) { sets.push('summary=?'); vals.push(pickSummary(patch.summary)); }
  if (patch && 'dueAt' in patch && patch.dueAt !== undefined) {
    const v = pickDueAt(patch.dueAt);
    if ((row.due_at ?? null) !== v) {
      dueChanged = true;
      notifyReset = true;
      sets.push('due_at=?');
      vals.push(v);
    }
  }
  if (patch && 'status' in patch && patch.status !== undefined) {
    const st = pickStatus(patch.status);
    sets.push('status=?');
    vals.push(st);
    if (st === 'open' && (row.status === 'done' || row.status === 'dropped')) notifyReset = true;
  }
  if (notifyReset) sets.push('notified_at=NULL');
  sets.push('updated_at=?');
  vals.push(now());
  db.transaction(() => {
    db.prepare(`UPDATE commitments SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
    if (dueChanged || (patch && (patch.status === 'done' || patch.status === 'dropped'))) resolveByPrefix(userId, `commitment:${id}:`);
  })();
  return toCommitment(rowById(id));
}

export function deleteCommitment(userId: string, id: string): boolean {
  return db.transaction(() => {
    const r = db.prepare('DELETE FROM commitments WHERE id=? AND user_id=?').run(id, userId);
    if (r.changes) resolveByPrefix(userId, `commitment:${id}:`);
    return r.changes > 0;
  })();
}

/** File one Needs you item per open commitment that fell due and was never notified; a failing row rolls back its own notification only. */
export function commitmentsTick(at: number): void {
  const rows = db.prepare("SELECT * FROM commitments WHERE status='open' AND due_at<=? AND notified_at IS NULL").all(at) as any[];
  for (const row of rows) {
    try {
      db.transaction(() => {
        db.prepare('UPDATE commitments SET notified_at=? WHERE id=?').run(at, row.id);
        fileItem(row.user_id, {
          kind: 'commitment',
          priority: 'normal',
          title: `Due: ${row.summary}`,
          body: `Summary: ${row.summary}\nDirection: ${row.direction}\nCounterparty: ${row.counterparty}`,
          source: 'commitment',
          dedupeKey: `commitment:${row.id}:${row.due_at}:${at}`,
          botId: row.bot_id ?? null,
        });
      })();
    } catch (e: any) {
      console.warn('[commitments] tick failed for', row.id, e?.message ?? String(e));
    }
  }
}

export function initCommitments(): void {
  setInterval(() => {
    try {
      commitmentsTick(Date.now());
    } catch (e: any) {
      console.warn('[commitments] tick failed:', e?.message ?? String(e));
    }
  }, 60_000).unref();
}

/** /api/commitments: tracked commitments the user owes someone or is owed. */
export const commitmentsApi = new Hono<AuthVars>();
commitmentsApi.use('*', requireUser);

commitmentsApi.get('/', (c) => c.json({ items: listCommitments(c.get('user').id, undefined, ALL_SCOPES) }));

commitmentsApi.post('/', async (c) => {
  const user = c.get('user');
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  try {
    const item = await createCommitment(user.id, { direction: b.direction, counterparty: b.counterparty, summary: b.summary, dueAt: b.dueAt }, 'open');
    return c.json({ item });
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
});

commitmentsApi.patch('/:id', async (c) => {
  const user = c.get('user');
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  try {
    const item = updateCommitment(user.id, c.req.param('id'), b);
    if (!item) return c.json({ error: 'not found' }, 404);
    return c.json({ item });
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
});

commitmentsApi.delete('/:id', (c) => {
  const user = c.get('user');
  if (!deleteCommitment(user.id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});
