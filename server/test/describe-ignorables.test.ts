import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeSelfArgs } from '../src/agent/loop.js';

const IGNORED = ['\u2028', '\u2029', '\uFE0F', '\u{E0100}', '\u034F'];

for (const ch of IGNORED) {
  test(`describeSelfArgs escapes U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')} in an approval`, () => {
    const detail = describeSelfArgs({ brief: 'a' + ch + 'b' });
    const hex = ch.codePointAt(0)!.toString(16).padStart(4, '0');
    assert.ok(!detail.includes(ch), `the raw U+${hex} reached the approval text`);
    assert.ok(detail.includes(`\\u${hex}`), `U+${hex} is escaped in the approval text`);
    assert.ok(detail.includes('a') && detail.includes('b'), 'the visible characters around it stay');
  });
}

test('describeSelfArgs leaves plain ASCII and a newline unchanged', () => {
  const args = { brief: 'line one\nline two\tstill plain' };
  assert.equal(describeSelfArgs(args), JSON.stringify(args, null, 2));
});