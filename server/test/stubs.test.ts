import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEB_TOOLS } from '../src/agent/websearch.js';
import { agent } from '../src/desktop/agent-client.js';

test('WEB_TOOLS is empty', () => {
  assert.deepEqual(WEB_TOOLS, []);
});

test('agent.health resolves false', async () => {
  assert.equal(await agent.health({ host: 'h', token: 't' }), false);
});
