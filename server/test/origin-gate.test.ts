import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { getBotRow } from '../src/store.js';
import { resolveOrigin } from '../src/agent/origin.js';
import { strictReadOnly } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

function seed(id: string, extra: Partial<{ turn_origin: string; hidden: number }> = {}) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,turn_origin,hidden) VALUES (?,?,?,?,?,?,?)')
    .run(id, `u_${id}`, 'B', t, t, extra.turn_origin ?? 'user', extra.hidden ?? 0);
}

test('resolveOrigin maps each trigger type', () => {
  assert.equal(resolveOrigin({ type: 'user' }, 'routine'), 'user');
  assert.equal(resolveOrigin({ type: 'routine' }, 'user'), 'routine');
  assert.equal(resolveOrigin({ type: 'system', text: 'x', origin: 'self' }, 'user'), 'self');
  assert.equal(resolveOrigin({ type: 'system', text: 'x' }, 'self'), 'self');
  assert.equal(resolveOrigin({ type: 'bot', fromBotId: 'a', fromName: 'A', text: 'x', depth: 0, origin: 'self' }, 'user'), 'self');
  assert.equal(resolveOrigin({ type: 'bot', fromBotId: 'a', fromName: 'A', text: 'x', depth: 0 }, 'routine'), 'routine');
  assert.equal(resolveOrigin({ type: 'resume' }, 'self'), 'self');
});

test('strictReadOnly accepts pure reads', () => {
  for (const slug of ['GMAIL_FETCH_EMAILS', 'GOOGLECALENDAR_FIND_EVENT', 'SLACK_LIST_CHANNELS', 'GMAIL_GET_MESSAGE', 'NOTION_SEARCH_PAGES', 'GITHUB_LIST_REPOS']) {
    assert.equal(strictReadOnly(slug), true, slug);
  }
});

test('strictReadOnly rejects writes, ambiguous verbs and empty slugs', () => {
  for (const slug of [
    'TWITTER_FOLLOW_LIST', 'CLICKUP_EDIT_LIST', 'GOOGLETASKS_CLEAR_TASK_LIST', 'X_SAVE_SEARCH', 'GOOGLEDOCS_FIND_AND_REPLACE_TEXT',
    'GMAIL_SEND_EMAIL', 'LINEAR_RUN_QUERY_OR_MUTATION', 'SUPABASE_RUN_SQL_QUERY', 'NOTION_GET_OR_CREATE_PAGE', 'GMAIL_DELETE_MESSAGE',
    '', 'GET', 'SLACK_POST_MESSAGE', 'GDRIVE_MOVE_FILE', 'CALENDAR_DELETE_EVENT', 'GMAIL_DRAFT_MESSAGE',
  ]) {
    assert.equal(strictReadOnly(slug), false, slug);
  }
});
