import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDesktop } from '../src/desktop/provider.js';
import { OrgoError } from '../src/provider-types.js';
import { agent } from '../src/desktop/agent-client.js';

test('localDesktop.getComputer rejects with OrgoError 501', async () => {
  await assert.rejects(
    () => localDesktop.getComputer('x'),
    (e: unknown) => e instanceof OrgoError && e.status === 501,
  );
});

test('agent.health resolves false', async () => {
  assert.equal(await agent.health({ host: 'h', token: 't' }), false);
});
