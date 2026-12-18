import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { appendRow } from '../src/store.js';
import { readPages, setReadPagesDepsForTests } from '../src/agent/readpages.js';
import {
  startPreread, takePreread, prereadAnswers, prereadQuestion, resetPrereadForTests, setPrereadClockForTests,
  PREREAD_TTL_MS, PREREAD_MAX_ENTRIES,
} from '../src/agent/preread.js';
import { WEB_TOOLS, setWebFetch, setBrowserForTests } from '../src/agent/websearch.js';
import type { ToolCtx } from '../src/agent/tools.js';
import type { ReaderResult } from '../src/agent/reader.js';

function seedUser(userId: string, botId: string, name: string, computerId: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, name, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,1,?,?)').run(botId, userId, name, t, t);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, computerId, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, 'default', t);
}

seedUser('rp-u', 'rp-bot', 'RP', 'rp-desk');
const ctx: ToolCtx = { userId: 'rp-u', botId: 'rp-bot', depth: 0, enqueueBotMessage: () => {} };

const savedEnv = {
  readerBaseUrl: env.readerBaseUrl, readerPreread: env.readerPreread, readerConcurrency: env.readerConcurrency,
  readerMaxPages: env.readerMaxPages, readerTotalSec: env.readerTotalSec, readerVision: env.readerVision,
  readerPageChars: env.readerPageChars, searxngUrl: env.searxngUrl, readerPrereadWaitSec: env.readerPrereadWaitSec,
};

afterEach(() => {
  resetPrereadForTests();
  setPrereadClockForTests(null);
  setReadPagesDepsForTests(null);
  setWebFetch(null);
  setBrowserForTests(null);
  Object.assign(env, savedEnv);
});

type Fetched = { output: string; summary: string; blocked: boolean; status: number | null; finalUrl: string | null; isHtml: boolean };

const pageOk = (url: string, title = 'Shop'): Fetched => ({
  output: `Title: ${title}\nURL: ${url}\n\nBody text of ${url}.`, summary: 'ok', blocked: false, status: 200, finalUrl: url, isHtml: true,
});
const pageBlocked = (url: string): Fetched => ({
  output: 'Access Denied', summary: 'Could not read page', blocked: true, status: 403, finalUrl: url, isHtml: true,
});
const rr = (over: Partial<ReaderResult> = {}): ReaderResult => ({
  relevant: true, unreadable: false, summary: 'short answer', price: '', shipping: '', stock: '', ...over,
});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const okBrowser = (url: string) => ({ ok: true as const, value: { title: 'B', url, text: `browser text of ${url}` } });
const readerOn = () => { env.readerBaseUrl = 'http://127.0.0.1:9/v1'; env.readerPreread = 5; };

test('reader off or READER_PREREAD 0 starts nothing and fetches nothing', async () => {
  let fetches = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; return pageOk(url); },
    extract: async () => rr(),
  });
  env.readerBaseUrl = '';
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 0);
  assert.equal(startPreread({} as any, ['https://a.test/1'], 'q'), 0);
  env.readerBaseUrl = 'http://127.0.0.1:9/v1';
  env.readerPreread = 0;
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 0);
  assert.equal(fetches, 0);
});

test('prereadQuestion wording', () => {
  assert.equal(
    prereadQuestion('find a 2TB T7', 'T7 price'),
    'The user asked: "find a 2TB T7". Search: "T7 price". Give the product, size or variant, price, shipping and stock.',
  );
  assert.equal(
    prereadQuestion('   ', 'T7 price'),
    'Search: "T7 price". Give the product, size or variant, price, shipping and stock.',
  );
});

test('a pre-read asks the reader about the user message and the query', async () => {
  readerOn();
  appendRow('rp-bot', 'message', { type: 'message', role: 'user', text: 'find a 2TB T7 Shield' });
  const qs: string[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async (q) => { qs.push(q); return rr(); },
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'T7 price'), 1);
  await takePreread('rp-u', 'https://a.test/1');
  assert.equal(qs.length, 1);
  assert.ok(qs[0].includes('find a 2TB T7 Shield'), qs[0]);
  assert.ok(qs[0].includes('T7 price'), qs[0]);

  appendRow('rp-bot', 'message', { type: 'message', role: 'user', text: 'from another bot', from: { kind: 'bot', id: 'x', name: 'X' } });
  assert.equal(startPreread(ctx, ['https://a.test/2'], 'next query'), 1);
  await takePreread('rp-u', 'https://a.test/2');
  assert.equal(qs.length, 2);
  assert.ok(qs[1].includes('find a 2TB T7 Shield'), qs[1]);
  assert.ok(!qs[1].includes('from another bot'), qs[1]);
});

test('candidates are trimmed http(s) URLs, deduped, first readerPreread of them', async () => {
  readerOn();
  env.readerPreread = 2;
  const got: string[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => { got.push(url); return pageOk(url); },
    extract: async () => rr(),
  });
  const urls = ['https://a.test/1', ' https://a.test/1 ', 'ftp://a.test/x', 'not a url', 'https://a.test/2', 'https://a.test/3'];
  assert.equal(startPreread(ctx, urls, 'q'), 2);
  assert.deepEqual(got, ['https://a.test/1', 'https://a.test/2']);
  await Promise.all([takePreread('rp-u', 'https://a.test/1'), takePreread('rp-u', 'https://a.test/2')]);
});

test('read_pages reuses a finished pre-read and does not fetch or extract again', async () => {
  readerOn();
  let fetches = 0;
  let extracts = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; return pageOk(url); },
    extract: async () => { extracts++; return rr({ summary: 'pre' }); },
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  const pre = await takePreread('rp-u', 'https://a.test/1');
  assert.ok(pre && pre.summary === 'pre');
  assert.equal(fetches, 1);
  const res = await readPages(ctx, ['https://a.test/1'], 'other question');
  assert.equal(res.length, 1);
  assert.equal(res[0].summary, 'pre');
  assert.equal(fetches, 1);
  assert.equal(extracts, 1);
});

test('a pre-read still in flight is awaited instead of fetched again', async () => {
  readerOn();
  let fetches = 0;
  let extracts = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; await sleep(50); return pageOk(url); },
    extract: async () => { extracts++; return rr({ summary: 'pre' }); },
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  const res = await readPages(ctx, ['https://a.test/1'], 'other question');
  assert.equal(fetches, 1);
  assert.equal(extracts, 1);
  assert.equal(res[0].summary, 'pre');
});

test('a pre-read that never finishes does not push read_pages past its deadline', async () => {
  readerOn();
  env.readerTotalSec = 0.2;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  setReadPagesDepsForTests({
    fetchPage: async (url) => { await gate; return pageOk(url); },
    extract: async () => rr(),
  });
  assert.equal(startPreread(ctx, ['https://a.test/hang'], 'q'), 1);
  const t0 = Date.now();
  const res = await readPages(ctx, ['https://a.test/hang'], 'q');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `took ${elapsed}ms`);
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'none', 'timeout']);
  release();
});

test('a blocked pre-read is null and read_pages reads the page itself', async () => {
  readerOn();
  let fetches = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; return pageBlocked(url); },
    browserRead: async (_c, url) => okBrowser(url),
    extract: async () => rr(),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  assert.equal(await takePreread('rp-u', 'https://a.test/1'), null);
  const res = await readPages(ctx, ['https://a.test/1'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(res[0].via, 'browser');
  assert.equal(fetches, 2);
});

test('an irrelevant pre-read is not reused: read_pages asks the reader again', async () => {
  readerOn();
  let extracts = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => { extracts++; return rr({ relevant: false }); },
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  const pre = await takePreread('rp-u', 'https://a.test/1');
  assert.ok(pre && pre.relevant === false);
  const res = await readPages(ctx, ['https://a.test/1'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(extracts, 2);
});

test('an unreadable pre-read is null; a throwing extract resolves to null', async () => {
  readerOn();
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ unreadable: true, summary: '' }),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  assert.equal(await takePreread('rp-u', 'https://a.test/1'), null);

  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => { throw new Error('reader down'); },
  });
  assert.equal(startPreread(ctx, ['https://a.test/2'], 'q'), 1);
  assert.equal(await takePreread('rp-u', 'https://a.test/2'), null);
});

test('a pre-read is reused until PREREAD_TTL_MS, then dropped', async () => {
  readerOn();
  const base = 1_000_000;
  let offset = 0;
  setPrereadClockForTests(() => base + offset);
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  offset = PREREAD_TTL_MS - 1;
  assert.ok(takePreread('rp-u', 'https://a.test/1'));
  offset = PREREAD_TTL_MS;
  assert.equal(takePreread('rp-u', 'https://a.test/1'), null);
});

test('a pre-read belongs to its user', async () => {
  readerOn();
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr(),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  assert.equal(takePreread('other-u', 'https://a.test/1'), null);
  const ctxB: ToolCtx = { userId: 'rp-u2', botId: 'rp-bot', depth: 0, enqueueBotMessage: () => {} };
  assert.equal(startPreread(ctxB, ['https://a.test/1'], 'q'), 1);
  assert.ok(takePreread('rp-u2', 'https://a.test/1'));
  await Promise.all([takePreread('rp-u', 'https://a.test/1'), takePreread('rp-u2', 'https://a.test/1')]);
});

test('a live entry is not started again', async () => {
  readerOn();
  let fetches = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; return pageOk(url); },
    extract: async () => rr(),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 0);
  assert.equal(fetches, 1);
  await takePreread('rp-u', 'https://a.test/1');
});

test('readerConcurrency caps how many pre-reads run at once', async () => {
  readerOn();
  env.readerConcurrency = 1;
  env.readerPreread = 6;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let fetches = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { fetches++; await gate; return pageOk(url); },
    extract: async () => rr(),
  });
  const urls = ['1', '2', '3', '4', '5', '6'].map((n) => `https://a.test/${n}`);
  assert.equal(startPreread(ctx, urls, 'q'), 4);
  assert.equal(fetches, 4);
  release();
  await Promise.all(urls.map((u) => takePreread('rp-u', u)));
});

test('more than PREREAD_MAX_ENTRIES entries drop the oldest', async () => {
  readerOn();
  env.readerConcurrency = 400;
  env.readerPreread = PREREAD_MAX_ENTRIES + 50;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr(),
  });
  const urls = Array.from({ length: PREREAD_MAX_ENTRIES + 50 }, (_, i) => `https://a.test/${i}`);
  assert.equal(startPreread(ctx, urls, 'q'), PREREAD_MAX_ENTRIES + 50);
  assert.equal(takePreread('rp-u', urls[0]), null);
  assert.ok(takePreread('rp-u', urls[urls.length - 1]));
  await takePreread('rp-u', urls[urls.length - 1]);
});

const threeHits = {
  results: [
    { title: 'A', url: 'https://a.test/1', content: 'a' },
    { title: 'B', url: 'https://a.test/2', content: 'b' },
    { title: 'C', url: 'https://a.test/3', content: 'c' },
  ],
};

test('search_web attaches pre-read answers to its hits', async () => {
  readerOn();
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  assert.deepEqual(JSON.parse(String(res.output)), {
    results: [
      { title: 'A', url: 'https://a.test/1', snippet: 'a', page: { summary: 'pre' } },
      { title: 'B', url: 'https://a.test/2', snippet: 'b', page: { summary: 'pre' } },
      { title: 'C', url: 'https://a.test/3', snippet: 'c', page: { summary: 'pre' } },
    ],
  });
  assert.equal(res.summary, '3 results');
});

test('search_web page answer carries price, shipping and stock', async () => {
  readerOn();
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 's', price: '$10', shipping: 'free', stock: 'in stock' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  const out = JSON.parse(String(res.output));
  assert.deepEqual(out.results[0].page, { summary: 's', price: '$10', shipping: 'free', stock: 'in stock' });
  assert.deepEqual(out.results[2].page, { summary: 's', price: '$10', shipping: 'free', stock: 'in stock' });
});

test('search_web marks a not-relevant pre-read answer with matches: false', async () => {
  readerOn();
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async (_q, page) => (page.url === 'https://a.test/2' ? rr({ relevant: false }) : rr({ summary: 'pre' })),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  const out = JSON.parse(String(res.output));
  assert.deepEqual(out.results[0].page, { summary: 'pre' });
  assert.deepEqual(out.results[1].page, { summary: 'short answer', matches: false });
  assert.deepEqual(out.results[2].page, { summary: 'pre' });
});

test('search_web does not wait for a slow pre-read', async () => {
  readerOn();
  env.readerPrereadWaitSec = 0.2;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => { if (url === 'https://a.test/2') { await gate; } return pageOk(url); },
    extract: async () => rr({ summary: 'pre' }),
  });
  const t0 = Date.now();
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  const elapsed = Date.now() - t0;
  release();
  assert.ok(elapsed < 1000, `took ${elapsed}ms`);
  const out = JSON.parse(String(res.output));
  assert.deepEqual(out.results[0].page, { summary: 'pre' });
  assert.ok(!('page' in out.results[1]));
  assert.deepEqual(out.results[2].page, { summary: 'pre' });
  await Promise.all([takePreread(ctx.userId, 'https://a.test/1'), takePreread(ctx.userId, 'https://a.test/2'), takePreread(ctx.userId, 'https://a.test/3')]);
});

test('search_web wait 0 returns the plain hits', async () => {
  readerOn();
  env.readerPrereadWaitSec = 0;
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  assert.deepEqual(JSON.parse(String(res.output)), {
    results: [
      { title: 'A', url: 'https://a.test/1', snippet: 'a' },
      { title: 'B', url: 'https://a.test/2', snippet: 'b' },
      { title: 'C', url: 'https://a.test/3', snippet: 'c' },
    ],
  });
  await Promise.all([takePreread(ctx.userId, 'https://a.test/1'), takePreread(ctx.userId, 'https://a.test/2'), takePreread(ctx.userId, 'https://a.test/3')]);
});

test('search_web with the reader off has no page answers and does not wait', async () => {
  env.readerBaseUrl = '';
  env.readerPreread = 5;
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  assert.deepEqual(JSON.parse(String(res.output)), {
    results: [
      { title: 'A', url: 'https://a.test/1', snippet: 'a' },
      { title: 'B', url: 'https://a.test/2', snippet: 'b' },
      { title: 'C', url: 'https://a.test/3', snippet: 'c' },
    ],
  });
});

test('prereadAnswers: no entry is absent, waitMs 0 returns an empty map', async () => {
  readerOn();
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  assert.equal(startPreread(ctx, ['https://a.test/1'], 'q'), 1);
  const map = await prereadAnswers(ctx.userId, ['https://a.test/1', 'https://a.test/9'], 5000);
  assert.ok(map.has('https://a.test/1'));
  assert.ok(!map.has('https://a.test/9'));
  const empty = await prereadAnswers(ctx.userId, ['https://a.test/1'], 0);
  assert.equal(empty.size, 0);
  await takePreread(ctx.userId, 'https://a.test/1');
});

test('search_web captcha path keeps its note and attaches page answers', async () => {
  readerOn();
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'captcha' as const }) });
  setWebFetch(async () => new Response(JSON.stringify({ results: [{ title: 'A', url: 'https://a.test/1', content: 'a' }] }), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: 'pre' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  const out = JSON.parse(String(res.output));
  assert.equal(out.note, 'Google showed a bot check, so only partial results are available. Use open_browser if you need more.');
  assert.equal(res.summary, '1 results');
  assert.deepEqual(out.results[0].page, { summary: 'pre' });
});

test('search_web omits the page answer when it is empty', async () => {
  readerOn();
  setBrowserForTests({ browserSearch: async () => ({ ok: false, reason: 'error' as const }) });
  setWebFetch(async () => new Response(JSON.stringify(threeHits), { status: 200 }));
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr({ summary: '' }),
  });
  const res = await WEB_TOOLS[0].impl({ query: 'q' }, ctx);
  const out = JSON.parse(String(res.output));
  assert.ok(!('page' in out.results[0]));
  assert.ok(!('page' in out.results[2]));
});
