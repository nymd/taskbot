import { test } from 'node:test';
import assert from 'node:assert/strict';
import { innerToolCalls, normalizeComposioArgs } from '../src/app-accounts.js';
import { composioFailure } from '../src/agent/tools.js';

const M = 'COMPOSIO_MULTI_EXECUTE_TOOL';

test('account inside arguments moves to the item level', () => {
  const args = { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@b.c', account: ' main ' } }] };
  const out = normalizeComposioArgs(M, args);
  assert.deepEqual(out.tools[0], { tool_slug: 'GMAIL_SEND_EMAIL', account: 'main', arguments: { recipient_email: 'a@b.c' } });
  assert.equal(args.tools[0].arguments.account, ' main ', 'input not mutated');
  assert.equal((args.tools[0] as any).account, undefined);
});

test('an item-level account wins and the item is left untouched', () => {
  const item = { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work', arguments: { account: 'main' } };
  const out = normalizeComposioArgs(M, { tools: [item] });
  assert.equal(out.tools[0], item);
});

test('other tools and args without an item list are unchanged', () => {
  const a = { tools: [{ tool_slug: 'X', arguments: { account: 'main' } }] };
  assert.equal(normalizeComposioArgs('COMPOSIO_SEARCH_TOOLS', a), a);
  const b = { foo: 1 };
  assert.equal(normalizeComposioArgs(M, b), b);
  assert.equal(normalizeComposioArgs(M, undefined), undefined);
});

test('innerToolCalls sees an account given inside arguments', () => {
  const calls = innerToolCalls(M, { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { account: 'main' } }] });
  assert.deepEqual(calls, [{ slug: 'GMAIL_SEND_EMAIL', account: 'main' }]);
});

test('a failed call shows each item error to the model', () => {
  const r = {
    data: {
      results: [
        { error: 'Multiple gmail accounts connected. Specify which to use via the \'account\' field:\n- "work"\n- "main"', tool_slug: 'GMAIL_GET_PROFILE', index: 0 },
        { response: { successful: true }, tool_slug: 'GMAIL_LIST_LABELS', index: 1 },
      ],
      error_count: 1,
    },
    error: '1 out of 2 tools failed',
    logId: 'log_x',
  };
  const out = JSON.stringify(composioFailure(r));
  assert.match(out, /Multiple gmail accounts connected/);
  assert.match(out, /"tool_slug":"GMAIL_GET_PROFILE"/);
  assert.doesNotMatch(out, /GMAIL_LIST_LABELS/);
  assert.deepEqual(composioFailure({ error: 'boom', logId: 'l' }), { error: 'boom', logId: 'l' });
});
