import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pruneImages, gatedParallelHead, makeLimiter, SHELL_PARALLEL_LIMIT, nextSilentSteps, PROGRESS_NUDGE_STEPS } from '../src/agent/loop.js';

const allowAll = () => ({ decision: 'allow' });
const call = (name: string) => ({ name, arguments: '{}' });

const shot = (id: string) => ({
  type: 'function_call_output',
  call_id: id,
  output: [{ type: 'input_text', text: 'Current screen.' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,AA' }],
});

const history = (n: number): any[] => {
  const items: any[] = [];
  for (let i = 0; i < n; i++) {
    items.push(shot('c' + i));
    if (i % 2 === 1) items.push({ role: 'user', content: `note ${i}` });
  }
  return items;
};

const inlineShots = (items: any[]) =>
  items.filter((it) => Array.isArray(it.output) && it.output.some((c: any) => c?.type === 'input_image')).length;

test('gatedParallelHead with an allow-all gate counts the parallel-safe head', () => {
  assert.equal(gatedParallelHead([], allowAll), 0);
  assert.equal(gatedParallelHead([call('search_web'), call('read_webpage'), call('computer_click'), call('search_web')], allowAll), 2);
  assert.equal(gatedParallelHead([call('computer_click'), call('search_web')], allowAll), 0);
  assert.equal(gatedParallelHead([call('recall'), call('list_subagents'), call('read_webpage')], allowAll), 3);
  assert.equal(gatedParallelHead([call('shell'), call('search_web'), call('computer_click'), call('shell')], allowAll), 2);
  assert.equal(gatedParallelHead([call('shell')], allowAll), 1);
});

test('makeLimiter caps concurrency and still runs every queued job', async () => {
  const gate = makeLimiter(2);
  let active = 0;
  let peak = 0;
  const finished: number[] = [];
  const jobs = [1, 2, 3, 4, 5].map((n) =>
    gate(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      finished.push(n);
      return n;
    }),
  );
  const out = await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.deepEqual(out, [1, 2, 3, 4, 5]);
  assert.deepEqual(finished, [1, 2, 3, 4, 5]);
});

test('the shell parallel cap is a small number', () => {
  assert.ok(SHELL_PARALLEL_LIMIT >= 2 && SHELL_PARALLEL_LIMIT <= 4);
});

test('nextSilentSteps counts silent tool steps and resets on user-visible text', () => {
  const calls = [{ type: 'function_call', call_id: 'a', name: 'search_web', arguments: '{}' }];
  assert.equal(PROGRESS_NUDGE_STEPS, 6);
  assert.equal(nextSilentSteps(0, calls), 1);
  assert.equal(nextSilentSteps(1, calls), 2);
  assert.equal(nextSilentSteps(5, calls), 6);
  assert.equal(nextSilentSteps(6, [{ type: 'message', text: 'found two shops' }]), 0);
  assert.equal(nextSilentSteps(6, [{ type: 'message', text: '' }, calls[0]]), 7);
  assert.equal(nextSilentSteps(2, [{ type: 'function_call_output', call_id: 'a', output: 'x' }]), 2);
});

test('pruneImages keeps 3, 6, 3, 6, 3 inline for 3, 6, 7, 10, 11 screenshots', () => {
  const expected: Record<number, number> = { 3: 3, 6: 6, 7: 3, 10: 6, 11: 3 };
  for (const [n, want] of Object.entries(expected)) {
    assert.equal(inlineShots(pruneImages(history(Number(n)))), want, `n=${n}`);
  }
});

test('pruneImages omitted set unchanged from 8 to 9 screenshots', () => {
  const p8 = pruneImages(history(8));
  const p9 = pruneImages(history(9));
  assert.deepEqual(p9.slice(0, p8.length), p8);
});

test('text-only items are returned unchanged', () => {
  const items = [
    { role: 'user', content: 'hi' },
    { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'x' }] },
    { type: 'function_call_output', call_id: 'b', output: 'plain' },
  ];
  const out = pruneImages(items);
  assert.equal(out.length, 3);
  assert.equal(out[0], items[0]);
  assert.equal(out[1], items[1]);
  assert.equal(out[2], items[2]);
});

test('pruneImages does not mutate the input array or its items', () => {
  const items = history(11);
  const before = structuredClone(items);
  pruneImages(items);
  assert.deepEqual(items, before);
});

test('omitted images become exactly the caption part', () => {
  const out = pruneImages(history(7));
  const omitted = out.filter((it) => Array.isArray(it.output) && it.output.some((c: any) => c?.text === '[older screenshot omitted]'));
  assert.equal(omitted.length, 4);
  for (const it of omitted) {
    assert.deepEqual(it.output, [
      { type: 'input_text', text: 'Current screen.' },
      { type: 'input_text', text: '[older screenshot omitted]' },
    ]);
  }
});
