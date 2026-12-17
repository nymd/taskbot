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

test('delete_routine only removes a routine the caller owns', async () => {
  const t = now();
  const userId = 'u_own2';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'own2@example.test', 'O', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own2', userId, 'B', 1, t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_own2_stranger', userId, 'Stranger', t, t);
  try { db.exec('ALTER TABLE routines ADD COLUMN trigger_id TEXT'); } catch { /* already there */ }
  db.prepare('INSERT OR REPLACE INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,trigger_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('rt_own2', 'b_own2', 'Vendor watch', 'p', 'event:GMAIL_NEW_GMAIL_MESSAGE', 'UTC', 1, 'trg_own2', t);

  const calls: string[] = [];
  mock.method(composio.triggers, 'disable', async (id: string) => { calls.push(`disable:${id}`); });
  mock.method(composio.triggers, 'delete', async (id: string) => { calls.push(`delete:${id}`); });

  // A stranger naming the routine does nothing to it: it is not unscheduled, its trigger is not
  // deleted, the row stays, and the answer says it was not found.
  const stranger = await toolMap.get('delete_routine')!.impl({ routine_id: 'rt_own2' }, ctxFor(userId, 'b_own2_stranger') as any);
  assert.equal(stranger.output, 'No such routine.');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [], 'the stranger did not disable or delete the trigger');
  assert.ok(db.prepare('SELECT 1 FROM routines WHERE id=?').get('rt_own2'), 'the routine is still there');

  // The owner's own delete still works.
  const owner = await toolMap.get('delete_routine')!.impl({ routine_id: 'rt_own2' }, ctxFor(userId, 'b_own2') as any);
  assert.equal(owner.output, 'Deleted.');
  assert.ok(!db.prepare('SELECT 1 FROM routines WHERE id=?').get('rt_own2'), 'the owner removed the routine');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.includes('disable:trg_own2'), `the trigger was disabled: ${calls.join(', ')}`);
  assert.ok(calls.includes('delete:trg_own2'), `the trigger was deleted: ${calls.join(', ')}`);
});

test('a name resolves to the same-named Bot in the caller scope, not the first row', async () => {
  const t = now();
  const userId = 'u_own3';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'own3@example.test', 'O', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3', userId, 'B', 1, t, t);
  // A channel thread with a helper below it, named like a main-scope Bot. The channel rows are
  // inserted first, so the first row by name is in the channel scope.
  db.prepare("INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run('b_own3_ch', userId, 'Helper', 'Channel', 1, t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3_ch_helper', userId, 'Helper', 'b_own3_ch', t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_own3_main_helper', userId, 'Helper', t, t);

  // From the main chat the name resolves to the Bot in the main scope, not to the first row in the
  // channel, which the main chat cannot reach.
  const sent: { from: string; to: string; text: string }[] = [];
  const ctx = {
    userId,
    botId: 'b_own3',
    depth: 0,
    origin: 'user' as const,
    enqueueBotMessage: (from: string, to: string, text: string) => { sent.push({ from, to, text }); return true; },
  };
  const out = await toolMap.get('send_to_bot')!.impl({ bot_name: 'Helper', message: 'hi' }, ctx as any);
  assert.ok(!String(out.output).includes('No bot named'), String(out.output));
  assert.deepEqual(sent.map((s) => s.to), ['b_own3_main_helper'], 'the name resolved to the Bot in the main scope');

  // The same rule holds inside a channel: a Bot there resolves the name to a same-named Bot in its
  // own channel, even when the first row by name is in another channel.
  db.prepare("INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run('b_own3_ch2', userId, 'Watcher', 'Channel', 1, t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3_cha_helper', userId, 'Watcher', 'b_own3_ch', t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3_ch2_helper', userId, 'Watcher', 'b_own3_ch2', t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3_ch2_mid', userId, 'Mid', 'b_own3_ch2', t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_own3_ch2_caller', userId, 'Caller', 'b_own3_ch2_mid', t, t);

  const chSent: { from: string; to: string; text: string }[] = [];
  const chCtx = { ...ctx, botId: 'b_own3_ch2_caller', enqueueBotMessage: (from: string, to: string, text: string) => { chSent.push({ from, to, text }); return true; } };
  const chOut = await toolMap.get('send_to_bot')!.impl({ bot_name: 'Watcher', message: 'hi' }, chCtx as any);
  assert.ok(String(chOut.output).includes('not an active Bot you can message from a channel'), String(chOut.output));
  assert.deepEqual(chSent, [], 'the channel caller was refused, but the name did resolve in its scope');
});