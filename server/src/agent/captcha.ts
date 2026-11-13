import { db, now } from '../db.js';
import { env } from '../env.js';
import { orgo } from '../orgo.js';
import { screenFor } from '../computer.js';
import { appendRow, getBotRow, getLive, setLive } from '../store.js';
import { enqueue } from './loop.js';
import type { ToolCtx, ToolResult } from './tools.js';

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title?: string;
}

export interface Captcha {
  kind: string;
  url: string;
}

/** The active page is the first `type === 'page'` target in Chrome's DevTools list. */
function activePage(targets: CdpTarget[]): CdpTarget | null {
  return targets.find((t) => t?.type === 'page') ?? null;
}

const GOOGLE_HOST = /^(www\.)?google\.[a-z0-9.-]+$/i;

/** Pure: classify the active page as a page-level bot check, or null for anything else. */
export function classifyTargets(targets: CdpTarget[]): Captcha | null {
  const page = Array.isArray(targets) ? activePage(targets) : null;
  if (!page) return null;
  const title = (page.title ?? '').trim();
  let host = '';
  let path = '';
  try {
    const u = new URL(page.url ?? '');
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } catch {
    host = '';
    path = '';
  }
  if (title === 'Just a moment...' || title === 'Just a moment…' || title.startsWith('Attention Required! | Cloudflare') || path.includes('/cdn-cgi/challenge-platform/')) {
    return { kind: 'Cloudflare check', url: page.url };
  }
  if (host && GOOGLE_HOST.test(host) && path.startsWith('/sorry/')) return { kind: "Google's unusual-traffic check", url: page.url };
  if (host.endsWith('captcha-delivery.com')) return { kind: 'DataDome check', url: page.url };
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

/** Read Chrome's DevTools target list on the bot's screen and classify the active page. Never throws. */
export async function pageCaptcha(ctx: ToolCtx): Promise<Captcha | null> {
  try {
    const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
    const r = await orgo.bash(
      computerId,
      screenId,
      `f=/root/grokbot/profiles/${ctx.botId}/DevToolsActivePort; if [ -f "$f" ]; then curl -s --max-time 1 "http://127.0.0.1:$(head -1 "$f")/json/list" || echo '[]'; else echo '[]'; fi`,
      5,
    );
    const targets = JSON.parse(((r?.output ?? '').trim() || '[]')) as CdpTarget[];
    return classifyTargets(Array.isArray(targets) ? targets : []);
  } catch {
    return null;
  }
}

interface WaitEntry {
  reason: string;
  since: number;
  handoffSeq: number;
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
  const { botId } = ctx;
  const host = page ? pageHost(page.url) : '';
  const text =
    `🧩 I've hit ${what}${page ? ` on ${host}` : ''} and won't try to get past it myself. ` +
    `Please solve it on my screen: ${screenLink(botId)}` +
    `${page ? "\nI'll carry on by myself once it's gone." : "\nReply here when it's done and I'll carry on."}`;
  const row = appendRow(botId, 'message', { type: 'message', role: 'assistant', text });
  const bot = getBotRow(botId);
  const reason = `Solve the check on ${bot?.name ?? botId}'s screen`;
  const since = now();
  waits.set(botId, { reason, since, handoffSeq: row.seq });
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
let enqueueSystem: (botId: string, text: string) => void = (botId, text) => void enqueue(botId, { type: 'system', text });
export function setCaptchaEnqueueForTest(fn: ((botId: string, text: string) => void) | null): void {
  enqueueSystem = fn ?? ((botId, text) => void enqueue(botId, { type: 'system', text }));
}

/** One watcher pass. Returns true while the bot should keep polling. Exported for tests. */
export async function captchaTick(ctx: ToolCtx, host: string): Promise<boolean> {
  const { botId } = ctx;
  const entry = waits.get(botId);
  if (!entry) return false;
  if (userWroteSince(botId, entry.handoffSeq)) {
    clearCaptchaWait(botId);
    settleLive(botId);
    return false;
  }
  const found = await pageCaptcha(ctx);
  // The user may have written, or a new handoff may have replaced the entry, while the check ran.
  if (waits.get(botId) !== entry) return false;
  if (!found) {
    clearCaptchaWait(botId);
    settleLive(botId);
    enqueueSystem(botId, `The check on ${host} is gone. Take a screenshot and continue the task.`);
    return false;
  }
  if (Date.now() - entry.since >= env.captchaWaitMin * 60_000) {
    clearCaptchaWait(botId);
    settleLive(botId);
    enqueueSystem(botId, `The check on ${host} was not solved within ${env.captchaWaitMin} minutes. Don't try to solve or get around it; tell the user where you stopped.`);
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
  const deadline = Date.now() + env.captchaAutopassSec * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!(await pageCaptcha(ctx))) {
      return appendText(await retake(), ` (A ${found.kind} appeared and cleared by itself.)`);
    }
  }
  const asked = await handOff(ctx, `a ${found.kind}`, found);
  const fresh = await retake();
  return {
    ...replaceText(
      fresh,
      `A ${found.kind} is on the page. I asked the user to solve it on your screen and sent them: "${asked}". Stop here and don't touch the screen; you'll be told when it's gone.`,
    ),
    endTurn: true,
  };
}
