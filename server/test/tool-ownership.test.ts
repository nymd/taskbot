import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { createSubagent, initSubagents } from '../src/agent/subagents.js';
import { initRooms } from '../src/agent/rooms.js';
import { initChannels } from '../src/channels.js';
import { enqueue, isBotBusy, isTurnAborted, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { toolMap } from '../src/agent/tools.js';
import { composio } from '../src/composio.js';

initSubagents();
initRooms();
initChannels();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

function seed(id: string): string {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', 1, t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${id}_stranger`, userId, 'Stranger', t, t);
  return userId;
}

const ctxFor = (userId: string, botId: string) => ({ userId, botId, depth: 0, origin: 'user' as const, enqueueBotMessage: () => true });

const until = async (cond: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), what);
};

afterEach(() => {
  mock.restoreAll();
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  for (const table of ['task_sources', 'approvals', 'inbox_items', 'pending_turns', 'login_waits', 'permission_rules', 'policies', 'routines', 'memories', 'shared_memories', 'screens', 'rows', 'llm_items', 'channels', 'bots', 'users']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

test('stop_subagent only stops a helper the caller owns, and interrupts nothing else', async () => {
  const userId = seed('b_own1');
  const sub = createSubagent('b_own1', 'Check the vendor reports.', 'Vendor scan');

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let modelStarted = false;
  setModelCallForTests(async (c, _tools, _system, signal) => {
    if (c.botId !== sub.id) return { output: [msg('ok')] };
    modelStarted = true;
    await Promise.race([
      gate,
      new Promise<void>((res) => {
        if (signal.aborted) res();
        else signal.addEventListener('abort', () => res(), { once: true });
      }),
    ]);
    return { output: [msg('done')] };
  });

  void enqueue(sub.id, { type: 'user', text: 'Start working.' });
  await until(() => modelStarted, 'the helper turn reached the model');

  // A Bot that did not start the helper may not stop it: the answer is "No such subagent." and the
  // helper's running turn is left alone.
  const stranger = await toolMap.get('stop_subagent')!.impl({ subagent_id: sub.id }, ctxFor(userId, 'b_own1_stranger') as any);
  assert.equal(stranger.output, 'No such subagent.');
  assert.ok(db.prepare('SELECT 1 FROM bots WHERE id=?').get(sub.id), 'the helper is still there');
  assert.equal(isTurnAborted(sub.id), false, 'the stranger did not interrupt the helper turn');
  assert.ok(isBotBusy(sub.id), 'the helper turn is still running');

  // The Bot that started it can still stop it.
  const owner = await toolMap.get('stop_subagent')!.impl({ subagent_id: sub.id }, ctxFor(userId, 'b_own1') as any);
  assert.equal(owner.output, 'Stopped and removed.');
  assert.ok(!db.prepare('SELECT 1 FROM bots WHERE id=?').get(sub.id), 'the owner removed the helper');

  release();
  await until(() => !isBotBusy(sub.id), 'the helper turn ended');
});