import { db } from '../db.js';
import { screenFor } from '../computer.js';
import { computers } from '../desktop/provider.js';
import type { CdpFetchRequest, CdpFetchResponse } from '../computer-types.js';

/** SearXNG results below this count (or blocked text) trigger a browser-backed fetch. */
export const MIN_SEARX_RESULTS = 3;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type BrowserOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'unavailable' | 'no_chrome' | 'captcha' | 'timeout' | 'unsafe_url' | 'error'; detail?: string };

type BrowserCtx = { userId?: string; botId?: string; origin?: string };

type BrowserReason = 'unavailable' | 'no_chrome' | 'captcha' | 'timeout' | 'unsafe_url' | 'error';

const REASONS: readonly BrowserReason[] = ['unavailable', 'no_chrome', 'captcha', 'timeout', 'unsafe_url', 'error'];

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(Math.trunc(v), lo), hi);
}

const DEFAULT_BROWSER_TIMEOUT_MS = 50_000;
let browserTimeoutMs = DEFAULT_BROWSER_TIMEOUT_MS;

/** Override the whole-call timeout for tests; pass null to restore the default. */
export function setBrowserTimeoutForTests(ms: number | null): void {
  browserTimeoutMs = typeof ms === 'number' && ms >= 0 ? ms : DEFAULT_BROWSER_TIMEOUT_MS;
}

const BROWSER_TIMEOUT = Symbol('browser_timeout');

async function callBrowser(ctx: BrowserCtx | null | undefined, body: { mode: CdpFetchRequest['mode']; query?: string; url?: string; max_results?: number; max_chars?: number; time_range?: CdpFetchRequest['time_range'] }): Promise<BrowserOutcome<never>> {
  if (typeof ctx?.userId !== 'string' || ctx.userId === '' || typeof ctx?.botId !== 'string' || ctx.botId === '') {
    return { ok: false, reason: 'unavailable' };
  }
  // The bot's Chrome is logged in as the user; self-initiated work runs without approval.
  if (ctx.origin === 'self') {
    return { ok: false, reason: 'unavailable' };
  }
  // A task thread (or its helper) has no desktop to fall back to: reading stays headless.
  // Imported lazily: a static import would close websearch -> browserfetch -> task-threads -> loop -> tools -> websearch.
  const { isRestrictedBot } = await import('../task-threads.js');
  if (isRestrictedBot(ctx.botId)) {
    return { ok: false, reason: 'unavailable' };
  }
  if (typeof computers.cdpFetch !== 'function') {
    return { ok: false, reason: 'unavailable' };
  }
  // Never create a desktop just to search: require an existing computer row.
  // A suspended box is fine (screenFor wakes it); a missing/empty row is not.
  const comp = db.prepare('SELECT computer_id FROM computers WHERE user_id=?').get(ctx.userId) as any;
  if (!comp || !comp.computer_id) {
    return { ok: false, reason: 'unavailable' };
  }
  const userId = ctx.userId;
  const botId = ctx.botId;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async (): Promise<CdpFetchResponse> => {
      const { computerId, screenId } = await screenFor(userId, botId);
      return computers.cdpFetch!(computerId, screenId, { ...body, bot_id: botId });
    })();
    const guard = new Promise<typeof BROWSER_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(BROWSER_TIMEOUT), browserTimeoutMs);
    });
    const raced = await Promise.race([work, guard]);
    if (raced === BROWSER_TIMEOUT) {
      return { ok: false, reason: 'timeout' };
    }
    const res = raced;
    if (res && res.ok === true) {
      if (res.mode === 'search' && Array.isArray(res.results)) {
        const hits: SearchHit[] = [];
        for (const r of res.results) {
          if (!r || typeof r !== 'object') continue;
          const url = typeof r.url === 'string' ? r.url : '';
          if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
          const title = typeof r.title === 'string' && r.title !== '' ? r.title : url;
          const snippet = typeof r.snippet === 'string' ? r.snippet.slice(0, 300) : '';
          hits.push({ title, url, snippet });
        }
        return { ok: true, value: hits } as BrowserOutcome<never>;
      }
      if (res.mode === 'read') {
        const title = typeof res.title === 'string' ? res.title : '';
        const url = typeof res.url === 'string' ? res.url : '';
        const text = typeof res.text === 'string' ? res.text : '';
        return { ok: true, value: { title, url, text } } as BrowserOutcome<never>;
      }
      if (res.mode === 'shot') {
        const title = typeof res.title === 'string' ? res.title : '';
        const url = typeof res.url === 'string' ? res.url : '';
        const image = typeof res.image === 'string' ? res.image : '';
        if (image === '') return { ok: false, reason: 'error' };
        return { ok: true, value: { title, url, image: 'data:image/jpeg;base64,' + image } } as BrowserOutcome<never>;
      }
      return { ok: false, reason: 'error' };
    }
    if (res && res.ok === false) {
      const reason = (REASONS as readonly string[]).includes(res.reason) ? res.reason : 'error';
      const detail = typeof res.detail === 'string' && res.detail !== '' ? res.detail : undefined;
      return { ok: false, reason, detail };
    }
    return { ok: false, reason: 'error' };
  } catch (e: any) {
    return { ok: false, reason: 'unavailable', detail: String(e?.message ?? e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function browserSearch(
  ctx: BrowserCtx,
  query: string,
  max: number,
  timeRange?: 'day' | 'month' | 'year',
): Promise<BrowserOutcome<SearchHit[]>> {
  const body: { mode: 'search'; query: string; max_results: number; time_range?: CdpFetchRequest['time_range'] } = { mode: 'search', query, max_results: clampInt(max, 1, 10) };
  if (timeRange) body.time_range = timeRange;
  return callBrowser(ctx, body);
}

export async function browserRead(ctx: BrowserCtx, url: string, maxChars: number): Promise<BrowserOutcome<{ title: string; url: string; text: string }>> {
  return callBrowser(ctx, { mode: 'read', url, max_chars: clampInt(maxChars, 1000, 60000) });
}

/** Screenshot a page in a throwaway tab of the bot's Chrome. value.image is a data:image/jpeg;base64,... URL. */
export async function browserShot(ctx: BrowserCtx, url: string): Promise<BrowserOutcome<{ title: string; url: string; image: string }>> {
  return callBrowser(ctx, { mode: 'shot', url });
}

const BLOCK_STATUSES = new Set([401, 403, 406, 429, 503, 999]);

const BLOCK_PHRASES = [
  'access denied',
  'verify you are human',
  'unusual traffic',
  'just a moment',
  'enable javascript',
  'px-captcha',
  'captcha-delivery',
  'request blocked',
  'are you a robot',
  'pardon our interruption',
  'checking your browser',
];

/** True when the response looks like a bot-detection wall rather than a real page. */
export function looksBlocked(status: number | null, text: string): boolean {
  if (status !== null && status !== 200) return BLOCK_STATUSES.has(status);
  const trimmed = text.trim();
  if (trimmed.length < 200) return true;
  if (trimmed.length >= 3000) return false;
  const lower = trimmed.toLowerCase();
  return BLOCK_PHRASES.some((p) => lower.includes(p));
}

/** primary first, then non-duplicate extra entries, cut to max. */
export function mergeResults(primary: SearchHit[], extra: SearchHit[], max: number): SearchHit[] {
  const norm = (url: string): string => {
    const u = url.replace(/\/+$/, '');
    const i = u.indexOf('://');
    return i === -1 ? u.toLowerCase() : `${u.slice(0, i)}://${u.slice(i + 3).toLowerCase()}`;
  };
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const h of [...primary, ...extra]) {
    const key = norm(h.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
    if (out.length >= max) break;
  }
  return out;
}
