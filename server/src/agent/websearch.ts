import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';
import { env } from '../env.js';
import type { ToolCtx, ToolDef } from './tools.js';
import {
  MIN_SEARX_RESULTS,
  browserRead,
  browserSearch,
  looksBlocked,
  mergeResults,
  type BrowserOutcome,
  type SearchHit,
} from './browserfetch.js';
import { startPreread, prereadAnswers } from './preread.js';

/** True for any IPv4 quad (plain, mapped, compatible, NAT64 or 6to4 embedded) that must not be fetched. */
function blockedV4(a: number, b: number, c: number, d: number): boolean {
  if (a >= 224) return true; // multicast + reserved
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10
  if (a === 127) return true; // 127/8
  if (a === 169 && b === 254) return true; // 169.254/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15
  return false;
}

/** True when an address is private/loopback and must not be fetched. */
export function isBlockedAddress(ip: string): boolean {
  let addr = ip.trim();
  let family: 4 | 6;
  if (net.isIP(addr) === 4) {
    family = 4;
  } else if (addr.toLowerCase().startsWith('::ffff:') && net.isIP(addr) === 6) {
    addr = addr.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) {
      family = 4;
    } else if (net.isIP(addr) === 6) {
      family = 6;
    } else {
      return true;
    }
  } else if (net.isIP(addr) === 6) {
    family = 6;
  } else {
    return true;
  }
  if (family === 4) {
    const o = addr.split('.').map((p) => Number(p));
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return blockedV4(o[0], o[1], o[2], o[3]);
  }
  const groups = expandIpv6Groups(addr.toLowerCase());
  if (!groups) return true;
  if (groups.every((g) => g === 0)) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
  const first = (groups[0] * 0x10000 + groups[1]) >>> 0;
  if (first >= 0xfc000000 && first <= 0xfdffffffff) return true; // fc00::/7
  if (first >= 0xfe800000 && first <= 0xfebfffffff) return true; // fe80::/10
  if (first >= 0xff000000) return true; // ff00::/8
  if (first === 0) {
    // IPv4-compatible ::a.b.c.d
    return blockedV4(groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff);
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    // NAT64 64:ff9b::/96
    return blockedV4(groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff);
  }
  if (groups[0] === 0x2002) {
    // 6to4 2002::/16: the embedded IPv4 address is in groups 1 and 2
    return blockedV4((groups[1] >> 8) & 0xff, groups[1] & 0xff, (groups[2] >> 8) & 0xff, groups[2] & 0xff);
  }
  return false;
}

/** Expand an IPv6 address into its eight 16-bit groups; null when unparseable. */
function expandIpv6Groups(addr: string): number[] | null {
  const parts = addr.split('::');
  if (parts.length > 2) return null;
  const parse = (s: string): number[] | null => {
    if (s === '') return [];
    const gs = s.split(':');
    if (gs.some((g) => g === '' || !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return gs.map((g) => parseInt(g, 16));
  };
  if (parts.length === 1) {
    const g = parse(addr);
    return g && g.length === 8 ? g : null;
  }
  const head = parts[0] === '' ? [] : parse(parts[0]);
  const tail = parts[1] === '' ? [] : parse(parts[1]);
  if (!head || !tail || head.length + tail.length > 7) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeEntities(s: string): string {
  return s.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi,
    (m, ent: string) => {
      if (ent[0] === '#') {
        const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
        return m;
      }
      return NAMED_ENTITIES[ent.toLowerCase()] ?? m;
    },
  );
}

const BLOCKED_TAGS = 'script|style|noscript|svg|head';
const BLOCK_RE = new RegExp(`<(${BLOCKED_TAGS})(?:[^>]*)>[\\s\\S]*?<\\/\\1>`, 'gi');
const BREAK_RE = /<\/?(?:br|p|div|li|h[1-6]|tr)(?:\s[^>]*)?\/?>/gi;

/** Flatten HTML into a title and readable text. */
export function htmlToText(html: string): { title: string; text: string } {
  const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? decodeEntities(titleM[1]).replace(/\s+/g, ' ').trim() : '';
  let s = html;
  s = s.replace(BLOCK_RE, ' ');
  s = s.replace(BREAK_RE, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  const lines = s
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .map((l) => l.replace(/^[-*•▪·]{1,3}\s+/, ''));
  return { title, text: lines.join('\n') };
}

/** Parse a SearXNG JSON response into result records. */
export function parseSearxResults(body: unknown, max: number): { title: string; url: string; snippet: string }[] {
  const out: { title: string; url: string; snippet: string }[] = [];
  const results = (body as { results?: unknown })?.results;
  if (!Array.isArray(results) || !max) return out;
  const seen = new Set<string>();
  for (const r of results) {
    if (out.length >= max) break;
    if (!r || typeof r !== 'object') continue;
    const rec = r as Record<string, unknown>;
    const url = typeof rec.url === 'string' ? rec.url : '';
    if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const title = typeof rec.title === 'string' && rec.title !== '' ? rec.title : url;
    const snippet = typeof rec.content === 'string' ? rec.content.trim().slice(0, 300) : '';
    out.push({ title, url, snippet });
  }
  return out;
}

let webFetch: typeof fetch | null = null;

/** Override the fetch used for web requests (tests); null restores the default. */
export function setWebFetch(f: typeof fetch | null): void {
  webFetch = f;
}

interface BrowserSeam {
  browserSearch?: typeof browserSearch;
  browserRead?: typeof browserRead;
}

let testBrowser: BrowserSeam | null = null;

/** Replace the browser fallbacks (tests); null restores the real ones. */
export function setBrowserForTests(b: BrowserSeam | null): void {
  testBrowser = b;
}

async function callBrowserSearch(
  ctx: ToolCtx,
  query: string,
  max: number,
  timeRange?: TimeRange,
): Promise<BrowserOutcome<SearchHit[]>> {
  try {
    return await (testBrowser?.browserSearch ?? browserSearch)(ctx, query, max, timeRange);
  } catch {
    return { ok: false, reason: 'error' };
  }
}

async function callBrowserRead(
  ctx: ToolCtx,
  url: string,
  maxChars: number,
): Promise<BrowserOutcome<{ title: string; url: string; text: string }>> {
  try {
    return await (testBrowser?.browserRead ?? browserRead)(ctx, url, maxChars);
  } catch {
    return { ok: false, reason: 'error' };
  }
}

const SEARCH_CAPTCHA_NOTE =
  'Google showed a bot check, so only partial results are available. Use open_browser if you need more.';

function clampInt(v: unknown, d: number, lo: number, hi: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : d;
  return Math.min(Math.max(n, lo), hi);
}

type TimeRange = 'day' | 'month' | 'year';

function validTimeRange(v: unknown): TimeRange | undefined {
  return v === 'day' || v === 'month' || v === 'year' ? v : undefined;
}

type SearxOutcome = { results: SearchHit[] } | { error: string };

export const SERPER_URL = 'https://google.serper.dev/search';
const SERPER_TBS: Record<TimeRange, string> = { day: 'qdr:d', month: 'qdr:m', year: 'qdr:y' };

/** Google results through Serper.dev (paid API): organic hits as SearchHits, or an error to fall back on. */
async function serperSearch(query: string, max: number, timeRange?: TimeRange): Promise<SearxOutcome> {
  const body: Record<string, unknown> = { q: query, num: max };
  if (env.searchCountry) body.gl = env.searchCountry;
  if (timeRange) body.tbs = SERPER_TBS[timeRange];
  let res: Response;
  try {
    res = await (webFetch ?? fetch)(SERPER_URL, {
      method: 'POST',
      headers: { 'X-API-KEY': env.serperKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e: any) {
    return { error: `Serper failed: ${e?.message ?? e}` };
  }
  if (!res.ok) return { error: `Serper failed: ${res.status}` };
  let json: any;
  try {
    json = await res.json();
  } catch (e: any) {
    return { error: `Serper failed: ${e?.message ?? e}` };
  }
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(json?.organic) ? json.organic : []) {
    const link = typeof r?.link === 'string' ? r.link.trim() : '';
    if (!/^https?:\/\//i.test(link) || seen.has(link)) continue;
    seen.add(link);
    out.push({ title: typeof r.title === 'string' ? r.title : '', url: link, snippet: typeof r.snippet === 'string' ? r.snippet : '' });
    if (out.length >= max) break;
  }
  return { results: out };
}

async function searxSearch(query: string, max: number, timeRange?: TimeRange, timeoutMs = 15000): Promise<SearxOutcome> {
  const tr = timeRange ? `&time_range=${timeRange}` : '';
  const url = `${env.searxngUrl}/search?q=${encodeURIComponent(query)}&format=json&safesearch=0${tr}`;
  let res: Response;
  try {
    res = await (webFetch ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e: any) {
    return { error: `Search failed: ${e?.message ?? e}` };
  }
  if (!res.ok) return { error: `Search failed: ${res.status}` };
  let json: unknown;
  try {
    json = await res.json();
  } catch (e: any) {
    return { error: `Search failed: ${e?.message ?? e}` };
  }
  return { results: parseSearxResults(json, max) };
}

/** Web results for a link lookup (meeting notes); [] when SearXNG is off or the search failed. */
export async function searchLinks(query: string, max: number, timeoutMs = 10_000): Promise<{ title: string; url: string; snippet: string }[]> {
  if (!env.searxngUrl) return [];
  const r = await searxSearch(query, max, undefined, timeoutMs);
  return 'results' in r ? r.results : [];
}

type HitWithPage = SearchHit & { page?: { summary?: string; price?: string; shipping?: string; stock?: string; matches?: false } };

async function withPageAnswers(ctx: ToolCtx, hits: SearchHit[]): Promise<HitWithPage[]> {
  const answers = await prereadAnswers(ctx.userId, hits.map((h) => h.url), env.readerPrereadWaitSec * 1000);
  return hits.map((h) => {
    const f = answers.get(h.url);
    if (!f) return h;
    const summary = typeof f.summary === 'string' ? f.summary : '';
    const price = typeof f.price === 'string' ? f.price : '';
    const shipping = typeof f.shipping === 'string' ? f.shipping : '';
    const stock = typeof f.stock === 'string' ? f.stock : '';
    if (!summary && !price && !shipping && !stock) return h;
    const page: NonNullable<HitWithPage['page']> = {};
    if (summary) page.summary = summary;
    if (price) page.price = price;
    if (shipping) page.shipping = shipping;
    if (stock) page.stock = stock;
    // The reader judged the page against the user's request: say so when it does not fit, rather than hiding it.
    if (f.relevant === false) page.matches = false;
    return { ...h, page };
  });
}

const searchWeb: ToolDef = {
  name: 'search_web',
  description:
    'Search the web. Returns titles, URLs and snippets; thin results are topped up from Google through your own browser automatically. Open a result with read_webpage (or open_browser when you need to interact with the page).',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      max_results: { type: 'integer', minimum: 1, maximum: 10 },
      time_range: { type: 'string', enum: ['day', 'month', 'year'] },
    },
    required: ['query'],
    additionalProperties: false,
  },
  activity: 'searching_web',
  label: 'Searching the web',
  impl: async (a, ctx) => {
    const max = clampInt(a.max_results, 5, 1, 10);
    const timeRange = validTimeRange(a.time_range);
    if (env.serperKey) {
      const s = await serperSearch(String(a.query), max, timeRange);
      // Serper errors or empty answers fall through to SearXNG and the browser, as before.
      if ('results' in s && s.results.length > 0) {
        startPreread(ctx, s.results.map((h) => h.url), String(a.query));
        return { output: JSON.stringify({ results: await withPageAnswers(ctx, s.results) }), summary: `${s.results.length} results` };
      }
    }
    const searx = await searxSearch(String(a.query), max, timeRange);
    const results: SearchHit[] = 'results' in searx ? searx.results : [];
    const need = Math.min(MIN_SEARX_RESULTS, max);
    if ('results' in searx && results.length >= need) {
      startPreread(ctx, results.map((h) => h.url), String(a.query));
      return { output: JSON.stringify({ results: await withPageAnswers(ctx, results) }), summary: `${results.length} results` };
    }
    const b = await callBrowserSearch(ctx, String(a.query), max, timeRange);
    if (b.ok && b.value.length > 0) {
      const merged = mergeResults(results, b.value, max);
      startPreread(ctx, merged.map((h) => h.url), String(a.query));
      return { output: JSON.stringify({ results: await withPageAnswers(ctx, merged) }), summary: `${merged.length} results (Google)` };
    }
    if ('error' in searx) {
      const note = !b.ok && b.reason === 'captcha' ? `\n${SEARCH_CAPTCHA_NOTE}` : '';
      return { output: `${searx.error}${note}`, summary: 'Search failed' };
    }
    if (!b.ok && b.reason === 'captcha') {
      startPreread(ctx, results.map((h) => h.url), String(a.query));
      return { output: JSON.stringify({ results: await withPageAnswers(ctx, results), note: SEARCH_CAPTCHA_NOTE }), summary: `${results.length} results` };
    }
    startPreread(ctx, results.map((h) => h.url), String(a.query));
    return { output: JSON.stringify({ results: await withPageAnswers(ctx, results) }), summary: `${results.length} results` };
  },
};

type LookupFn = (host: string) => Promise<{ address: string; family: number }[]>;

let testLookup: LookupFn | null = null;
let allowPrivateHosts: string[] | null = null;

/** Replace the DNS lookup used by the SSRF guard (tests); null restores the real one. */
export function setLookupForTests(fn: LookupFn | null): void {
  testLookup = fn;
}

/** Treat the listed hostnames as public for the guard (tests only). */
export function setAllowPrivateForTests(hosts: string[] | null): void {
  allowPrivateHosts = hosts;
}

function resolveHost(host: string): Promise<{ address: string; family: number }[]> {
  if (testLookup) return testLookup(host);
  return new Promise((resolve, reject) => {
    dns.lookup(host, { all: true }, (err, addrs) => {
      if (err) reject(err);
      else resolve(addrs.map((a) => ({ address: a.address, family: a.family })));
    });
  });
}

async function validateHost(host: string): Promise<{ address: string; family: number }[]> {
  let addrs: { address: string; family: number }[];
  try {
    addrs = await resolveHost(host);
  } catch (e: any) {
    throw new Error(`DNS lookup failed: ${e?.message ?? e}`);
  }
  if (!addrs.length) throw new Error('DNS lookup returned no addresses');
  if (allowPrivateHosts && allowPrivateHosts.includes(host)) return addrs;
  for (const a of addrs) {
    if (isBlockedAddress(a.address)) throw new Error(`Refused: ${host} resolves to a private address`);
  }
  return addrs;
}

function makeGuardedLookup(host: string): net.LookupFunction {
  return (_hostname, options, callback) => {
    const all = (options as { all?: boolean }).all === true;
    validateHost(host)
      .then((addrs) => {
        if (all) callback(null, addrs.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, addrs[0].address, addrs[0].family);
      })
      .catch((e) => callback(e as NodeJS.ErrnoException, undefined as unknown as string, 0));
  };
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_BODY = 3 * 1024 * 1024;

/** Chrome 157 on Linux request headers: bots-hostile sites reject the old reader UA. */
export const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Sec-CH-UA': '"Google Chrome";v="157", "Chromium";v="157", "Not=A?Brand";v="24"',
  'Sec-CH-UA-Mobile': '?0',
  'Sec-CH-UA-Platform': '"Linux"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

let pageDeadlineMs: number | null = null;

/** Override the page-fetch deadline (tests); null restores 20000 ms. */
export function setPageDeadlineForTests(ms: number | null): void {
  pageDeadlineMs = ms;
}

interface PagePart {
  code: number;
  location?: string;
  contentType: string;
  body: Buffer;
  truncated: boolean;
}

function oneHop(u: URL, deadline: number): Promise<PagePart> {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const guarded = makeGuardedLookup(u.hostname);
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const settle = (fn: () => void) => {
      if (settled) return false;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
      return true;
    };
    const req = lib.request(
      u,
      {
        method: 'GET',
        agent: false,
        lookup: guarded,
        timeout: Math.max(1, deadline - Date.now()),
        headers: BROWSER_HEADERS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          settle(() => resolve({ code: status, location: res.headers.location, contentType: '', body: Buffer.alloc(0), truncated: false }));
          return;
        }
        if (status !== 200) {
          res.resume();
          settle(() => resolve({ code: status, location: undefined, contentType: res.headers['content-type'] ?? '', body: Buffer.alloc(0), truncated: false }));
          return;
        }
        const enc = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
        let src: Readable = res;
        if (enc === 'gzip' || enc === 'x-gzip') src = res.pipe(zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
        else if (enc === 'deflate') src = res.pipe(zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
        else if (enc === 'br') src = res.pipe(zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }));
        else if (enc !== '' && enc !== 'identity') {
          res.resume();
          settle(() => reject(new Error(`unsupported content-encoding ${enc}`)));
          return;
        }
        const contentType = res.headers['content-type'] ?? '';
        const chunks: Buffer[] = [];
        let size = 0;
        src.on('data', (d: Buffer) => {
          if (settled) return;
          size += d.length;
          if (size > MAX_BODY) {
            src.destroy();
            res.destroy();
            settle(() => resolve({ code: status, contentType, body: Buffer.concat(chunks).subarray(0, MAX_BODY), truncated: true }));
          } else {
            chunks.push(d);
          }
        });
        src.on('end', () => {
          settle(() => resolve({ code: status, contentType, body: Buffer.concat(chunks), truncated: false }));
        });
        src.on('error', (e) => {
          settle(() => reject(e));
        });
        if (src !== res) {
          res.on('error', (e) => {
            settle(() => reject(e));
          });
        }
      },
    );
    timer = setTimeout(() => {
      settle(() => {
        reject(new Error('timed out'));
        req.destroy(new Error('timed out'));
      });
    }, Math.max(1, deadline - Date.now()));
    timer.unref();
    req.on('error', (e) => {
      settle(() => reject(e));
    });
    req.end();
  });
}

interface PageFetchResult {
  output: string;
  summary: string;
  blocked: boolean;
  status: number | null;
  finalUrl: string | null;
  isHtml: boolean;
}

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const BLOCKISH_NETWORK = /ECONNRESET|socket hang up|timed out|EPROTO|ECONNABORTED/i;

function isHtmlType(type: string): boolean {
  return type === '' || HTML_TYPES.has(type);
}

/** Fetch a page like fetchPage but report the final status, URL and whether it looks bot-blocked. */
export async function fetchPageDetailed(url: string, maxChars: number): Promise<PageFetchResult> {
  let lastStatus: number | null = null;
  let lastUrl: string | null = null;
  const refuse = (reason: string): PageFetchResult => ({
    output: reason,
    summary: 'Could not read page',
    blocked: false,
    status: lastStatus,
    finalUrl: lastUrl,
    isHtml: false,
  });
  const fail = (reason: string, blocked = false, isHtml = false): PageFetchResult => ({
    output: `Could not read ${url}: ${reason}`,
    summary: 'Could not read page',
    blocked,
    status: lastStatus,
    finalUrl: lastUrl,
    isHtml,
  });
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return refuse(`Refused: ${url} is not a valid http(s) URL`);
  }
  const deadline = Date.now() + (pageDeadlineMs ?? 20000);
  let hops = 0;
  while (true) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      return refuse(`Refused: unsupported protocol ${current.protocol}`);
    }
    if (current.username || current.password) {
      return refuse('Refused: URLs with embedded credentials are not allowed');
    }
    let host = current.hostname;
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (net.isIP(host) !== 0 && isBlockedAddress(host)) {
      return refuse(`Refused: ${host} is a private or reserved address`);
    }
    lastUrl = current.href;
    let part: PagePart;
    try {
      part = await oneHop(current, deadline);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.startsWith('Refused:')) return refuse(msg);
      return fail(msg, BLOCKISH_NETWORK.test(msg));
    }
    lastStatus = part.code;
    if (REDIRECT_CODES.has(part.code)) {
      hops += 1;
      if (!part.location) return fail(`redirect without Location (status ${part.code})`);
      if (hops > 5) return fail('too many redirects');
      try {
        current = new URL(part.location, current);
      } catch {
        return fail('bad redirect location');
      }
      continue;
    }
    const type = (part.contentType.split(';')[0] ?? '').trim().toLowerCase();
    if (part.code !== 200) {
      const html = isHtmlType(type);
      return fail(`server responded with status ${part.code}`, html && looksBlocked(part.code, ''), html);
    }
    if (HTML_TYPES.has(type)) {
      const parsed = htmlToText(part.body.toString('utf8'));
      let text = part.truncated ? parsed.text + '\n[truncated]' : parsed.text;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[truncated]';
      return {
        output: `Title: ${parsed.title}\nURL: ${current.href}\n\n${text}`,
        summary: host,
        blocked: looksBlocked(200, parsed.text),
        status: part.code,
        finalUrl: current.href,
        isHtml: true,
      };
    }
    if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml') {
      const decoded = new TextDecoder('utf-8', { fatal: false }).decode(part.body);
      let text = part.truncated ? decoded + '\n[truncated]' : decoded;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[truncated]';
      return { output: `URL: ${current.href}\n\n${text}`, summary: host, blocked: false, status: part.code, finalUrl: current.href, isHtml: false };
    }
    return fail(`Unsupported content type ${type || 'unknown'}`);
  }
}

/** Fetch a public web page and return readable text (SSRF-guarded, redirects re-validated). */
export async function fetchPage(url: string, maxChars: number): Promise<{ output: string; summary: string }> {
  const r = await fetchPageDetailed(url, maxChars);
  return { output: r.output, summary: r.summary };
}

const READ_CAPTCHA_NOTE =
  '\nThe site showed a bot check even in the browser. Open it with open_browser and call request_captcha_help if a check shows.';

function hostOf(u: string): string | null {
  try {
    return new URL(u).hostname;
  } catch {
    return null;
  }
}

const readWebpage: ToolDef = {
  name: 'read_webpage',
  description:
    'Fetch a web page and return its readable text (no JavaScript). Sites that block plain fetches are read through your own browser automatically, so prefer this over clicking through pages. Use open_browser for pages that need a login or interaction.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      max_chars: { type: 'integer', minimum: 1000, maximum: 60000 },
    },
    required: ['url'],
    additionalProperties: false,
  },
  activity: 'reading_web',
  label: 'Reading a page',
  impl: async (a, ctx) => {
    const maxChars = clampInt(a.max_chars, 20000, 1000, 60000);
    const r = await fetchPageDetailed(String(a.url), maxChars);
    if (!r.blocked || !(r.isHtml || r.status === null) || !r.finalUrl) return { output: r.output, summary: r.summary };
    const b = await callBrowserRead(ctx, r.finalUrl, maxChars);
    if (b.ok) {
      let text = b.value.text;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[truncated]';
      const url = b.value.url !== '' ? b.value.url : r.finalUrl;
      const host = hostOf(url) ?? hostOf(r.finalUrl) ?? '';
      return { output: `Title: ${b.value.title}\nURL: ${url}\n\n${text}`, summary: `${host} (browser)` };
    }
    const note = b.reason === 'captcha' ? READ_CAPTCHA_NOTE : '';
    return { output: `${r.output}${note}`, summary: r.summary };
  },
};

/** Web search tools appended to the agent's tool list (empty when SearXNG is off). */
export const WEB_TOOLS: ToolDef[] = env.searxngUrl ? [searchWeb, readWebpage] : [];
