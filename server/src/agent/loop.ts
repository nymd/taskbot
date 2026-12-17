import { db, now } from '../db.js';
import { env } from '../env.js';
import { llmClient } from '../llm.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendHistory, appendRow, BotGoneError, clearLive, emitBot, getBotRow, getRow, loadHistory, scrubSelfHistory, scrubSelfItem, SELF_OMITTED_OUTPUT, setLive, updateRow } from '../store.js';
import type { ExpiredApproval, HeldTurn, MessageBody, ToolCallBody } from '../types.js';
import { composioTools, toolkitInfo } from '../composio.js';
import { fileItem, resolveByKey } from '../inbox.js';
import { notifyDevices } from '../apns.js';
import { systemPrompt } from './prompt.js';
import { repairHistory } from './history.js';
import { maybeCompact, noteUsage } from './memory.js';
import { contextBudget, isContextOverflow, type ContextBudget } from './context-window.js';
import { fitStepOutputs } from './context-fit.js';
import { moveToolImages } from './tool-images.js';
import { builtinToolsFor, xaiBodyFields } from './llm-compat.js';
import { activityFor, DELEGATE_CODING_TASK, functionSchemas, grantLabel, humanizeSlug, mentionsCodingAgentCli, policyFor, runComposioTool, toolMap, type ToolCtx, type ToolResult } from './tools.js';
import { captchaAwaiting, clearCaptchaWait } from './captcha.js';
import { isFullyPaused, isPaused, recordActivity, resolveOrigin, setSelfEnqueue, type Origin } from './origin.js';
import { addHold, claimHeld, deleteHeld, readHeld, readHeldForBot, relabelApprovalHolds } from './held.js';
import { isAllowedUser } from '../lib/auth.js';
import { setApprovalDismissHandler } from '../inbox.js';
import { admitSelfTurn } from '../self-budget.js';
import { isLedgeredCall, ledgerKeyFor, runLedgered } from '../reliability.js';
import { LOGIN_WAIT_GATED_TOOLS, LOGIN_WAIT_REFUSAL, LOGIN_WAIT_WITHHELD, loginWaitSince, openLoginWait } from '../login-waits.js';
import { emailBlock, emailKeyBlocked, emailSendBlocked } from '../email-policy.js';
import { isRestrictedBot, restrictedLabel, taskTurnPaused, taskTurnResumed, taskTurnSettled, threadBusyBelow } from '../task-threads.js';
import { channelRootOf } from '../channels.js';

const llm = llmClient(360_000);

function builtinTools(): any[] { return builtinToolsFor({ isXai: env.llmIsXai, searxngUrl: env.searxngUrl }); }

/** `defer`: a turn that never closes a parked approval, it waits behind it as a held turn instead. */
export type Trigger =
  | { type: 'user'; text: string; defer?: boolean }
  | { type: 'routine'; routineId: string; name: string; prompt: string; defer?: boolean }
  | { type: 'bot'; fromBotId: string; fromName: string; text: string; depth: number; reply?: boolean; origin?: Origin; defer?: boolean }
  | { type: 'system'; text: string; origin?: Origin; continuation?: boolean; answer?: string; defer?: boolean }
  | { type: 'resume' };

interface PendingState {
  /** function_call items still to process, in order. */
  calls: { call_id: string; name: string; arguments: string; rowSeq: number }[];
  /** outputs already produced for this batch. */
  outputs: any[];
  approvalId: string;
  depth: number;
  origin: Origin;
}

const MAX_STEPS = 60;
const KEEP_IMAGES = 3;
const PRUNE_BATCH = 4;

export const PROGRESS_NUDGE_STEPS = 6;
export const PROGRESS_NUDGE = '[Progress check: you have been working for a while without an update. If you are still working, include one short line of progress for the user with your next tool calls. Do not stop working to write it.]';

/** Update the silent-steps counter after a model call. */
export function nextSilentSteps(prev: number, output: any[]): number {
  const spoke = output.some((o: any) => o?.type === 'message' && (typeof o.text === 'string' ? o.text.trim() : false));
  if (spoke) return 0;
  const acted = output.some((o: any) => o?.type === 'function_call');
  return acted ? prev + 1 : prev;
}

const PARALLEL_SAFE = new Set(['search_web', 'read_webpage', 'read_pages', 'recall', 'list_subagents', 'shell']);

/** The model input of one call, built from history: the request items plus the history length usage is measured against. */
export interface PreparedInput {
  input: any[];
  historyLen: number;
}

/** The model call of a turn is replaced by this scripted function in tests (no network). */
export type ModelCall = (ctx: ToolCtx, tools: any[], system: string, signal: AbortSignal, nudge?: string, input?: PreparedInput) => Promise<{ output: any[] }>;
let modelCallForTests: ModelCall | null = null;
export function setModelCallForTests(fn: ModelCall | null): void {
  modelCallForTests = fn;
}

/** The Composio tool list of a turn; tests replace it so no network call is made. Pass null to restore. */
type ToolsFn = (userId: string) => Promise<any[]>;
let composioToolsForTests: ToolsFn | null = null;
export function setComposioToolsForTests(fn: ToolsFn | null): void {
  composioToolsForTests = fn;
}
async function toolsForTurn(userId: string): Promise<any[]> {
  return composioToolsForTests ? composioToolsForTests(userId) : composioTools(userId);
}

/**
 * Enqueue a self-initiated turn: false when the bot is unknown, the user paused taskbot's own work,
 * a turn is running, an approval is pending, or the user's daily background-turn cap is spent;
 * otherwise a droppable `system` turn with origin `self`. `manual` (the user's own buttons) skips
 * the cap and is not counted.
 */
export function enqueueSelfTurn(botId: string, text: string, opts?: { manual?: boolean }): boolean {
  const bot = getBotRow(botId);
  if (!bot) return false;
  if (!isAllowedUser(bot.user_id)) return false;
  if (isPaused(bot.user_id)) return false;
  if (isBotBusy(botId)) return false;
  if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) return false;
  if (!opts?.manual && !admitSelfTurn(bot.user_id, now())) return false;
  void enqueue(botId, { type: 'system', text, origin: 'self' });
  return true;
}

// `enqueueSelf` (origin.ts) routes self-initiated work through the checks above.
setSelfEnqueue(enqueueSelfTurn);
// Dismissing a self approval's inbox item denies the approval: the bot is unblocked, nothing runs.
setApprovalDismissHandler((userId, approvalId) => resolveApproval(userId, approvalId, 'deny'));

/** Shell calls can have side effects, so at most this many run at once inside one parallel batch. */
export const SHELL_PARALLEL_LIMIT = 3;

/** A gate that runs at most `limit` jobs at a time; jobs past the limit wait for a free slot. */
export function makeLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      queue.shift()?.();
    }
  };
}

/** A 400 with more tools than our own is a bad Composio schema, unless it is a context overflow. */
export function composioRetryAllowed(e: any, toolCount: number, ownToolCount: number): boolean {
  return e?.status === 400 && !isContextOverflow(e) && toolCount > ownToolCount;
}

export const CONTEXT_FULL_NOTICE = 'Context full: compacting older steps and continuing.';

/** The dedupe key of an approval's inbox item. */
export const approvalKey = (approvalId: string) => `approval:${approvalId}`;

/** What the model is told when a self call is too large to show the user in an approval. */
export const TOO_LARGE_OUTPUT = 'This action is too large to show the user for approval. Split it into smaller steps.';

/** Largest self-approval detail shown to the user; a bigger action is denied instead of approved blind. */
export const MAX_APPROVAL_DETAIL = 20_000;

/**
 * The complete arguments of a self call: every key, every value, no per-value cut. Every format, private-use
 * and tag character is escaped, so a command cannot hide its real text behind a look-alike that renders as
 * nothing. Newlines and tabs stay as they are.
 */
export function describeSelfArgs(args: any): string {
  return JSON.stringify(args, null, 2).replace(/[\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}\u{E0000}-\u{E007F}\u0085\u115F\u1160\u3164\uFFA0\u2028\u2029]/gu, (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`);
}

export type OverflowHooks = {
  budget: () => Promise<ContextBudget>;                              // refreshed budget
  compact: (limit: number, transcriptChars: number) => Promise<boolean>; // true when history got shorter
  notice: (text: string) => void;                                     // info notice
  isPaused?: () => boolean;                                           // full pause check before retry (optional)
};

/** Retry a model call after forcing a smaller compaction when the prompt overflows the context. */
export async function withOverflowRecovery(call: () => Promise<any>, hooks: OverflowHooks, signal: AbortSignal): Promise<any> {
  let attempt = 0;
  let b: ContextBudget | null = null;
  for (;;) {
    try {
      return await call();
    } catch (e) {
      if (signal.aborted || !isContextOverflow(e)) throw e;
      if (attempt === 2) throw new Error(`the conversation no longer fits the model's context (${b?.contextTokens ?? 'unknown'} tokens) even after compacting. Older detail is kept: ask me to continue and I will search it.`);
      // A full pause may have started while the model call ran: stop before retrying.
      if (hooks.isPaused?.()) throw new Error('stopped');
      attempt++;
      hooks.notice(CONTEXT_FULL_NOTICE);
      b = await hooks.budget();
      const limit = Math.floor(b.compactChars * (attempt === 1 ? 0.6 : 0.35));
      const progressed = await hooks.compact(limit, b.transcriptChars);
      if (!progressed) throw new Error(`the conversation no longer fits the model's context (${b?.contextTokens ?? 'unknown'} tokens) even after compacting. Older detail is kept: ask me to continue and I will search it.`);
    }
  }
}

// ---------- per-bot serial queue ----------

const queues = new Map<string, Promise<void>>();
const aborts = new Map<string, AbortController>();
/** The current epoch of each bot: `enqueue` records it with the turn, `supersedeTurns` bumps it, and a
 *  turn whose epoch is older than the bot's now runs as superseded. */
const turnEpochs = new Map<string, number>();
/** How many turns are queued or running per bot: when a turn ends, more than this one means
 *  another turn already took its place, so the task thread stays working. */
const turnDepth = new Map<string, number>();

/** Test seam: the turn depth recorded for a bot, or undefined when the map holds no entry for it. */
export function turnDepthForTests(botId: string): number | undefined {
  return turnDepth.get(botId);
}

export function enqueue(botId: string, trigger: Trigger): Promise<void> {
  if (trigger.type === 'user') clearCaptchaWait(botId);
  turnDepth.set(botId, (turnDepth.get(botId) ?? 0) + 1);
  // The epoch is recorded now, when the turn joins the queue: a supersede that lands while the turn
  // waits must still supersede it, so the turn is compared against the epoch it was queued under.
  const epoch = turnEpochs.get(botId) ?? 0;
  const prev = queues.get(botId) ?? Promise.resolve();
  const next = prev.then(() => runTurn(botId, trigger, epoch)).catch((e) => console.error('[agent] turn failed', botId, e));
  queues.set(botId, next);
  next.finally(() => {
    const left = Math.max(0, (turnDepth.get(botId) ?? 1) - 1);
    // Drop the map entry at zero: otherwise a deleted Bot leaves an entry behind forever.
    if (left > 0) turnDepth.set(botId, left);
    else turnDepth.delete(botId);
    if (queues.get(botId) === next) queues.delete(botId);
  });
  return next;
}

export function interrupt(botId: string) {
  aborts.get(botId)?.abort();
  clearCaptchaWait(botId);
}

/** True when the running turn for this bot has been aborted (Stop / New conversation). */
export function isTurnAborted(botId: string): boolean {
  return aborts.get(botId)?.signal.aborted === true;
}

/** Run a job in the bot's serial queue, after any running turn (e.g. a manual compaction). */
export function runInBotQueue<T>(botId: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(botId) ?? Promise.resolve();
  const result = prev.then(job);
  const next = result.then(() => {}, () => {});
  queues.set(botId, next);
  next.finally(() => { if (queues.get(botId) === next) queues.delete(botId); });
  return result;
}

export const isBotBusy = (botId: string) => queues.has(botId);

/** Queue a bot message. Returns false when the message was not queued (the sender should not expect a reply). */
export function enqueueBotMessage(fromBotId: string, toBotId: string, text: string, depth: number, reply = false, origin: Origin = 'user'): boolean {
  const from = getBotRow(fromBotId);
  const to = getBotRow(toBotId);
  // The target may have been removed while this turn was running (e.g. a stopped subagent): drop the message.
  if (!to) return false;
  // A self bot message is background work and counts against the user's daily cap. A target that is
  // paused or has a pending approval would drop the message at run time, so refuse it here before any
  // cap slot is spent; the run-time drop check in runTurn stays (state can change while queued).
  if (origin === 'self') {
    if (isPaused(to.user_id) || db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(toBotId)) return false;
    if (!admitSelfTurn(to.user_id, now())) return false;
  }
  const fromName = String(from?.name ?? 'A Bot');
  appendRow(toBotId, 'message', { type: 'message', role: 'user', text, from: { kind: 'bot', id: fromBotId, name: fromName }, ...(origin === 'user' ? {} : { origin }) });
  enqueue(toBotId, { type: 'bot', fromBotId, fromName, text, depth, reply, origin });
  return true;
}

/** The joined output_text of the last assistant message item in a model step's output ('' if none). */
export function finalAssistantText(output: any[]): string {
  let last: any = null;
  for (const o of output ?? []) {
    if (o?.type === 'message' && o?.role === 'assistant') last = o;
  }
  if (!last) return '';
  return (last.content ?? [])
    .filter((c: any) => c?.type === 'output_text')
    .map((c: any) => c.text ?? '')
    .join('');
}

/** When a bot turn answered a bot's message in plain text, deliver that answer back to the asker. */
export function autoReplyFor(trigger: Trigger, messagedBotIds: Set<string>, lastText: string, depth: number, replierBotId?: string | null): { toBotId: string; text: string; depth: number } | null {
  if (trigger.type !== 'bot') return null;
  if (trigger.reply) return null;
  if (messagedBotIds.has(trigger.fromBotId)) return null;
  if (lastText.trim() === '') return null;
  if (depth + 1 > 3) return null;
  // A channel reply stays in its channel: the asker and the answering Bot must share a channel scope,
  // so a helper's answer never lands in the main chat (or in another channel's).
  if ((channelRootOf(replierBotId) ?? null) !== (channelRootOf(trigger.fromBotId) ?? null)) return null;
  return { toBotId: trigger.fromBotId, text: lastText.trim(), depth: depth + 1 };
}

// ---------- history helpers ----------

/** Keep only the most recent screenshots inline; older ones become a short caption. */
export function pruneImages(items: any[]): any[] {
  let total = 0;
  for (const it of items) {
    const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
    if (Array.isArray(content) && content.some((c: any) => c?.type === 'input_image')) total++;
  }
  const omit = Math.floor(Math.max(0, total - KEEP_IMAGES) / PRUNE_BATCH) * PRUNE_BATCH;
  const keepInline = total - omit;
  let seen = 0;
  const out = [...items];
  for (let i = out.length - 1; i >= 0; i--) {
    const it = out[i];
    const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
    if (!Array.isArray(content)) continue;
    if (!content.some((c: any) => c?.type === 'input_image')) continue;
    seen++;
    if (seen > keepInline) {
      const replaced = content.map((c: any) => (c?.type === 'input_image' ? { type: 'input_text', text: '[older screenshot omitted]' } : c));
      out[i] = it.type === 'function_call_output' ? { ...it, output: replaced } : { ...it, content: replaced };
    }
  }
  return out;
}

// ---------- what self-initiated work leaves visible ----------

/** What content a self turn read looks like to later readers; the store owns the placeholder text. */
export { SELF_OMITTED_OUTPUT };

/** Stamp the items a self-origin turn appended so a later non-self turn can hide what the bot read. */
function markSelf(items: any[]): any[] {
  return items.map((it) => ({ ...it, __self: true }));
}

/** Append history items for a turn, stamping them `__self` when the turn was self-initiated. */
function appendTurnHistory(botId: string, items: any[], isSelf: boolean): void {
  appendHistory(botId, isSelf ? markSelf(items) : items.map(({ __ran, ...rest }: any) => rest));
}

/**
 * History as the model of a turn with this origin sees it. A self turn sees its own history
 * unsanitised; every other origin sees the scrubbed form the store keeps: what self-initiated work
 * read is replaced by short placeholders. The private `__self` and `__ran` markers never reach the
 * model for any origin: a user-origin batch interrupted by a restart is stored back with `__ran` on
 * its outputs, and the scrub of a self item cannot touch an unmarked one.
 */
function prepareHistoryForModel(items: any[], origin: Origin): any[] {
  const stripPrivate = (it: any) => { const { __self, __answer, __ran, ...rest } = it; return rest; };
  if (origin === 'self') return items.map(stripPrivate);
  return items.flatMap((it: any) => {
    const scrubbed = scrubSelfItem(it);
    return scrubbed === null ? [] : [stripPrivate(scrubbed)];
  });
}

/** Build the request input for one model call: the system prompt over the repaired, origin-prepared, pruned history. */
async function buildPreparedInput(botId: string, system: string, origin: Origin): Promise<PreparedInput> {
  const budget = await contextBudget(botId);
  // Runs inside the bot's serial queue, so compaction can't race a turn.
  // The model is only called when no approval is pending, so every orphaned call can be repaired.
  const history = await maybeCompact(botId, loadHistory(botId), { limit: budget.compactChars, transcriptChars: budget.transcriptChars }).catch(() => loadHistory(botId));
  const input = [{ role: 'system', content: system }, ...pruneImages(prepareHistoryForModel(repairHistory(history), origin))];
  return { input: env.llmToolImages === 'message' ? moveToolImages(input) : input, historyLen: history.length };
}

function triggerItem(t: Trigger): any | null {
  switch (t.type) {
    case 'user': return { role: 'user', content: t.text };
    case 'routine': return { role: 'user', content: `[Routine "${t.name}" is running now. Do this:]\n${t.prompt}` };
    case 'bot': {
      const header = t.reply
        ? `[Reply from ${t.fromName} to your message.]`
        : `[Message from ${t.fromName}, another Bot on the team. Your final answer is sent back to them automatically.]`;
      return { role: 'user', content: `${header}\n${t.text}` };
    }
    case 'system': return { role: 'user', content: `[System notice] ${t.text}` };
    case 'resume': return null;
  }
}

// ---------- the turn ----------

/** What taskbot's own work looks like when it did not run: paused, or an approval went unanswered. */
export const SELF_PAUSED_OUTPUT = "Not run: the user paused taskbot's own work.";

/** What a call of a turn that Stop or a full pause stopped looks like: it never started. */
const STOPPED_OUTPUT = 'Not run: the turn was stopped.';

/** Claim every `approval` hold of a bot and enqueue it; a fully paused user keeps its holds. */
function releaseApprovalHolds(botId: string): void {
  const bot = getBotRow(botId);
  if (!bot || isFullyPaused(bot.user_id)) return;
  for (const h of readHeldForBot(botId)) {
    if (h.reason !== 'approval') continue;
    const claimed = claimHeld(h.id);
    if (claimed) enqueue(botId, claimed.trigger);
  }
}

/**
 * Release the `approval` holds of every bot that no longer has a parked batch: a hold whose approval
 * was decided or expired while the turn waited can run again. Startup and every other release path
 * claim each row first, so a hold is never enqueued twice.
 */
export function releaseOrphanedHolds(): void {
  for (const b of db.prepare('SELECT id FROM bots').all() as { id: string }[]) {
    if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(b.id)) continue;
    releaseApprovalHolds(b.id);
  }
}

async function runTurn(botId: string, trigger: Trigger, epoch?: number) {
  const bot = getBotRow(botId);
  if (!bot) return;
  const userId: string = bot.user_id;
  // Before anything else: a droppable self trigger (check-in, scanner, a self bot message) leaves
  // live state exactly as it found it when an approval is pending or the user paused taskbot.
  // Bot triggers whose origin resolves to self are droppable too.
  const droppableSelf =
    (trigger.type === 'system' || trigger.type === 'bot') && trigger.origin === 'self' && !(trigger.type === 'system' && trigger.continuation);
  if (droppableSelf) {
    if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId) || isPaused(userId)) return;
  }
  // Superseded (Stop on a conversation): this queued turn no longer runs. A non-resume trigger without a
  // parked batch leaves its information in the history instead, so nothing a user asked for is lost.
  if (epoch !== undefined && epoch !== (turnEpochs.get(botId) ?? 0)) {
    if (trigger.type !== 'resume' && !db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) {
      const item = triggerItem(trigger);
      if (item) appendTurnHistory(botId, [item], resolveOrigin(trigger, (bot.turn_origin as Origin) ?? 'user') === 'self');
    }
    return;
  }
  // The pause gate: a full pause holds every trigger (self continuations included; droppable self
  // turns were dropped above). A `defer` trigger never closes a parked approval: it waits behind it.
  // Both holds leave live state, history and any pending batch exactly as they found them.
  if (isFullyPaused(userId)) {
    addHold(userId, botId, trigger, 'paused');
    return;
  }
  if (trigger.type !== 'resume' && trigger.defer && db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) {
    addHold(userId, botId, trigger, 'approval');
    return;
  }
  // A held resume from an approval during a full pause: run it inline, in this turn, before the
  // current trigger. The resume takes the code path a `resume` trigger takes: it finishes the parked
  // batch (the approved action runs) and lets the model continue. Only then does the current trigger
  // proceed. Nothing is re-enqueued, so the queue keeps its order: a message queued behind this turn
  // still runs after it. Carrying on without the resume would find the parked batch and close it as
  // "Skipped" before the approved action ever ran.
  if (trigger.type !== 'resume') {
    const held = readHeldForBot(botId).find((h) => h.trigger.type === 'resume');
    if (held) {
      const claimed = claimHeld(held.id);
      if (claimed) {
        await runTurn(botId, claimed.trigger);
        if (!getBotRow(botId)) return;
        // A full pause may have started while the resume ran: this trigger then meets the pause gate
        // like any trigger that arrives during a pause, and is held.
        if (isFullyPaused(userId)) {
          addHold(userId, botId, trigger, 'paused');
          return;
        }
        // A supersede may have landed while the resume ran: this trigger then meets the supersede
        // check like any queued turn, and leaves its information in the history.
        if (epoch !== undefined && epoch !== (turnEpochs.get(botId) ?? 0)) {
          if (!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) {
            const item = triggerItem(trigger);
            if (item) appendTurnHistory(botId, [item], resolveOrigin(trigger, (bot.turn_origin as Origin) ?? 'user') === 'self');
          }
          return;
        }
      }
    }
  }
  const ctrl = new AbortController();
  aborts.set(botId, ctrl);
  let depth = trigger.type === 'bot' ? trigger.depth : 0;

  const messagedBotIds = new Set<string>();
  // Resolved below, before the first tool runs; bot messages and auto-replies carry this turn's origin.
  let origin: Origin = 'user';
  const autoEnqueueBotMessage = (fromBotId: string, toBotId: string, text: string, d: number, reply = false): boolean => {
    const queued = enqueueBotMessage(fromBotId, toBotId, text, d, reply, origin);
    if (queued) messagedBotIds.add(toBotId);
    return queued;
  };
  const ctx: ToolCtx = { userId, botId, enqueueBotMessage: autoEnqueueBotMessage, depth, origin };
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now() });

  let lastText = '';
  let errored = false;
  let startedWithPending = false;
  try {
    // A new user message supersedes any pending approval: deny it.
    const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as any;
    // Whether this turn started with a parked batch: when it leaves none behind, turns held behind
    // that approval may run again (released in the finally below).
    startedWithPending = !!pendingRow;
    if (pendingRow && trigger.type !== 'resume') {
      const st = JSON.parse(pendingRow.state) as PendingState;
      // A routine turn starts while an unattended self approval is parked: close it the same way a new
      // message does, then run.
      await finishPending(ctx, { ...st, origin: st.origin ?? 'user' }, 'denied-by-new-message', resolveOrigin(trigger, st.origin ?? 'user'));
    }
    // The origin of this turn: resolved once and kept for the whole turn (resume continues the stored state).
    const lastOrigin: Origin = pendingRow ? ((JSON.parse(pendingRow.state) as PendingState).origin ?? 'user') : (bot.turn_origin as Origin);
    const resolved: Origin = trigger.type === 'resume' ? lastOrigin : resolveOrigin(trigger, lastOrigin);
    origin = resolved;
    ctx.origin = resolved;
    db.prepare('UPDATE bots SET turn_origin=? WHERE id=?').run(origin, botId);
    // A turn that is not self runs on the scrubbed form of everything earlier self work left behind:
    // scrub it now, before the first model call and any compaction, so the raw content is gone for good.
    if (origin !== 'self') scrubSelfHistory(botId);
    if (trigger.type === 'resume') {
      if (!pendingRow) return;
      const st = JSON.parse(pendingRow.state) as PendingState;
      st.origin = st.origin ?? 'user';
      depth = st.depth;
      if (st.origin === 'self' && isPaused(userId)) {
        // A paused self turn runs nothing: close the batch and drop the pending state.
        for (const c of st.calls) {
          const row = getRow(botId, c.rowSeq);
          if (row) updateRow(botId, c.rowSeq, { ...(row.body as ToolCallBody), status: 'denied', summary: 'Not run' });
          st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: SELF_PAUSED_OUTPUT, __ran: false });
        }
        appendTurnHistory(botId, st.outputs.map(({ __endTurn, ...o }: any) => o), st.origin === 'self');
        db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
        return;
      }
      const paused = await processCalls(ctx, st);
      if (paused) return;
    } else {
      const item = triggerItem(trigger);
      // A continuation carries the user's own answer. Its trigger is stamped like the rest of the turn,
      // but the answer is kept as `__answer` and replayed to later turns without the question it answers.
      if (item && origin === 'self' && trigger.type === 'system' && trigger.continuation && typeof trigger.answer === 'string') {
        item.__answer = trigger.answer;
      }
      if (item) appendTurnHistory(botId, [item], origin === 'self');
      // A user-caused continuation (an answer, a connect, a solved captcha) while paused is kept for
      // the record but changes nothing until the user unpauses.
      if (trigger.type === 'system' && trigger.continuation && origin === 'self' && isPaused(userId)) {
        appendRow(botId, 'notice', { type: 'notice', text: "Paused: taskbot will not act on this until you unpause.", tone: 'info' });
        return;
      }
      // A droppable self trigger that reached the queue after its checks (paused mid-flight) is dropped here too.
      if (droppableSelf && isPaused(userId)) return;
    }

    const tools = [
      ...functionSchemas(),
      ...(await toolsForTurn(userId)),
      ...builtinTools(),
    ];

    const system = await systemPrompt(userId, botId);

    let silentSteps = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      if (ctrl.signal.aborted) throw new Error('interrupted');
      // A full pause stops the turn before the next model call. Abort first so the notice reads "Stopped.".
      if (isFullyPaused(userId)) { ctrl.abort(); throw new Error('stopped'); }
      const nudged = silentSteps >= PROGRESS_NUDGE_STEPS;
      const run = modelCallForTests ?? callModel;
      const result = await withOverflowRecovery(
        async () => {
          // Rebuilt on every attempt: a retry after compaction must send the compacted history, and the
          // nudge is appended to a fresh input each time.
          const prepared = await buildPreparedInput(botId, system, origin);
          // A full pause may have started while buildPreparedInput (which compacts) ran: stop before the model call.
          if (isFullyPaused(userId)) { ctrl.abort(); throw new Error('stopped'); }
          return run(ctx, tools, system, ctrl.signal, nudged ? PROGRESS_NUDGE : undefined, prepared);
        },
        {
          budget: () => contextBudget(botId, { refresh: true }),
          compact: async (limit, transcriptChars) => {
            const before = loadHistory(botId);
            const after = await maybeCompact(botId, before, { force: true, limit, transcriptChars });
            // A full pause may have started while compaction ran: abort first so the notice reads "Stopped.".
            if (isFullyPaused(userId)) { ctrl.abort(); throw new Error('stopped'); }
            return after !== before;
          },
          notice: (text) => appendRow(botId, 'notice', { type: 'notice', text, tone: 'info' }),
          // A full pause may have started while the model call ran: abort first so the notice reads "Stopped.".
          isPaused: () => {
            const paused = isFullyPaused(userId);
            if (paused) ctrl.abort();
            return paused;
          },
        },
        ctrl.signal,
      );
      // The pause may have started while the model call ran: its output is not appended either.
      if (isFullyPaused(userId)) { ctrl.abort(); throw new Error('stopped'); }
      appendTurnHistory(botId, result.output, origin === 'self');
      silentSteps = nudged ? 0 : nextSilentSteps(silentSteps, result.output);
      const t = finalAssistantText(result.output);
      if (t.trim() !== '') lastText = t;
      const calls = result.output.filter((o: any) => o.type === 'function_call');
      if (!calls.length) break;

      const st: PendingState = {
        calls: calls.map((c: any) => {
          const act = activityFor(c.name);
          const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: c.call_id, name: c.name, label: act.label, status: 'running', args: safeParse(c.arguments), ...(origin === 'self' ? { origin: 'self' as const } : {}) } satisfies ToolCallBody);
          return { call_id: c.call_id, name: c.name, arguments: c.arguments, rowSeq: row.seq };
        }),
        outputs: [],
        approvalId: '',
        depth,
        origin,
      };
      const paused = await processCalls(ctx, st);
      if (paused) return;
      // A self batch that ended because the pause switch closed it is over: no further model call this turn.
      if (origin === 'self' && st.origin === 'self' && isPaused(userId)) return;
      if (st.outputs.some((o: any) => o.__endTurn)) break;
    }
    if (trigger.type !== 'resume') {
      const reply = autoReplyFor(trigger, messagedBotIds, lastText, depth, botId);
      if (reply) {
        const queued = autoEnqueueBotMessage(botId, reply.toBotId, reply.text, reply.depth, true);
        // A reply that could not be queued (the target has a pending approval, is paused, the cap is
        // spent, or the target was removed while this turn ran) leaves a notice on the target so the
        // report is not lost without trace. A removed target has no bot row to append it to.
        // No turn is started and no cap slot is spent.
        if (!queued && getBotRow(reply.toBotId)) {
          const fromName = String(getBotRow(botId)?.name ?? 'A Bot');
          const snippet = reply.text.replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
          appendRow(reply.toBotId, 'notice', { type: 'notice', text: `${fromName} finished, but its report could not be delivered: ${snippet}`, tone: 'info' });
        }
      }
    }
  } catch (e: any) {
    // The bot was deleted mid-turn (its channel or task thread went away): the turn ends quietly,
    // with no error row, no failure log and no task settle.
    if (e instanceof BotGoneError || !getBotRow(botId)) return;
    errored = true;
    const msg = ctrl.signal.aborted ? 'Stopped.' : `Something went wrong: ${e?.message ?? e}`;
    appendRow(botId, 'notice', { type: 'notice', text: msg, tone: ctrl.signal.aborted ? 'info' : 'error' });
    if (!ctrl.signal.aborted) console.error('[agent]', e);
  } finally {
    if (!getBotRow(botId)) {
      // Nothing to settle or emit: clear the queue, live state and abort controller for this id.
      aborts.delete(botId);
      queues.delete(botId);
      turnDepth.delete(botId);
      clearLive(botId);
      return;
    }
    aborts.delete(botId);
    const stillPending = db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId);
    // A turn that started with a parked batch and left none closed it: the turns held behind that
    // approval may run again.
    if (startedWithPending && !stillPending) releaseApprovalHolds(botId);
    if (!stillPending) {
      // A self turn that ended (or was dropped) leaves its raw reads behind only in this process's
      // memory: from here on every reader sees the scrubbed form. A turn that paused on an approval
      // keeps its raw content until the batch closes.
      if (origin === 'self') scrubSelfHistory(botId);
      setLive(botId, { isRunning: false, activity: null, awaiting: captchaAwaiting(botId), startedAt: null });
    }
    emitBot(botId);
    // A task thread's turn ends here: the task goes ready, or back to the user when the turn
    // stopped, errored or ended on a pending question. A turn that paused waits on its approval.
    // The settle also waits while another Bot of the thread (the thread itself or a helper) still
    // holds a running or queued turn, so a finisher never marks the task ready mid-flight.
    if (!stillPending && !threadBusyBelow(botId)) taskTurnSettled(botId, { lastText, errored, queued: (turnDepth.get(botId) ?? 0) > 1 });
  }
}

/** One allowed call's result together with whether its impl ran: a call refused before it started reports `ran: false`. */
interface CallOutcome {
  res: ToolResult;
  ran: boolean;
}

/** Run one allowed call: impl, row update, result. A throwing impl becomes an error ToolResult. */
async function execCall(ctx: ToolCtx, st: PendingState, c: PendingState['calls'][number], body: ToolCallBody, args: any): Promise<CallOutcome> {
  const gated = LOGIN_WAIT_GATED_TOOLS.has(c.name);
  const startedAt = now();
  const withheld = (): ToolResult => ({ output: LOGIN_WAIT_WITHHELD, summary: 'Output withheld' });
  try {
    // Stop or a full pause: the call never runs, in a resumed or a parallel batch alike.
    if (isTurnAborted(ctx.botId) || isFullyPaused(ctx.userId)) {
      updateRow(ctx.botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not run' });
      return { res: { output: STOPPED_OUTPUT, summary: 'Not run' }, ran: false };
    }
    // While the user is signing in on the computer, every gated tool of this user is refused, unrun.
    if (gated && openLoginWait(ctx.userId)) {
      updateRow(ctx.botId, c.rowSeq, { ...body, status: 'denied', summary: LOGIN_WAIT_REFUSAL });
      return { res: { output: LOGIN_WAIT_REFUSAL, summary: 'Not run' }, ran: false };
    }
    const impl = toolMap.get(c.name);
    // The overlap check runs inside the function `runLedgered` invokes, so the ledger only ever stores
    // the withheld text: a gated call that overlapped a login wait cannot replay its real output after a restart.
    const invoke = async (): Promise<ToolResult> => {
      const run = async (): Promise<ToolResult> =>
        impl ? await impl.impl(args, { ...ctx, depth: st.depth, callStartedAt: startedAt }) : await runComposioTool(ctx, c.name, args);
      if (!gated) return run();
      // The user may have started signing in while this gated call ran: the impl ran and may have taken
      // effect, so its output (and any images) is replaced by text that says so, even when the impl threw.
      let res: ToolResult;
      try {
        res = await run();
      } catch (e) {
        if (loginWaitSince(ctx.userId, startedAt)) return withheld();
        throw e;
      }
      return loginWaitSince(ctx.userId, startedAt) ? withheld() : res;
    };
    // An external change (a Composio write or shell) is ledgered so a crash can never repeat it.
    const res = isLedgeredCall(c.name, args)
      ? await runLedgered(ctx.botId, ledgerKeyFor(ctx.botId, c), invoke)
      : await invoke();
    // The impl ran either way, so a call that overlapped the sign-in is recorded as ran.
    const overlapped = gated && loginWaitSince(ctx.userId, startedAt);
    updateRow(ctx.botId, c.rowSeq, { ...body, status: 'done', summary: overlapped ? 'Output withheld' : res.summary });
    return { res: overlapped ? withheld() : res, ran: true };
  } catch (e: any) {
    updateRow(ctx.botId, c.rowSeq, { ...body, status: 'error', summary: String(e?.message ?? e).slice(0, 200) });
    return { res: { output: `Tool error: ${e?.message ?? e}` }, ran: true };
  }
}

function outputItem(c: { call_id: string }, res: ToolResult, ran = false): any {
  const out: any = { type: 'function_call_output', call_id: c.call_id, output: res.output, __ran: ran };
  return res.endTurn ? { ...out, __endTurn: true } : out;
}

/** Run function calls in order. Returns true if the turn paused for approval. */
async function processCalls(ctx: ToolCtx, st: PendingState): Promise<boolean> {
  const { botId, userId } = ctx;
  const origin = st.origin;
  const gate = (name: string, args: any) => policyFor(userId, name, args, { origin, botId });
  // The activity log is for non-user origins only.
  const record = (name: string, decision: string) => {
    if (origin !== 'user') recordActivity(userId, botId, origin, name, decision);
  };
  while (st.calls.length) {
    // A self batch re-checks the pause switch before every call; an aborted turn (Stop) or a full
    // pause stops the whole remaining batch the same way.
    const selfPaused = origin === 'self' && isPaused(userId);
    if (selfPaused || isTurnAborted(botId) || isFullyPaused(userId)) {
      const rest = st.calls.splice(0, st.calls.length);
      const stoppedOutput = selfPaused ? SELF_PAUSED_OUTPUT : STOPPED_OUTPUT;
      for (const c of rest) {
        st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: stoppedOutput, __ran: false });
        const row = getRow(botId, c.rowSeq);
        if (row) updateRow(botId, c.rowSeq, { ...(row.body as ToolCallBody), status: 'denied', summary: 'Not run' });
      }
      const fitted = fitStepOutputs(st.outputs.map(({ __endTurn, ...o }: any) => o), (await contextBudget(botId)).stepOutputChars);
      appendTurnHistory(botId, fitted, st.origin === 'self');
      db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
      setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null });
      return false;
    }
    const c = st.calls[0];
    const args = safeParse(c.arguments) ?? {};
    const row = getRow(botId, c.rowSeq);
    const body = (row?.body ?? {}) as ToolCallBody;

    // The email rule runs before anything else on every path, including a call whose approval was already
    // answered: an approval created earlier (or approved later) still cannot send, and no card is made.
    const eb = emailBlock(c.name, args);
    if (eb) {
      if (origin !== 'user') record(c.name, 'block');
      const apRow = st.approvalId ? (db.prepare('SELECT call_id FROM approvals WHERE id=?').get(st.approvalId) as any) : null;
      if (apRow?.call_id === c.call_id) st.approvalId = '';
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: eb.summary });
      st.outputs.push(outputItem(c, { output: eb.output, summary: eb.summary }, false));
      st.calls.shift();
      continue;
    }

    // A run of parallel-safe calls at the head of the batch runs concurrently; shell calls are
    // throttled to SHELL_PARALLEL_LIMIT because they can have side effects. Only calls whose gate
    // decision on their own arguments is `allow` run there: the first call the gate does not allow
    // ends the head and goes through the single-call path (ask or block) below.
    const head = st.approvalId ? 0 : gatedParallelHead(st.calls, gate);
    if (head >= 2) {
      const batch = st.calls.slice(0, head);
      const act = activityFor(batch[0].name);
      setLive(botId, { isRunning: true, activity: { kind: act.kind, since: now() }, awaiting: null });
      const shellGate = makeLimiter(SHELL_PARALLEL_LIMIT);
      const results = await Promise.all(batch.map(async (b) => {
        const bbody = (getRow(botId, b.rowSeq)?.body ?? {}) as ToolCallBody;
        const run = () => execCall(ctx, st, b, bbody, safeParse(b.arguments) ?? {});
        return b.name === 'shell' ? shellGate(run) : run();
      }));
      if (origin !== 'user') for (const b of batch) record(b.name, 'allow');
      for (let i = 0; i < batch.length; i++) st.outputs.push(outputItem(batch[i], results[i].res, results[i].ran));
      st.calls.splice(0, head);
      continue;
    }

    // Was this call just approved/denied?
    const ap = st.approvalId ? (db.prepare('SELECT * FROM approvals WHERE id=?').get(st.approvalId) as any) : null;
    const pol = gate(c.name, args);
    let decision = pol.decision;
    if (ap && ap.call_id === c.call_id) {
      if (ap.status === 'pending') return true;
      // A delegation runs only on an explicit `allowed`: anything else (expired, denied, always from
      // before this gate) is a block, and a block added while the card was pending blocks even a
      // re-evaluated allow.
      if (c.name === DELEGATE_CODING_TASK) decision = ap.status === 'allowed' && pol.decision !== 'block' ? 'allow' : 'block';
      else decision = ap.status === 'denied' ? 'block' : 'allow';
      st.approvalId = '';
    } else if (decision === 'ask') {
      record(c.name, 'ask');
      const approvalId = newId('apr');
      const tk = origin === 'self' || !pol.toolkit ? undefined : await toolkitInfo(pol.toolkit);
      // The user may have paused (or stopped) while the toolkit lookup ran: no card is made for a
      // stopped turn. The next loop iteration closes the batch.
      if (isTurnAborted(botId) || isFullyPaused(userId)) {
        updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not run' });
        st.outputs.push(outputItem(c, { output: STOPPED_OUTPUT, summary: 'Not run' }, false));
        st.calls.shift();
        continue;
      }
      // Every approval card shows the complete arguments: every key, every value, no per-value cut. A self
      // ask and every delegation ask are never approvable when they cannot be shown in full: they are
      // denied with the model-facing "too large" output instead of waiting blind. A user or routine ask
      // that is too large stays approvable: the card shows the first MAX_APPROVAL_DETAIL characters and
      // is marked truncated so the UI warns before Allow.
      const detail = describeSelfArgs(args);
      const fits = detail.length <= MAX_APPROVAL_DETAIL;
      if (!fits && (origin === 'self' || c.name === DELEGATE_CODING_TASK)) {
        updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Too large to approve' });
        st.outputs.push(outputItem(c, { output: TOO_LARGE_OUTPUT, summary: 'Too large to approve' }));
        st.calls.shift();
        continue;
      }
      // A restricted bot (a task thread or its helper) shows the task it works on, not its bot name.
      const who = restrictedLabel(botId) ?? getBotRow(botId)?.name ?? 'the bot';
      const title = origin === 'self' ? `Allow ${who} to ${pol.title}?` : `Allow ${who} to ${pol.title.split(': ')[1] ?? pol.title}?`;
      // A coding-agent shell ask and a read-only rule ask never grant: the gate asks again whatever a
      // stored policy row says — the coding-CLI check and the standing rule both precede any row lookup —
      // so "Always allow" would offer a row that changes nothing. Those cards name no tool and store no
      // key, and their "always" is downgraded at resolve time. A restricted bot keeps naming its tool:
      // resolveApproval downgrades its "always" server-side whatever the card names.
      const codingAgentShell = c.name === 'shell' && origin !== 'self' && mentionsCodingAgentCli(args?.command);
      const ruleAskNoKeys = pol.key !== '' && pol.keys.length === 0 && !codingAgentShell && c.name !== DELEGATE_CODING_TASK && !isRestrictedBot(botId);
      const noGrant = origin !== 'self' && (codingAgentShell || ruleAskNoKeys);
      // Every other card names exactly what "Always allow" would store. A card covering more than one
      // key never names a single one of them (the UI hides "Always allow" for such a card), so its
      // stored tool is empty there and every key lives in the card's keys list.
      const cardTool = noGrant || pol.keys.length > 1 ? '' : pol.key;
      const cardBody: any = {
        type: 'card', card: 'approval', approvalId, title,
        detail: fits ? detail : detail.slice(0, MAX_APPROVAL_DETAIL), tool: cardTool, toolkit: pol.toolkit, toolkitName: tk?.name, logo: tk?.logo, args, status: 'pending', ...(fits ? {} : { truncated: true }), ...(origin === 'user' ? {} : { origin }),
      };
      if (pol.keys.length > 1) cardBody.keys = pol.keys;
      // The card carries the label "Always allow" offers, ready to render: it names the tool and account
      // exactly as the grant stores them, so no client has to guess how to read the key.
      if (cardTool) cardBody.alwaysLabel = grantLabel(cardTool);
      const card = appendRow(botId, 'card', cardBody);
      // The origin lives on the approvals row, not on the card: a cleared conversation takes the card with it.
      // The row lists every key an "always" answer would write — the card's keys, or its single named key
      // when the gate has no key list — so the resolve-time decision sees exactly what the card names;
      // a self approval never grants, and a card that names no tool never grants either, so both stay empty.
      db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)').run(approvalId, botId, card.seq, c.call_id, origin === 'self' || noGrant ? '' : pol.keys.length > 0 ? pol.keys.join(',') : pol.key, 'pending', now(), origin);
      updateRow(botId, c.rowSeq, { ...body, status: 'awaiting-approval' });
      st.approvalId = approvalId;
      db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
      setLive(botId, { isRunning: false, activity: { kind: 'waiting_for_you', since: now() }, awaiting: { reason: humanizeSlug(pol.key || c.name), since: now() } });
      // A paused turn is waiting on the user: a task thread's task says so until the card is answered.
      taskTurnPaused(botId);
      hub.emit(userId, { type: 'tasks', botId });
      // Every origin files an inbox item so the request can be answered from a phone. Self shows the
      // arguments; user and routine get fixed text that never leaks them.
      const itemBody = origin === 'self'
        ? detail.slice(0, 500)
        : !fits
          ? 'Waiting for your answer. This request is too large to show here: open the chat to answer it.'
          : 'Waiting for your answer. Open Review to see the full request.';
      const approvalItem = fileItem(userId, { botId, kind: 'decision', priority: origin === 'user' ? 'normal' : 'urgent', source: 'approval', dedupeKey: approvalKey(approvalId), title: `${restrictedLabel(botId) ?? getBotRow(botId)?.name ?? 'the bot'} is waiting for your approval`, body: itemBody, recommendation: 'Open the chat to see the full action and allow or decline it.' });
      // A user-origin approval is pushed always, inside or outside working hours. Self and routine
      // approvals are urgent items: inbox.ts pushes those (deferring outside hours) with the
      // approval kind, so they are not sent again here.
      if (origin === 'user') notifyDevices(userId, { kind: 'approval', id: approvalItem.item.id });
      return true;
    }

    let res: ToolResult;
    let ran = false;
    if (decision === 'block') {
      record(c.name, 'block');
      res = origin === 'self'
        ? { output: 'Skipped: this is taskbot working on its own and the user has not allowed it. Do not retry; tell the user what you could not do.', summary: 'Not allowed' }
        : { output: 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.', summary: 'Not allowed' };
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not allowed' });
    } else {
      record(c.name, 'allow');
      const act = activityFor(c.name);
      const detail = c.name === 'send_to_bot' ? String(args.bot_name ?? '') : !toolMap.has(c.name) && pol.toolkit ? (await toolkitInfo(pol.toolkit))?.name ?? pol.toolkit : undefined;
      setLive(botId, { isRunning: true, activity: { kind: c.name === 'send_to_bot' ? 'messaging_named' : act.kind, detail, since: now() }, awaiting: null });
      const out = await execCall(ctx, st, c, body, args);
      res = out.res;
      ran = out.ran;
    }
    st.outputs.push(outputItem(c, res, ran));
    st.calls.shift();
  }
  // Batch complete: persist outputs (strip internal markers), fitted to the step output budget.
  const fitted = fitStepOutputs(st.outputs.map(({ __endTurn, ...o }: any) => o), (await contextBudget(botId)).stepOutputChars);
  appendTurnHistory(botId, fitted, st.origin === 'self');
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null });
  return false;
}

/** Length of the parallel-safe run at the head of `calls` whose gate decision, on the call's own arguments, is `allow`. */
export function gatedParallelHead(calls: { name: string; arguments: string }[], gate: (name: string, args: any) => { decision: string }): number {
  let n = 0;
  while (n < calls.length && PARALLEL_SAFE.has(calls[n].name)) {
    if (gate(calls[n].name, safeParse(calls[n].arguments) ?? {}).decision !== 'allow') break;
    n++;
  }
  return n;
}

/** Expire the approval of a pending batch, exactly as a new non-self message does. */
function expirePendingApproval(userId: string, botId: string, approvalId: string): void {
  const ap = db.prepare('SELECT * FROM approvals WHERE id=?').get(approvalId) as any;
  if (!ap || ap.status !== 'pending') return;
  db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?").run(now(), ap.id);
  const card = getRow(botId, ap.row_seq);
  // The row_seq belongs to the current generation: only rewrite the card this approval still owns.
  if (card && card.body.type === 'card' && card.body.card === 'approval' && card.body.approvalId === ap.id) updateRow(botId, ap.row_seq, { ...card.body, status: 'expired' });
  resolveByKey(userId, approvalKey(ap.id));
}

/** When a new message arrives while an approval is pending, close the batch with denials. */
async function finishPending(ctx: ToolCtx, st: PendingState, _reason: string, closingOrigin: Origin, skipOutput = 'Skipped: the user sent a new message before approving this. Do not retry unless they ask.') {
  const { botId } = ctx;
  const wasPending = st.approvalId ? (db.prepare('SELECT status FROM approvals WHERE id=?').get(st.approvalId) as any)?.status === 'pending' : false;
  if (st.approvalId) expirePendingApproval(ctx.userId, botId, st.approvalId);
  if (wasPending && st.origin === 'self' && closingOrigin === 'routine') {
    const bot = getBotRow(botId);
    fileItem(ctx.userId, {
      botId,
      kind: 'decision',
      priority: 'normal',
      source: 'approval-expired',
      dedupeKey: `approval-expired:${st.approvalId}`,
      title: `A request from ${bot?.name ?? 'the bot'} expired before you answered`,
      body: 'A scheduled routine started before this was answered, so the request was closed and nothing was done.'
    });
  }
  for (const c of st.calls) {
    st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: skipOutput, __ran: false });
    const row = getRow(botId, c.rowSeq);
    if (row) updateRow(botId, c.rowSeq, { ...(row.body as ToolCallBody), status: 'denied', summary: 'Skipped' });
  }
  appendTurnHistory(botId, st.outputs.map(({ __endTurn, ...o }: any) => o), st.origin === 'self');
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
}

/** How long an unanswered self request may stay parked before it expires. */
const STALE_SELF_APPROVAL_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The model-facing output of a call in a batch whose self request expired unanswered. */
export const STALE_SELF_APPROVAL_OUTPUT = 'Skipped: this request expired unanswered after 7 days. Do not retry unless the user asks.';

/**
 * Expire self approvals left pending and unanswered for 7 days or more: the parked batch closes the
 * same way a new message closes it (approval expired, card expired, inbox item resolved, every call
 * answered, pending state dropped) without running anything or starting a model turn. A bot that is
 * busy or has a queued resume is skipped until the next tick, and the approval's status is re-read
 * at the point of closing so an Allow that arrived first wins. Returns how many were closed.
 */
export async function expireStaleSelfApprovals(at: number): Promise<number> {
  const stale = db
    .prepare("SELECT id, bot_id FROM approvals WHERE origin='self' AND status='pending' AND created_at < ?")
    .all(at - STALE_SELF_APPROVAL_AFTER_MS) as { id: string; bot_id: string }[];
  let closed = 0;
  for (const ap of stale) {
    try {
      if (isBotBusy(ap.bot_id)) continue;
      const bot = getBotRow(ap.bot_id);
      if (!bot) continue;
      const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(ap.bot_id) as any;
      if (!pendingRow) continue;
      const st = JSON.parse(pendingRow.state) as PendingState;
      if (st.approvalId !== ap.id) continue;
      // Re-read the approval's status: an Allow that arrived first wins and leaves the batch alone.
      const fresh = db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id) as any;
      if (!fresh || fresh.status !== 'pending') continue;
      const ctx: ToolCtx = { userId: bot.user_id, botId: ap.bot_id, enqueueBotMessage: () => false, depth: st.depth, origin: st.origin ?? 'self' };
      await finishPending(ctx, st, 'expired-unanswered', st.origin ?? 'self', STALE_SELF_APPROVAL_OUTPUT);
      scrubSelfHistory(ap.bot_id);
      // No turn ran, so the live state is what runTurn's finally leaves: nothing is waiting anymore.
      setLive(ap.bot_id, { isRunning: false, activity: null, awaiting: captchaAwaiting(ap.bot_id), startedAt: null });
      emitBot(ap.bot_id);
      // The expired approval was what turns could be held behind: they may run again.
      releaseApprovalHolds(ap.bot_id);
      closed++;
    } catch (e) {
      console.error('[agent] stale self approval expiry failed:', e);
    }
  }
  return closed;
}

// ---------- pause controls: release, expire, supersede ----------

/** What a paused run left in the history of a turn that never ran. */
const PAUSE_INTERRUPT_TEXT = 'This turn was stopped by a pause. Check what already happened before repeating anything.';

const oneLine = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();

/** The one-line, max-120-character summary shown in the pause/release UI for a held trigger. */
function heldSummary(t: Trigger, botId: string): string {
  switch (t.type) {
    case 'user': return oneLine(t.text);
    case 'routine': return t.name;
    case 'resume': {
      const { title, status } = resumeApproval(botId);
      return `${status === 'denied' ? 'declined' : 'approved'}: ${title}`;
    }
    case 'bot': return `${t.fromName}: ${oneLine(t.text)}`;
    case 'system': return oneLine(t.text);
  }
}

/** The pending approval's card title, or a fallback built from the approval's id. */
function approvalTitle(botId: string, approvalId: string): string {
  const ap = db.prepare('SELECT row_seq FROM approvals WHERE id=?').get(approvalId) as any;
  const card = ap ? getRow(botId, ap.row_seq) : null;
  const title = card?.kind === 'card' ? String((card.body as any).title ?? '') : '';
  return title || `Approval ${approvalId}`;
}

/** The card title and decision of the approval a held resume is about: its bot's parked batch, or its
 *  newest approval card. A denied approval makes the summary read `declined`, not `approved`. */
function resumeApproval(botId: string): { title: string; status: string } {
  const state = (db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as any)?.state;
  if (state) {
    try {
      const st = JSON.parse(state) as PendingState;
      if (st.approvalId) {
        const ap = db.prepare('SELECT status FROM approvals WHERE id=?').get(st.approvalId) as any;
        return { title: approvalTitle(botId, st.approvalId), status: ap?.status ?? 'approved' };
      }
    } catch { /* unreadable state: fall through to the newest approval */ }
  }
  const ap = db.prepare('SELECT id, status FROM approvals WHERE bot_id=? ORDER BY created_at DESC, id DESC LIMIT 1').get(botId) as any;
  return ap ? { title: approvalTitle(botId, ap.id), status: ap.status } : { title: 'an approved action', status: 'approved' };
}

/** Every pending approval of the user's bots, oldest first. Read only: nothing is closed or changed. */
export function pendingApprovals(userId: string): ExpiredApproval[] {
  const rows = db.prepare(`SELECT a.id, a.bot_id, a.created_at, b.name
    FROM approvals a JOIN bots b ON b.id=a.bot_id
    WHERE b.user_id=? AND a.status='pending'
    ORDER BY a.created_at, a.id`).all(userId) as any[];
  const out: ExpiredApproval[] = [];
  for (const r of rows) {
    let title = '';
    const state = (db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(r.bot_id) as any)?.state;
    if (state) {
      try {
        const parsed = JSON.parse(state) as PendingState;
        if (parsed.approvalId === r.id) title = approvalTitle(r.bot_id, r.id);
      } catch { /* unreadable state: fall through to the fallback title */ }
    }
    if (!title) title = `Approval ${r.id}`;
    out.push({ id: r.id, botId: r.bot_id, botName: r.name, title, createdAt: r.created_at });
  }
  return out;
}

/** Close the pending approvals of these bots: batches expired, held resumes dropped, holds relabelled. Enqueues nothing. */
export async function expireApprovals(botIds: string[]): Promise<ExpiredApproval[]> {
  const expired: ExpiredApproval[] = [];
  for (const botId of botIds) {
    const bot = getBotRow(botId);
    if (!bot) continue;
    const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as any;
    if (!pendingRow) continue;
    let st: PendingState;
    try { st = JSON.parse(pendingRow.state) as PendingState; } catch { continue; }
    if (!st.approvalId) continue;
    const fresh = db.prepare('SELECT status, created_at FROM approvals WHERE id=?').get(st.approvalId) as any;
    if (!fresh || fresh.status !== 'pending') continue;
    const title = approvalTitle(botId, st.approvalId);
    const ctx: ToolCtx = { userId: bot.user_id, botId, enqueueBotMessage: () => false, depth: st.depth, origin: st.origin ?? 'user' };
    await finishPending(ctx, st, 'expired', ctx.origin, 'Not run: this request expired. Ask again if it is still wanted.');
    if (st.origin === 'self') scrubSelfHistory(botId);
    // A held resume of this bot is dead with the expired request.
    for (const h of readHeldForBot(botId)) {
      if (h.trigger.type !== 'resume') continue;
      if (claimHeld(h.id)) continue;
    }
    relabelApprovalHolds(botId);
    setLive(botId, { isRunning: false, activity: null, awaiting: captchaAwaiting(botId), startedAt: null });
    emitBot(botId);
    expired.push({ id: st.approvalId, botId, botName: bot.name, title, createdAt: fresh.created_at });
  }
  return expired;
}

/** Every held trigger of the user's bots, oldest first, with its kind and one-line summary. Read only. */
export function listHeld(userId: string): HeldTurn[] {
  const names = new Map((db.prepare('SELECT id, name FROM bots WHERE user_id=?').all(userId) as any[]).map((b) => [b.id, String(b.name)]));
  const out: HeldTurn[] = [];
  for (const h of readHeld(userId)) {
    const t = h.trigger;
    let kind: HeldTurn['kind'];
    switch (t.type) {
      case 'user': kind = 'message'; break;
      case 'routine': kind = 'routine'; break;
      case 'resume': kind = 'approved_action'; break;
      case 'bot': kind = 'bot'; break;
      default: kind = h.reason === 'interrupted' ? 'interrupted' : 'system';
    }
    out.push({ id: h.id, botId: h.botId, botName: names.get(h.botId) ?? '', kind, summary: heldSummary(t, h.botId).slice(0, 120), heldAt: h.heldAt });
  }
  return out;
}

/** Release held turns: discard some, run the rest in held order (each bot's held resume before that
 *  bot's other rows). The caller clears the pause first. */
export async function releaseHeld(userId: string, runIds: string[], discardIds: string[]): Promise<void> {
  const discard = new Set(discardIds);
  const run = new Set(runIds);
  const rows: { id: string; botId: string; trigger: Trigger }[] = [];
  // Only the caller's own rows are considered, in held order: claimHeld has no user check, so a row
  // id from another user must never claim that user's row. Unknown ids are simply not here.
  for (const h of readHeld(userId)) {
    const id = h.id;
    if (!run.has(id) && !discard.has(id)) continue; // this release call does not mention this row
    const claimed = claimHeld(id);
    if (!claimed) continue; // claimed in between: ignore
    if (discard.has(id)) {
      // A discarded resume also closes the batch its approval parked.
      if (claimed.trigger.type === 'resume' && db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(claimed.botId)) {
        const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(claimed.botId) as any;
        let st: PendingState | null = null;
        try { st = JSON.parse(pendingRow.state) as PendingState; } catch { st = null; }
        if (st) {
          const ctx: ToolCtx = { userId, botId: claimed.botId, enqueueBotMessage: () => false, depth: st.depth, origin: st.origin ?? 'user' };
          // finishPending has no internal await: the batch closes synchronously, inside this loop.
          void finishPending(ctx, st, 'discarded', ctx.origin, 'Not run: this request was never run. Ask again if it is still wanted.');
          setLive(claimed.botId, { isRunning: false, activity: null, awaiting: captchaAwaiting(claimed.botId), startedAt: null });
          emitBot(claimed.botId);
          // The batch is closed, so the `approval` holds waiting behind it are orphaned: release them
          // (a paused user keeps them) or relabel them `paused`.
          releaseApprovalHolds(claimed.botId);
          relabelApprovalHolds(claimed.botId);
        }
      }
      continue;
    }
    if (!run.has(id)) continue; // in both lists: discarded
    rows.push({ id, botId: claimed.botId, trigger: claimed.trigger });
  }
  // Every row is claimed and enqueued before any of them runs: a supersede that lands while the
  // first turn runs must supersede the rest too, and a queued turn is superseded by the epoch it
  // joined under. The turns are awaited together afterwards. They run in held order, except that a
  // bot's held resume precedes that bot's other rows: a message held before the Allow must not run
  // first and close the parked batch with finishPending, cancelling the approved action. Bots keep
  // the order in which their first held row appears, so no cross-bot reordering happens.
  const botOrder = new Map<string, number>();
  rows.forEach((r, i) => {
    if (!botOrder.has(r.botId)) botOrder.set(r.botId, i);
  });
  rows.sort((a, b) => {
    const ao = a.trigger.type === 'resume' ? 0 : 1;
    const bo = b.trigger.type === 'resume' ? 0 : 1;
    if (ao !== bo) return ao - bo; // resume first within a bot
    return botOrder.get(a.botId)! - botOrder.get(b.botId)!; // held order across bots
  });
  const started: Promise<void>[] = [];
  for (const r of rows) started.push(enqueue(r.botId, r.trigger));
  await Promise.all(started);
}

/** Supersede these bots' turns: abort the running one, drop its holds, supersede the queued ones. */
export function supersedeTurns(botIds: string[]): void {
  for (const botId of botIds) {
    turnEpochs.set(botId, (turnEpochs.get(botId) ?? 0) + 1);
    deleteHeld(botId);
    interrupt(botId);
    // No turn is running: a parked batch whose approval is already decided would otherwise be stranded
    // by the superseded resume. Its text is kept as the resume's history note in the superseded turn.
    // "No turn is running" means no active AbortController: a resume queued behind nothing has not
    // started yet, and an empty queue must not hide the stranded batch.
    if (!aborts.get(botId)) {
      const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as any;
      if (pendingRow) {
        let st: PendingState | null = null;
        try { st = JSON.parse(pendingRow.state) as PendingState; } catch { st = null; }
        if (st?.approvalId) {
          const ap = db.prepare('SELECT status FROM approvals WHERE id=?').get(st.approvalId) as any;
          if (ap && ap.status !== 'pending') {
            const bot = getBotRow(botId);
            if (bot) {
              const ctx: ToolCtx = { userId: bot.user_id, botId, enqueueBotMessage: () => false, depth: st.depth, origin: st.origin ?? 'user' };
              void finishPending(ctx, st, 'superseded', ctx.origin, 'Not run: this request was superseded. Ask again if it is still wanted.');
              setLive(botId, { isRunning: false, activity: null, awaiting: captchaAwaiting(botId), startedAt: null });
              emitBot(botId);
            }
          }
        }
      }
    }
  }
}

/** The pause switch on: stop the user's running turns (their triggers become `interrupted` holds) and
 *  relabel the `approval` holds. The caller sets `setFullPause(userId, true)` first. */
export function interruptForPause(userId: string): void {
  for (const b of db.prepare('SELECT id, turn_origin FROM bots WHERE user_id=?').all(userId) as { id: string; turn_origin: Origin | null }[]) {
    relabelApprovalHolds(b.id);
    // Only a running bot is interrupted: `interrupt` also clears a pending captcha wait, and an idle
    // bot must keep it. There is no running turn to stop, so no `interrupted` hold is added either.
    if (!aborts.get(b.id)) continue;
    addHold(userId, b.id, {
      type: 'system',
      defer: true,
      ...(b.turn_origin ? { origin: b.turn_origin } : {}),
      text: PAUSE_INTERRUPT_TEXT,
    }, 'interrupted');
    interrupt(b.id);
  }
}

// ---------- model call with streaming into a message row ----------

async function callModel(ctx: ToolCtx, tools: any[], system: string, signal: AbortSignal, nudge?: string, prepared?: PreparedInput): Promise<{ output: any[] }> {
  const { botId, userId } = ctx;
  const bot = getBotRow(botId);
  const built = prepared ?? (await buildPreparedInput(botId, system, ctx.origin));
  const sent = built.input;
  // Appended to the model input only; never written to history, so the request prefix stays cache-stable.
  if (nudge) sent.push({ role: 'user', content: nudge });

  const body: any = {
    model: env.llmModel,
    input: sent,
    tools,
    reasoning: { effort: bot.effort ?? 'medium' },
    store: false,
    ...xaiBodyFields({ isXai: env.llmIsXai, botId, generation: bot.generation, userId }),
    stream: true,
  };

  let stream: any;
  try {
    stream = await llm.responses.create(body, { signal });
  } catch (e: any) {
    // If a Composio tool schema is rejected, retry with only our own tools.
    if (composioRetryAllowed(e, tools.length, functionSchemas().length + builtinTools().length)) {
      console.warn('[agent] 400 with composio tools, retrying without:', e?.message);
      body.tools = [...functionSchemas(), ...builtinTools()];
      stream = await llm.responses.create(body, { signal });
    } else throw e;
  }

  let msgSeq: number | null = null;
  let text = '';
  let lastFlush = 0;
  let final: any = null;
  const flush = (streaming: boolean) => {
    const b: MessageBody = { type: 'message', role: 'assistant', text, streaming, ...(ctx.origin === 'user' ? {} : { origin: ctx.origin }) };
    if (msgSeq === null) msgSeq = appendRow(botId, 'message', b).seq;
    else updateRow(botId, msgSeq, b);
    lastFlush = Date.now();
  };

  for await (const ev of stream as AsyncIterable<any>) {
    switch (ev.type) {
      case 'response.output_text.delta':
        text += ev.delta;
        if (msgSeq === null || Date.now() - lastFlush > 120) flush(true);
        break;
      case 'response.output_item.added':
        if (ev.item?.type === 'web_search_call') setLive(botId, { activity: { kind: 'searching_web', since: now() } });
        if (ev.item?.type === 'x_search_call') setLive(botId, { activity: { kind: 'searching_web', detail: 'X', since: now() } });
        if (ev.item?.type === 'message') setLive(botId, { activity: { kind: 'working', since: now() } });
        break;
      case 'response.output_item.done':
        if (ev.item?.type === 'message' && msgSeq !== null) {
          // finalize this message; a later message in the same response gets its own row
          const citations = (ev.item.content ?? []).flatMap((c: any) => (c.annotations ?? []).filter((a: any) => a.url).map((a: any) => ({ url: a.url, title: a.title })));
          updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text, streaming: false, citations: citations.length ? citations : undefined, ...(ctx.origin === 'user' ? {} : { origin: ctx.origin }) });
          db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
          msgSeq = null;
          text = '';
        }
        break;
      case 'response.completed':
      case 'response.incomplete':
        final = ev.response;
        break;
      case 'response.failed':
      case 'error':
        throw new Error(ev.response?.error?.message ?? ev.message ?? 'model error');
    }
  }
  if (msgSeq !== null) flush(false);
  if (!final) throw new Error('model stream ended without a response');
  if (final.usage?.input_tokens) noteUsage(botId, final.usage.input_tokens, built.historyLen);
  return { output: final.output ?? [] };
}

// ---------- misc ----------

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return undefined; }
}

/** Resolve an approval card from the UI. */
export function resolveApproval(userId: string, approvalId: string, decision: 'allow' | 'always' | 'deny') {
  const ap = db.prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(approvalId) as any;
  if (!ap || ap.user_id !== userId) throw new Error('not found');
  if (ap.status !== 'pending') return;
  if (decision !== 'allow' && decision !== 'always' && decision !== 'deny') throw new Error('invalid decision');
  // "Always allow" writes a policy that also covers chat and routines, which a self ask never grants:
  // for a self approval it is a one-off allow, whatever the client sent. A coding delegation is never a
  // standing permission either: "Always allow" is a one-off allow for that call alone. Only the call the
  // card is for decides: a delegate later in the same batch must not change what Always does to another card.
  let delegateCall = false;
  let emailSend = false;
  const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(ap.bot_id) as any;
  if (pendingRow) {
    try {
      const st = JSON.parse(pendingRow.state) as { calls?: { call_id: string; name: string; arguments?: string }[] };
      const head = st.calls?.[0];
      if (head && head.call_id === ap.call_id) {
        delegateCall = head.name === DELEGATE_CODING_TASK;
        let headArgs: any = {};
        try { headArgs = head.arguments ? JSON.parse(head.arguments) : {}; } catch { headArgs = {}; }
        emailSend = emailSendBlocked(head.name, headArgs);
      }
    } catch { /* unreadable pending state: not a delegate call */ }
  }
  // A truncated card hides "Always allow" in the UI: the user could not read the whole request, so a
  // POST of "always" (however it arrived) is downgraded to a one-off allow, like self and delegations.
  // A multi-key card names no single tool and the UI never offers it, so its "always" is downgraded
  // too: there is no single grant the card could describe. A card that stores no key at all — a
  // coding-agent shell or a read-only rule ask, where the gate asks again whatever a row says — has
  // nothing to grant either. A restricted bot (a task thread or its helper) never gets a standing
  // permission either.
  const row = getRow(ap.bot_id, ap.row_seq);
  const truncated = row?.kind === 'card' && (row.body as any)?.card === 'approval' && (row.body as any)?.truncated === true && (row.body as any)?.approvalId === approvalId;
  const apKeys = String(ap.tool).split(',').filter((s) => s.trim());
  const multiKey = apKeys.length > 1;
  const effective = decision === 'always' && (ap.origin === 'self' || delegateCall || emailSend || truncated || multiKey || apKeys.length === 0 || isRestrictedBot(ap.bot_id)) ? 'allow' : decision;
  const status = effective === 'deny' ? 'denied' : effective === 'always' ? 'always' : 'allowed';
  db.prepare('UPDATE approvals SET status=?, resolved_at=? WHERE id=?').run(status, now(), approvalId);
  if (effective === 'always') {
    const ins = db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')");
    // Only a single-key card reaches here — a multi-key one was downgraded above — so the stored tool
    // column is exactly the one key the grant writes.
    const keys = String(ap.tool).split(',').map((s) => s.trim()).filter(Boolean);
    // A send or a code-running tool never gets a standing row while the email rule is on: it is
    // blocked whatever the row says. A batch key keeps its row: a pure-draft batch is not blocked.
    for (const k of keys) {
      if (emailKeyBlocked(k.split('@')[0])) continue;
      ins.run(userId, k);
    }
  }
  const card = getRow(ap.bot_id, ap.row_seq);
  // The row_seq belongs to the current generation: only rewrite the card this approval still owns.
  if (card && card.body.type === 'card' && card.body.card === 'approval' && card.body.approvalId === approvalId) updateRow(ap.bot_id, ap.row_seq, { ...card.body, status });
  resolveByKey(userId, approvalKey(approvalId));
  enqueue(ap.bot_id, { type: 'resume' });
  taskTurnResumed(ap.bot_id);
}
