import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { readPages, readPagesTool, setReadPagesDepsForTests, READER_BROWSER_SLOTS } from '../src/agent/readpages.js';
import type { PageFinding } from '../src/agent/readpages.js';
import type { ToolCtx } from '../src/agent/tools.js';
import type { PageSource, ReaderResult } from '../src/agent/reader.js';
import { gatedParallelHead } from '../src/agent/loop.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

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
  readerMaxPages: env.readerMaxPages, readerConcurrency: env.readerConcurrency, readerTotalSec: env.readerTotalSec,
  readerVision: env.readerVision, readerBaseUrl: env.readerBaseUrl, searxngUrl: env.searxngUrl, composioKey: env.composioKey,
};

afterEach(() => {
  setReadPagesDepsForTests(null);
  Object.assign(env, savedEnv);
});

type Fetched = { output: string; summary: string; blocked: boolean; status: number | null; finalUrl: string | null; isHtml: boolean };

const pageOk = (url: string, title = 'Shop'): Fetched => ({
  output: `Title: ${title}\nURL: ${url}\n\nBody text of ${url}.`, summary: 'ok', blocked: false, status: 200, finalUrl: url, isHtml: true,
});
const pageBlocked = (url: string): Fetched => ({
  output: 'Access Denied', summary: 'Could not read page', blocked: true, status: 403, finalUrl: url, isHtml: true,
});
const pageRefused = (url: string): Fetched => ({
  output: `Refused: ${url} is a private or reserved address`, summary: 'Could not read page', blocked: false, status: null, finalUrl: null, isHtml: false,
});
const rr = (over: Partial<ReaderResult> = {}): ReaderResult => ({
  relevant: true, unreadable: false, summary: 'short answer', price: '', shipping: '', stock: '', ...over,
});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const okBrowser = (url: string) => ({ ok: true as const, value: { title: 'B', url, text: `browser text of ${url}` } });

test('text path: three ok fetches give three findings in input order', async () => {
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async (_q, src) => { got.push(src); return rr({ summary: `s ${src.url}` }); },
  });
  const urls = ['https://a.test/1', 'https://a.test/2', 'https://a.test/3'];
  const res = await readPages(ctx, urls, 'price of the 2TB model');
  assert.deepEqual(res.map((p) => p.url), urls);
  assert.deepEqual(res.map((p) => [p.ok, p.via]), [[true, 'fetch'], [true, 'fetch'], [true, 'fetch']]);
  assert.equal(got.length, 3);
  assert.deepEqual(got.map((s) => s.url), urls);
  assert.ok(got.every((s) => typeof s.text === 'string' && s.text.includes('Body text')));
});

test('dedupe keeps first and order; URLs past readerMaxPages are over the page limit', async () => {
  env.readerMaxPages = 2;
  const read: string[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => { read.push(url); return pageOk(url); },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['https://a.test/a', 'https://a.test/a', 'https://a.test/b', 'https://a.test/c'], 'q');
  assert.equal(res.length, 3);
  assert.deepEqual(read, ['https://a.test/a', 'https://a.test/b']);
  assert.deepEqual(res.map((p) => [p.url, p.ok, p.via]), [
    ['https://a.test/a', true, 'fetch'],
    ['https://a.test/b', true, 'fetch'],
    ['https://a.test/c', false, 'none'],
  ]);
  assert.equal(res[2].error, 'over the page limit');
});

test('refused fetch: ok false via none with the first output line, no reader call', async () => {
  let extracts = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageRefused(url),
    extract: async () => { extracts++; return rr(); },
  });
  const res = await readPages(ctx, ['http://127.0.0.1:1/'], 'q');
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, false);
  assert.equal(res[0].via, 'none');
  assert.ok(res[0].error?.startsWith('Refused'), res[0].error);
  assert.equal(extracts, 0);
});

test('blocked fetch then browser read ok: via browser', async () => {
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async (_c, url) => okBrowser(url),
    extract: async (_q, src) => { got.push(src); return rr(); },
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(res[0].via, 'browser');
  assert.equal(got[0].text, 'browser text of https://shop.test/p');
});

test('browser captcha: ok false, no screenshot', async () => {
  let shots = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async () => ({ ok: false, reason: 'captcha' as const }),
    browserShot: async () => { shots++; return { ok: false, reason: 'error' as const }; },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'browser', 'captcha']);
  assert.equal(shots, 0);
});

test('browser error falls back to a screenshot whose image goes to the reader', async () => {
  const shotUrls: string[] = [];
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async () => ({ ok: false, reason: 'error' as const, detail: 'cdp died' }),
    browserShot: async (_c, url) => { shotUrls.push(url); return { ok: true as const, value: { title: 'Shot', url, image: 'data:image/jpeg;base64,AA' } }; },
    extract: async (_q, src) => { got.push(src); return rr({ summary: 'from the image' }); },
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.deepEqual(shotUrls, ['https://shop.test/p']);
  assert.equal(res[0].ok, true);
  assert.equal(res[0].via, 'screenshot');
  assert.equal(res[0].summary, 'from the image');
  assert.equal(got.length, 1);
  assert.equal(got[0].image, 'data:image/jpeg;base64,AA');
  assert.equal(got[0].text, undefined);
  assert.equal(got[0].title, 'Shot');
});

test('browser timeout: no screenshot, error timeout', async () => {
  let shots = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async () => ({ ok: false, reason: 'timeout' as const }),
    browserShot: async () => { shots++; return { ok: true as const, value: { title: '', url: '', image: 'data:image/jpeg;base64,AA' } }; },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'browser', 'timeout']);
  assert.equal(shots, 0);
});

test('browser unavailable / no_chrome / unsafe_url: the reason is the error, no screenshot', async () => {
  for (const reason of ['unavailable', 'no_chrome', 'unsafe_url'] as const) {
    let shots = 0;
    setReadPagesDepsForTests({
      fetchPage: async (url) => pageBlocked(url),
      browserRead: async () => ({ ok: false, reason }),
      browserShot: async () => { shots++; return { ok: true as const, value: { title: '', url: '', image: 'data:image/jpeg;base64,AA' } }; },
      extract: async () => rr(),
    });
    const res = await readPages(ctx, ['https://shop.test/p'], 'q');
    assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'browser', reason], reason);
    assert.equal(shots, 0, reason);
  }
});

test('unreadable text answer triggers one screenshot; an unreadable image answer is a failure', async () => {
  let shots = 0;
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    browserShot: async (_c, url) => { shots++; return { ok: true as const, value: { title: 'Shot', url, image: 'data:image/jpeg;base64,BB' } }; },
    extract: async (_q, src) => { got.push(src); return rr({ unreadable: true, summary: '' }); },
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.equal(shots, 1);
  assert.equal(got.length, 2);
  assert.equal(got[1].image, 'data:image/jpeg;base64,BB');
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'screenshot', 'unreadable']);
});

test('readerVision off: browser error gives "not readable as text" with no screenshot', async () => {
  env.readerVision = false;
  let shots = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async () => ({ ok: false, reason: 'error' as const }),
    browserShot: async () => { shots++; return { ok: true as const, value: { title: '', url: '', image: 'data:image/jpeg;base64,AA' } }; },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'screenshot', 'not readable as text']);
  assert.equal(shots, 0);
});

test('reader throwing: ok false with "reader failed: " and the message', async () => {
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => { throw new Error('reader down'); },
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.equal(res[0].ok, false);
  assert.equal(res[0].via, 'fetch');
  assert.ok(res[0].error?.startsWith('reader failed: '), res[0].error);
  assert.ok(res[0].error?.includes('reader down'));
});

test('readerConcurrency caps how many fetches run at once', async () => {
  env.readerConcurrency = 2;
  let live = 0;
  let peak = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => { live++; peak = Math.max(peak, live); await sleep(30); live--; return pageOk(url); },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['1', '2', '3', '4', '5'].map((n) => `https://a.test/${n}`), 'q');
  assert.equal(res.length, 5);
  assert.ok(res.every((p) => p.ok));
  assert.equal(peak, 2);
});

test('the browser limiter keeps at most READER_BROWSER_SLOTS browser calls in flight', async () => {
  let live = 0;
  let peak = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async (_c, url) => { live++; peak = Math.max(peak, live); await sleep(30); live--; return okBrowser(url); },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['1', '2', '3', '4'].map((n) => `https://a.test/${n}`), 'q');
  assert.ok(res.every((p) => p.ok && p.via === 'browser'));
  assert.ok(peak <= READER_BROWSER_SLOTS, `peak ${peak}`);
  assert.equal(peak, READER_BROWSER_SLOTS);
});

test('readerTotalSec deadline: unfinished URLs get "timeout" and late workers report nothing', async () => {
  env.readerTotalSec = 0.1;
  const progress: [number, number][] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => {
      if (url === 'https://a.test/hang') return new Promise<Fetched>(() => {});
      await sleep(300);
      return pageOk(url);
    },
    extract: async () => rr(),
  });
  const t0 = Date.now();
  const res = await readPages(ctx, ['https://a.test/hang', 'https://a.test/late'], 'q', (d, t) => { progress.push([d, t]); });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `took ${elapsed}ms`);
  assert.equal(res.length, 2);
  assert.deepEqual(res.map((p) => [p.ok, p.via, p.error]), [[false, 'none', 'timeout'], [false, 'none', 'timeout']]);
  const seen = progress.length;
  assert.equal(seen, 0);
  await sleep(300);
  assert.equal(progress.length, seen);
});

test('a throwing fetch fake only fails its own URL', async () => {
  setReadPagesDepsForTests({
    fetchPage: async (url) => {
      if (url === 'https://a.test/bad') throw new Error('socket exploded');
      return pageOk(url);
    },
    extract: async () => rr(),
  });
  const res = await readPages(ctx, ['https://a.test/ok', 'https://a.test/bad'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(res[1].ok, false);
  assert.equal(res[1].via, 'none');
  assert.ok(res[1].error?.includes('socket exploded'), res[1].error);
});

test('the Title line of a fetched page becomes the source title', async () => {
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async () => ({ output: 'Title: Shop A\nURL: https://a.test/x\n\nText.', summary: 'ok', blocked: false, status: 200, finalUrl: 'https://a.test/x', isHtml: true }),
    extract: async (_q, src) => { got.push(src); return rr(); },
  });
  const res = await readPages(ctx, ['https://a.test/x'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(got[0].title, 'Shop A');
});

test('the Title/URL header of a fetched page is stripped from the text', async () => {
  const got: PageSource[] = [];
  setReadPagesDepsForTests({
    fetchPage: async () => ({ output: 'Title: A\nURL: https://x\n\nBODY', summary: 'ok', blocked: false, status: 200, finalUrl: 'https://x', isHtml: true }),
    extract: async (_q, src) => { got.push(src); return rr(); },
  });
  const res = await readPages(ctx, ['https://x'], 'q');
  assert.equal(res[0].ok, true);
  assert.equal(got[0].title, 'A');
  assert.equal(got[0].text, 'BODY');
});

test('an unreadable screenshot answer is a failure, not a finding', async () => {
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async () => ({ ok: false, reason: 'error' as const }),
    browserShot: async (_c, url) => ({ ok: true as const, value: { title: 'Shot', url, image: 'data:image/jpeg;base64,CC' } }),
    extract: async () => rr({ unreadable: true, summary: '' }),
  });
  const res = await readPages(ctx, ['https://shop.test/p'], 'q');
  assert.deepEqual([res[0].ok, res[0].via, res[0].error], [false, 'screenshot', 'unreadable']);
});

test('two readPages calls with different botId but the same userId share the browser limiter', async () => {
  let live = 0;
  let peak = 0;
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageBlocked(url),
    browserRead: async (_c, url) => { live++; peak = Math.max(peak, live); await sleep(30); live--; return okBrowser(url); },
    extract: async () => rr(),
  });
  const ctxB: ToolCtx = { userId: 'rp-u', botId: 'rp-bot-2', depth: 0, enqueueBotMessage: () => {} };
  const urls = ['1', '2', '3', '4'].map((n) => `https://a.test/${n}`);
  const [a, b] = await Promise.all([
    readPages(ctx, urls, 'q'),
    readPages(ctxB, urls.map((u) => u + 'b'), 'q'),
  ]);
  assert.ok(a.every((p) => p.ok && p.via === 'browser'));
  assert.ok(b.every((p) => p.ok && p.via === 'browser'));
  assert.ok(peak <= READER_BROWSER_SLOTS, `peak ${peak}`);
  assert.equal(peak, READER_BROWSER_SLOTS);
});

test('partial test deps still use the real fetch', async () => {
  let extracts = 0;
  setReadPagesDepsForTests({ extract: async () => { extracts++; return rr(); } });
  const res = await readPages(ctx, ['http://127.0.0.1:1/'], 'q');
  assert.deepEqual([res[0].ok, res[0].via], [false, 'none']);
  assert.ok(res[0].error?.startsWith('Refused'), res[0].error);
  assert.equal(extracts, 0);
});

test('onProgress reports every finished URL as (done, total)', async () => {
  const progress: [number, number][] = [];
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async () => rr(),
  });
  await readPages(ctx, ['https://a.test/1', 'https://a.test/2', 'https://a.test/3'], 'q', (d, t) => { progress.push([d, t]); });
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
});

test('read_pages tool: usage message, then JSON pages and a counted summary', async () => {
  setReadPagesDepsForTests({
    fetchPage: async (url) => pageOk(url),
    extract: async (_q, src) => rr({ summary: `about ${src.url}`, price: '10 EUR' }),
  });
  const empty = await readPagesTool.impl({ urls: [], question: 'q' }, ctx);
  assert.equal(empty.output, 'read_pages needs urls and a question');
  assert.equal(empty.summary, 'Nothing to read');
  const blank = await readPagesTool.impl({ urls: ['  '], question: 'q' }, ctx);
  assert.equal(blank.output, 'read_pages needs urls and a question');
  assert.equal(blank.summary, 'Nothing to read');
  const res = await readPagesTool.impl({ urls: ['https://a.test/1', 'https://a.test/2'], question: 'price?' }, ctx);
  const parsed = JSON.parse(String(res.output)) as { pages: PageFinding[] };
  assert.equal(parsed.pages.length, 2);
  assert.ok(parsed.pages.every((p) => p.ok && p.price === '10 EUR'));
  assert.equal(res.summary, '2 of 2 pages read');
});

test('read_pages runs beside other read-only calls', () => {
  assert.equal(gatedParallelHead([{ name: 'read_pages', arguments: '{}' }, { name: 'search_web', arguments: '{}' }], () => ({ decision: 'allow' })), 2);
});

test('the parallel bullet only mentions read_pages when the reader is on', async () => {
  env.composioKey = '';
  const original = 'For research across several shops or sources, start one spawn_subagent per shop or source (up to 4), keep working while they run, then merge their reports and stop_subagent each one.';
  env.readerBaseUrl = '';
  const off = await systemPrompt('rp-u', 'rp-bot');
  const offBullet = off.split('\n').find((l) => l.startsWith('- Work in parallel')) ?? '';
  assert.ok(offBullet.includes(original));
  assert.ok(!offBullet.includes('read_pages'));
  assert.ok(!offBullet.includes('  '), 'no double space in the bullet');
  env.readerBaseUrl = 'http://127.0.0.1:9/v1';
  const on = await systemPrompt('rp-u', 'rp-bot');
  const onBullet = on.split('\n').find((l) => l.startsWith('- Work in parallel')) ?? '';
  assert.ok(onBullet.includes('read_pages'));
  assert.ok(onBullet.includes(`up to ${env.readerMaxPages}`));
  assert.ok(!onBullet.includes('  '), 'no double space in the bullet');
  assert.ok(!onBullet.includes('search_web/read_webpage'), 'reader on: parallel reads go through read_pages');
  const onLines = on.split('\n');
  const preferIdx = onLines.findIndex((l) => l.startsWith('- Prefer search_web and read_pages'));
  assert.ok(preferIdx !== -1 && preferIdx < onLines.findIndex((l) => l.startsWith('- Work in parallel')));
  assert.ok(onLines[preferIdx].includes("Use read_webpage only when you need one page's full text"));
  assert.ok(onLines[preferIdx].includes('"matches": false means the page does not fit the request'));
  assert.ok(onLines[preferIdx].includes('Never fetch web pages with curl'));
  assert.ok(onLines[preferIdx].includes('search_web results may carry a "page" answer'));
  assert.ok(!on.includes('- Prefer search_web and read_webpage'));
  env.readerBaseUrl = '';
  const offAgain = await systemPrompt('rp-u', 'rp-bot');
  assert.ok(offAgain.includes('- Prefer search_web and read_webpage to clicking through pages'));
  assert.ok(offAgain.includes('Never fetch web pages with curl'));
  assert.ok(!offAgain.includes('"page" answer'));
});
