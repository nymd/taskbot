import { env } from '../env.js';
import { listRows } from '../store.js';
import type { MessageBody } from '../types.js';
import type { ToolCtx } from './tools.js';
import type { PageFinding } from './readpages.js';
import { readPagesEnabled, readPagesDeps, okFinding, titleOf, bodyOf } from './readpages.js';

/** How long a pre-read answer may still be reused by read_pages. */
export const PREREAD_TTL_MS = 600_000;
/** Most pre-read answers kept; the oldest are dropped first. */
export const PREREAD_MAX_ENTRIES = 200;

let clock: () => number = Date.now;

/** Replace the clock used for the TTL (tests); null restores Date.now. */
export function setPrereadClockForTests(fn: (() => number) | null): void {
  clock = fn ?? Date.now;
}

const entries = new Map<string, { at: number; promise: Promise<PageFinding | null> }>();
let inFlight = 0;

/** Drop every cached pre-read and the in-flight count (tests). */
export function resetPrereadForTests(): void {
  entries.clear();
  inFlight = 0;
}

/** The question asked of the reader for a pre-read: the user's own words plus the search query. */
export function prereadQuestion(userText: string, query: string): string {
  const q = query.trim().slice(0, 200);
  const u = userText.trim().slice(0, 300);
  if (!u) return `Search: "${q}". Give the product, size or variant, price, shipping and stock.`;
  return `The user asked: "${u}". Search: "${q}". Give the product, size or variant, price, shipping and stock.`;
}

function keyOf(userId: string, url: string): string {
  return `${userId}\n${url}`;
}

function live(key: string): { at: number; promise: Promise<PageFinding | null> } | undefined {
  const e = entries.get(key);
  if (!e) return undefined;
  if (clock() - e.at >= PREREAD_TTL_MS) {
    entries.delete(key);
    return undefined;
  }
  return e;
}

/** The newest user message the bot's user typed themselves (not a bot, routine or voice message). */
function userTextOf(botId: string): string {
  try {
    const rows = listRows(botId, { limit: 100 });
    for (let i = rows.length - 1; i >= 0; i--) {
      const body = rows[i].body as MessageBody;
      if (rows[i].kind !== 'message' || body.type !== 'message' || body.role !== 'user' || body.from) continue;
      return typeof body.text === 'string' ? body.text : '';
    }
  } catch {
    return '';
  }
  return '';
}

/** Plain fetch plus the reader only; null when the page is not readable that way. Never rejects. */
async function readOnePreread(url: string, q: string): Promise<PageFinding | null> {
  const deps = readPagesDeps();
  try {
    const r = await deps.fetchPage(url, env.readerPageChars);
    if (r.blocked) return null;
    if (!(r.status === 200 && !r.output.startsWith('Could not read') && !r.output.startsWith('Refused'))) return null;
    const res = await deps.extract(q, { url: r.finalUrl ?? url, title: titleOf(r.output), text: bodyOf(r.output) });
    if (res.unreadable) return null;
    return okFinding(url, 'fetch', res);
  } catch {
    return null;
  }
}

/** Start reading the top search results on the reader in the background; how many were started. */
export function startPreread(ctx: ToolCtx, urls: string[], query: string): number {
  let started = 0;
  try {
    if (!readPagesEnabled() || env.readerPreread <= 0) return 0;
    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const u of urls) {
      const s = String(u).trim();
      if (!s || seen.has(s)) continue;
      let protocol: string;
      try {
        protocol = new URL(s).protocol;
      } catch {
        continue;
      }
      if (protocol !== 'http:' && protocol !== 'https:') continue;
      seen.add(s);
      candidates.push(s);
      if (candidates.length >= env.readerPreread) break;
    }
    const q = prereadQuestion(userTextOf(ctx.botId), query);
    for (const url of candidates) {
      const key = keyOf(ctx.userId, url);
      if (live(key)) continue;
      if (inFlight >= 4 * env.readerConcurrency) break;
      inFlight++;
      const promise = readOnePreread(url, q).catch(() => null).finally(() => {
        inFlight--;
      });
      entries.set(key, { at: clock(), promise });
      while (entries.size > PREREAD_MAX_ENTRIES) {
        const oldest = entries.keys().next().value as string;
        entries.delete(oldest);
      }
      started++;
    }
  } catch {
    return started;
  }
  return started;
}

/** A live pre-read of this URL for this user; the entry stays for other calls. Null when there is none. */
export function takePreread(userId: string, url: string): Promise<PageFinding | null> | null {
  const e = live(keyOf(userId, url));
  return e ? e.promise : null;
}

/** Wait up to waitMs for the pre-reads of these URLs; readable findings (relevant or not) keyed by the URL as passed in. */
export async function prereadAnswers(userId: string, urls: string[], waitMs: number): Promise<Map<string, PageFinding>> {
  const map = new Map<string, PageFinding>();
  try {
    if (!readPagesEnabled() || env.readerPreread <= 0 || waitMs <= 0) return map;
    const seen = new Set<string>();
    const pending: Promise<void>[] = [];
    for (const url of urls) {
      const trimmed = String(url).trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      const p = takePreread(userId, trimmed);
      if (!p) continue;
      pending.push(p.then((f) => { if (f && f.ok) map.set(url, f); }));
    }
    if (pending.length === 0) return map;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
    await Promise.race([Promise.all(pending), timeout]);
    if (timer) clearTimeout(timer);
  } catch {
    return map;
  }
  return map;
}
