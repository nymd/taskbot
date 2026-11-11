import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { builtinToolsFor, compactionMethod, toolImagesMode, xaiBodyFields } from '../src/agent/llm-compat.js';
import { selectProvider } from '../src/provider-types.js';

test('builtinToolsFor: xAI without SearXNG gets both built-in tools', () => {
  assert.deepEqual(builtinToolsFor({ isXai: true, searxngUrl: '' }), [{ type: 'web_search' }, { type: 'x_search' }]);
});

test('builtinToolsFor: xAI with SearXNG gets none', () => {
  assert.deepEqual(builtinToolsFor({ isXai: true, searxngUrl: 'http://127.0.0.1:9' }), []);
});

test('builtinToolsFor: local gets none with or without SearXNG', () => {
  assert.deepEqual(builtinToolsFor({ isXai: false, searxngUrl: '' }), []);
  assert.deepEqual(builtinToolsFor({ isXai: false, searxngUrl: 'http://127.0.0.1:9' }), []);
});

test('xaiBodyFields: local sends none of the xAI-only fields', () => {
  const body = xaiBodyFields({ isXai: false, botId: 'b1', generation: 3, userId: 'u1' });
  assert.deepEqual(body, {});
  assert.ok(!('include' in body));
  assert.ok(!('prompt_cache_key' in body));
  assert.ok(!('safety_identifier' in body));
});

test('xaiBodyFields: xAI sends exactly the three fields', () => {
  const body = xaiBodyFields({ isXai: true, botId: 'b1', generation: 3, userId: 'u1' });
  assert.deepEqual(Object.keys(body).sort(), ['include', 'prompt_cache_key', 'safety_identifier']);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.equal(body.prompt_cache_key, 'grokbot:b1:3');
  const sid = body.safety_identifier as string;
  assert.match(sid, /^[0-9a-f]{32}$/);
  assert.equal(sid, createHash('sha256').update('u1').digest('hex').slice(0, 32));
});

test('compactionMethod: local never uses xAI compact', () => {
  assert.equal(compactionMethod({ isXai: false, configured: 'auto' }), 'summary');
  assert.equal(compactionMethod({ isXai: false, configured: 'xai' }), 'summary');
});

test('compactionMethod: xAI with configured summary uses summary', () => {
  assert.equal(compactionMethod({ isXai: true, configured: 'summary' }), 'summary');
});

test('compactionMethod: xAI with any other configured value uses xai-compact', () => {
  assert.equal(compactionMethod({ isXai: true, configured: 'auto' }), 'xai-compact');
  assert.equal(compactionMethod({ isXai: true, configured: 'xai' }), 'xai-compact');
  assert.equal(compactionMethod({ isXai: true, configured: '' }), 'xai-compact');
});

test('toolImagesMode: only "message" (trimmed) means message', () => {
  assert.equal(toolImagesMode(undefined), 'output');
  assert.equal(toolImagesMode(''), 'output');
  assert.equal(toolImagesMode('output'), 'output');
  assert.equal(toolImagesMode('bogus'), 'output');
  assert.equal(toolImagesMode(' message '), 'message');
});

test('selectProvider: orgo picks cloud, local picks local', () => {
  const cloud = { name: 'cloud' };
  const local = { name: 'local' };
  assert.equal(selectProvider('orgo', cloud, local), cloud);
  assert.equal(selectProvider('local', cloud, local), local);
});
