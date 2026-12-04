import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitStepOutputs, CUT_MARK } from '../src/agent/context-fit.js';

// The cut mark at the end of a cut text must equal CUT_MARK(kept, total).
const endingMark = (text: string, total: number) => {
  const m = text.match(/kept (\d+) of (\d+) characters\)$/);
  assert.ok(m, 'cut text ends with the cut mark');
  assert.ok(text.endsWith(CUT_MARK(Number(m![1]), Number(m![2]))), 'mark equals CUT_MARK(kept, total)');
  assert.equal(Number(m![2]), total);
};

test('under the budget returns the same array', () => {
  const items = [
    { type: 'function_call_output', call_id: 'a', output: 'x'.repeat(100) },
    { type: 'function_call_output', call_id: 'b', output: 'y'.repeat(200) },
  ];
  assert.equal(fitStepOutputs(items, 1000), items);
});

test('one big output is cut to the budget with the mark and extra fields kept', () => {
  const input = { type: 'function_call_output', call_id: 'call_1', output: 'a'.repeat(50000), __endTurn: true };
  const out = fitStepOutputs([input], 10000);
  assert.equal(out.length, 1);
  const item = out[0] as typeof input;
  assert.notEqual(item, input);
  assert.equal(item.call_id, 'call_1');
  assert.equal(item.__endTurn, true);
  const o = item.output as string;
  assert.ok(o.length <= 10000);
  assert.equal(o[0], 'a');
  endingMark(o, 50000);
  assert.equal(input.output.length, 50000);
});

test('fair share: small output untouched, big ones split the rest', () => {
  const items = [
    { type: 'function_call_output', call_id: 'a', output: 'a'.repeat(1000) },
    { type: 'function_call_output', call_id: 'b', output: 'b'.repeat(30000) },
    { type: 'function_call_output', call_id: 'c', output: 'c'.repeat(30000) },
  ];
  const out = fitStepOutputs(items, 21000);
  assert.equal(out.length, 3);
  assert.equal(out[0], items[0]);
  assert.ok((out[1].output as string).length <= 10000);
  assert.ok((out[2].output as string).length <= 10000);
  const sum = out.reduce((s, it) => s + (it.output as string).length, 0);
  assert.ok(sum <= 21000, `sum ${sum} <= 21000`);
});

test('images are untouched, text part cut with the mark', () => {
  const image = { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' };
  const items = [
    { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 's'.repeat(30000) }, image] },
    { type: 'function_call_output', call_id: 'b', output: 't'.repeat(30000) },
  ];
  const out = fitStepOutputs(items, 20000);
  const arr = (out[0].output as { type: string; text?: string; image_url?: string }[]);
  assert.deepEqual(arr[1], image);
  endingMark(arr[0].text!, 30000);
  const totalText = arr[0].text!.length + (out[1].output as string).length;
  assert.ok(totalText <= 20000, `total text ${totalText} <= 20000`);
});

test('multiple text parts: first whole, second cut with the mark', () => {
  const items = [
    {
      type: 'function_call_output',
      call_id: 'a',
      output: [
        { type: 'input_text', text: 'x'.repeat(5000) },
        { type: 'input_text', text: 'y'.repeat(5000) },
      ],
    },
  ];
  const out = fitStepOutputs(items, 6000);
  const parts = (out[0].output as { type: string; text: string }[]);
  assert.equal(parts[0].text.length, 5000);
  assert.ok(parts[1].text.length <= 1000);
  endingMark(parts[1].text, 5000);
  assert.ok(!parts.some((p) => p.text.length > 1000 && p.text.includes('y')));
});

test('multiple text parts: first whole, second cut, later parts emptied', () => {
  const items = [
    {
      type: 'function_call_output',
      call_id: 'a',
      output: [
        { type: 'input_text', text: 'x'.repeat(5000) },
        { type: 'input_text', text: 'y'.repeat(5000) },
        { type: 'input_text', text: 'z'.repeat(5000) },
      ],
    },
  ];
  const out = fitStepOutputs(items, 6000);
  const parts = (out[0].output as { type: string; text: string }[]);
  assert.equal(parts[0].text.length, 5000);
  assert.ok(parts[1].text.length <= 1000);
  endingMark(parts[1].text, 5000);
  assert.equal(parts[2].text, '');
});

test('zero-length and non-text outputs are returned unchanged', () => {
  const empty = { type: 'function_call_output', call_id: 'a', output: '' };
  const num = { type: 'function_call_output', call_id: 'b', output: 42 };
  const imgOnly = { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_image', image_url: 'x' }] };
  const big = { type: 'function_call_output', call_id: 'd', output: 'z'.repeat(5000) };
  const out = fitStepOutputs([empty, num, imgOnly, big] as any[], 1000);
  assert.equal(out[0], empty);
  assert.equal(out[1], num);
  assert.equal(out[2], imgOnly);
  assert.notEqual(out[3], big);
});

test('maxChars of 0 (and negative) cuts to exactly the mark', () => {
  const items = [{ type: 'function_call_output', call_id: 'a', output: '0123456789' }];
  const zero = fitStepOutputs(items, 0);
  assert.equal(zero[0].output, CUT_MARK(0, 10));
  const neg = fitStepOutputs(items, -5);
  assert.equal(neg[0].output, CUT_MARK(0, 10));
});

test('array case does not mutate the input', () => {
  const items = [
    {
      type: 'function_call_output',
      call_id: 'a',
      output: [
        { type: 'input_text', text: 'x'.repeat(5000) },
        { type: 'input_image', image_url: 'data:image/jpeg;base64,AA' },
        { type: 'input_text', text: 'y'.repeat(5000) },
      ],
    },
    { type: 'function_call_output', call_id: 'b', output: 'z'.repeat(5000) },
  ];
  const copy = structuredClone(items);
  const out = fitStepOutputs(items, 6000);
  assert.deepEqual(items, copy);
  assert.equal(out.length, items.length);
});
