import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { computers } from '../src/desktop/provider.js';
import { ComputerError } from '../src/computer-types.js';
import { MIN_SEARX_RESULTS, browserSearch, browserRead, browserShot, looksBlocked, mergeResults, setBrowserTimeoutForTests } from '../src/agent/browserfetch.js';
import type { SearchHit } from '../src/agent/browserfetch.js';

function seedUser(userId: string, botId: string, name: string, computerId: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, name, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,1,?,?)').run(botId, userId, name, t, t);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, computerId, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, 'default', t);
}

afterEach(() => {
  mock.restoreAll();
});

test('MIN_SEARX_RESULTS is 3', () => {
  assert.equal(MIN_SEARX_RESULTS, 3);
});

test('looksBlocked: block statuses are always blocked', () => {
  for (const s of [401, 403, 406, 429, 503, 999]) {
    assert.equal(looksBlocked(s, 'x'), true);
    assert.equal(looksBlocked(s, 'a'.repeat(5000)), true);
  }
});

test('looksBlocked: honest failures are not blocked', () => {
  assert.equal(looksBlocked(404, 'not found'), false);
  assert.equal(looksBlocked(500, 'oops'), false);
});

test('looksBlocked: short 200/null bodies are blocked, long prose is not', () => {
  assert.equal(looksBlocked(200, 'x'.repeat(50)), true);
  assert.equal(looksBlocked(200, 'w '.repeat(250)), false);
  assert.equal(looksBlocked(null, 'tiny'), true);
});

test('looksBlocked: wall phrases under 3000 chars are blocked, in long articles they are not', () => {
  assert.equal(looksBlocked(200, 'y'.padEnd(1000, 'z') + 'Access Denied' + 'y'.padEnd(1491, 'z')), true);
  assert.equal(looksBlocked(200, 'w '.repeat(9999) + 'access denied' + 'w '.repeat(9999)), false);
});

test('mergeResults dedupes across trailing slashes and host case, keeps order, cuts to max', () => {
  const hits: SearchHit[] = [
    { title: '1', url: 'https://a.com/x', snippet: '' },
    { title: '2', url: 'https://a.com/y', snippet: '' },
  ];
  const extra: SearchHit[] = [
    { title: '1 dup', url: 'https://A.com/x/', snippet: '' },
    { title: '3', url: 'https://b.com/', snippet: '' },
  ];
  assert.deepEqual(
    mergeResults(hits, extra, 10).map((h) => h.title),
    ['1', '2', '3'],
  );
  assert.deepEqual(
    mergeResults(hits, extra, 2).map((h) => h.url),
    ['https://a.com/x', 'https://a.com/y'],
  );
});

test('browserSearch: empty ctx is unavailable without touching the provider', async () => {
  const getC = mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  const cdp = mock.method(computers, 'cdpFetch', async () => {
    throw new Error('must not be called');
  });
  const out = await browserSearch({}, 'q', 5, 'month');
  assert.deepEqual(out, { ok: false, reason: 'unavailable' });
  assert.equal(getC.mock.calls.length, 0);
  assert.equal(cdp.mock.calls.length, 0);
});

test('browserSearch: missing cdpFetch is unavailable without waking the computer', async () => {
  seedUser('u_nocdp', 'b_nocdp', 'Scout', 'c_nocdp');
  const getC = mock.method(computers, 'getComputer', async () => ({ id: 'c_nocdp', status: 'running', name: 'c_nocdp' }));
  (computers as any).cdpFetch = undefined;
  try {
    const out = await browserSearch({ userId: 'u_nocdp', botId: 'b_nocdp' }, 'q', 5);
    assert.deepEqual(out, { ok: false, reason: 'unavailable' });
    assert.equal(getC.mock.calls.length, 0);
  } finally {
    delete (computers as any).cdpFetch;
  }
});

test('browserSearch: a computer error is unavailable with a detail', async () => {
  seedUser('u_err', 'b_err', 'Scout', 'c_err');
  mock.method(computers, 'getComputer', async () => {
    throw new ComputerError(502, 'unreachable', 'unreachable');
  });
  const out = await browserSearch({ userId: 'u_err', botId: 'b_err' }, 'q', 5);
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.reason, 'unavailable');
});

test('browserSearch: happy path sends the clamped body and sanitises hits', async () => {
  seedUser('u_ok', 'b_ok', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'search' as const,
    results: [
      { title: 'Good', url: 'https://shop.example.com/item', snippet: 's'.repeat(500) },
      { title: '', url: 'javascript:alert(1)', snippet: 'drop me' },
    ],
  }));
  const out = await browserSearch({ userId: 'u_ok', botId: 'b_ok' }, 'red shoes', 5, 'month');
  assert.equal(cdp.mock.calls.length, 1);
  const [computerId, screenId, body] = cdp.mock.calls[0].arguments;
  assert.equal(computerId, 'c1');
  assert.equal(screenId, 'default');
  assert.deepEqual(body, {
    mode: 'search',
    bot_id: 'b_ok',
    query: 'red shoes',
    max_results: 5,
    time_range: 'month',
  });
  assert.equal(out.ok, true);
  if (out.ok) {
    assert.equal(out.value.length, 1);
    assert.equal(out.value[0].url, 'https://shop.example.com/item');
    assert.equal(out.value[0].title, 'Good');
    assert.equal(out.value[0].snippet.length, 300);
  }
});

test('browserSearch: an empty title falls back to the url', async () => {
  seedUser('u_ttl', 'b_ttl', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'search' as const,
    results: [{ title: '', url: 'https://shop.example.com/item', snippet: 'x' }],
  }));
  const out = await browserSearch({ userId: 'u_ttl', botId: 'b_ttl' }, 'red shoes', 5);
  assert.equal(out.ok, true);
  if (out.ok) assert.equal(out.value[0].title, 'https://shop.example.com/item');
});

test('browserSearch: contract failure reasons pass through, unknown ones become error', async () => {
  seedUser('u_captcha', 'b_captcha', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({ ok: false as const, reason: 'captcha', detail: 'image captcha' }));
  const out = await browserSearch({ userId: 'u_captcha', botId: 'b_captcha' }, 'red shoes', 5);
  assert.deepEqual(out, { ok: false, reason: 'captcha', detail: 'image captcha' });
});

test('browserSearch: a thrown cdpFetch error is unavailable', async () => {
  seedUser('u_throw', 'b_throw', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => {
    throw new ComputerError(500, 'browser_down', 'chrome not running');
  });
  const out = await browserSearch({ userId: 'u_throw', botId: 'b_throw' }, 'red shoes', 5);
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.reason, 'unavailable');
    assert.equal(out.detail, 'chrome not running');
  }
});

test('browserSearch: a malformed response is error', async () => {
  seedUser('u_mal', 'b_mal', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({} as never));
  const out = await browserSearch({ userId: 'u_mal', botId: 'b_mal' }, 'red shoes', 5);
  assert.deepEqual(out, { ok: false, reason: 'error' });
});

test('browserRead: clamps max_chars into the request and maps the result', async () => {
  seedUser('u_read', 'b_read', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'read' as const,
    title: 'Page',
    url: 'https://shop.example.com/item',
    text: 'shoes are red',
  }));
  const out = await browserRead({ userId: 'u_read', botId: 'b_read' }, 'https://shop.example.com/item', 5);
  assert.equal(cdp.mock.calls.length, 1);
  assert.deepEqual(cdp.mock.calls[0].arguments[2], {
    mode: 'read',
    bot_id: 'b_read',
    url: 'https://shop.example.com/item',
    max_chars: 1000,
  });
  assert.deepEqual(out, { ok: true, value: { title: 'Page', url: 'https://shop.example.com/item', text: 'shoes are red' } });
});

test('browserShot: maps the image into a data URL and sends a shot body', async () => {
  seedUser('u_shot', 'b_shot', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'shot' as const,
    title: 'T',
    url: 'https://s.example/p',
    image: 'QUJD',
  }));
  const out = await browserShot({ userId: 'u_shot', botId: 'b_shot' }, 'https://s.example/p');
  assert.equal(cdp.mock.calls.length, 1);
  assert.deepEqual(cdp.mock.calls[0].arguments[2], { mode: 'shot', url: 'https://s.example/p', bot_id: 'b_shot' });
  assert.deepEqual(out, { ok: true, value: { title: 'T', url: 'https://s.example/p', image: 'data:image/jpeg;base64,QUJD' } });
});

test('browserShot: an empty or missing image is error', async () => {
  seedUser('u_shot_empty', 'b_shot_empty', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({ ok: true as const, mode: 'shot' as const, title: 'T', url: 'https://s.example/p', image: '' }));
  const empty = await browserShot({ userId: 'u_shot_empty', botId: 'b_shot_empty' }, 'https://s.example/p');
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.reason, 'error');
  mock.restoreAll();
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({ ok: true as const, mode: 'shot' as const, title: 'T', url: 'https://s.example/p' } as never));
  const missing = await browserShot({ userId: 'u_shot_empty', botId: 'b_shot_empty' }, 'https://s.example/p');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'error');
});

test('browserShot: a captcha failure passes through with undefined detail', async () => {
  seedUser('u_shot_cap', 'b_shot_cap', 'Scout', 'c1');
  mock.method(computers, 'getComputer', async () => ({ id: 'c1', status: 'running', name: 'c1' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', async () => ({ ok: false as const, reason: 'captcha' as const, url: 'https://s.example/p' }));
  const out = await browserShot({ userId: 'u_shot_cap', botId: 'b_shot_cap' }, 'https://s.example/p');
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.reason, 'captcha');
    assert.equal(out.detail, undefined);
  }
});

test('env: reader defaults when no READER_* vars are set', () => {
  assert.equal(env.readerBaseUrl, '');
  assert.equal(env.readerConcurrency, 8);
  assert.equal(env.readerMaxPages, 16);
  assert.equal(env.readerPageChars, 12000);
  assert.equal(env.readerVision, true);
  assert.equal(env.readerTotalSec, 240);
});

test('browserSearch: a never-resolving provider times out with reason timeout', async () => {
  seedUser('u_to', 'b_to', 'Scout', 'c_to');
  mock.method(computers, 'getComputer', async () => ({ id: 'c_to', status: 'running', name: 'c_to' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  mock.method(computers, 'cdpFetch', () => new Promise(() => {}));
  setBrowserTimeoutForTests(50);
  try {
    const out = await browserSearch({ userId: 'u_to', botId: 'b_to' }, 'red shoes', 5);
    assert.deepEqual(out, { ok: false, reason: 'timeout' });
  } finally {
    setBrowserTimeoutForTests(null);
  }
});

test('browserSearch: no computer row is unavailable without waking anything', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_norow', 'u_norow@example.test', 'Scout', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,1,?,?)').run('b_norow', 'u_norow', 'Scout', t, t);
  db.prepare('DELETE FROM computers WHERE user_id=?').run('u_norow');
  const getC = mock.method(computers, 'getComputer', async () => ({ id: 'c', status: 'running', name: 'c' }));
  const out = await browserSearch({ userId: 'u_norow', botId: 'b_norow' }, 'red shoes', 5);
  assert.deepEqual(out, { ok: false, reason: 'unavailable' });
  assert.equal(getC.mock.calls.length, 0);
});

test('browserSearch: an empty computer_id is unavailable without waking anything', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_empty', 'u_empty@example.test', 'Scout', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,1,?,?)').run('b_empty', 'u_empty', 'Scout', t, t);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,NULL,?,?)').run('u_empty', 'absent', t);
  const getC = mock.method(computers, 'getComputer', async () => ({ id: 'c', status: 'running', name: 'c' }));
  const out = await browserSearch({ userId: 'u_empty', botId: 'b_empty' }, 'red shoes', 5);
  assert.deepEqual(out, { ok: false, reason: 'unavailable' });
  assert.equal(getC.mock.calls.length, 0);
});
