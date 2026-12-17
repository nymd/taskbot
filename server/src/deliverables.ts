import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireUser, type AuthVars } from './lib/auth.js';
import { sameOriginOnly } from './lib/same-origin.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import type { DocSource } from './types.js';
import './p2-schema.js';
import './files/store.js';

/**
 * The channel scope a Bot's writes belong to: the Bot id of the channel thread above it, or null for
 * the user's main chat. Loaded on first use — a static import here would close
 * channels -> agent/loop -> tools -> these tools while they are still initialising.
 */
let scopeOf: ((botId: string | null | undefined) => string | null) | null = null;
async function channelScopeOf(botId: string | null | undefined): Promise<string | null> {
  if (!scopeOf) scopeOf = (await import('./channels.js')).channelScopeOf;
  return scopeOf(botId);
}

export type DeliverableOrigin = 'user' | 'routine' | 'self';
export type DeliverableStatus = 'proposed' | 'accepted';
export type DeliverableFormat = 'markdown' | 'csv';

export interface DeliverableSummary { id: string; taskId: string | null; title: string; latestVersion: number; latestStatus: DeliverableStatus; updatedAt: number }
export interface DeliverableVersion { version: number; title: string; text: string; origin: DeliverableOrigin; status: DeliverableStatus; format: DeliverableFormat; sources: DocSource[]; createdAt: number }
export interface SaveDeliverableInput { id?: string | null; baseVersion?: number | null; title: string; text: string; format?: DeliverableFormat | null; sources?: DocSource[] | null; taskId?: string | null; botId?: string | null; channelBotId?: string | null }
export interface SavedDeliverable { id: string; version: number; status: DeliverableStatus }
export interface ReadDeliverablePage { id: string; version: number; latest_version: number; title: string; text: string; status: DeliverableStatus; format: DeliverableFormat; sources: DocSource[]; offset: number; total: number; next_offset: number | null }
export interface ReadDeliverableWaiting { id: string; latest_version: number; note: string }

export const TEXT_MAX = 40_000;
export const TITLE_MAX = 200;
export const PAGE_CHARS = 12_000;
const PAGE_JSON_MAX = 28_000;
const VERSIONS_KEPT = 50;
const PER_USER_MAX = 200;
const LIST_MAX = 50;
export const SOURCES_MAX = 20;
export const SOURCE_LABEL_MAX = 100;
const EDIT_BODY_MAX = 512 * 1024;

const ORIGINS: DeliverableOrigin[] = ['user', 'routine', 'self'];
const isOrigin = (v: unknown): v is DeliverableOrigin => typeof v === 'string' && (ORIGINS as string[]).includes(v);
const FORMATS: DeliverableFormat[] = ['markdown', 'csv'];
const isFormat = (v: unknown): v is DeliverableFormat => typeof v === 'string' && (FORMATS as string[]).includes(v);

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
  let sources: DocSource[] = [];
  try {
    const parsed = JSON.parse(r.sources ?? '[]');
    if (Array.isArray(parsed)) {
      sources = parsed.filter((s: any) => s && typeof s === 'object' && typeof s.fileId === 'string' && typeof s.label === 'string')
        .map((s: any) => ({ fileId: s.fileId, label: s.label }));
    }
  } catch {
    sources = [];
  }
  return { version: r.version, title: r.title, text: r.text, origin: r.origin, status: r.status, format: isFormat(r.format) ? r.format : 'markdown', sources, createdAt: r.created_at };
}

const owned = (userId: string, id: string) => db.prepare('SELECT * FROM deliverables WHERE id=? AND user_id=?').get(id, userId) as any;

/**
 * The clause that keeps a turn inside its own channel: rows written in the scope the turn runs in.
 * A NULL `channel_bot_id` is the user's main scope, so a NULL turn scope matches only those. `IS`
 * rather than `=` because NULL = NULL is never true. `undefined` means no restriction at all, which
 * is what the owner's HTTP routes pass.
 */
const inScope = (scope: string | null | undefined): { sql: string; args: any[] } =>
  scope === undefined
    ? { sql: '', args: [] }
    : scope === null
      ? { sql: ' AND channel_bot_id IS NULL', args: [] }
      : { sql: ' AND channel_bot_id IS ?', args: [scope] };

/** The document the user owns, when it also lives in this turn's scope; null otherwise. */
const ownedInScope = (userId: string, id: string, scope: string | null | undefined) => {
  const row = owned(userId, id);
  if (!row) return null;
  if (scope === undefined) return row;
  return (row.channel_bot_id ?? null) === (scope ?? null) ? row : null;
};

const latestVersionOf = (deliverableId: string) =>
  (db.prepare('SELECT MAX(version) AS v FROM deliverable_versions WHERE deliverable_id=?').get(deliverableId) as any)?.v ?? null;

const newestVisible = (deliverableId: string, origin: DeliverableOrigin | undefined | null) =>
  (db.prepare(`SELECT * FROM deliverable_versions WHERE deliverable_id=? ${seesProposals(origin) ? '' : VISIBLE_WHERE} ORDER BY version DESC LIMIT 1`).get(deliverableId) as any) ?? null;

const newestVersion = (deliverableId: string) =>
  (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? ORDER BY version DESC LIMIT 1').get(deliverableId) as any) ?? null;

/** Every deliverable of the user with the title, version and status of its newest version, newest first. */
export function listDeliverables(userId: string): DeliverableSummary[] {
  const rows = db.prepare(`
    SELECT d.id AS id, d.task_id AS task_id, d.updated_at AS updated_at, v.title AS title, v.version AS latest_version, v.status AS latest_status
    FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id=d.id
    WHERE d.user_id=? AND v.version=(SELECT MAX(version) FROM deliverable_versions WHERE deliverable_id=d.id)
    ORDER BY d.updated_at DESC, d.id DESC`).all(userId) as any[];
  return rows.map((r) => ({ id: r.id, taskId: r.task_id ?? null, title: r.title, latestVersion: r.latest_version, latestStatus: r.latest_status, updatedAt: r.updated_at }));
}

/** One deliverable with every version, newest first; null when the id is unknown, belongs to another user or to another channel. */
export function getDeliverable(userId: string, id: string): { item: DeliverableSummary; versions: DeliverableVersion[] } | null {
  const row = owned(userId, id);
  if (!row) return null;
  const versions = (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? ORDER BY version DESC').all(id) as any[]).map(versionRow);
  const latest = newestVersion(id);
  return {
    item: { id: row.id, taskId: row.task_id ?? null, title: latest?.title ?? '', latestVersion: latest?.version ?? 0, latestStatus: latest?.status ?? 'proposed', updatedAt: row.updated_at },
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

function insertVersion(
  deliverableId: string,
  version: number,
  title: string,
  text: string,
  origin: DeliverableOrigin,
  status: DeliverableStatus,
  format: DeliverableFormat,
  sources: DocSource[],
  at: number,
): void {
  db.prepare('INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,format,sources,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(deliverableId, version, title, text, origin, status, format, JSON.stringify(sources), at);
}

/** The sources a call passed: at most 20, each with a non-empty one-line label of at most
 *  SOURCE_LABEL_MAX characters and a string file id. Only what the call passes is checked;
 *  `undefined` means "inherit" and is not re-validated. */
function checkSources(v: unknown): DocSource[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new DeliverableError('sources must be a list');
  if (v.length > SOURCES_MAX) throw new DeliverableError(`at most ${SOURCES_MAX} sources`);
  return v.map((s: any) => {
    if (!s || typeof s !== 'object') throw new DeliverableError('each source must be an object');
    const fileId = typeof s.fileId === 'string' ? s.fileId.trim() : typeof s.file_id === 'string' ? s.file_id.trim() : '';
    if (!fileId) throw new DeliverableError('each source needs a file id');
    if (typeof s.label !== 'string' || s.label.trim().length < 1 || s.label.length > SOURCE_LABEL_MAX) {
      throw new DeliverableError(`each source label must be 1 to ${SOURCE_LABEL_MAX} characters`);
    }
    if (/[\r\n\u2028\u2029]/.test(s.label)) throw new DeliverableError('each source label must be on one line');
    return { fileId, label: s.label };
  });
}

/** Each source's file must be one this user owns, already assigned to a Bot and living in the same
 *  scope as this write; anything else throws. Only the sources the call passes are checked. */
function checkSourceFiles(userId: string, sources: DocSource[] | undefined, scope: string | null): void {
  if (!sources) return;
  for (const s of sources) {
    const row = db.prepare('SELECT user_id, assigned_at, channel_bot_id FROM files WHERE id=?').get(s.fileId) as any;
    if (!row || row.user_id !== userId || row.assigned_at == null || (row.channel_bot_id ?? null) !== scope) {
      throw new DeliverableError(`source file ${s.fileId} is not available in this context`);
    }
  }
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
 * `base_version` they last read, and a stale one is refused rather than overwritten. A new version with no
 * format or sources inherits the previous version's; a new document defaults to markdown and no sources.
 * `taskId` is recorded only when the document does not have one yet. The tool passes format and sources
 * through as undefined when the call left them out, so only this function applies the defaults.
 */
export async function saveDeliverable(userId: string, input: SaveDeliverableInput, origin?: DeliverableOrigin | null): Promise<SavedDeliverable> {
  const title = checkTitle(input?.title);
  const text = checkText(input?.text);
  const status = statusForOrigin(origin);
  const filed = originOf(origin);
  const t = clock();
  const requested = typeof input?.id === 'string' ? input.id.trim() : '';
  const scope = await channelScopeOf(input?.botId);
  const existing = requested ? ownedInScope(userId, requested, scope) : null;
  if (requested && !existing) throw new DeliverableError('not found');
  if (input?.format !== undefined && input?.format !== null && !isFormat(input.format)) throw new DeliverableError('format must be markdown or csv');
  const sources = checkSources(input?.sources);
  const prev = existing ? newestVersion(existing.id) : null;
  const effFormat: DeliverableFormat = input?.format ?? (prev && isFormat(prev.format) ? prev.format : 'markdown');
  const effSources: DocSource[] = sources ?? (prev ? versionRow(prev).sources : []);
  checkSourceFiles(userId, sources, scope);
  if (existing) {
    const latest = latestVersionOf(existing.id) ?? 0;
    const base = input?.baseVersion;
    if (typeof base !== 'number' || !Number.isInteger(base) || base !== latest) throw new DeliverableError('stale base_version; read it again');
    const taskId = typeof input?.taskId === 'string' && input.taskId.trim() !== '' && existing.task_id == null ? input.taskId.trim() : existing.task_id ?? null;
    db.transaction(() => {
      db.prepare('UPDATE deliverables SET bot_id=?, channel_bot_id=?, task_id=?, updated_at=? WHERE id=?').run(input?.botId ?? existing.bot_id ?? null, scope, taskId, t, existing.id);
      insertVersion(existing.id, latest + 1, title, text, filed, status, effFormat, effSources, t);
      keepVersions(existing.id);
    })();
    return { id: existing.id, version: latest + 1, status };
  }
  const count = (db.prepare('SELECT COUNT(*) AS n FROM deliverables WHERE user_id=?').get(userId) as any).n;
  if (count >= PER_USER_MAX) throw new DeliverableError(`the user already has ${PER_USER_MAX} documents`);
  const id = newId('dlv');
  const taskId = typeof input?.taskId === 'string' && input.taskId.trim() !== '' ? input.taskId.trim() : null;
  db.transaction(() => {
    db.prepare('INSERT INTO deliverables(id,user_id,bot_id,channel_bot_id,task_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, userId, input?.botId ?? null, scope, taskId, t, t);
    insertVersion(id, 1, title, text, filed, status, effFormat, effSources, t);
  })();
  return { id, version: 1, status };
}

/** The document the owner edits or restores: the row, or throw the error the route answers with. */
function ownedOrThrow(userId: string, id: string): any {
  const row = owned(userId, id);
  if (!row) throw new DeliverableError('not found');
  return row;
}

function checkBaseVersion(base: unknown, latest: number): void {
  if (typeof base !== 'number' || !Number.isInteger(base) || base !== latest) throw new DeliverableError('stale base_version; read it again');
}

/** The owner edits a document: a new accepted version of user origin with the document's own format and
 *  sources. Never moves the document between channels or scopes. Stale base_version is refused. */
export function editDeliverable(userId: string, id: string, input: { baseVersion?: unknown; title: string; text: string }): SavedDeliverable {
  const title = checkTitle(input?.title);
  const text = checkText(input?.text);
  const t = clock();
  const row = ownedOrThrow(userId, id);
  const latest = latestVersionOf(row.id) ?? 0;
  checkBaseVersion(input?.baseVersion, latest);
  const prev = newestVersion(row.id);
  const format: DeliverableFormat = prev && isFormat(prev.format) ? prev.format : 'markdown';
  const sources = prev ? versionRow(prev).sources : [];
  db.transaction(() => {
    db.prepare('UPDATE deliverables SET updated_at=? WHERE id=?').run(t, row.id);
    insertVersion(row.id, latest + 1, title, text, 'user', 'accepted', format, sources, t);
    keepVersions(row.id);
  })();
  return { id: row.id, version: latest + 1, status: 'accepted' };
}

/** The owner restores an older version: its title, text, format and sources become a new accepted
 *  version of user origin. Never moves the document between channels or scopes. Stale base_version
 *  is refused; an unknown version is a 404. */
export function restoreVersion(userId: string, id: string, version: number, baseVersion?: unknown): SavedDeliverable {
  const t = clock();
  const row = ownedOrThrow(userId, id);
  const latest = latestVersionOf(row.id) ?? 0;
  checkBaseVersion(baseVersion, latest);
  const src = (db.prepare('SELECT * FROM deliverable_versions WHERE deliverable_id=? AND version=?').get(row.id, version) as any) ?? null;
  if (!src) throw new DeliverableError('not found');
  const parsed = versionRow(src);
  db.transaction(() => {
    db.prepare('UPDATE deliverables SET updated_at=? WHERE id=?').run(t, row.id);
    insertVersion(row.id, latest + 1, parsed.title, parsed.text, 'user', 'accepted', parsed.format, parsed.sources, t);
    keepVersions(row.id);
  })();
  return { id: row.id, version: latest + 1, status: 'accepted' };
}

/**
 * One page of the newest version a turn of this origin may see. `latest_version` is always the newest version
 * that exists, whatever the reader can see, so `base_version` is that and never the `version` returned. A page
 * holds at most PAGE_CHARS characters and its serialised form stays under PAGE_JSON_MAX, so escaped text still
 * arrives whole and `next_offset` is the offset of the first character the page did not return. An id the user
 * does not own looks exactly like an unknown id.
 */
export function readDeliverable(userId: string, id: string, origin: DeliverableOrigin | undefined | null, offset?: number, scope: string | null | undefined = null): ReadDeliverablePage | ReadDeliverableWaiting {
  if (!ownedInScope(userId, id, scope)) return { id, latest_version: 0, note: 'waiting for the user to review it' };
  const latest = latestVersionOf(id) ?? 0;
  const row = newestVisible(id, origin);
  if (!row) return { id, latest_version: latest, note: 'waiting for the user to review it' };
  const start = typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const total = row.text.length;
  const pageData = versionRow(row);
  const page = (end: number): ReadDeliverablePage => ({
    id,
    version: row.version,
    latest_version: latest,
    title: row.title,
    text: row.text.slice(start, end),
    status: row.status,
    format: pageData.format,
    sources: pageData.sources,
    offset: start,
    total,
    next_offset: end >= total ? null : end,
  });
  const fits = (end: number) => JSON.stringify(page(end)).length < PAGE_JSON_MAX;
  const splitsPair = (end: number) =>
    end > start && end < total && row.text.charCodeAt(end - 1) >= 0xd800 && row.text.charCodeAt(end - 1) <= 0xdbff && row.text.charCodeAt(end) >= 0xdc00 && row.text.charCodeAt(end) <= 0xdfff;
  let end = Math.min(start + PAGE_CHARS, total);
  if (splitsPair(end)) end -= 1;
  if (!fits(end)) {
    let lo = start;
    let hi = end;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    end = lo;
    if (splitsPair(end)) end -= 1;
    if (end === start && start < total) end = start + 1;
  }
  return page(end);
}

/** Up to 50 documents of this scope, newest first, under the title of the newest version this origin may see. */
export function listDeliverableTitles(userId: string, origin: DeliverableOrigin | undefined | null, scope: string | null | undefined = null): { id: string; latest_version: number; title?: string }[] {
  const s = inScope(scope);
  const rows = db.prepare(`SELECT id FROM deliverables WHERE user_id=?${s.sql} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(userId, ...s.args, LIST_MAX) as any[];
  return rows.map((r) => {
    const row = newestVisible(r.id, origin);
    return row ? { id: r.id, latest_version: latestVersionOf(r.id) ?? 0, title: row.title } : { id: r.id, latest_version: latestVersionOf(r.id) ?? 0 };
  });
}

/** /api/deliverables: the documents a user keeps and the versions its Bots proposed for them. */
export const deliverablesApi = new Hono<AuthVars>();
deliverablesApi.use('*', requireUser, sameOriginOnly);

const EDIT_BODY_ERROR = { error: 'invalid body' } as const;

/** The answer an edit or restore route gives: a known DeliverableError maps to its status and message;
 *  anything else is a 500 without the raw message, which may leak internals. */
function editError(e: unknown): Response {
  if (e instanceof DeliverableError) {
    const msg = String(e.message ?? e);
    if (msg === 'not found') return Response.json({ error: 'not found' }, { status: 404 });
    if (msg.startsWith('stale base_version')) return Response.json({ error: msg }, { status: 409 });
    return Response.json({ error: msg }, { status: 400 });
  }
  return Response.json({ error: 'internal error' }, { status: 500 });
}

deliverablesApi.get('/', (c) => c.json({ items: listDeliverables(c.get('user').id) }));

deliverablesApi.get('/:id', (c) => {
  const found = getDeliverable(c.get('user').id, c.req.param('id'));
  if (!found) return c.json({ error: 'not found' }, 404);
  return c.json(found);
});

/** POST /:id/versions — the owner edits the document into a new accepted version. */
deliverablesApi.post('/:id/versions', (c, next) =>
  bodyLimit({ maxSize: EDIT_BODY_MAX, onError: (c) => c.json({ error: 'body too large' }, 413) })(c, next),
  async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(EDIT_BODY_ERROR, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json(EDIT_BODY_ERROR, 400);
    try {
      const saved = editDeliverable(c.get('user').id, c.req.param('id'), { baseVersion: body.baseVersion, title: body.title, text: body.text });
      return c.json({ id: saved.id, version: saved.version });
    } catch (e: any) {
      return editError(e);
    }
  });

/** POST /:id/versions/:version/restore — the owner restores an older version as a new accepted one. */
deliverablesApi.post('/:id/versions/:version/restore', (c, next) =>
  bodyLimit({ maxSize: EDIT_BODY_MAX, onError: (c) => c.json({ error: 'body too large' }, 413) })(c, next),
  async (c) => {
    const raw = c.req.param('version');
    const version = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isInteger(version) || version < 1) return c.json({ error: 'not found' }, 404);
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(EDIT_BODY_ERROR, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json(EDIT_BODY_ERROR, 400);
    try {
      const saved = restoreVersion(c.get('user').id, c.req.param('id'), version, body.baseVersion);
      return c.json({ id: saved.id, version: saved.version });
    } catch (e: any) {
      return editError(e);
    }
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
