import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { env } from '../env.js';
import type { ToolDef } from './tools.js';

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

function clampInt(v: unknown, d: number, lo: number, hi: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : d;
  return Math.min(Math.max(n, lo), hi);
}

const searchWeb: ToolDef = {
  name: 'search_web',
  description:
    'Search the web. Returns titles, URLs and snippets; open a result with read_webpage (or open_browser when you need to interact with the page).',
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
  impl: async (a) => {
    const max = clampInt(a.max_results, 5, 1, 10);
    const tr = a.time_range === 'day' || a.time_range === 'month' || a.time_range === 'year' ? `&time_range=${a.time_range}` : '';
    const url = `${env.searxngUrl}/search?q=${encodeURIComponent(String(a.query))}&format=json&safesearch=0${tr}`;
    let res: Response;
    try {
      res = await (webFetch ?? fetch)(url, { signal: AbortSignal.timeout(15000) });
    } catch (e: any) {
      return { output: `Search failed: ${e?.message ?? e}`, summary: 'Search failed' };
    }
    if (!res.ok) return { output: `Search failed: ${res.status}`, summary: 'Search failed' };
    let json: unknown;
    try {
      json = await res.json();
    } catch (e: any) {
      return { output: `Search failed: ${e?.message ?? e}`, summary: 'Search failed' };
    }
    const results = parseSearxResults(json, max);
    return { output: JSON.stringify({ results }), summary: `${results.length} results` };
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
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; GrokbotReader/1.0)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Encoding': 'identity',
        },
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
          settle(() => resolve({ code: status, location: undefined, contentType: '', body: Buffer.alloc(0), truncated: false }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => {
          if (settled) return;
          size += d.length;
          if (size > MAX_BODY) {
            res.destroy();
            settle(() => resolve({ code: status, contentType: res.headers['content-type'] ?? '', body: Buffer.concat(chunks).subarray(0, MAX_BODY), truncated: true }));
          } else {
            chunks.push(d);
          }
        });
        res.on('end', () => {
          settle(() => resolve({ code: status, contentType: res.headers['content-type'] ?? '', body: Buffer.concat(chunks), truncated: false }));
        });
        res.on('error', (e) => {
          settle(() => reject(e));
        });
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

/** Fetch a public web page and return readable text (SSRF-guarded, redirects re-validated). */
export async function fetchPage(url: string, maxChars: number): Promise<{ output: string; summary: string }> {
  const refuse = (reason: string): { output: string; summary: string } => ({ output: reason, summary: 'Could not read page' });
  const fail = (reason: string): { output: string; summary: string } => ({
    output: `Could not read ${url}: ${reason}`,
    summary: 'Could not read page',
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
    let part: PagePart;
    try {
      part = await oneHop(current, deadline);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.startsWith('Refused:')) return refuse(msg);
      return fail(msg);
    }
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
    if (part.code !== 200) return fail(`server responded with status ${part.code}`);
    const type = (part.contentType.split(';')[0] ?? '').trim().toLowerCase();
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      const parsed = htmlToText(part.body.toString('utf8'));
      let text = part.truncated ? parsed.text + '\n[truncated]' : parsed.text;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[truncated]';
      return { output: `Title: ${parsed.title}\nURL: ${current.href}\n\n${text}`, summary: host };
    }
    if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml') {
      const decoded = new TextDecoder('utf-8', { fatal: false }).decode(part.body);
      let text = part.truncated ? decoded + '\n[truncated]' : decoded;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n[truncated]';
      return { output: `URL: ${current.href}\n\n${text}`, summary: host };
    }
    return fail(`Unsupported content type ${type || 'unknown'}`);
  }
}

const readWebpage: ToolDef = {
  name: 'read_webpage',
  description:
    'Fetch a public web page and return its readable text (no JavaScript). Use open_browser for pages that need a login or scripts.',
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
  impl: async (a) => {
    const maxChars = clampInt(a.max_chars, 20000, 1000, 60000);
    return fetchPage(String(a.url), maxChars);
  },
};

/** Web search tools appended to the agent's tool list (empty when SearXNG is off). */
export const WEB_TOOLS: ToolDef[] = env.searxngUrl ? [searchWeb, readWebpage] : [];
