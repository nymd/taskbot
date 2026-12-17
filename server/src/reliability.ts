import { db, now } from './db.js';
import { appendHistory, getBotRow, getLive, getRow, scrubSelfHistory, updateRow } from './store.js';
import { fileItem, resolveByKey } from './inbox.js';
import { composioEnabled, listAccounts, clearAccountCache } from './composio.js';
import { DISCOVERY_META_TOOLS, innerToolCalls } from './app-accounts.js';
import { strictReadOnly, toolMap } from './agent/tools.js';
import { expireStaleSelfApprovals, releaseOrphanedHolds } from './agent/loop.js';
import { hasHeldResume } from './agent/held.js';
import { recoverTaskThreads } from './task-threads.js';
import type { ToolCallBody } from './types.js';
import type { ToolResult } from './agent/tools.js';

/**
 * Reliability: an approved external action is never repeated after a crash, a restart cleans up
 * interrupted turns, and stalled bots and expired app connections are reported into the inbox.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS action_ledger (
  bot_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY(bot_id, call_id));
`);

db.exec(`
CREATE TABLE IF NOT EXISTS reliability_incidents (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  stamp TEXT NOT NULL,
  PRIMARY KEY(user_id, key));
`);

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_AFTER_MS = 7 * DAY_MS;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
export const STALL_AFTER_MS = 30 * 60 * 1000;

/** What the model is told about an action that started before a crash or failure and was not repeated. */
export const OUTCOME_UNKNOWN =
  'This action was started earlier and its outcome is unknown (the server restarted or the call failed midway). It was not repeated. Check whether it took effect before trying anything similar.';

/** The output for a ledgered call that provably never started (no ledger row) in a closed batch. */
export const NOT_RUN_OUTPUT = 'Not run: the server restarted before this call started.';

/** A tool result saying the outcome is unknown; used when a call's fate was left unclear. */
export function outcomeUnknown(): ToolResult {
  return { output: OUTCOME_UNKNOWN, summary: 'Not repeated' };
}

type ClockFn = () => number;
let clockFn: ClockFn | null = null;

/** Freeze time for this module (tests); null restores the wall clock. */
export function setReliabilityClockForTests(fn: ClockFn | null): void {
  clockFn = fn;
}

const clock = (): number => (clockFn ? clockFn() : now());

let lastPruneAt: number | null = null;

/** Reset the hourly prune gate (tests). */
export function resetPruneGateForTests(): void {
  lastPruneAt = null;
}

/** Prune ledger rows older than 7 days, at most once an hour. */
function maybePrune(): void {
  const t = clock();
  if (lastPruneAt !== null && t - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = t;
  db.prepare('DELETE FROM action_ledger WHERE at < ?').run(t - PRUNE_AFTER_MS);
}

/**
 * Run `fn` at most once per (botId, callId): the started row is written synchronously before `fn`,
 * the JSON result is stored when it resolves and the message when it throws. A second call with the
 * same key never runs `fn` again: it returns the stored result, or the outcome-unknown result when
 * the first attempt was interrupted or failed midway.
 */
export async function runLedgered<T>(botId: string, callId: string, fn: () => Promise<T>): Promise<T> {
  maybePrune();
  const key = String(callId);
  const row = db.prepare('SELECT state, result FROM action_ledger WHERE bot_id=? AND call_id=?').get(botId, key) as any;
  if (row?.state === 'done') return JSON.parse(row.result) as T;
  if (row && (row.state === 'started' || row.state === 'failed')) return outcomeUnknown() as unknown as T;
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)').run(botId, key, 'started', null, clock());
  let res: T;
  try {
    res = await fn();
  } catch (e: any) {
    db.prepare('UPDATE action_ledger SET state=?, result=?, at=? WHERE bot_id=? AND call_id=?').run('failed', String(e?.message ?? e).slice(0, 500), clock(), botId, key);
    throw e;
  }
  db.prepare('UPDATE action_ledger SET state=?, result=?, at=? WHERE bot_id=? AND call_id=?').run('done', JSON.stringify(res ?? null), clock(), botId, key);
  return res;
}

/**
 * Whether a call can change the outside world and must be ledgered: the built-in `shell` or a coding
 * delegation, or a Composio call that is not a discovery meta-tool, unless every item yields a slug
 * and every slug passes `strictReadOnly` (an empty or slugless item list fails closed and IS ledgered).
 */
export function isLedgeredCall(name: string, args: any): boolean {
  if (name === 'shell' || name === 'delegate_coding_task') return true;
  if (DISCOVERY_META_TOOLS.has(name)) return false;
  if (!name.startsWith('COMPOSIO_')) {
    // Not a built-in and not a meta-tool: it is a connected tool's slug, ledgered unless it strictly reads.
    if (toolMap.has(name)) return false;
    return !strictReadOnly(name);
  }
  if (name !== 'COMPOSIO_MULTI_EXECUTE_TOOL') return true;
  const list = args?.tools ?? args?.tool_calls ?? args?.actions;
  if (!Array.isArray(list) || list.length === 0) return true;
  const calls = innerToolCalls(name, args);
  if (calls.length !== list.length) return true; // an item without a slug was dropped: fail closed
  return !calls.every((c) => strictReadOnly(c.slug));
}

interface PendingState {
  calls: { call_id: string; name: string; arguments: string; rowSeq: number }[];
  outputs: any[];
  approvalId: string;
  depth: number;
  origin: string;
}

/** The composed ledger key of a pending call: generation, row seq and the model's call id. */
export function ledgerKeyFor(botId: string, c: { rowSeq: number; call_id: string }): string {
  const gen = getBotRow(botId)?.generation ?? 0;
  return `${gen}:${c.rowSeq}:${c.call_id}`;
}

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return undefined; }
}

/** Close one interrupted batch without executing anything, using the ledger for what ran. */
function closeBatch(botId: string, st: PendingState): void {
  let approval = null as any;
  if (st.approvalId) approval = db.prepare('SELECT * FROM approvals WHERE id=?').get(st.approvalId) as any;
  const denied = !!approval && (approval.status === 'denied' || approval.status === 'expired');
  const outputs = [...(st.outputs ?? [])];
  for (const c of st.calls ?? []) {
    const led = isLedgeredCall(c.name, safeParse(c.arguments));
    const ledger = db.prepare('SELECT state, result FROM action_ledger WHERE bot_id=? AND call_id=?').get(botId, ledgerKeyFor(botId, c)) as any;
    let out: any;
    let status: 'done' | 'error';
    if (ledger?.state === 'done') {
      const res = JSON.parse(ledger.result) as ToolResult;
      out = res?.output ?? null;
      status = 'done';
    } else if (denied || !led) {
      // Denied or expired: the call provably did not run. An unledgered call in an allowed batch
      // may have run, so it gets the outcome-unknown output instead of a claim it never started.
      out = denied ? NOT_RUN_OUTPUT : OUTCOME_UNKNOWN;
      status = 'error';
    } else if (ledger) {
      out = OUTCOME_UNKNOWN; // started or failed: the outcome is unknown
      status = 'error';
    } else {
      out = NOT_RUN_OUTPUT; // ledgered, allowed, no row: it provably never started
      status = 'error';
    }
    outputs.push({ type: 'function_call_output', call_id: c.call_id, output: out });
    const row = getRow(botId, c.rowSeq);
    if (row) updateRow(botId, c.rowSeq, { ...(row.body as ToolCallBody), status, summary: status === 'done' ? 'done' : 'Interrupted by a restart' });
  }
  // `__endTurn` is runtime-only. `__ran` is a private in-flight marker: a self batch keeps it so the
  // restart scrub below can say whether the call ran, but a user or routine batch must not store it.
  const stripped = outputs.map((it: any) => {
    const { __endTurn, ...o } = it;
    if (st.origin === 'self') return o;
    const { __ran, ...plain } = o;
    return plain;
  });
  // A self batch's outputs are stamped so the restart scrub below can replace them with the scrubbed
  // form. The "nothing was read" notes carry no content, so they are left as they are.
  appendHistory(
    botId,
    st.origin === 'self'
      ? stripped.map((o: any) => (o.output === OUTCOME_UNKNOWN || o.output === NOT_RUN_OUTPUT ? o : { ...o, __self: true }))
      : stripped,
  );
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
}

/**
 * Startup recovery. First (4b): every `pending_turns` row whose approval is gone, empty or no longer
 * pending is closed without executing anything, using the ledger to tell what ran; a row whose
 * approval is still pending is left untouched. Then (4): every `running` tool-call row of a bot's
 * current generation becomes `error` (except rows of a batch whose approval is still pending); each
 * affected bot whose turn origin is not `user` files one inbox item.
 */
export function recoverFromRestart(): void {
  const pending = db.prepare('SELECT bot_id, state FROM pending_turns').all() as { bot_id: string; state: string }[];
  const affected = new Set<string>();
  for (const p of pending) {
    const st = JSON.parse(p.state) as PendingState;
    const botId = p.bot_id;
    const approval = st.approvalId ? (db.prepare('SELECT * FROM approvals WHERE id=?').get(st.approvalId) as any) : null;
    if (st.approvalId && approval?.status === 'pending') continue; // still waiting on the user: untouched
    // A held `resume` will run this batch when the pause lifts: the row survives the restart.
    if (hasHeldResume(botId)) continue;
    closeBatch(botId, st);
    affected.add(botId);
  }

  const running = new Map<string, { seq: number; body: ToolCallBody }[]>();
  for (const r of db.prepare("SELECT bot_id, generation, seq, body FROM rows WHERE kind='tool-call'").all() as any[]) {
    const b = getBotRow(r.bot_id);
    if (!b || b.generation !== r.generation) continue;
    const body = JSON.parse(r.body) as ToolCallBody;
    if (body.status !== 'running') continue;
    const list = running.get(r.bot_id) ?? [];
    list.push({ seq: r.seq, body });
    running.set(r.bot_id, list);
  }
  const stillPending = new Set((db.prepare('SELECT bot_id FROM pending_turns').all() as { bot_id: string }[]).map((r) => r.bot_id));
  for (const [botId, rows] of running) {
    const b = getBotRow(botId);
    if (!b || stillPending.has(botId)) continue;
    let any = false;
    for (const r of rows) {
      updateRow(botId, r.seq, { ...r.body, status: 'error', summary: 'Interrupted by a restart' });
      any = true;
    }
    if (any) affected.add(botId);
  }

  for (const botId of affected) {
    const b = getBotRow(botId);
    if (!b || (b.turn_origin ?? 'user') === 'user') continue;
    fileItem(b.user_id, {
      botId,
      kind: 'problem',
      source: 'reliability',
      dedupeKey: `restart:${botId}`,
      title: `${b.name} was interrupted by a restart`,
    });
  }

  // A restart must not leave raw self content behind: every bot whose turn is over (no batch waiting
  // on an approval) has its leftover `__self` items scrubbed. Bots still waiting keep their raw content.
  for (const { id } of db.prepare('SELECT id FROM bots').all() as { id: string }[]) {
    if (!stillPending.has(id)) scrubSelfHistory(id);
  }
}

/**
 * Stall detection: a bot that has been running for over 30 minutes files a `problem` item in the
 * user's inbox; a bot no longer running closes its item. An unanswered self approval older than
 * 7 days expires on the same tick.
 */
export function stallTick(): void {
  const t = clock();
  void expireStaleSelfApprovals(t).catch((e) => console.warn('[reliability] stale self approval expiry failed:', (e as Error).message));
  for (const r of db.prepare('SELECT id, user_id, name FROM bots').all() as any[]) {
    const live = getLive(r.id);
    const key = `stall:${r.id}`;
    if (live.isRunning && live.startedAt !== null && t - live.startedAt > STALL_AFTER_MS) {
      // The incident stamp is the run's startedAt: a done notice is only re-filed when a new run starts.
      const stamp = String(live.startedAt);
      const prev = db.prepare('SELECT stamp FROM reliability_incidents WHERE user_id=? AND key=?').get(r.user_id, key) as any;
      if (prev?.stamp !== stamp) {
        fileItem(r.user_id, {
          botId: r.id,
          kind: 'problem',
          source: 'reliability',
          dedupeKey: key,
          title: `${r.name} has been running for over 30 minutes`,
          recommendation: 'Open the conversation and stop it if it is stuck.',
        });
        db.prepare('INSERT INTO reliability_incidents(user_id,key,stamp) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET stamp=excluded.stamp').run(r.user_id, key, stamp);
      }
    } else if (!live.isRunning) {
      resolveByKey(r.user_id, key);
      db.prepare('DELETE FROM reliability_incidents WHERE user_id=? AND key=?').run(r.user_id, key);
    }
  }
}

/**
 * Connection health: for every user with a Composio session, expired connected accounts file a
 * `problem` item; accounts that are active again close the item, and an open item whose account no
 * longer exists is closed. One user's failure never stops the others.
 */
export async function healthTick(): Promise<void> {
  if (!composioEnabled()) return;
  const users = (db.prepare('SELECT DISTINCT user_id FROM composio_sessions').all() as { user_id: string }[]).map((r) => r.user_id);
  for (const userId of users) {
    try {
      clearAccountCache(userId);
      const accounts = await listAccounts(userId);
      const byId = new Map(accounts.map((a) => [a.id, a]));
      for (const a of accounts) {
        const key = `account:${a.id}`;
        if (a.status === 'EXPIRED') {
          // The incident stamp is the constant `expired`: a done notice is only re-filed once the
          // account becomes active (or goes away) again and expires anew.
          if (!db.prepare('SELECT 1 FROM reliability_incidents WHERE user_id=? AND key=?').get(userId, key)) {
            fileItem(userId, {
              kind: 'problem',
              source: 'connection',
              dedupeKey: key,
              title: `${a.toolkit} needs reconnecting`,
              recommendation: 'Reconnect it in Settings > Connected apps.',
            });
            db.prepare('INSERT INTO reliability_incidents(user_id,key,stamp) VALUES (?,?,?)').run(userId, key, 'expired');
          }
        } else if (a.status === 'ACTIVE') {
          resolveByKey(userId, key);
          db.prepare('DELETE FROM reliability_incidents WHERE user_id=? AND key=?').run(userId, key);
        }
      }
      const open = (db.prepare("SELECT dedupe_key FROM inbox_items WHERE user_id=? AND dedupe_key LIKE 'account:%' AND status IN ('open','snoozed')").all(userId) as any[]);
      for (const item of open) {
        const id = item.dedupe_key.slice('account:'.length);
        if (!byId.has(id)) {
          resolveByKey(userId, item.dedupe_key);
          db.prepare('DELETE FROM reliability_incidents WHERE user_id=? AND key=?').run(userId, item.dedupe_key);
        }
      }
    } catch (e) {
      console.warn('[reliability] health check failed for a user:', (e as Error).message);
    }
  }
}

/** Startup: recover from the last run, then start the stall and connection-health intervals. */
export function initReliability(): void {
  try {
    recoverFromRestart();
  } catch (e) {
    console.warn('[reliability] restart recovery failed:', (e as Error).message);
  }
  try {
    // A thread task left `working` by the restart is waiting on the user again.
    recoverTaskThreads();
  } catch (e) {
    console.warn('[task-threads] startup task recovery failed:', (e as Error).message);
  }
  try {
    // Turns held behind approvals that were decided while the server was down can run again.
    releaseOrphanedHolds();
  } catch (e) {
    console.warn('[agent] orphaned hold release failed:', (e as Error).message);
  }
  setInterval(stallTick, 5 * 60 * 1000).unref();
  setInterval(() => { void healthTick(); }, 60 * 60 * 1000).unref();
}
