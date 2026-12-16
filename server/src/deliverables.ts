import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import './p2-schema.js';

export type DeliverableOrigin = 'user' | 'routine' | 'self';
export type DeliverableStatus = 'proposed' | 'accepted';

export interface DeliverableSummary { id: string; title: string; latestVersion: number; latestStatus: DeliverableStatus; updatedAt: number }
export interface DeliverableVersion { version: number; title: string; text: string; origin: DeliverableOrigin; status: DeliverableStatus; createdAt: number }
export interface SaveDeliverableInput { id?: string | null; baseVersion?: number | null; title: string; text: string; botId?: string | null }
export interface SavedDeliverable { id: string; version: number; status: DeliverableStatus }
export interface ReadDeliverablePage { id: string; version: number; latestVersion: number; title: string; text: string; status: DeliverableStatus; offset: number; total: number; nextOffset: number | null }
export interface ReadDeliverableWaiting { id: string; latestVersion: number; note: string }

export const TEXT_MAX = 40_000;
export const TITLE_MAX = 200;
export const PAGE_CHARS = 12_000;
const VERSIONS_KEPT = 50;
const PER_USER_MAX = 200;
const LIST_MAX = 50;

const ORIGINS: DeliverableOrigin[] = ['user', 'routine', 'self'];
const isOrigin = (v: unknown): v is DeliverableOrigin => typeof v === 'string' && (ORIGINS as string[]).includes(v);

let clock: () => number = () => now();

/** Replace the clock (tests); null restores the real one. Every timestamp written here goes through it. */
export function setDeliverablesClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => now());
}

export class DeliverableError extends Error {}

/** A version a turn of origin `user` writes is accepted; one a routine or self turn writes is a proposal. */
export function statusForOrigin(origin: DeliverableOrigin | undefined | null): DeliverableStatus {
  return origin === 'user' ? 'accepted' : 'proposed';
}

/** The origin a version is filed under; a turn with no origin at all is filed as a routine turn's. */
function originOf(origin: DeliverableOrigin | undefined | null): DeliverableOrigin {
  return isOrigin(origin) ? origin : 'routine';
}

/** A self turn sees proposals; a user or routine turn sees only what the user accepted. */
const seesProposals = (origin: DeliverableOrigin | undefined | null) => origin === 'self';

const VISIBLE_WHERE = "AND status='accepted'";

function checkTitle(v: unknown): string {
  if (typeof v !== 'string') throw new DeliverableError('title must be a string');
  const t = v.trim();
  if (!t || t.length > TITLE_MAX) throw new DeliverableError(`title must be 1 to ${TITLE_MAX} characters`);
  return t;
}

function checkText(v: unknown): string {
  if (typeof v !== 'string') throw new DeliverableError('text must be a string');
  if (v.length > TEXT_MAX) throw new DeliverableError(`text must be at most ${TEXT_MAX} characters`);
  return v;
}

function versionRow(r: any): DeliverableVersion {
  return { version: r.version, title: r.title, text: r.text, origin: r.origin, status: r.status, createdAt: r.created_at };
}

const owned = (userId: string, id: string) => db.prepare('SELECT * FROM deliverables WHERE id=? AND user_id=?').get(id, userId) as any;

const latestVersionOf = (deliverableId: string) =>
  (db.prepare('SELECT MAX(version) AS v FROM deliverable_versions WHERE deliverable_id=?').get(deliverableId) as any)?.v ?? null;

const newestVisible = (deliverableId: string, origin: DeliverableOrigin | undefined | null) =>
  (db.prepare(`SELECT * FROM deliverable_versions WHERE deliverable_id=? ${seesProposals(origin) ? '' : VISIBLE_WHERE} ORDER BY version DESC LIMIT 1`).get(deliverableId) as any) ?? null;

const newestVersion = (deliverableId: string) =>
  (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? ORDER BY version DESC LIMIT 1').get(deliverableId) as any) ?? null;

/** Every deliverable of the user with the title, version and status of its newest version, newest first. */
export function listDeliverables(userId: string): DeliverableSummary[] {
  const rows = db.prepare(`
    SELECT d.id AS id, d.updated_at AS updated_at, v.title AS title, v.version AS latest_version, v.status AS latest_status
    FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id=d.id
    WHERE d.user_id=? AND v.version=(SELECT MAX(version) FROM deliverable_versions WHERE deliverable_id=d.id)
    ORDER BY d.updated_at DESC, d.id DESC`).all(userId) as any[];
  return rows.map((r) => ({ id: r.id, title: r.title, latestVersion: r.latest_version, latestStatus: r.latest_status, updatedAt: r.updated_at }));
}

/** One deliverable with every version, newest first; null when the id is unknown or belongs to another user. */
export function getDeliverable(userId: string, id: string): { item: DeliverableSummary; versions: DeliverableVersion[] } | null {
  const row = owned(userId, id);
  if (!row) return null;
  const versions = (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? ORDER BY version DESC').all(id) as any[]).map(versionRow);
  const latest = newestVersion(id);
  return {
    item: { id: row.id, title: latest?.title ?? '', latestVersion: latest?.version ?? 0, latestStatus: latest?.status ?? 'proposed', updatedAt: row.updated_at },
    versions,
  };
}

/** Mark one version accepted; false when the version is unknown or belongs to another user. */
export function acceptVersion(userId: string, id: string, version: number): boolean {
  if (!owned(userId, id)) return false;
  return db.prepare("UPDATE deliverable_versions SET status='accepted' WHERE deliverable_id=? AND version=?").run(id, version).changes > 0;
}

/** Delete a deliverable with its versions; false when the id is unknown or belongs to another user. */
export function deleteDeliverable(userId: string, id: string): boolean {
  if (!owned(userId, id)) return false;
  db.transaction(() => {
    db.prepare('DELETE FROM deliverable_versions WHERE deliverable_id=?').run(id);
    db.prepare('DELETE FROM deliverables WHERE id=?').run(id);
  })();
  return true;
}

function insertVersion(deliverableId: string, version: number, title: string, text: string, origin: DeliverableOrigin, status: DeliverableStatus, at: number): void {
  db.prepare('INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(deliverableId, version, title, text, origin, status, at);
}

/** Keep the newest 50 versions; the newest accepted version survives even when it fell out of that window. */
function keepVersions(deliverableId: string): void {
  const maxVersion = (db.prepare('SELECT MAX(version) AS v FROM deliverable_versions WHERE deliverable_id=?').get(deliverableId) as any)?.v ?? 0;
  if (maxVersion <= VERSIONS_KEPT) return;
  const newestAccepted = (db.prepare("SELECT MAX(version) AS v FROM deliverable_versions WHERE deliverable_id=? AND status='accepted'").get(deliverableId) as any)?.v ?? 0;
  const windowStart = maxVersion - VERSIONS_KEPT + 1;
  if (newestAccepted > 0 && newestAccepted < windowStart) {
    db.prepare('DELETE FROM deliverable_versions WHERE deliverable_id=? AND version<? AND version<>?').run(deliverableId, windowStart, newestAccepted);
    db.prepare('DELETE FROM deliverable_versions WHERE deliverable_id=? AND version=?').run(deliverableId, windowStart);
  } else {
    db.prepare('DELETE FROM deliverable_versions WHERE deliverable_id=? AND version<?').run(deliverableId, windowStart);
  }
}

/**
 * Write a new version. Without `id` this starts a document at version 1; with `id` the caller must name the
 * `base_version` they last read, and a stale one is refused rather than overwritten.
 */
export function saveDeliverable(userId: string, input: SaveDeliverableInput, origin?: DeliverableOrigin | null): SavedDeliverable {
  const title = checkTitle(input?.title);
  const text = checkText(input?.text);
  const status = statusForOrigin(origin);
  const filed = originOf(origin);
  const t = clock();
  const requested = typeof input?.id === 'string' ? input.id.trim() : '';
  const existing = requested ? owned(userId, requested) : null;
  if (requested && !existing) throw new DeliverableError('not found');
  if (existing) {
    const latest = latestVersionOf(existing.id) ?? 0;
    const base = input?.baseVersion;
    if (typeof base !== 'number' || !Number.isInteger(base) || base !== latest) throw new DeliverableError('stale base_version; read it again');
    db.transaction(() => {
      db.prepare('UPDATE deliverables SET bot_id=?, updated_at=? WHERE id=?').run(input?.botId ?? existing.bot_id ?? null, t, existing.id);
      insertVersion(existing.id, latest + 1, title, text, filed, status, t);
      keepVersions(existing.id);
    })();
    return { id: existing.id, version: latest + 1, status };
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM deliverables WHERE user_id=?').get(userId) as any).n;
  if (count >= PER_USER_MAX) throw new DeliverableError(`the user already has ${PER_USER_MAX} documents`);
  const id = newId('dlv');
  db.transaction(() => {
    db.prepare('INSERT INTO deliverables(id,user_id,bot_id,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, input?.botId ?? null, t, t);
    insertVersion(id, 1, title, text, filed, status, t);
  })();
  return { id, version: 1, status };
}

/**
 * One page of the newest version a turn of this origin may see. `latestVersion` is always the newest version
 * that exists, whatever the reader can see, so `base_version` is that and never the `version` returned.
 */
export function readDeliverable(userId: string, id: string, origin: DeliverableOrigin | undefined | null, offset?: number): ReadDeliverablePage | ReadDeliverableWaiting {
  const latest = latestVersionOf(id) ?? 0;
  const row = owned(userId, id) ? newestVisible(id, origin) : null;
  if (!row) return { id, latestVersion: latest, note: 'waiting for the user to review it' };
  const start = typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const total = row.text.length;
  return {
    id,
    version: row.version,
    latestVersion: latest,
    title: row.title,
    text: row.text.slice(start, start + PAGE_CHARS),
    status: row.status,
    offset: start,
    total,
    nextOffset: start + PAGE_CHARS >= total ? null : start + PAGE_CHARS,
  };
}

/** Up to 50 documents, newest first, under the title of the newest version this origin may see. */
export function listDeliverableTitles(userId: string, origin: DeliverableOrigin | undefined | null): { id: string; latestVersion: number; title?: string }[] {
  const rows = db.prepare('SELECT id FROM deliverables WHERE user_id=? ORDER BY updated_at DESC, id DESC LIMIT ?').all(userId, LIST_MAX) as any[];
  return rows.map((r) => {
    const row = newestVisible(r.id, origin);
    return row ? { id: r.id, latestVersion: latestVersionOf(r.id) ?? 0, title: row.title } : { id: r.id, latestVersion: latestVersionOf(r.id) ?? 0 };
  });
}

/** /api/deliverables: the documents a user keeps and the versions its Bots proposed for them. */
export const deliverablesApi = new Hono<AuthVars>();
deliverablesApi.use('*', requireUser);

deliverablesApi.get('/', (c) => c.json({ items: listDeliverables(c.get('user').id) }));

deliverablesApi.get('/:id', (c) => {
  const found = getDeliverable(c.get('user').id, c.req.param('id'));
  if (!found) return c.json({ error: 'not found' }, 404);
  return c.json(found);
});

deliverablesApi.post('/:id/versions/:version/accept', (c) => {
  const raw = c.req.param('version');
  const version = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isInteger(version) || version < 1) return c.json({ error: 'not found' }, 404);
  if (!acceptVersion(c.get('user').id, c.req.param('id'), version)) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

deliverablesApi.delete('/:id', (c) => {
  if (!deleteDeliverable(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});
