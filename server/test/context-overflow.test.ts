import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composioRetryAllowed, withOverflowRecovery, CONTEXT_FULL_NOTICE, type OverflowHooks } from '../src/agent/loop.js';

const overflowError = () => Object.assign(new Error('400 prepared prompt exceeds Engine max_context 40960'), { status: 400 });

test('composioRetryAllowed', () => {
  assert.equal(composioRetryAllowed({ status: 400, message: 'bad schema' }, 50, 40), true);
  assert.equal(composioRetryAllowed({ status: 400, message: 'bad schema' }, 40, 40), false);
  assert.equal(composioRetryAllowed({ status: 400, code: 'context_length_exceeded', message: 'x' }, 50, 40), false);
  assert.equal(composioRetryAllowed(overflowError(), 50, 40), false);
  assert.equal(composioRetryAllowed({ status: 500 }, 50, 40), false);
});

type RecordedHooks = OverflowHooks & {
  calls: { budget: number; compact: [number, number][]; notice: string[] };
};

function makeHooks(_overflows: number, compactResult: boolean | ((n: number) => boolean) = true, contextTokens: number | null = 40960): RecordedHooks {
  const calls = { budget: 0, compact: [] as [number, number][], notice: [] as string[] };
  const hooks: RecordedHooks = {
    calls,
    budget: async () => {
      calls.budget++;
      return { contextTokens, compactChars: 81100, stepOutputChars: 36864, transcriptChars: 64728 };
    },
    compact: async (limit, transcriptChars) => {
      calls.compact.push([limit, transcriptChars]);
      return typeof compactResult === 'function' ? compactResult(calls.compact.length) : compactResult;
    },
    notice: (text) => { calls.notice.push(text); },
  };
  return hooks;
}

const liveSignal = () => new AbortController().signal;

test('withOverflowRecovery: success first time', async () => {
  const hooks = makeHooks(0);
  let n = 0;
  const out = await withOverflowRecovery(async () => { n++; return 'ok'; }, hooks, liveSignal());
  assert.equal(out, 'ok');
  assert.equal(n, 1);
  assert.equal(hooks.calls.budget, 0);
  assert.equal(hooks.calls.compact.length, 0);
  assert.equal(hooks.calls.notice.length, 0);
});

test('withOverflowRecovery: overflow once then success', async () => {
  const hooks = makeHooks(1);
  let n = 0;
  const out = await withOverflowRecovery(async () => { n++; if (n === 1) throw overflowError(); return 'ok'; }, hooks, liveSignal());
  assert.equal(out, 'ok');
  assert.deepEqual(hooks.calls.notice, [CONTEXT_FULL_NOTICE]);
  assert.deepEqual(hooks.calls.compact, [[Math.floor(81100 * 0.6), 64728]]);
});

test('withOverflowRecovery: overflow twice then success', async () => {
  const hooks = makeHooks(2);
  let n = 0;
  const out = await withOverflowRecovery(async () => { n++; if (n <= 2) throw overflowError(); return 'ok'; }, hooks, liveSignal());
  assert.equal(out, 'ok');
  assert.deepEqual(hooks.calls.compact, [[Math.floor(81100 * 0.6), 64728], [Math.floor(81100 * 0.35), 64728]]);
  assert.deepEqual(hooks.calls.notice, [CONTEXT_FULL_NOTICE, CONTEXT_FULL_NOTICE]);
});

test('withOverflowRecovery: overflow three times rejects', async () => {
  const hooks = makeHooks(3);
  let n = 0;
  await assert.rejects(
    withOverflowRecovery(async () => { n++; throw overflowError(); }, hooks, liveSignal()),
    /no longer fits the model's context \(40960 tokens\)/,
  );
  assert.equal(n, 3);
  assert.equal(hooks.calls.compact.length, 2);
  assert.equal(hooks.calls.notice.length, 2);
});

test('withOverflowRecovery: compact without progress rejects after one compact', async () => {
  const hooks = makeHooks(1, false);
  let n = 0;
  await assert.rejects(
    withOverflowRecovery(async () => { n++; throw overflowError(); }, hooks, liveSignal()),
    /no longer fits the model's context \(40960 tokens\)/,
  );
  assert.equal(n, 1);
});

test('withOverflowRecovery: non-overflow error rethrown as is, no hooks', async () => {
  const hooks = makeHooks(0);
  const err = new Error('boom');
  await assert.rejects(
    withOverflowRecovery(async () => { throw err; }, hooks, liveSignal()),
    (e: any) => e === err,
  );
  assert.equal(hooks.calls.budget, 0);
  assert.equal(hooks.calls.compact.length, 0);
  assert.equal(hooks.calls.notice.length, 0);
});

test('withOverflowRecovery: aborted signal rethrows the overflow error, no hooks', async () => {
  const hooks = makeHooks(0);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    withOverflowRecovery(async () => { throw overflowError(); }, hooks, ctrl.signal),
    (e: any) => e.status === 400,
  );
  assert.equal(hooks.calls.budget, 0);
  assert.equal(hooks.calls.compact.length, 0);
  assert.equal(hooks.calls.notice.length, 0);
});

test('withOverflowRecovery: unknown context tokens in the context-full error', async () => {
  const hooks = makeHooks(3, true, null);
  await assert.rejects(
    withOverflowRecovery(async () => { throw overflowError(); }, hooks, liveSignal()),
    /\(unknown tokens\)/,
  );
});
