import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { WEB_TOOLS, setWebFetch, setBrowserForTests, SERPER_URL } from '../src/agent/websearch.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const t0 = now();
db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('sp-u', 'sp@example.test', 'SP', t0);
db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at,parent_bot_id,hidden) VALUES (?,?,?,?,?,NULL,?)').run('sp-bot', 'sp-u', 'SP Bot', t0, t0, 0);

const saved = { serperKey: env.serperKey, searchCountry: env.searchCountry, readerBaseUrl: env.readerBaseUrl, composioKey: env.composioKey };
afterEach(() => {
  setWebFetch(null);
  setBrowserForTests(null);
  Object.assign(env, saved);
});

type Call = { url: string; init?: RequestInit };
const searxBody = { results: [1, 2, 3].map((i) => ({ title: `S${i}`, url: `https://searx.test/${i}`, content: `s${i}` })) };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fakeFetch(serper: () => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  setWebFetch(async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    return url === SERPER_URL ? serper() : json(searxBody);
  });
  return calls;
}

const search = (args: Record<string, unknown>) => WEB_TOOLS[0].impl(args, {} as any);

test('with a Serper key, search_web returns Serper organic results and skips SearXNG', async () => {
  env.serperKey = 'test-key';
  env.searchCountry = 'ca';
  const calls = fakeFetch(() => json({ organic: [
    { title: 'A', link: 'https://shop.test/a', snippet: 'a' },
    { title: 'A dup', link: 'https://shop.test/a', snippet: 'dup' },
    { title: 'Bad', link: 'ftp://shop.test/x', snippet: 'x' },
    { title: 'B', link: 'https://shop.test/b', snippet: 'b' },
  ] }));
  const res = await search({ query: 'dymatize iso100 5lb', max_results: 5, time_range: 'month' });
  assert.deepEqual(JSON.parse(String(res.output)), { results: [
    { title: 'A', url: 'https://shop.test/a', snippet: 'a' },
    { title: 'B', url: 'https://shop.test/b', snippet: 'b' },
  ] });
  assert.equal(res.summary, '2 results');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SERPER_URL);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal((calls[0].init?.headers as Record<string, string>)['X-API-KEY'], 'test-key');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { q: 'dymatize iso100 5lb', num: 5, gl: 'ca', tbs: 'qdr:m' });
});

test('max_results caps Serper hits; no country and no time range are left out of the request', async () => {
  env.serperKey = 'k';
  env.searchCountry = '';
  const calls = fakeFetch(() => json({ organic: [1, 2, 3].map((i) => ({ title: `T${i}`, link: `https://s.test/${i}`, snippet: '' })) }));
  const res = await search({ query: 'q', max_results: 2 });
  assert.equal(JSON.parse(String(res.output)).results.length, 2);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { q: 'q', num: 2 });
});

for (const [name, serper] of [
  ['an HTTP error', () => new Response('quota', { status: 403 })],
  ['no organic results', () => json({ organic: [] })],
  ['a network failure', () => { throw new Error('boom'); }],
] as const) {
  test(`Serper ${name} falls back to SearXNG`, async () => {
    env.serperKey = 'k';
    const calls = fakeFetch(serper as () => Response);
    const res = await search({ query: 'q' });
    assert.equal(calls[0].url, SERPER_URL);
    assert.ok(calls[1].url.includes('/search?q=q'));
    assert.deepEqual(JSON.parse(String(res.output)).results.map((h: { url: string }) => h.url), ['https://searx.test/1', 'https://searx.test/2', 'https://searx.test/3']);
  });
}

test('without a Serper key, search_web never calls Serper', async () => {
  env.serperKey = '';
  const calls = fakeFetch(() => json({ organic: [] }));
  await search({ query: 'q' });
  assert.ok(calls.every((c) => c.url !== SERPER_URL));
});

test('the prompt asks for short plain search queries', async () => {
  env.composioKey = '';
  for (const reader of ['', 'http://127.0.0.1:9/v1']) {
    env.readerBaseUrl = reader;
    const p = await systemPrompt('sp-u', 'sp-bot');
    const lines = p.split('\n');
    const q = lines.findIndex((l) => l.startsWith('- Keep search_web queries short and plain'));
    assert.ok(q !== -1, `query rule present (reader ${reader || 'off'})`);
    assert.ok(lines[q].includes('no lists of years'));
    assert.ok(q < lines.findIndex((l) => l.startsWith('- Work in parallel')));
  }
});
