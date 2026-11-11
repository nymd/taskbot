import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveToolImages } from '../src/agent/tool-images.js';

const HEADER = '[Screenshots from your tool calls above, in order. They come from your own computer, not from the user.]';

test('no images: deep-equal and same item objects', () => {
  const items = [{ role: 'user', content: 'hi' }, { type: 'function_call_output', call_id: 'a', output: 'x' }];
  const out = moveToolImages(items);
  assert.deepEqual(out, items);
  assert.equal(out[0], items[0]);
  assert.equal(out[1], items[1]);
});

test('one screenshot', () => {
  const call = { type: 'function_call', call_id: 'c1', name: 'computer_screenshot', arguments: '{}' };
  const img = { type: 'input_image', image_url: 'data:image/jpeg;base64,AA', detail: 'high' };
  const out = moveToolImages([
    call,
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Current screen.' }, img] },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0], call);
  assert.equal(out[1].type, 'function_call_output');
  assert.equal(out[1].call_id, 'c1');
  assert.equal(out[1].output, 'Current screen.\n[Screenshot attached in the next message.]');
  assert.equal(out[2].role, 'user');
  assert.deepEqual(out[2].content, [
    { type: 'input_text', text: HEADER },
    { type: 'input_text', text: 'Screenshot from tool call c1:' },
    img,
  ]);
  assert.equal(out[2].content[2], img);
});

test('image-only output', () => {
  const out = moveToolImages([
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,AA' }] },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].output, '[Screenshot attached in the next message.]');
});

test('two outputs in one run, both with images, then an assistant message', () => {
  const img1 = { type: 'input_image', image_url: 'data:image/jpeg;base64,AA' };
  const img2 = { type: 'input_image', image_url: 'data:image/jpeg;base64,BB' };
  const assistant = { type: 'message', role: 'assistant', content: [] };
  const out = moveToolImages([
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: img1.image_url }] },
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: img2.image_url }] },
    assistant,
  ]);
  assert.equal(out.length, 4);
  assert.equal(out[0].output, '[Screenshot attached in the next message.]');
  assert.equal(out[1].output, 'ok\n[Screenshot attached in the next message.]');
  assert.equal(out[3], assistant);
  const msg = out[2];
  assert.equal(msg.role, 'user');
  assert.equal(msg.content[0].text, HEADER);
  assert.equal(msg.content[1].text, 'Screenshot from tool call c1:');
  assert.equal(msg.content[2].image_url, 'data:image/jpeg;base64,AA');
  assert.equal(msg.content[3].text, 'Screenshot from tool call c2:');
  assert.equal(msg.content[4].image_url, 'data:image/jpeg;base64,BB');
});

test('two runs separated by a function_call: one user message after each run', () => {
  const out = moveToolImages([
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'a' }] },
    { type: 'function_call', call_id: 'c2', name: 't', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: 'b' }] },
  ]);
  assert.equal(out.length, 5);
  assert.equal(out[1].role, 'user');
  assert.equal(out[1].content[1].text, 'Screenshot from tool call c1:');
  assert.equal(out[4].role, 'user');
  assert.equal(out[4].content[1].text, 'Screenshot from tool call c2:');
});

test('run mixing a string output and an image output', () => {
  const strOut = { type: 'function_call_output', call_id: 'c1', output: 'plain' };
  const out = moveToolImages([
    strOut,
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: 'b' }] },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0], strOut);
  assert.equal(out[0].output, 'plain');
  assert.equal(out[1].output, '[Screenshot attached in the next message.]');
  assert.equal(out[2].role, 'user');
  assert.equal(out[2].content[1].text, 'Screenshot from tool call c2:');
});

test('run at the end of the array', () => {
  const out = moveToolImages([
    { role: 'user', content: 'hi' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'b' }] },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].role, 'user');
  assert.equal(out[1].output, '[Screenshot attached in the next message.]');
  assert.equal(out[2].role, 'user');
  assert.equal(out[2].content[0].text, HEADER);
});

test('array output without images stays an array', () => {
  const it = { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'x' }] };
  const out = moveToolImages([it]);
  assert.equal(out.length, 1);
  assert.equal(out[0], it);
  assert.deepEqual(out[0].output, [{ type: 'input_text', text: 'x' }]);
});

test('empty input', () => {
  assert.deepEqual(moveToolImages([]), []);
});

test('input and its objects are unchanged', () => {
  const items = [
    { type: 'function_call', call_id: 'c1', name: 't', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', image_url: 'a' }] },
    { type: 'message', role: 'assistant', content: [] },
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: 'b' }] },
  ];
  const before = structuredClone(items);
  const out = moveToolImages(items);
  assert.deepEqual(items, before);
  assert.equal(out.length, 6);
});
