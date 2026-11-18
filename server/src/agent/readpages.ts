import { env } from '../env.js';
import { now } from '../db.js';
import { setLive } from '../store.js';
import type { ToolCtx, ToolDef } from './tools.js';
import { fetchPageDetailed } from './websearch.js';
import { browserRead, browserShot } from './browserfetch.js';
import type { BrowserOutcome } from './browserfetch.js';
import { readerExtract } from './reader.js';
import type { PageSource, ReaderResult } from './reader.js';
import { takePreread } from './preread.js';

export interface PageFinding {
  url: string; ok: boolean; via: 'fetch' | 'browser' | 'screenshot' | 'none';
  relevant?: boolean; summary?: string; price?: string; shipping?: string; stock?: string; error?: string;
}
export interface ReadPagesDeps {
  fetchPage: typeof fetchPageDetailed; browserRead: typeof browserRead; browserShot: typeof browserShot;
  extract: typeof readerExtract;
}
export const READER_BROWSER_SLOTS = 2;
let testDeps: Partial<ReadPagesDeps> | null = null;
export function setReadPagesDepsForTests(d: Partial<ReadPagesDeps> | null): void { testDeps = d; }
export function readPagesEnabled(): boolean { return env.readerBaseUrl !== '' && env.searxngUrl !== ''; }

type Via = PageFinding['via'];

/** Per-user cap on simultaneous browser calls (read or shot) started by the reader; subagents share the user's single desktop. */
const browserLimiters = new Map<string, { active: number; queue: (() => void)[] }>();

function limiter(userId: string) {
  let l = browserLimiters.get(userId);
  if (!l) { l = { active: 0, queue: [] }; browserLimiters.set(userId, l); }
  return l;
}

async function acquireSlot(userId: string): Promise<void> {
  const l = limiter(userId);
  if (l.active < READER_BROWSER_SLOTS) { l.active++; return; }
  await new Promise<void>((resolve) => l.queue.push(resolve));
}

function releaseSlot(userId: string): void {
  const l = limiter(userId);
  const next = l.queue.shift();
  if (next) next();
  else l.active--;
}

export function firstLine(s: string, max: number): string {
  const nl = s.indexOf('\n');
  const line = nl === -1 ? s : s.slice(0, nl);
  return line.slice(0, max);
}

export function titleOf(output: string): string {
  const head = firstLine(output, output.length);
  return head.startsWith('Title: ') ? head.slice('Title: '.length) : '';
}

export function bodyOf(output: string): string {
  if (!output.startsWith('Title: ')) return output;
  const blank = output.indexOf('\n\n');
  return blank === -1 ? output : output.slice(blank + 2);
}

export function errMsg(e: any): string {
  return String(e?.message ?? e).slice(0, 120);
}

export function okFinding(url: string, via: Via, res: ReaderResult): PageFinding {
  const f: PageFinding = { url, ok: true, via, relevant: res.relevant, summary: res.summary };
  if (res.price) f.price = res.price;
  if (res.shipping) f.shipping = res.shipping;
  if (res.stock) f.stock = res.stock;
  return f;
}

export function readPagesDeps(): ReadPagesDeps {
  return { fetchPage: fetchPageDetailed, browserRead, browserShot, extract: readerExtract, ...(testDeps ?? {}) };
}

export async function readPages(ctx: ToolCtx, urls: string[], question: string, onProgress?: (done: number, total: number) => void): Promise<PageFinding[]> {
  const deps = readPagesDeps();
  const seen = new Set<string>();
  const list: string[] = [];
  for (const u of urls) {
    const s = String(u).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    list.push(s);
  }
  if (!list.length || !String(question ?? '').trim()) return [];
  const q = String(question);
  const maxPages = Math.max(1, Math.trunc(env.readerMaxPages));
  const total = Math.min(list.length, maxPages);
  const results: (PageFinding | undefined)[] = new Array(list.length);
  for (let i = maxPages; i < list.length; i++) results[i] = { url: list[i], ok: false, via: 'none', error: 'over the page limit' };

  const deadline = Date.now() + env.readerTotalSec * 1000;
  let finished = false;
  let done = 0;
  const alive = () => Date.now() < deadline && !finished;

  /** One browser call holding a limiter slot; null when the deadline passed while waiting or during the wait. */
  async function withBrowser<T>(fn: () => Promise<BrowserOutcome<T>>): Promise<BrowserOutcome<T> | null> {
    await acquireSlot(ctx.userId);
    try {
      if (!alive()) return null;
      return await fn();
    } finally {
      releaseSlot(ctx.userId);
    }
  }

  /** Ask the reader about a loaded page; a screenshot follows when a text page comes back unreadable. */
  async function ask(url: string, via: Via, source: PageSource, shotTried: boolean): Promise<PageFinding | null> {
    if (!alive()) return null;
    let res: ReaderResult;
    try {
      res = await deps.extract(q, source);
    } catch (e: any) {
      return { url, ok: false, via, error: `reader failed: ${errMsg(e)}` };
    }
    if (res.unreadable && via === 'screenshot') return { url, ok: false, via: 'screenshot', error: 'unreadable' };
    if (res.unreadable && typeof source.text === 'string' && !shotTried) return shoot(url, source.url);
    return okFinding(url, via, res);
  }

  /** Screenshot `target` in the bot's browser and let the vision reader answer from the image. */
  async function shoot(url: string, target: string): Promise<PageFinding | null> {
    if (!env.readerVision) return { url, ok: false, via: 'screenshot', error: 'not readable as text' };
    if (!alive()) return null;
    let s: BrowserOutcome<{ title: string; url: string; image: string }> | null;
    try {
      s = await withBrowser(() => deps.browserShot(ctx, target));
    } catch (e: any) {
      return { url, ok: false, via: 'screenshot', error: errMsg(e) };
    }
    if (!s) return null;
    if (!s.ok) return { url, ok: false, via: 'screenshot', error: s.reason };
    return ask(url, 'screenshot', { url: s.value.url || target, title: s.value.title, image: s.value.image }, true);
  }

  /** The per-URL pipeline; null means the deadline passed and nothing is stored for this URL. */
  async function readOne(url: string): Promise<PageFinding | null> {
    if (!alive()) return null;
    let r: Awaited<ReturnType<typeof fetchPageDetailed>>;
    try {
      r = await deps.fetchPage(url, env.readerPageChars);
    } catch (e: any) {
      return { url, ok: false, via: 'none', error: errMsg(e) };
    }
    if (!alive()) return null;
    if (r.blocked && (r.isHtml || r.status === null) && r.finalUrl) {
      const target = r.finalUrl;
      let b: BrowserOutcome<{ title: string; url: string; text: string }> | null;
      try {
        b = await withBrowser(() => deps.browserRead(ctx, target, env.readerPageChars));
      } catch (e: any) {
        return { url, ok: false, via: 'browser', error: errMsg(e) };
      }
      if (!b) return null;
      if (b.ok) return ask(url, 'browser', { url: b.value.url || target, title: b.value.title, text: b.value.text }, false);
      if (b.reason === 'error') return shoot(url, target);
      return { url, ok: false, via: 'browser', error: b.reason };
    }
    if (r.status === 200 && !r.output.startsWith('Could not read') && !r.output.startsWith('Refused')) {
      const source: PageSource = { url: r.finalUrl ?? url, title: titleOf(r.output), text: bodyOf(r.output) };
      return ask(url, 'fetch', source, false);
    }
    return { url, ok: false, via: 'none', error: firstLine(r.output, 200) };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timerDone = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    timer.unref?.();
  });
  /** Resolves to null once the read_pages deadline passes, so a pre-read still in flight is dropped. */
  const deadlineNull: Promise<null> = timerDone.then(() => null);

  /** A live pre-read answers this URL when it is usable; otherwise read it the normal way. */
  async function reuseOrRead(url: string): Promise<PageFinding | null> {
    const hit = takePreread(ctx.userId, url);
    if (!hit) return readOne(url);
    const pre = await Promise.race([hit, deadlineNull]);
    if (pre && pre.ok && pre.relevant) return pre;
    if (!alive()) return null;
    return readOne(url);
  }

  let next = 0;
  const workers: Promise<void>[] = [];
  const poolSize = Math.max(1, Math.min(Math.trunc(env.readerConcurrency) || 1, total));
  for (let w = 0; w < poolSize; w++) {
    workers.push((async () => {
      while (true) {
        const i = next++;
        if (i >= total) return;
        let f: PageFinding | null = null;
        try {
          f = await reuseOrRead(list[i]);
        } catch (e: any) {
          if (!finished) f = { url: list[i], ok: false, via: 'none', error: errMsg(e) };
        }
        if (f && !finished) {
          results[i] = f;
          done += 1;
          onProgress?.(done, total);
        }
      }
    })());
  }

  try {
    await Promise.race([Promise.all(workers.map((w) => w.catch(() => undefined))), timerDone]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  finished = true;
  return list.map((u, i) => results[i] ?? { url: u, ok: false, via: 'none', error: 'timeout' });
}

export const readPagesTool: ToolDef = {
  name: 'read_pages',
  description:
    `Read several web pages at once and get a short answer from each, instead of their full text. Give all candidate URLs (up to ${env.readerMaxPages}) and one question, e.g. "price, shipping and stock of the 2TB model". Pages that block plain fetches are read through your own browser, and pages that cannot be read as text are looked at as a screenshot. Use read_webpage when you need a page's full text, and open_browser to interact with a page.`,
  parameters: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: env.readerMaxPages }, question: { type: 'string' } }, required: ['urls', 'question'], additionalProperties: false },
  activity: 'reading_web',
  label: 'Reading pages',
  impl: async (a, ctx) => {
    const urls = Array.isArray(a.urls) ? a.urls : [];
    const question = typeof a.question === 'string' ? a.question : '';
    if (!urls.length || !question.trim()) return { output: 'read_pages needs urls and a question', summary: 'Nothing to read' };
    const since = now();
    const pages = await readPages(
      ctx,
      urls,
      question,
      (done, total) => setLive(ctx.botId, { isRunning: true, activity: { kind: 'reading_web', detail: `${done} of ${total} pages`, since } }),
    );
    if (!pages.length) return { output: 'read_pages needs urls and a question', summary: 'Nothing to read' };
    const okCount = pages.filter((p) => p.ok).length;
    return { output: JSON.stringify({ pages }), summary: `${okCount} of ${pages.length} pages read` };
  },
};
