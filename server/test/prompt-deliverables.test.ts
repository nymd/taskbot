import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toolMap } from '../src/agent/tools.js';

const promptSource = readFileSync(fileURLToPath(new URL('../src/agent/prompt.ts', import.meta.url)), 'utf8');

test('the save_file description points written documents to save_deliverable', () => {
  const desc = toolMap.get('save_file')!.description;
  assert.ok(desc.includes('save_deliverable'), desc);
  assert.ok(!desc.toLowerCase().includes('deliverable ('), desc);
});

test('the prompt sends documents to save_deliverable and no longer pairs reports with save_file', () => {
  assert.ok(promptSource.includes('save_deliverable'));
  const paired = /deliverables \(reports[^\n]*save_file|reports[^\n]*with save_file/i;
  assert.equal(paired.test(promptSource), false, 'reports are no longer paired with save_file');
});