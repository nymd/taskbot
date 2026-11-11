import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDesktop } from '../src/desktop/provider.js';
import { OrgoError } from '../src/provider-types.js';
import { WEB_TOOLS } from '../src/agent/websearch.js';
import { agent } from '../src/desktop/agent-client.js';

test('localDesktop.getComputer rejects with OrgoError 501', async () => {
  await assert.rejects(
    () => localDesktop.getComputer('x'),
    (e: unknown) => e instanceof OrgoError && e.status === 501,
  );
});

test('WEB_TOOLS is empty', () => {
  assert.deepEqual(WEB_TOOLS, []);
});

test('agent.health resolves false', async () => {
  assert.equal(await agent.health({ host: 'h', token: 't' }), false);
});
