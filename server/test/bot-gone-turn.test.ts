import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendRow, BotGoneError, getLive } from '../src/store.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests, turnDepthForTests } from '../src/agent/loop.js';

const seed = (id: string) => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'B', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
};

setComposioToolsForTests(async () => []);

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('appendRow of a deleted bot writes nothing and raises BotGoneError', () => {
  seed('b_gone1');
  db.prepare('DELETE FROM bots WHERE id=?').run('b_gone1');
  assert.throws(() => appendRow('b_gone1', 'message', { type: 'message', role: 'assistant', text: 'x' }), BotGoneError);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM rows WHERE bot_id=?').get('b_gone1') as any).c, 0);
});

test('a turn whose bot was deleted ends quietly', async () => {
  seed('b_gone2');
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let entered = false;
  setModelCallForTests(async () => {
    entered = true;
    await gate;
    return { output: [{ type: 'function_call', call_id: 'c1', name: 'remember', arguments: '{}' }] };
  });

  const errors: any[] = [];
  const realError = console.error;
  console.error = (...a: any[]) => errors.push(a);
  try {
    const turn = enqueue('b_gone2', { type: 'user', text: 'go' });
    await waitFor(() => entered, 'the model to be called');
    assert.equal(getLive('b_gone2').isRunning, true);

    db.prepare('DELETE FROM bots WHERE id=?').run('b_gone2');
    release();
    await turn;

    assert.deepEqual(errors, [], 'nothing is logged as a failed turn');
    assert.equal((db.prepare('SELECT COUNT(*) c FROM rows WHERE bot_id=?').get('b_gone2') as any).c, 0, 'no rows are left for the id');
    assert.equal((db.prepare('SELECT COUNT(*) c FROM llm_items WHERE bot_id=?').get('b_gone2') as any).c, 0, 'no history is left for the id');
    assert.equal((db.prepare('SELECT COUNT(*) c FROM pending_turns WHERE bot_id=?').get('b_gone2') as any).c, 0, 'no pending turn is left for the id');
    assert.deepEqual(getLive('b_gone2'), { botId: 'b_gone2', isRunning: false, activity: null, awaiting: null, startedAt: null }, 'the live state is cleared');
    assert.equal(isBotBusy('b_gone2'), false, 'the queue is cleared');
    assert.equal(turnDepthForTests('b_gone2'), undefined, 'the turn-depth entry is dropped, not left at zero forever');
  } finally {
    console.error = realError;
    setModelCallForTests(null);
  }
});