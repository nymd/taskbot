import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoReplyFor, finalAssistantText, type Trigger } from '../src/agent/loop.js';

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

test('finalAssistantText: picks the last assistant message text', () => {
  const output = [
    msg('first'),
    { type: 'function_call', name: 'search_web', arguments: '{}' },
    msg('second'),
    { type: 'function_call', name: 'read_webpage', arguments: '{}' },
  ];
  assert.equal(finalAssistantText(output), 'second');
});

test('finalAssistantText: joins content parts of one message', () => {
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a ' }, { type: 'output_text', text: 'b' }] }];
  assert.equal(finalAssistantText(output), 'a b');
});

test('finalAssistantText: empty output has no text', () => {
  assert.equal(finalAssistantText([{ type: 'function_call', name: 'search_web', arguments: '{}' }]), '');
  assert.equal(finalAssistantText([]), '');
});

const botTrigger = (over: Partial<Extract<Trigger, { type: 'bot' }>> = {}): Trigger => ({
  type: 'bot', fromBotId: 'b_other', fromName: 'Other', text: 'ping', depth: 1, ...over,
});

test('autoReplyFor: bot trigger with text replies to the sender at depth+1', () => {
  const r = autoReplyFor(botTrigger(), new Set<string>(), 'hello there', 1);
  assert.deepEqual(r, { toBotId: 'b_other', text: 'hello there', depth: 2 });
});

test('autoReplyFor: trims the reply text', () => {
  const r = autoReplyFor(botTrigger(), new Set<string>(), '  hello  \n', 0);
  assert.deepEqual(r, { toBotId: 'b_other', text: 'hello', depth: 1 });
});

test('autoReplyFor: null when the sender was already messaged this turn', () => {
  assert.equal(autoReplyFor(botTrigger(), new Set(['b_other']), 'hello', 1), null);
});

test('autoReplyFor: null for a reply trigger', () => {
  assert.equal(autoReplyFor(botTrigger({ reply: true }), new Set<string>(), 'hello', 1), null);
});

test('autoReplyFor: null when the text is empty', () => {
  assert.equal(autoReplyFor(botTrigger(), new Set<string>(), '   ', 1), null);
});

test('autoReplyFor: null at depth 3', () => {
  assert.equal(autoReplyFor(botTrigger({ depth: 3 }), new Set<string>(), 'hello', 3), null);
});

test('autoReplyFor: null for a user trigger', () => {
  assert.equal(autoReplyFor({ type: 'user', text: 'hi' }, new Set<string>(), 'hello', 0), null);
});
