import { activeAccounts, composioEnabled, executeComposio } from '../composio.js';
import { env } from '../env.js';
import type { MeetingAttendee, MeetingResponse } from '../types.js';

/** Google Calendar/Docs access for meetings through app tools. */

export type AppToolRunner = (userId: string, slug: string, args: Record<string, unknown>, account?: string) => Promise<any>;

/** Unwrap a COMPOSIO_MULTI_EXECUTE_TOOL result into the inner tool's data, throwing on failure.
 * Large results arrive as a truncated `data_preview` (arrays shortened plus a "...N more items" string)
 * instead of `data`, so fall back to `data_preview` when `data` is absent. */
export function unwrapAppResult(slug: string, r: any): any {
  const response = r?.data?.results?.[0]?.response;
  if (r?.error != null || !response || response.successful === false) {
    const msg = response?.error || (r?.error != null ? JSON.stringify(r.error) : 'failed');
    throw new Error(`${slug}: ${msg}`);
  }
  return response.data !== undefined ? response.data : response.data_preview;
}

async function defaultAppToolRunner(userId: string, slug: string, args: Record<string, unknown>, account?: string): Promise<any> {
  const tool: Record<string, unknown> = { tool_slug: slug, arguments: args };
  if (account) tool.account = account;
  const r = await executeComposio(userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', {
    tools: [tool],
    sync_response_to_workbench: false,
  });
  return unwrapAppResult(slug, r);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Find the first string value under a key named `document_id` or `documentId`, breadth-first, up to depth 4. */
export function findDocumentId(data: unknown): string | null {
  const queue: Array<{ obj: Record<string, unknown>; depth: number }> = [];
  if (isPlainObject(data)) queue.push({ obj: data, depth: 1 });
  while (queue.length > 0) {
    const { obj, depth } = queue.shift()!;
    const id = obj.document_id;
    if (typeof id === 'string' && id) return id;
    const alt = obj.documentId;
    if (typeof alt === 'string' && alt) return alt;
    if (depth < 4) {
      for (const v of Object.values(obj)) {
        if (isPlainObject(v)) queue.push({ obj: v, depth: depth + 1 });
      }
    }
  }
  return null;
}

let runnerForTests: AppToolRunner | null = null;

export function setAppToolRunnerForTests(fn: AppToolRunner | null): void {
  runnerForTests = fn;
}

async function run(userId: string, slug: string, args: Record<string, unknown>, account?: string): Promise<any> {
  return (runnerForTests ?? defaultAppToolRunner)(userId, slug, args, account);
}

/** Run an app tool for a user (test seam for the private runner). */
export function runAppTool(userId: string, slug: string, args: Record<string, unknown>, account?: string): Promise<any> {
  return run(userId, slug, args, account);
}

export interface CalendarMatch { account: string | null; title: string; attendees: MeetingAttendee[] }

const RESPONSE_STATUSES = new Set<string>(['accepted', 'declined', 'tentative', 'needsAction'] satisfies MeetingResponse[]);

interface Candidate {
  overlap: number;
  attendees: MeetingAttendee[];
  account: string | null;
  title: string;
}

function isBetter(c: Candidate, best: Candidate | null): boolean {
  if (!best) return true;
  if (c.overlap !== best.overlap) return c.overlap > best.overlap;
  if (c.attendees.length !== best.attendees.length) return c.attendees.length > best.attendees.length;
  const cNotes = !!env.meetingsNotesAccount && c.account === env.meetingsNotesAccount;
  const bNotes = !!env.meetingsNotesAccount && best.account === env.meetingsNotesAccount;
  return cNotes && !bNotes;
}

export async function findCalendarEvent(userId: string, startedAt: number, endedAt: number): Promise<CalendarMatch | null> {
  if (!composioEnabled()) return null;
  const accounts = (await activeAccounts(userId)).filter((a) => a.toolkit === 'googlecalendar');
  const multi = accounts.length > 1;
  let best: Candidate | null = null;
  for (const acc of accounts) {
    const label = acc.alias ?? undefined;
    const accountArg = multi ? label : undefined;
    let items: any[];
    try {
      const data = await run(userId, 'GOOGLECALENDAR_EVENTS_LIST', {
        calendarId: 'primary',
        timeMin: new Date(startedAt - 30 * 60_000).toISOString(),
        timeMax: new Date(endedAt).toISOString(),
        singleEvents: true,
        maxResults: 50,
        maxAttendees: 100,
      }, accountArg);
      items = Array.isArray(data?.items) ? data.items : [];
    } catch (e) {
      console.warn(`[meetings] calendar ${label}: ${(e as Error).message}`);
      continue;
    }
    for (const ev of items) {
      const start = ev?.start?.dateTime;
      const end = ev?.end?.dateTime;
      if (!start || !end) continue;
      if (ev?.status === 'cancelled') continue;
      const raw = Array.isArray(ev?.attendees) ? ev.attendees : [];
      const self = raw.find((a: any) => a?.self);
      if (self && self.responseStatus === 'declined') continue;
      const overlap = Math.min(Date.parse(end), endedAt) - Math.max(Date.parse(start), startedAt);
      if (overlap <= 0) continue;
      const attendees: MeetingAttendee[] = raw
        .filter((a: any) => a?.email && !a?.resource)
        .map((a: any) => {
          const attendee: MeetingAttendee = {
            name: a.displayName ?? null,
            email: a.email,
            self: !!a.self,
            response: RESPONSE_STATUSES.has(a.responseStatus) ? a.responseStatus : null,
          };
          if (a.organizer === true) attendee.organizer = true;
          return attendee;
        });
      const cand: Candidate = { overlap, attendees, account: acc.alias ?? null, title: ev?.summary ?? '' };
      if (isBetter(cand, best)) best = cand;
    }
  }
  if (!best) return null;
  return { account: best.account, title: best.title, attendees: best.attendees };
}

/** Normalize a calendar event title into a safe Drive folder name for the meeting series. */
export function meetingFolderName(calendarTitle: string | null | undefined): string {
  let s = (calendarTitle ?? '').trim();
  s = s.replace(/\s+/g, ' ');
  s = s.replace(/[\/\\]/g, '-');
  s = s.replace(/'/g, '\u2019');
  s = Array.from(s).slice(0, 100).join('').trim();
  return s || 'Unscheduled';
}

/** Find the first non-empty string under a key named `id`, `folder_id` or `folderId`, breadth-first, up to depth 4. */
export function findFolderId(data: unknown): string | null {
  const queue: Array<{ obj: Record<string, unknown>; depth: number }> = [];
  if (isPlainObject(data)) queue.push({ obj: data, depth: 1 });
  while (queue.length > 0) {
    const { obj, depth } = queue.shift()!;
    for (const key of ['id', 'folder_id', 'folderId']) {
      const v = obj[key];
      if (typeof v === 'string' && v) return v;
    }
    if (depth < 4) {
      for (const v of Object.values(obj)) {
        if (isPlainObject(v)) queue.push({ obj: v, depth: depth + 1 });
      }
    }
  }
  return null;
}

const folderCache = new Map<string, string>();

export function clearFolderCacheForTests(): void {
  folderCache.clear();
}

function cacheKey(userId: string, account: string | undefined, path: string[]): string {
  return `${userId}:${account ?? ''}:${path.join('/')}`;
}

function dropPathCache(userId: string, account: string | undefined, names: string[]): void {
  const parts: string[] = [];
  for (const name of names) {
    parts.push(name);
    folderCache.delete(cacheKey(userId, account, parts));
  }
}

function readFindId(found: any): string | null {
  if (Array.isArray(found?.files)) {
    const first = found.files[0];
    if (first && typeof first.id === 'string' && first.id) return first.id;
  }
  return findFolderId(found);
}

/** Escape a title for embedding in a Drive `q` string (backslash and single quote). */
function driveEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Resolve (creating when missing) each folder name in order, returning the deepest folder id. */
export async function ensureFolderPath(userId: string, account: string | undefined, names: string[]): Promise<string> {
  let parentId: string | undefined;
  const path: string[] = [];
  for (const name of names) {
    path.push(name);
    const key = cacheKey(userId, account, path);
    const cached = folderCache.get(key);
    if (cached) {
      parentId = cached;
      continue;
    }
    const findArgs: Record<string, unknown> = { name_exact: name };
    if (parentId) findArgs.parent_folder_id = parentId;
    const found = await run(userId, 'GOOGLEDRIVE_FIND_FOLDER', findArgs, account);
    let id = readFindId(found);
    if (!id) {
      const createArgs: Record<string, unknown> = { name };
      if (parentId) createArgs.parent_id = parentId;
      const created = await run(userId, 'GOOGLEDRIVE_CREATE_FOLDER', createArgs, account);
      id = findFolderId(created);
      if (!id) id = readFindId(await run(userId, 'GOOGLEDRIVE_FIND_FOLDER', findArgs, account));
    }
    if (!id) throw new Error(`no folder id for ${name}`);
    folderCache.set(key, id);
    parentId = id;
  }
  if (!parentId) throw new Error('no folder id');
  return parentId;
}

export async function publishNotes(userId: string, account: string | null, folder: string, title: string, markdown: string): Promise<{ docId: string; url: string; moved: boolean }> {
  const acct = account ?? undefined;
  const createdAt = Date.now();
  const doc = await run(userId, 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { title, markdown_text: markdown }, acct);
  let docId = findDocumentId(doc);
  if (!docId) {
    console.warn('[meetings] create doc: no document id; response: ' + JSON.stringify(doc ?? null).slice(0, 1000));
    const found = await run(userId, 'GOOGLEDRIVE_FIND_FILE', {
      q: `name = '${driveEscape(title)}' and mimeType = 'application/vnd.google-apps.document' and trashed = false and createdTime > '${new Date(createdAt - 10 * 60_000).toISOString()}'`,
      fields: 'files(id,name,createdTime)',
      orderBy: 'createdTime desc',
    }, acct);
    const first = Array.isArray(found?.files) ? found.files[0] : null;
    docId = first && typeof first.id === 'string' && first.id ? first.id : null;
    if (!docId) throw new Error('no document id');
  }
  const url = `https://docs.google.com/document/d/${docId}/edit`;
  const path = [env.meetingsNotesFolder, folder];
  try {
    const folderId = await ensureFolderPath(userId, acct, path);
    await run(userId, 'GOOGLEDRIVE_MOVE_FILE', { file_id: docId, add_parents: folderId, remove_parents: 'root' }, acct);
    return { docId, url, moved: true };
  } catch (e) {
    console.warn(`[meetings] notes folder: ${(e as Error).message}`);
    dropPathCache(userId, acct, path);
    return { docId, url, moved: false };
  }
}

/** Replace a Doc's whole content with new markdown (used to refresh a Doc after a speaker rename). */
export async function updateDocMarkdown(userId: string, account: string | null, docId: string, markdown: string): Promise<void> {
  await run(userId, 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN', { id: docId, markdown }, account ?? undefined);
}

export async function moveToNotesFolder(userId: string, account: string | null, docId: string, folder: string): Promise<void> {
  const acct = account ?? undefined;
  const path = [env.meetingsNotesFolder, folder];
  try {
    const folderId = await ensureFolderPath(userId, acct, path);
    await run(userId, 'GOOGLEDRIVE_MOVE_FILE', { file_id: docId, add_parents: folderId, remove_parents: 'root' }, acct);
  } catch (e) {
    dropPathCache(userId, acct, path);
    throw e;
  }
}
