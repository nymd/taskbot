import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { activeAccounts, executeComposio } from './composio.js';
import { accountLabel } from './app-accounts.js';
import { parseAddress } from './permissions.js';
import { taskOfThread } from './task-threads.js';
import { isFullyPaused } from './agent/origin.js';
import type { AppAccount } from './types.js';

/**
 * Email drafts on a task: an agent working on a task proposes an email with propose_email_draft; it
 * appears as a card on the task. Nothing is sent until the owner presses Send here, and the send is
 * the one Composio call this module makes — no other server code passes GMAIL_SEND_EMAIL to execute.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS task_drafts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  account TEXT,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  bcc_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  thread_id TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  attempt INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('draft','sending','unknown','failed','sent','discarded')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_drafts_task ON task_drafts(task_id);
`);
{
  const cols = db.prepare('PRAGMA table_info(task_drafts)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'attempt')) db.exec('ALTER TABLE task_drafts ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0');
}

export interface TaskDraft {
  id: string;
  taskId: string;
  account: string | null;
  accountId: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  threadId: string | null;
  rev: number;
  attempt: number;
  status: string;
  error: string | null;
  updatedAt: number;
}

const rowById = (id: string) => db.prepare('SELECT * FROM task_drafts WHERE id=?').get(id) as any;
const rowsOfTask = (taskId: string) =>
  (db.prepare('SELECT * FROM task_drafts WHERE task_id=? ORDER BY created_at, rowid').all(taskId) as any[]);

function ownTask(userId: string, id: string): any | null {
  return (db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(id, userId) as any) ?? null;
}

function emitTasks(userId: string, taskId: string): void {
  const t = db.prepare('SELECT bot_id FROM tasks WHERE id=?').get(taskId) as any;
  if (t) hub.emit(userId, { type: 'tasks', botId: t.bot_id });
}

/** The user's connected Gmail accounts, active only. */
async function gmailAccounts(userId: string): Promise<AppAccount[]> {
  return (await activeAccounts(userId)).filter((a) => a.toolkit === 'gmail');
}

/** Resolve the account the draft names: the named one (id or label), else the only connected one. */
function pickAccount(accounts: AppAccount[], account: string | null): AppAccount | null {
  if (account) {
    const raw = String(account).trim();
    const want = raw.toLowerCase();
    return accounts.find((a) => a.id === raw || (a.alias ?? '').toLowerCase() === want) ?? null;
  }
  return accounts.length === 1 ? accounts[0] : null;
}

/** The address shown to the owner: the alias paired with the account address when displayName is one, else the alias, name or id. */
const fromLabel = (a: AppAccount): string => {
  if (a.displayName?.includes('@')) return a.alias ? `${a.alias} <${a.displayName}>` : a.displayName;
  return a.alias ?? a.displayName ?? a.id;
};

function draftJson(r: any, accounts: AppAccount[]): TaskDraft {
  const resolved = pickAccount(accounts, r.account ?? null);
  return {
    id: r.id,
    taskId: r.task_id,
    account: r.account ?? null,
    accountId: resolved?.id ?? null,
    from: resolved ? fromLabel(resolved) : null,
    to: JSON.parse(r.to_json),
    cc: JSON.parse(r.cc_json),
    bcc: JSON.parse(r.bcc_json),
    subject: r.subject,
    body: r.body,
    threadId: r.thread_id ?? null,
    rev: r.rev,
    attempt: r.attempt,
    status: r.status,
    error: r.error ?? null,
    updatedAt: r.updated_at,
  };
}

async function draftsFor(userId: string, taskId: string): Promise<TaskDraft[]> {
  const accounts = await gmailAccounts(userId);
  return rowsOfTask(taskId).map((r) => draftJson(r, accounts));
}

// ---------- validation ----------

/** C0, DEL, C1 controls and the U+2028/U+2029 line separators: parseAddress accepts them inside a display name. */
const CTRL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

function checkSubject(v: unknown): string | null {
  if (typeof v !== 'string') return 'subject must be a string';
  if (CTRL.test(v)) return 'subject may not contain control characters';
  return null;
}

/** Every raw recipient string, parsed to its bare address; null on any bad string. */
function parseRecipients(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const piece of v) {
    if (typeof piece !== 'string') return null;
    if (CTRL.test(piece)) return null;
    const addr = parseAddress(piece);
    if (!addr) return null;
    out.push(addr);
  }
  return out;
}

// ---------- the propose tool ----------

const PROPOSE_NOT_A_TASK = 'Only available while working on a task.';

const proposeEmailDraftImpl = async (a: any, ctx: { userId: string; botId: string }) => {
  const t = taskOfThread(ctx.botId);
  if (!t) return { output: PROPOSE_NOT_A_TASK, summary: 'No task' };
  const to = parseRecipients(a?.to);
  if (!to) return { output: 'propose_email_draft needs "to" as a list of addresses without control characters', summary: 'Nothing proposed' };
  const cc = parseRecipients(a?.cc);
  if (!cc) return { output: 'propose_email_draft needs "cc" as a list of addresses without control characters', summary: 'Nothing proposed' };
  const bcc = parseRecipients(a?.bcc);
  if (!bcc) return { output: 'propose_email_draft needs "bcc" as a list of addresses without control characters', summary: 'Nothing proposed' };
  const subjectErr = checkSubject(a?.subject);
  if (subjectErr) return { output: `propose_email_draft: ${subjectErr}`, summary: 'Nothing proposed' };
  if (typeof a?.body !== 'string') return { output: 'propose_email_draft needs a body string', summary: 'Nothing proposed' };
  const account = typeof a?.account === 'string' && a.account.trim() ? a.account.trim() : null;

  // With several Gmail accounts connected, an account must be named and resolvable: a draft with no
  // sender could never be sent, so the proposal is refused and the model is asked to pass one.
  let accounts: AppAccount[];
  try {
    accounts = await gmailAccounts(ctx.userId);
  } catch {
    return { output: 'Could not check the connected Gmail accounts right now. Try again in a minute.', summary: 'Nothing proposed' };
  }
  const resolved = pickAccount(accounts, account);
  if (accounts.length > 1 && !resolved) {
    const labels = accounts.map(accountLabel).join(', ');
    return {
      output: account
        ? `propose_email_draft: account "${account}" does not match a connected Gmail account. Connected accounts: ${labels}. Pass one as "account".`
        : `propose_email_draft needs "account" when several Gmail accounts are connected. Connected accounts: ${labels}. Pass one as "account".`,
      summary: 'Nothing proposed',
    };
  }

  const busy = rowsOfTask(t.id).some((r) => r.status === 'sending' || r.status === 'unknown');
  if (busy) return { output: 'The task already has an email being sent or awaiting confirmation. Wait for it to settle before proposing another.', summary: 'Nothing proposed' };

  const ts = now();
  const existing = rowsOfTask(t.id).find((r) => r.status === 'draft' || r.status === 'failed');
  let id: string;
  let rev: number;
  if (existing) {
      id = existing.id;
      rev = existing.rev + 1;
      const upserted = db.prepare(
        "UPDATE task_drafts SET account=?, to_json=?, cc_json=?, bcc_json=?, subject=?, body=?, thread_id=?, rev=?, status=?, error=?, updated_at=? WHERE id=? AND rev=? AND status IN ('draft','failed')",
      ).run(account, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), a.subject, a.body, existing.thread_id ?? null, rev, 'draft', null, ts, id, existing.rev);
      if (!upserted.changes) return { output: 'The task draft changed while you were writing it; propose again.', summary: 'Nothing proposed' };
  } else {
      id = newId('tdraft');
      rev = 1;
      db.prepare(
        'INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,thread_id,rev,status,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)',
      ).run(id, t.id, ctx.userId, account, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), a.subject, a.body, null, rev, 'draft', ts, ts);
  }
  emitTasks(ctx.userId, t.id);
  return { output: JSON.stringify({ ok: true, id, rev, status: 'draft' }), summary: 'Proposed an email draft' };
};

/** The propose implementation, wrapped as a ToolDef by agent/tools-task-drafts.ts. */
export const proposeEmailDraft = { impl: proposeEmailDraftImpl };

// ---------- the send ----------

/** A structured 4xx status on an error object: status_code, status or code, a number 400-499 but not 408 or 429. */
function errorStatus(e: unknown): number | null {
  if (!e || typeof e !== 'object') return null;
  for (const k of ['status_code', 'status', 'code']) {
    const v = (e as any)[k];
    if (typeof v === 'number' && v >= 400 && v < 500 && v !== 408 && v !== 429) return v;
  }
  return null;
}

/** The text of an inner error: its message, its JSON, or the value itself. */
function errorText(e: unknown): string {
  if (e == null) return 'failed';
  if (typeof e === 'string') return e;
  if (typeof e === 'object' && typeof (e as any).message === 'string') return (e as any).message;
  return JSON.stringify(e);
}

/**
 * Classify one Composio execute answer. Default `unknown`: `sent` only on an explicit successful inner
 * response; `failed` only when the inner response is present with successful === false AND its error
 * carries a structured 4xx status (status_code/status/code, 400-499 but not 408 or 429). A missing
 * inner response, a top-level error, and a string, timeout, network or 5xx error are all `unknown`.
 */
export function classifySendResult(r: any): { status: 'sent' | 'failed' | 'unknown'; error: string | null } {
  if (!r || typeof r !== 'object' || r.error != null) return { status: 'unknown', error: r?.error != null ? JSON.stringify(r.error).slice(0, 500) : null };
  const inner = r?.data?.results?.[0]?.response;
  if (!inner || typeof inner !== 'object') return { status: 'unknown', error: null };
  if (inner.successful === true) return { status: 'sent', error: null };
  if (inner.successful === false) {
    const msg = errorText(inner.error).slice(0, 500);
    return errorStatus(inner.error) !== null ? { status: 'failed', error: msg } : { status: 'unknown', error: msg };
  }
  return { status: 'unknown', error: null };
}

let sendDeadlineMs = 60_000;
export function setSendDeadlineForTests(ms: number | null): void {
  sendDeadlineMs = ms ?? 60_000;
}

/** A call in flight blocks a resend for at most this long: one that never returns must not lock the
 *  send route until the server restarts. After the ceiling a checkedSent resend of an unknown draft
 *  is allowed again. */
const SEND_IN_FLIGHT_CEILING_MS = 600_000;
let sendInFlightCeilingMs = SEND_IN_FLIGHT_CEILING_MS;
export function setSendInFlightCeilingForTests(ms: number | null): void {
  sendInFlightCeilingMs = ms ?? SEND_IN_FLIGHT_CEILING_MS;
}

/** Draft ids whose GMAIL_SEND_EMAIL call has not returned yet, with the time it started: a second
 *  send for one of them is refused until the entry expires. */
const sendInFlight = new Map<string, number>();

function setStatus(id: string, attempt: number, status: string, error: string | null, taskId: string, userId: string): void {
  const res = db.prepare('UPDATE task_drafts SET status=?, error=?, updated_at=? WHERE id=? AND attempt=?').run(status, error, now(), id, attempt);
  if (res.changes) emitTasks(userId, taskId);
}

/**
 * The one send call of this module, reachable only from the send route. A 60s deadline marks the row
 * `unknown`; a late success still sets `sent` over it.
 */
async function sendDraft(r: any, userId: string, accountId: string | null, attempt: number): Promise<void> {
  const to: string[] = JSON.parse(r.to_json);
  const cc: string[] = JSON.parse(r.cc_json);
  const bcc: string[] = JSON.parse(r.bcc_json);
  const tool: Record<string, unknown> = {
    tool_slug: 'GMAIL_SEND_EMAIL',
    arguments: {
      recipient_email: to[0],
      extra_recipients: to.slice(1),
      cc,
      bcc,
      subject: r.subject,
      body: r.body,
      include_signature: false,
      is_html: false,
    },
  };
  if (accountId) tool.account = accountId;
  sendInFlight.set(r.id, now());
  const timer = setTimeout(() => {
    setStatus(r.id, attempt, 'unknown', 'the send did not answer within 60s', r.task_id, userId);
  }, sendDeadlineMs);
  try {
    const res = await executeComposio(userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [tool], sync_response_to_workbench: false });
    const { status, error } = classifySendResult(res);
    setStatus(r.id, attempt, status, error, r.task_id, userId);
  } catch (e: any) {
    setStatus(r.id, attempt, 'unknown', String(e?.message ?? e).slice(0, 500), r.task_id, userId);
  } finally {
    clearTimeout(timer);
    sendInFlight.delete(r.id);
  }
}

/** Startup: a send interrupted by a restart is unknown — it may or may not have gone out. */
export function recoverTaskDrafts(): void {
  const rows = db.prepare("SELECT id, task_id, user_id FROM task_drafts WHERE status='sending'").all() as any[];
  for (const r of rows) {
    db.prepare("UPDATE task_drafts SET status='unknown', updated_at=? WHERE id=?").run(now(), r.id);
    emitTasks(r.user_id, r.task_id);
  }
}

/** Task ids of one user that have a draft waiting to be reviewed or sent — the same rule as the
 *  Tasks screen's draft-ready check. One query covers the whole task list. */
export function readyDraftTaskIds(userId: string): Set<string> {
  const rows = db.prepare("SELECT task_id FROM task_drafts WHERE user_id=? AND status IN ('draft','failed','unknown')").all(userId) as { task_id: string }[];
  return new Set(rows.map((r) => r.task_id));
}

// ---------- routes ----------

/** Mutating routes reject a cross-site request: the header is present and is neither same-origin nor none. */
function crossSite(c: { req: { header(name: string): string | undefined } }): boolean {
  const site = c.req.header('sec-fetch-site');
  return site !== undefined && site !== 'same-origin' && site !== 'none';
}

export const taskDraftsApi = new Hono<AuthVars>();

taskDraftsApi.get('/tasks/:id/drafts', requireUser, async (c) => {
  const userId = c.get('user').id;
  if (!ownTask(userId, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ drafts: await draftsFor(userId, c.req.param('id')) });
});

taskDraftsApi.patch('/task-drafts/:id', requireUser, async (c) => {
  const userId = c.get('user').id;
  if (crossSite(c)) return c.json({ error: 'cross-site request' }, 403);
  const r = db.prepare('SELECT * FROM task_drafts WHERE id=? AND user_id=?').get(c.req.param('id'), userId) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  if (typeof b.rev !== 'number' || b.rev !== r.rev) return c.json({ error: 'stale rev' }, 409);
  if (r.status !== 'draft' && r.status !== 'failed') return c.json({ error: `cannot edit a ${r.status} draft` }, 409);
  const subjectErr = b.subject !== undefined ? checkSubject(b.subject) : null;
  if (subjectErr) return c.json({ error: subjectErr }, 400);
  let to = r.to_json, cc = r.cc_json, bcc = r.bcc_json, subject = r.subject, body = r.body;
  if (b.to !== undefined) {
    const parsed = parseRecipients(b.to);
    if (!parsed) return c.json({ error: 'to must be a list of addresses without control characters' }, 400);
    to = JSON.stringify(parsed);
  }
  if (b.cc !== undefined) {
    const parsed = parseRecipients(b.cc);
    if (!parsed) return c.json({ error: 'cc must be a list of addresses without control characters' }, 400);
    cc = JSON.stringify(parsed);
  }
  if (b.bcc !== undefined) {
    const parsed = parseRecipients(b.bcc);
    if (!parsed) return c.json({ error: 'bcc must be a list of addresses without control characters' }, 400);
    bcc = JSON.stringify(parsed);
  }
  if (b.subject !== undefined) subject = b.subject;
  if (b.body !== undefined) {
    if (typeof b.body !== 'string') return c.json({ error: 'body must be a string' }, 400);
    body = b.body;
  }
  if (r.thread_id && b.subject !== undefined && b.subject !== r.subject) {
    return c.json({ error: 'a threaded draft keeps its subject' }, 400);
  }
  let account = r.account;
  if (b.account !== undefined) {
    if (typeof b.account !== 'string' || !b.account.trim()) return c.json({ error: 'account must be a string' }, 400);
    const accounts = await gmailAccounts(userId);
    if (!pickAccount(accounts, b.account)) return c.json({ error: 'account does not match a connected Gmail account' }, 400);
    account = b.account.trim();
  }
  const patched = db.prepare("UPDATE task_drafts SET account=?, to_json=?, cc_json=?, bcc_json=?, subject=?, body=?, rev=?, updated_at=? WHERE id=? AND rev=? AND status IN ('draft','failed')")
    .run(account, to, cc, bcc, subject, body, r.rev + 1, now(), r.id, r.rev);
  if (!patched.changes) return c.json({ error: 'the draft changed while you were editing it' }, 409);
  emitTasks(userId, r.task_id);
  const accounts = await gmailAccounts(userId);
  return c.json({ draft: draftJson(rowById(r.id), accounts) });
});

taskDraftsApi.post('/task-drafts/:id/discard', requireUser, async (c) => {
  const userId = c.get('user').id;
  if (crossSite(c)) return c.json({ error: 'cross-site request' }, 403);
  const r = db.prepare('SELECT * FROM task_drafts WHERE id=? AND user_id=?').get(c.req.param('id'), userId) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  if (typeof b.rev !== 'number' || b.rev !== r.rev) return c.json({ error: 'stale rev' }, 409);
  if (!['draft', 'failed', 'unknown'].includes(r.status)) return c.json({ error: `cannot discard a ${r.status} draft` }, 409);
  const discarded = db.prepare("UPDATE task_drafts SET status='discarded', updated_at=? WHERE id=? AND rev=? AND attempt=? AND status IN ('draft','failed','unknown')")
    .run(now(), r.id, r.rev, r.attempt);
  if (!discarded.changes) return c.json({ error: 'the draft changed' }, 409);
  emitTasks(userId, r.task_id);
  const accounts = await gmailAccounts(userId);
  return c.json({ draft: draftJson(rowById(r.id), accounts) });
});

taskDraftsApi.post('/task-drafts/:id/send', requireUser, async (c) => {
  const userId = c.get('user').id;
  if (crossSite(c)) return c.json({ error: 'cross-site request' }, 403);
  const r = db.prepare('SELECT * FROM task_drafts WHERE id=? AND user_id=?').get(c.req.param('id'), userId) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  // A full pause stops the send before anything is written or enqueued.
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  const startedAt = sendInFlight.get(r.id);
  if (startedAt !== undefined && now() - startedAt < sendInFlightCeilingMs) return c.json({ error: 'the first send is still in progress' }, 409);
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  if (typeof b.rev !== 'number' || b.rev !== r.rev) return c.json({ error: 'stale rev' }, 409);
  if (typeof b.attempt !== 'number' || b.attempt !== r.attempt) return c.json({ error: 'stale attempt' }, 409);
  const allowed = r.status === 'draft' || r.status === 'failed' || (r.status === 'unknown' && b.checkedSent === true);
  if (!allowed) return c.json({ error: `cannot send a ${r.status} draft` }, 409);

  const accounts = await gmailAccounts(userId);
  const resolved = pickAccount(accounts, r.account ?? null);
  if ((resolved?.id ?? null) !== (b.accountId ?? null)) return c.json({ error: 'the connected account differs from the one the draft showed' }, 409);
  const from = resolved ? fromLabel(resolved) : null;
  const to: string[] = JSON.parse(r.to_json);
  if (!from) return c.json({ error: 'no connected Gmail account to send from' }, 400);
  if (!to.length) return c.json({ error: 'no recipient' }, 400);
  for (const piece of to) if (!parseAddress(piece)) return c.json({ error: `not a single valid address: ${piece}` }, 400);

  // Re-check after the awaits above: the pause may have started while this request validated.
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  const claim = db.prepare("UPDATE task_drafts SET status='sending', error=NULL, attempt=attempt+1, updated_at=? WHERE id=? AND rev=? AND status=? AND attempt=?")
    .run(now(), r.id, r.rev, r.status, r.attempt);
  if (!claim.changes) return c.json({ error: 'stale rev' }, 409);
  emitTasks(userId, r.task_id);
  await sendDraft(r, userId, resolved?.id ?? null, r.attempt + 1);
  return c.json({ draft: draftJson(rowById(r.id), accounts) });
});
