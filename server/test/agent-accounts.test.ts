import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { grantLabel, humanizeSlug, policyFor } from '../src/agent/tools.js';

before(() => {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u1', 'u1@test.co', 'U1', Date.now());
});

test('single item with account, no policies -> ask with account key and title', () => {
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'Work' }] });
  assert.equal(r.decision, 'ask');
  assert.equal(r.key, 'GMAIL_SEND_EMAIL@work');
  assert.equal(r.title, 'Gmail: send email (work account)');
});

test('two items with different accounts -> title lists both in item order', () => {
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' },
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' },
  ] });
  assert.equal(r.decision, 'ask');
  assert.ok(r.title.endsWith('(work, personal accounts)'));
});

test('account-specific always_allow policy', () => {
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES(?,?,?)').run('u1', 'GMAIL_SEND_EMAIL@work', 'always_allow');
  const rWork = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }] });
  assert.equal(rWork.decision, 'allow');
  const rPersonal = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' }] });
  assert.equal(rPersonal.decision, 'ask');
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run('u1', 'GMAIL_SEND_EMAIL@work');
});

test('tool-wide always_allow policy (old style)', () => {
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES(?,?,?)').run('u1', 'GMAIL_SEND_EMAIL', 'always_allow');
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' }] });
  assert.equal(r.decision, 'allow');
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run('u1', 'GMAIL_SEND_EMAIL');
});

test('blocked policy', () => {
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES(?,?,?)').run('u1', 'GMAIL_SEND_EMAIL@work', 'blocked');
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }] });
  assert.equal(r.decision, 'block');
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run('u1', 'GMAIL_SEND_EMAIL@work');
});

test('read-only item with account -> allow; with needs_approval policy -> ask', () => {
  const r1 = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', account: 'work' }] });
  assert.equal(r1.decision, 'allow');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES(?,?,?)').run('u1', 'GMAIL_FETCH_EMAILS@work', 'needs_approval');
  const r2 = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', account: 'work' }] });
  assert.equal(r2.decision, 'ask');
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run('u1', 'GMAIL_FETCH_EMAILS@work');
});

test('account order in title follows item order', () => {
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' },
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' },
  ] });
  assert.ok(r.title.includes('personal, work accounts'));
});

test('built-in tool name -> allow with key = name', () => {
  const r = policyFor('u1', 'remember', {});
  assert.equal(r.decision, 'allow');
  assert.equal(r.key, 'remember');
});

test('known apps read with their proper names, never glued to the first token', () => {
  assert.equal(humanizeSlug('GOOGLECALENDAR_CREATE_EVENT'), 'Google Calendar: create event');
  assert.equal(humanizeSlug('googledrive_files_list'), 'Google Drive: files list');
  assert.equal(humanizeSlug('GMAIL_SEND_EMAIL'), 'Gmail: send email');
  assert.equal(humanizeSlug('GOOGLEDOKS_LIST'), 'Googledoks: list', 'an unknown app only gets its first letter capitalized');
  // The card renders the non-self title by splitting on the first ": ": the proper name stays whole before it.
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GOOGLECALENDAR_CREATE_EVENT' }] });
  assert.equal(r.title, 'Google Calendar: create event');
  assert.equal(r.title.split(': ')[1], 'create event', 'the rendered part stays the action, with the app name intact');
});

test('grantLabel reads a key as the standing grant it stores, account included', () => {
  assert.equal(grantLabel('GMAIL_SEND_EMAIL'), 'Gmail send email');
  assert.equal(grantLabel('GMAIL_SEND_EMAIL@work'), 'Gmail send email on the work account');
  assert.equal(grantLabel('GOOGLECALENDAR_CREATE_EVENT'), 'Google Calendar create event');
  assert.equal(grantLabel('GOOGLECALENDAR_CREATE_EVENT@work'), 'Google Calendar create event on the work account');
  assert.equal(grantLabel('shell'), 'Shell');
  assert.equal(grantLabel('delegate_coding_task'), 'Delegate coding task');
  assert.equal(grantLabel('remember'), 'Remember');
});
