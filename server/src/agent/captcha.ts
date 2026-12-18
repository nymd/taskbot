import { db, now } from '../db.js';
import { env } from '../env.js';
import { computers } from '../desktop/provider.js';
import { computerState } from '../computer.js';
import { appendRow, getBotRow, getLive, setLive } from '../store.js';
import { loginWaitSince, openLoginWait } from '../login-waits.js';
import { enqueue, isTurnAborted } from './loop.js';
import type { Origin } from './origin.js';
import type { ToolCtx, ToolResult } from './tools.js';

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title?: string;
  parentId?: string;
}

export interface Captcha {
  kind: string;
  url: string;
  /** A hard block page with nothing to solve (DataDome `t=bv`): skip the site, never hand it to the user. */
  blocked?: true;
}

/** DataDome marks a hard block ("blocked visitor") with t=bv in its URL; t=fe is a solvable challenge. */
function dataDome(url: string): Captcha {
  let t = '';
  try {
    t = new URL(url).searchParams.get('t') ?? '';
  } catch {
    t = '';
  }
  return t === 'bv' ? { kind: 'DataDome block', url, blocked: true } : { kind: 'DataDome check', url };
}

/** The active page is the first `type === 'page'` target in Chrome's DevTools list. */
function activePage(targets: CdpTarget[]): CdpTarget | null {
  return targets.find((t) => t?.type === 'page') ?? null;
}

const GOOGLE_HOST = /^(www\.)?google\.[a-z0-9.-]+$/i;
const DATADOME_HOST = 'captcha-delivery.com';

/** Lowercased hostname of a URL, or '' when the URL is unusable. */
function urlHost(url: string): string {
  try {
    return new URL(url ?? '').hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Pure: classify the active page as a page-level bot check, or null for anything else. */
export function classifyTargets(targets: CdpTarget[]): Captcha | null {
  if (!Array.isArray(targets)) return null;
  const page = activePage(targets);
  if (page) {
    const title = (page.title ?? '').trim();
    const host = urlHost(page.url);
    let path = '';
    try {
      path = new URL(page.url ?? '').pathname;
    } catch {
      path = '';
    }
    if (title === 'Just a moment...' || title === 'Just a moment…' || title.startsWith('Attention Required! | Cloudflare') || path.includes('/cdn-cgi/challenge-platform/')) {
      return { kind: 'Cloudflare check', url: page.url };
    }
    if (host && GOOGLE_HOST.test(host) && path.startsWith('/sorry/')) return { kind: "Google's unusual-traffic check", url: page.url };
    if (host.endsWith(DATADOME_HOST)) return dataDome(page.url);
  }
  // DataDome is served in an iframe; the other checks stay page-only. Only iframes parented to the
  // active page count: the browser fetch runs in a hidden background tab of the same Chrome, and a
  // DataDome iframe there must not be handed to the user.
  if (page) {
    for (const t of targets) {
      if (t?.type === 'iframe' && t.parentId === page.id && urlHost(t.url).endsWith(DATADOME_HOST)) return dataDome(t.url);
    }
  }
  return null;
}

export const screenLink = (botId: string) => `${env.appUrl.replace(/\/$/, '')}/?screen=${encodeURIComponent(botId)}`;

/** Hostname without a leading `www.`; '' when the URL is unusable. */
function pageHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export type PageProbe = { state: 'captcha'; found: Captcha } | { state: 'clear' } | { state: 'unknown' };

/**
 * Read Chrome's DevTools target list on the bot's *existing* screen and classify the active page,
 * without creating, resuming or leasing anything (the watcher must never wake a computer).
 * `unknown` covers a bash error/throw, unparseable JSON, a missing port file (`NOFILE`), a curl
 * failure (`[]`) and a target list with no page; `clear` means a page exists with no check.
 */
export async function probePage(ctx: ToolCtx): Promise<PageProbe> {
  try {
    const state = computerState(ctx.userId);
    const screen = state.screens.find((s) => s.botId === ctx.botId);
    if (!screen || !state.computerId) return { state: 'unknown' };
    const r = await computers.bash(
      state.computerId,
      screen.screenId,
      `f=/root/taskbot/profiles/${ctx.botId}/DevToolsActivePort; if [ -f "$f" ]; then curl -s --max-time 1 "http://127.0.0.1:$(head -1 "$f")/json/list" || echo '[]'; else echo 'NOFILE'; fi`,
      5,
    );
    const raw = (r?.output ?? '').trim();
    if (raw === 'NOFILE') return { state: 'unknown' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw || '[]');
    } catch {
      return { state: 'unknown' };
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return { state: 'unknown' };
    const targets = parsed as CdpTarget[];
    if (!targets.some((t) => t?.type === 'page')) return { state: 'unknown' };
    const found = classifyTargets(targets);
    return found ? { state: 'captcha', found } : { state: 'clear' };
  } catch {
    return { state: 'unknown' };
  }
}

/** Wrapper kept for `checkAfterAction`'s first probe: the captcha found, else null. */
export async function pageCaptcha(ctx: ToolCtx): Promise<Captcha | null> {
  const p = await probePage(ctx);
  return p.state === 'captcha' ? p.found : null;
}

interface WaitEntry {
  reason: string;
  since: number;
  handoffSeq: number;
  /** Consecutive `clear` probe results; the watcher resumes only at 2. */
  clears: number;
  /** The origin of the turn that created the wait; continuations keep it. */
  origin: Origin;
}

const waits = new Map<string, WaitEntry>();

interface Watcher {
  timer: NodeJS.Timeout;
}
const watchers = new Map<string, Watcher>();

export function captchaAwaiting(botId: string): { reason: string; since: number } | null {
  const w = waits.get(botId);
  return w ? { reason: w.reason, since: w.since } : null;
}

function stopWatcher(botId: string) {
  const w = watchers.get(botId);
  if (w) clearTimeout(w.timer);
  watchers.delete(botId);
}

export function clearCaptchaWait(botId: string): void {
  waits.delete(botId);
  stopWatcher(botId);
}

/** Clear the waiting badge unless a turn is running (the turn's `finally` restores it). */
function settleLive(botId: string) {
  if (!getLive(botId).isRunning) setLive(botId, { awaiting: null });
}

/** Post the handoff message, mark the bot as waiting on the user, and (for page checks) start the watcher. */
export async function handOff(ctx: ToolCtx, what: string, page?: Captcha): Promise<string> {
  // A login wait that is open, or opened since this call started, owns the screen: no handoff row
  // (it would carry what the browser showed just before the sign-in) and no watcher.
  const covered = typeof ctx.callStartedAt === 'number' ? loginWaitSince(ctx.userId, ctx.callStartedAt) : openLoginWait(ctx.userId);
  if (covered) return '';
  const { botId } = ctx;
  const host = page ? pageHost(page.url) : '';
  const text =
    `🧩 I've hit ${what}${page && host ? ` on ${host}` : ''} and won't try to get past it myself. ` +
    `Please solve it on my screen: ${screenLink(botId)}` +
    `${page ? "\nI'll carry on by myself once it's gone." : "\nReply here when it's done and I'll carry on."}`;
  const row = appendRow(botId, 'message', { type: 'message', role: 'assistant', text, ...(ctx.origin === 'user' ? {} : { origin: ctx.origin }) });
  const bot = getBotRow(botId);
  const reason = `Solve the check on ${bot?.name ?? botId}'s screen`;
  const since = now();
  waits.set(botId, { reason, since, handoffSeq: row.seq, clears: 0, origin: ctx.origin });
  setLive(botId, { awaiting: { reason, since } });
  if (page) startWatcher(ctx, host);
  return text;
}

function startWatcher(ctx: ToolCtx, host: string) {
  const { botId } = ctx;
  stopWatcher(botId);
  const w: Watcher = { timer: undefined as unknown as NodeJS.Timeout };
  const step = () => {
    void captchaTick(ctx, host).then((again) => {
      if (!again || watchers.get(botId) !== w) return;
      w.timer = setTimeout(step, 3000);
      w.timer.unref();
    });
  };
  w.timer = setTimeout(step, 3000);
  w.timer.unref();
  watchers.set(botId, w);
}

function userWroteSince(botId: string, seq: number): boolean {
  const b = getBotRow(botId);
  if (!b) return false;
  return !!db
    .prepare(
      "SELECT 1 FROM rows WHERE bot_id=? AND generation=? AND kind='message' AND json_extract(body,'$.role')='user' AND json_extract(body,'$.from') IS NULL AND seq>? LIMIT 1",
    )
    .get(botId, b.generation, seq);
}

/** Watcher enqueue seam; tests replace it to count system messages. Pass null to restore. */
function defaultEnqueueSystem(botId: string, text: string, origin: Origin) {
  void enqueue(botId, { type: 'system', text, origin, continuation: origin !== 'user' });
}
let enqueueSystem: (botId: string, text: string, origin: Origin) => void = defaultEnqueueSystem;
export function setCaptchaEnqueueForTest(fn: ((botId: string, text: string, origin: Origin) => void) | null): void {
  enqueueSystem = fn ?? defaultEnqueueSystem;
}

/** One watcher pass. Returns true while the bot should keep polling. Exported for tests. */
export async function captchaTick(ctx: ToolCtx, host: string): Promise<boolean> {
  const { botId, userId } = ctx;
  const entry = waits.get(botId);
  if (!entry) return false;
  // Never wake a computer or touch a deleted bot: stop quietly.
  if (!getBotRow(botId) || computerState(userId).status !== 'running') {
    clearCaptchaWait(botId);
    settleLive(botId);
    return false;
  }
  // The user is signing in on the computer: drop the watcher so the browser is never probed mid sign-in.
  if (openLoginWait(userId)) {
    clearCaptchaWait(botId);
    settleLive(botId);
    return false;
  }
  if (userWroteSince(botId, entry.handoffSeq)) {
    clearCaptchaWait(botId);
    settleLive(botId);
    return false;
  }
  const probe = await probePage(ctx);
  // The user may have written, or a new handoff may have replaced the entry, while the check ran.
  if (waits.get(botId) !== entry) return false;
  if (probe.state === 'clear') {
    entry.clears += 1;
    if (entry.clears >= 2) {
      // Take the wait's origin before clearing it, so a self turn resumes as self even after the entry is gone.
      const origin = entry.origin;
      clearCaptchaWait(botId);
      settleLive(botId);
      enqueueSystem(botId, `The check on ${host || 'the page'} is gone. Take a screenshot and continue the task.`, origin);
      return false;
    }
  } else {
    entry.clears = 0; // a captcha or an unknown check breaks the consecutive-clear streak
  }
  if (Date.now() - entry.since >= env.captchaWaitMin * 60_000) {
    const origin = entry.origin;
    clearCaptchaWait(botId);
    settleLive(botId);
    enqueueSystem(botId, `The check on ${host || 'the page'} was not solved within ${env.captchaWaitMin} minutes. Don't try to solve or get around it; tell the user where you stopped.`, origin);
    return false;
  }
  return true;
}

function replaceText(res: ToolResult, text: string): ToolResult {
  if (!Array.isArray(res.output)) return { ...res, output: text };
  const out = res.output.map((p: any) => (p?.type === 'input_text' ? { ...p, text } : p));
  if (!out.some((p: any) => p?.type === 'input_text')) out.unshift({ type: 'input_text', text });
  return { ...res, output: out };
}

function appendText(res: ToolResult, note: string): ToolResult {
  if (!Array.isArray(res.output)) return { ...res, output: `${String(res.output)}${note}` };
  const i = res.output.findIndex((p: any) => p?.type === 'input_text');
  if (i < 0) return replaceText(res, note.trimStart());
  const out = [...res.output];
  out[i] = { ...out[i], text: `${String(out[i]?.text ?? '')}${note}` };
  return { ...res, output: out };
}

/**
 * After a computer action: if a page-level check appeared, give it a few seconds to clear by itself;
 * otherwise hand it to the user and end the turn. `retake` re-runs the screenshot so the image is current.
 */
export async function checkAfterAction(ctx: ToolCtx, result: ToolResult, retake: () => Promise<ToolResult>): Promise<ToolResult> {
  const found = await pageCaptcha(ctx);
  if (!found) return result;
  if (found.blocked) {
    // A block page has no puzzle: asking the user only stalls the run.
    return replaceText(
      await retake(),
      `This site blocked your browser outright (${found.kind}: a block page with nothing to solve). Do not ask the user about it; skip this site and continue with other shops or sources.`,
    );
  }
  const deadline = Date.now() + env.captchaAutopassSec * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (isTurnAborted(ctx.botId)) return result;
    if ((await probePage(ctx)).state === 'clear') {
      return appendText(await retake(), ` (A ${found.kind} appeared and cleared by itself.)`);
    }
  }
  // Retake before the handoff: nothing is awaited between handOff's login-wait check and the return,
  // so a wait that opens during the retake is seen and leaves no row and no watcher.
  const fresh = await retake();
  const asked = await handOff(ctx, `a ${found.kind}`, found);
  return {
    ...replaceText(
      fresh,
      `A ${found.kind} is on the page. I asked the user to solve it on your screen and sent them: "${asked}". Stop here and don't touch the screen; you'll be told when it's gone.`,
    ),
    endTurn: true,
  };
}
