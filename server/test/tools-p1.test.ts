import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { toolMap, selfDecision, type ToolCtx } from '../src/agent/tools.js';
import { P1_TOOLS } from '../src/agent/tools-p1.js';
import { parseWhen } from '../src/agent/history-search.js';
import { env } from '../src/env.js';
import { saveShared, listShared, updateShared } from '../src/shared-memory.js';
import { createCommitment, listCommitments, updateCommitment } from '../src/commitments.js';

const T = now();
for (const u of ['u_p1_a', 'u_p1_b']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(u, `${u}@example.test`, u.toUpperCase(), T);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${u}-bot`, u, 'Bot', T, T);
}

const call = async (name: string, userId: string, args: any, origin: 'user' | 'routine' | 'self' = 'user') => {
  const ctx = { userId, botId: `${userId}-bot`, depth: 0, origin, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  return toolMap.get(name)!.impl(args, ctx);
};

test('tools-p1 exports exactly the four tools and they are registered', () => {
  assert.deepEqual(P1_TOOLS.map((t) => t.name).sort(), ['list_commitments', 'recall_shared', 'remember_shared', 'track_commitment']);
  for (const n of P1_TOOLS.map((t) => t.name)) assert.ok(toolMap.has(n), `${n} is in toolMap`);
});

test('track_commitment defines direction the right way round', () => {
  const t = P1_TOOLS.find((t) => t.name === 'track_commitment')!;
  assert.ok(t.description.includes('by_user when the user owes the counterparty (the user promised to do something)'), t.description);
  assert.ok(t.description.includes('to_user when the counterparty owes the user (someone promised the user something)'), t.description);
  const d = (t.parameters as any).properties.direction;
  assert.ok(d.description.includes('by_user = the user owes the counterparty (the user promised to do something)'), d.description);
  assert.ok(d.description.includes('to_user = the counterparty owes the user (someone promised the user something)'), d.description);
});

test('every write lands proposed for user, routine and self origins, even with status: active in the args', async () => {
  for (const origin of ['user', 'routine', 'self'] as const) {
    const r = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: `sm ${origin}`, status: 'active' }, origin);
    assert.equal(String(r.output), 'Proposed. The user will see it under Memory and decide whether to keep it.');
    const c = await call('track_commitment', 'u_p1_a', { direction: 'to_user', summary: `cmt ${origin}`, status: 'active' }, origin);
    assert.equal(String(c.output), 'Proposed. The user will see it under Objectives, Commitments and decide whether to track it.');
  }
  const sms = db.prepare("SELECT status, source_bot_id FROM shared_memories WHERE user_id='u_p1_a'").all() as any[];
  assert.ok(sms.length >= 3 && sms.every((s) => s.status === 'proposed' && s.source_bot_id === 'u_p1_a-bot'));
  const cmts = db.prepare("SELECT status, bot_id FROM commitments WHERE user_id='u_p1_a'").all() as any[];
  assert.ok(cmts.length >= 3 && cmts.every((s) => s.status === 'proposed' && s.bot_id === 'u_p1_a-bot'));
});

test('writes store nothing else: no id, no echo of the text in the result', async () => {
  const r = await call('remember_shared', 'u_p1_a', { kind: 'person', subject: 'Zoe', text: 'unique-subject-string-zz' });
  assert.ok(!String(r.output).includes('unique-subject-string-zz'));
  assert.ok(!String(r.output).includes('sm_'));
});

test('recall_shared never returns proposed, outdated or another user rows; matches subject and text case-insensitively; at most 30', async () => {
  const mine = saveShared('u_p1_a', { kind: 'fact', subject: 'Zeta Project', text: 'the STAGING cluster is down' }, 'active');
  const prop = saveShared('u_p1_a', { kind: 'fact', subject: 'hidden proposal', text: 'staging hidden' }, 'proposed');
  const out = saveShared('u_p1_a', { kind: 'fact', subject: 'old fact', text: 'staging outdated' }, 'outdated');
  const other = saveShared('u_p1_b', { kind: 'fact', subject: 'other user', text: 'staging other' }, 'active');
  for (const id of [prop.id, out.id, other.id, mine.id]) await call('remember_shared', 'u_p1_a', { kind: 'fact', text: `q ${id}` });
  const r = await call('recall_shared', 'u_p1_a', { query: 'STAGING' });
  const j = JSON.parse(String(r.output));
  assert.deepEqual(j.map((h: any) => h.id), [mine.id]);
  assert.deepEqual(Object.keys(j[0]), ['id', 'kind', 'subject', 'text']);
  const r2 = await call('recall_shared', 'u_p1_b', { query: 'staging' });
  assert.deepEqual(JSON.parse(String(r2.output)).map((h: any) => h.id), [other.id]);
  for (let i = 0; i < 35; i += 1) saveShared('u_p1_a', { kind: 'fact', text: `bulk row ${i} zzz` }, 'active');
  const r3 = await call('recall_shared', 'u_p1_a', { query: 'zzz' });
  assert.equal(JSON.parse(String(r3.output)).length, 30);
});

test('list_commitments returns only open rows of this user, at most 50', async () => {
  const open = await createCommitment('u_p1_a', { direction: 'to_user', summary: 'open one' }, 'open');
  await createCommitment('u_p1_a', { direction: 'to_user', summary: 'proposed one' }, 'proposed');
  const done = await createCommitment('u_p1_a', { direction: 'to_user', summary: 'done one' }, 'done');
  const dropped = await createCommitment('u_p1_a', { direction: 'to_user', summary: 'dropped one' }, 'dropped');
  updateCommitment('u_p1_a', done.id, { status: 'done' });
  updateCommitment('u_p1_a', dropped.id, { status: 'dropped' });
  await createCommitment('u_p1_b', { direction: 'to_user', summary: 'other user open' }, 'open');
  const r = await call('list_commitments', 'u_p1_a', {});
  const j = JSON.parse(String(r.output));
  assert.deepEqual(j.map((c: any) => c.id), [open.id]);
  for (let i = 0; i < 55; i += 1) await createCommitment('u_p1_a', { direction: 'to_user', summary: `open bulk ${i}` }, 'open');
  const r2 = await call('list_commitments', 'u_p1_a', {});
  assert.equal(JSON.parse(String(r2.output)).length, 50);
});

test('replaces_id names an active row of this user', async () => {
  const active = saveShared('u_p1_a', { kind: 'fact', text: 'an active fact' }, 'active');
  const r = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: 'a replacement', replaces_id: active.id });
  assert.equal(String(r.output), 'Proposed. The user will see it under Memory and decide whether to keep it.');
  const rows = db.prepare("SELECT replaces_id FROM shared_memories WHERE user_id='u_p1_a' AND text='a replacement'").all() as any[];
  assert.equal(rows[0].replaces_id, active.id);
});

test('replaces_id naming a proposed row, another user row or an unknown id is refused and stores nothing', async () => {
  const before = (db.prepare("SELECT COUNT(*) AS n FROM shared_memories WHERE user_id='u_p1_a'").get() as any).n;
  const prop = saveShared('u_p1_a', { kind: 'fact', text: 'a proposal' }, 'proposed');
  const other = saveShared('u_p1_b', { kind: 'fact', text: 'other user fact' }, 'active');
  for (const id of [prop.id, other.id, 'sm_nope']) {
    const r = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: 'refusal test row', replaces_id: id });
    assert.ok(String(r.output).includes('replaces_id'), `refusal for ${id}`);
  }
  const after = (db.prepare("SELECT COUNT(*) AS n FROM shared_memories WHERE user_id='u_p1_a' AND text='refusal test row'").get() as any).n;
  assert.equal(after, 0);
});

test('the 101st shared-memory proposal is an error and the count stays 100; the other user can still propose; activating frees a slot', async () => {
  db.prepare("DELETE FROM shared_memories WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  db.prepare("DELETE FROM commitments WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  for (let i = 0; i < 100; i += 1) {
    const r = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: `limit sm ${i}` });
    assert.ok(String(r.output).startsWith('Proposed.'), `proposal ${i} ok`);
  }
  const full = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: 'limit sm over' });
  assert.ok(!String(full.output).startsWith('Proposed.'), 'the 101st is an error');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM shared_memories WHERE user_id='u_p1_a' AND status='proposed'").get() as any).n, 100);
  const b = await call('remember_shared', 'u_p1_b', { kind: 'fact', text: 'b still proposes' });
  assert.ok(String(b.output).startsWith('Proposed.'));
  const first = db.prepare("SELECT id FROM shared_memories WHERE user_id='u_p1_a' AND status='proposed' ORDER BY created_at ASC, id ASC LIMIT 1").get() as any;
  updateShared('u_p1_a', first.id, { status: 'active' });
  const again = await call('remember_shared', 'u_p1_a', { kind: 'fact', text: 'limit sm after activation' });
  assert.ok(String(again.output).startsWith('Proposed.'), 'activating one frees a slot');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM shared_memories WHERE user_id='u_p1_a' AND status='proposed'").get() as any).n, 100);
});

test('the 101st commitment proposal is an error and the count stays 100; the other user can still propose; activating frees a slot', async () => {
  db.prepare("DELETE FROM shared_memories WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  db.prepare("DELETE FROM commitments WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  for (let i = 0; i < 100; i += 1) {
    const r = await call('track_commitment', 'u_p1_a', { direction: 'to_user', summary: `limit cmt ${i}` });
    assert.ok(String(r.output).startsWith('Proposed.'), `proposal ${i} ok`);
  }
  const full = await call('track_commitment', 'u_p1_a', { direction: 'to_user', summary: 'limit cmt over' });
  assert.ok(!String(full.output).startsWith('Proposed.'), 'the 101st is an error');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM commitments WHERE user_id='u_p1_a' AND status='proposed'").get() as any).n, 100);
  const b = await call('track_commitment', 'u_p1_b', { direction: 'to_user', summary: 'b still proposes' });
  assert.ok(String(b.output).startsWith('Proposed.'));
  const first = db.prepare("SELECT id FROM commitments WHERE user_id='u_p1_a' AND status='proposed' ORDER BY created_at ASC, rowid ASC LIMIT 1").get() as any;
  updateCommitment('u_p1_a', first.id, { status: 'open' });
  const again = await call('track_commitment', 'u_p1_a', { direction: 'to_user', summary: 'limit cmt after activation' });
  assert.ok(String(again.output).startsWith('Proposed.'), 'activating one frees a slot');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM commitments WHERE user_id='u_p1_a' AND status='proposed'").get() as any).n, 100);
});

test('track_commitment parses due_at and turns a throw into an error result', async () => {
  db.prepare("DELETE FROM shared_memories WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  db.prepare("DELETE FROM commitments WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  const ok = await call('track_commitment', 'u_p1_a', { direction: 'by_user', summary: 'with a due date', due_at: '2026-11-03T14:00' });
  assert.ok(String(ok.output).startsWith('Proposed.'));
  const none = await call('track_commitment', 'u_p1_a', { direction: 'by_user', summary: 'no due date', due_at: '' });
  assert.ok(String(none.output).startsWith('Proposed.'));
  const dated = db.prepare("SELECT due_at FROM commitments WHERE user_id='u_p1_a' AND summary='with a due date'").get() as any;
  const empty = db.prepare("SELECT due_at FROM commitments WHERE user_id='u_p1_a' AND summary='no due date'").get() as any;
  assert.equal(dated.due_at, parseWhen('2026-11-03T14:00', env.desktopTimezone));
  assert.equal(empty.due_at, null);
  const bad = await call('track_commitment', 'u_p1_a', { direction: 'by_user', summary: 'bad date', due_at: 'yesterday' });
  assert.equal(String(bad.output), 'Use a date like 2026-11-03 or 2026-11-03T14:00');
});

test('store validation errors become error results, not throws', async () => {
  db.prepare("DELETE FROM shared_memories WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  db.prepare("DELETE FROM commitments WHERE user_id IN ('u_p1_a','u_p1_b')").run();
  const sm = await call('remember_shared', 'u_p1_a', { kind: 'nonsense', text: 'x' });
  assert.ok(String(sm.output).includes('kind must be'), `got: ${sm.output}`);
  const c = await call('track_commitment', 'u_p1_a', { direction: 'sideways', summary: 'x' });
  assert.ok(String(c.output).includes('direction must be'), `got: ${c.output}`);
  const smSubj = await call('remember_shared', 'u_p1_a', { kind: 'fact', subject: 42, text: 'non-string subject' });
  assert.ok(String(smSubj.output).includes('subject must be a string'), `got: ${smSubj.output}`);
  const cmtCp = await call('track_commitment', 'u_p1_a', { direction: 'by_user', counterparty: 7, summary: 'non-string counterparty' });
  assert.ok(String(cmtCp.output).includes('counterparty must be a string'), `got: ${cmtCp.output}`);
});

test('recall_shared output stays under the char cap and parses as JSON', async () => {
  db.prepare("DELETE FROM shared_memories WHERE user_id='u_p1_a'").run();
  for (let i = 0; i < 30; i += 1) saveShared('u_p1_a', { kind: 'fact', text: 'q'.repeat(1000) }, 'active');
  const r = await call('recall_shared', 'u_p1_a', {});
  assert.ok(String(r.output).length <= 20000, `output length ${String(r.output).length}`);
  const j = JSON.parse(String(r.output));
  assert.ok(j.length > 0 && j.length <= 30);
});

test('selfDecision allows all four tool names', () => {
  for (const name of ['remember_shared', 'recall_shared', 'track_commitment', 'list_commitments']) {
    assert.equal(selfDecision('u_p1_a-bot', name, {}), 'allow', name);
  }
  assert.equal(selfDecision('b_unknown_bot', 'remember_shared', {}), 'ask');
});
