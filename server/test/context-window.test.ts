import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import {
  parseContextTokens,
  budgetFor,
  contextTokens,
  contextBudget,
  isContextOverflow,
  setContextTokensForTests,
  SUMMARY_RESERVE_TOKENS,
} from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';

const NINFER_BODY = {
  data: [
    {
      id: 'shop-inkling2-mini',
      context_length: 40960,
      context_window: 40960,
      max_model_len: 40960,
      meta: { n_ctx: 40960, n_ctx_train: 1048576 },
    },
  ],
};

function seedBot(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

test('parseContextTokens: NInfer body, model match, single-entry fallback, two-entry match and no-match', () => {
  assert.equal(parseContextTokens(NINFER_BODY, 'shop-inkling2-mini'), 40960);
  assert.equal(parseContextTokens(NINFER_BODY, 'other'), 40960);
  assert.equal(
    parseContextTokens(
      { data: [{ id: 'a' }, { id: 'b', max_model_len: 16384 }] },
      'b'
    ),
    16384
  );
  assert.equal(parseContextTokens({ data: [{ id: 'a' }, { id: 'b' }] }, 'c'), null);
});

test('parseContextTokens: bad shapes and non-usable fields return null or fall through', () => {
  assert.equal(parseContextTokens({ data: [{ id: 'x', meta: { n_ctx_train: 1048576 } }] }, 'x'), null);
  assert.equal(parseContextTokens({}, 'x'), null);
  assert.equal(parseContextTokens(null, 'x'), null);
  assert.equal(parseContextTokens({ data: 'x' }, 'x'), null);
  assert.equal(parseContextTokens({ data: [{ id: 'x', context_length: 0 }] }, 'x'), null);
  assert.equal(parseContextTokens({ data: [{ id: 'x', context_length: '40960' }] }, 'x'), null);
  assert.equal(
    parseContextTokens(
      { data: [{ id: 'x', context_length: 0, context_window: 8192 }] },
      'x'
    ),
    8192
  );
});

test('budgetFor: the Inkling 2 Mini window gives the main bot more than its subagents', () => {
  assert.deepEqual(budgetFor(40960, false, {}), { contextTokens: 40960, compactChars: 81100, stepOutputChars: 36864, transcriptChars: 64728 });
  assert.deepEqual(budgetFor(40960, true, {}), { contextTokens: 40960, compactChars: 51608, stepOutputChars: 36864, transcriptChars: 64728 });
  for (const C of [16384, 40960, 196608]) {
    assert.ok(budgetFor(C, false, {}).compactChars > budgetFor(C, true, {}).compactChars, `main > subagent at ${C}`);
  }
});

test('budgetFor: null context keeps the large fallback budgets', () => {
  assert.deepEqual(budgetFor(null, false, {}), { contextTokens: null, compactChars: 300000, stepOutputChars: 120000, transcriptChars: 200000 });
});

test('budgetFor: env overrides, empty and invalid values count as unset', () => {
  assert.equal(budgetFor(40960, false, { GROKBOT_COMPACT_TOKENS: '22000' }).compactChars, 88000);
  assert.equal(budgetFor(40960, true, { GROKBOT_COMPACT_TOKENS: '22000' }).compactChars, 51608);
  assert.equal(budgetFor(196608, true, { GROKBOT_COMPACT_TOKENS: '22000' }).compactChars, 88000);
  assert.equal(budgetFor(null, false, { GROKBOT_COMPACT_CHARS: '50000' }).compactChars, 50000);
  assert.equal(budgetFor(40960, true, { GROKBOT_SUBAGENT_COMPACT_TOKENS: '5000' }).compactChars, 20000);
  assert.equal(budgetFor(40960, false, { GROKBOT_SUBAGENT_COMPACT_TOKENS: '5000' }).compactChars, 81100);
  assert.equal(budgetFor(40960, false, { GROKBOT_COMPACT_TOKENS: '' }).compactChars, 81100);
  assert.equal(budgetFor(40960, false, { GROKBOT_COMPACT_TOKENS: 'abc' }).compactChars, 81100, 'non-numeric tokens count as unset (derived)');
  assert.equal(budgetFor(null, false, { GROKBOT_COMPACT_TOKENS: 'abc' }).compactChars, 300000, 'non-numeric tokens with no window fall back to 300,000');
});

test('budgetFor: tiny windows still get a usable budget', () => {
  const b = budgetFor(1000, false, {});
  assert.equal(b.contextTokens, 1000);
  assert.ok(b.compactChars > 0);
  assert.ok(b.stepOutputChars > 0);
  assert.ok(b.transcriptChars >= 8000);
});

test('isContextOverflow: overflow codes and messages match, other errors do not', () => {
  assert.equal(isContextOverflow({ status: 400, code: 'context_length_exceeded', message: 'x' }), true);
  assert.equal(isContextOverflow({ error: { code: 'context_length_exceeded' } }), true);
  assert.equal(isContextOverflow(new Error('400 prepared prompt exceeds Engine max_context 40960')), true);
  assert.equal(isContextOverflow(new Error("This model's maximum context length is 8192 tokens")), true);
  assert.equal(isContextOverflow(new Error('400 invalid tool schema')), false);
  assert.equal(isContextOverflow(null), false);
  assert.equal(isContextOverflow(undefined), false);
  assert.equal(isContextOverflow('string'), false);
});

test('isContextOverflow: rate limits (429) are not overflows', () => {
  assert.equal(isContextOverflow({ status: 429, message: 'too many tokens per minute' }), false);
  assert.equal(isContextOverflow({ error: { status: 429 }, message: 'too many tokens' }), false);
  assert.equal(isContextOverflow({ status: 400, message: 'too many tokens per minute' }), true);
});

test('contextTokens: test override, unreachable server, and concurrent calls', async () => {
  setContextTokensForTests(12345);
  assert.equal(await contextTokens(), 12345);

  setContextTokensForTests(undefined);
  const t0 = Date.now();
  assert.equal(await contextTokens(), null);
  assert.ok(Date.now() - t0 < 4000, 'resolves within 4 s');

  setContextTokensForTests(undefined);
  assert.deepEqual(await Promise.all([contextTokens(), contextTokens()]), [null, null]);
});

test('contextBudget: no bot row means a main bot', async () => {
  setContextTokensForTests(40960);
  try {
    assert.deepEqual(await contextBudget('nope'), { contextTokens: 40960, compactChars: 81100, stepOutputChars: 36864, transcriptChars: 64728 });
  } finally {
    setContextTokensForTests(undefined);
  }
});

test('contextTokens: stubbed fetch dedupes concurrent calls, caches, and goes stale-while-error', async () => {
  let calls = 0;
  let fail = false;
  const real = globalThis.fetch;
  globalThis.fetch = (async (_input: any) => {
    calls++;
    if (fail) throw new Error('boom');
    return new Response(JSON.stringify(NINFER_BODY), { status: 200 });
  }) as typeof globalThis.fetch;
  setContextTokensForTests(undefined);
  try {
    const [a, b] = await Promise.all([contextTokens(), contextTokens()]);
    assert.equal(a, 40960);
    assert.equal(b, 40960);
    assert.equal(calls, 1);
    assert.equal(await contextTokens(), 40960);
    assert.equal(calls, 1, 'cached, no new fetch');

    fail = true;
    assert.equal(await contextTokens({ refresh: true }), 40960, 'stale-while-error keeps the last good value');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = real;
    setContextTokensForTests(undefined);
  }
});

test('contextBudget: a subagent bot row gets the subagent budget', async () => {
  initSubagents();
  seedBot('cw_parent');
  seedBot('cw_child');
  db.prepare('UPDATE bots SET parent_bot_id=? WHERE id=?').run('cw_parent', 'cw_child');
  setContextTokensForTests(40960);
  try {
    assert.equal((await contextBudget('cw_child')).compactChars, 51608);
    assert.equal((await contextBudget('cw_parent')).compactChars, 81100);
  } finally {
    setContextTokensForTests(undefined);
  }
});
