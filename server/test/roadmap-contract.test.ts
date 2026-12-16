import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enqueueSelf, isPaused, setSelfEnqueue } from '../src/agent/origin.js';
import { runLedgered } from '../src/reliability.js';
import { fileItem, inboxApi, listItems } from '../src/inbox.js';

test('enqueueSelf toggles with setSelfEnqueue', async () => {
  assert.equal(enqueueSelf('b', 'x'), false);
  setSelfEnqueue(() => true);
  assert.equal(enqueueSelf('b', 'x'), true);
  setSelfEnqueue(null);
  assert.equal(enqueueSelf('b', 'x'), false);
});

test('runLedgered resolves with the inner result', async () => {
  assert.equal(await runLedgered('b', 'c', async () => 7), 7);
});

test('listItems stub returns empty', () => {
  assert.deepEqual(listItems('u'), []);
});

test('fileItem returns an item, isPaused stub is false', () => {
  const r = fileItem('u', { kind: 'finding', title: 't' });
  assert.equal(isPaused('u'), false);
  assert.equal(r.created, true);
});

test('inboxApi requires a session', async () => {
  const res = await inboxApi.request('/');
  assert.equal(res.status, 401);
});
