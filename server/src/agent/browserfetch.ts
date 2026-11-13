import { screenFor } from '../computer.js';
import { orgo } from '../orgo.js';
import type { CdpFetchRequest, CdpFetchResponse } from '../provider-types.js';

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

type BrowserCtx = { userId?: string; botId?: string };

type BrowserReason = 'unavailable' | 'no_chrome' | 'captcha' | 'timeout' | 'unsafe_url' | 'error';

const REASONS: readonly BrowserReason[] = ['unavailable', 'no_chrome', 'captcha', 'timeout', 'unsafe_url', 'error'];

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(Math.trunc(v), lo), hi);
}

async function callBrowser(ctx: BrowserCtx | null | undefined, body: { mode: CdpFetchRequest['mode']; query?: string; url?: string; max_results?: number; max_chars?: number; time_range?: CdpFetchRequest['time_range'] }): Promise<BrowserOutcome<never>> {
  if (typeof ctx?.userId !== 'string' || ctx.userId === '' || typeof ctx?.botId !== 'string' || ctx.botId === '') {
    return { ok: false, reason: 'unavailable' };
  }
  if (typeof orgo.cdpFetch !== 'function') {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
    const res: CdpFetchResponse = await orgo.cdpFetch(computerId, screenId, { ...body, bot_id: ctx.botId });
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
