import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import './p1-schema.js';

export type MemoryKind = 'person' | 'org' | 'project' | 'preference' | 'fact';
export type MemoryStatus = 'active' | 'proposed' | 'outdated';
export class SharedMemoryValidationError extends Error {}
export interface SharedMemory { id: string; kind: MemoryKind; subject: string; text: string; status: MemoryStatus; replacesId: string | null; createdAt: number; updatedAt: number; stale: boolean }
export interface SharedMemoryInput { kind: MemoryKind; subject?: string; text: string; replacesId?: string | null; sourceBotId?: string | null }
export interface SharedMemoryPatch { kind?: MemoryKind; subject?: string; text?: string; status?: MemoryStatus }

const KINDS: MemoryKind[] = ['person', 'org', 'project', 'preference', 'fact'];
const STATUSES: MemoryStatus[] = ['active', 'proposed', 'outdated'];
const STALE_AFTER_MS = 180 * 86_400_000;

function checkKind(v: unknown): MemoryKind {
  if (typeof v !== 'string' || !KINDS.includes(v as MemoryKind)) throw new SharedMemoryValidationError('kind must be one of person, org, project, preference, fact');
  return v as MemoryKind;
}

function checkStatus(v: unknown): MemoryStatus {
  if (typeof v !== 'string' || !STATUSES.includes(v as MemoryStatus)) throw new SharedMemoryValidationError('status must be active, proposed or outdated');
  return v as MemoryStatus;
}

function checkSubject(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new SharedMemoryValidationError('subject must be a string');
  const t = v.trim();
  if (t.length > 120) throw new SharedMemoryValidationError('subject must be at most 120 characters');
  return t;
}

function checkText(v: unknown): string {
  if (typeof v !== 'string') throw new SharedMemoryValidationError('text must be a string');
  const t = v.trim();
  if (t.length < 1 || t.length > 1000) throw new SharedMemoryValidationError('text must be between 1 and 1000 characters');
  return t;
}

function checkRef(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t || null;
}

function toShared(r: any, at: number): SharedMemory {
  return {
    id: r.id, kind: r.kind, subject: r.subject, text: r.text, status: r.status,
    replacesId: r.replaces_id ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
    stale: r.status === 'active' && at - r.updated_at > STALE_AFTER_MS,
  };
}

export function listShared(userId: string, status?: MemoryStatus): SharedMemory[] {
  const rows = (status
    ? db.prepare('SELECT * FROM shared_memories WHERE user_id=? AND status=? ORDER BY updated_at DESC, id DESC').all(userId, status)
    : db.prepare('SELECT * FROM shared_memories WHERE user_id=? ORDER BY updated_at DESC, id DESC').all(userId)) as any[];
  const at = now();
  return rows.map((r) => toShared(r, at));
}

export function saveShared(userId: string, input: SharedMemoryInput, status: MemoryStatus): SharedMemory {
  const kind = checkKind(input.kind);
  const subject = checkSubject(input.subject);
  const text = checkText(input.text);
  const st = checkStatus(status);
  const id = newId('sm');
  const t = now();
  const replacesId = checkRef(input.replacesId);
  const sourceBotId = checkRef(input.sourceBotId);
  db.prepare('INSERT INTO shared_memories(id,user_id,kind,subject,text,status,replaces_id,source_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, kind, subject, text, st, replacesId, sourceBotId, t, t);
  return toShared({ id, kind, subject, text, status: st, replaces_id: replacesId, created_at: t, updated_at: t }, t);
}

export function updateShared(userId: string, id: string, patch: SharedMemoryPatch): SharedMemory | null {
  const kind = patch.kind !== undefined ? checkKind(patch.kind) : undefined;
  const subject = patch.subject !== undefined ? checkSubject(patch.subject) : undefined;
  const text = patch.text !== undefined ? checkText(patch.text) : undefined;
  const status = patch.status !== undefined ? checkStatus(patch.status) : undefined;
  const row = db.prepare('SELECT * FROM shared_memories WHERE id=? AND user_id=?').get(id, userId) as any;
  if (!row) return null;
  const next = {
    kind: kind ?? row.kind,
    subject: subject ?? row.subject,
    text: text ?? row.text,
    status: status ?? row.status,
  };
  const activating = row.status !== 'active' && next.status === 'active';
  const at = now();
  db.transaction(() => {
    db.prepare('UPDATE shared_memories SET kind=?, subject=?, text=?, status=?, updated_at=? WHERE id=? AND user_id=?')
      .run(next.kind, next.subject, next.text, next.status, at, id, userId);
    if (activating && row.replaces_id) {
      db.prepare("UPDATE shared_memories SET status='outdated', updated_at=? WHERE id=? AND user_id=? AND status='active'")
        .run(at, row.replaces_id, userId);
    }
  })();
  const updated = db.prepare('SELECT * FROM shared_memories WHERE id=? AND user_id=?').get(id, userId) as any;
  return toShared(updated, at);
}

export function deleteShared(userId: string, id: string): boolean {
  const r = db.prepare('DELETE FROM shared_memories WHERE id=? AND user_id=?').run(id, userId);
  return r.changes > 0;
}

export function sharedForPrompt(userId: string): string[] {
  const rows = db.prepare("SELECT kind, subject, text FROM shared_memories WHERE user_id=? AND status='active' ORDER BY updated_at DESC, id DESC").all(userId) as any[];
  const flat = (s: string) => s.replace(/\r\n|\r|\n|\u0085|\u2028|\u2029|\u200b/g, ' ');
  const lines: string[] = [];
  let joined = '';
  for (const r of rows) {
    const subject = flat(String(r.subject ?? ''));
    const line = subject ? `- (${r.kind}) ${subject}: ${flat(String(r.text ?? ''))}` : `- (${r.kind}) ${flat(String(r.text ?? ''))}`;
    const next = lines.length ? `${joined}\n${line}` : line;
    if (next.length > 4000) break;
    lines.push(line);
    joined = next;
  }
  return lines;
}

export const sharedMemoryApi = new Hono<AuthVars>();
sharedMemoryApi.use('*', requireUser);

const errorBody = (e: unknown) => (e instanceof SharedMemoryValidationError ? { error: e.message } : { error: 'internal error' });

const handle = (fn: () => any, c: any) => {
  try {
    const out = fn();
    if (out && out.notFound) return c.json({ error: 'not found' }, 404);
    return c.json(out);
  } catch (e) {
    if (e instanceof SharedMemoryValidationError) return c.json(errorBody(e), 400);
    console.error('shared-memory error', e);
    return c.json({ error: 'internal error' }, 500);
  }
};

sharedMemoryApi.get('/', (c) => {
  return handle(() => ({ items: listShared(c.get('user').id) }), c);
});

sharedMemoryApi.post('/', async (c) => {
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  return handle(() => ({ item: saveShared(c.get('user').id, { kind: b.kind, subject: b.subject, text: b.text }, 'active') }), c);
});

sharedMemoryApi.patch('/:id', async (c) => {
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  return handle(() => {
    const item = updateShared(c.get('user').id, c.req.param('id'), { kind: b.kind, subject: b.subject, text: b.text, status: b.status });
    if (!item) return { notFound: true };
    return { item };
  }, c);
});

sharedMemoryApi.delete('/:id', (c) => {
  if (!deleteShared(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});