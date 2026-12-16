import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { deliverablesApi } from '../src/deliverables.js';
import { delegationsApi } from '../src/delegations.js';
import { selfBudgetApi } from '../src/self-budget.js';
import { openLoginWait } from '../src/login-waits.js';
import { toolMap } from '../src/agent/tools.js';

const T0 = Date.parse('2026-03-01T09:00:00.000Z');

function insertUser(id: string): void {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id.toUpperCase(), T0);
}

test('p2 tables exist', () => {
  for (const t of ['deliverables', 'deliverable_versions', 'delegations', 'login_waits', 'self_budget_settings', 'self_turn_log']) {
    const r = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t) as { name: string } | undefined;
    assert.ok(r, `table ${t} exists`);
  }
});

test('CHECK constraints reject bogus values', () => {
  insertUser('u_p2_c1');
  db.prepare("INSERT INTO deliverables(id,user_id,created_at,updated_at) VALUES ('d1','u_p2_c1',0,0)").run();
  assert.throws(() => db.prepare("INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES ('d1',1,'t','x','bogus','proposed',0)").run());
  assert.throws(() => db.prepare("INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES ('d1',1,'t','x','user','bogus',0)").run());
  assert.throws(() => db.prepare("INSERT INTO delegations(id,user_id,origin,executor,brief,status,created_at,updated_at) VALUES ('g1','u_p2_c1','bogus','subagent','b','waiting',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO delegations(id,user_id,origin,executor,brief,status,created_at,updated_at) VALUES ('g2','u_p2_c1','user','bogus','b','waiting',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO delegations(id,user_id,origin,executor,brief,status,created_at,updated_at) VALUES ('g3','u_p2_c1','user','subagent','b','bogus',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO login_waits(id,user_id,bot_id,site,origin,status,created_at) VALUES ('l1','u_p2_c1','b1','s','bogus','open',0)").run());
  assert.throws(() => db.prepare("INSERT INTO login_waits(id,user_id,bot_id,site,origin,status,created_at) VALUES ('l2','u_p2_c1','b1','s','user','bogus',0)").run());
  assert.throws(() => db.prepare('INSERT INTO self_budget_settings(user_id,per_day) VALUES (?,?)').run('u_p2_c1', -1));
  assert.throws(() => db.prepare('INSERT INTO self_budget_settings(user_id,per_day) VALUES (?,?)').run('u_p2_c1', 1.5));
  db.prepare('DELETE FROM users WHERE id=?').run('u_p2_c1');
});

test('new tools are in the tool map', () => {
  for (const name of ['save_deliverable', 'read_deliverable', 'list_deliverables', 'delegate_coding_task', 'request_login']) {
    assert.ok(toolMap.has(name), `tool ${name} exists`);
  }
});

test('deleting a user removes their rows from all six tables', () => {
  insertUser('u_p2_del');
  db.prepare("INSERT INTO deliverables(id,user_id,created_at,updated_at) VALUES ('d_del','u_p2_del',0,0)").run();
  db.prepare("INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES ('d_del',1,'t','x','user','proposed',0)").run();
  db.prepare("INSERT INTO delegations(id,user_id,origin,executor,brief,status,created_at,updated_at) VALUES ('g1','u_p2_del','user','subagent','b','waiting',0,0)").run();
  db.prepare("INSERT INTO login_waits(id,user_id,bot_id,site,origin,status,created_at) VALUES ('l1','u_p2_del','b1','s','user','open',0)").run();
  db.prepare('INSERT INTO self_budget_settings(user_id) VALUES (?)').run('u_p2_del');
  db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run('u_p2_del', 0);
  db.prepare('DELETE FROM users WHERE id=?').run('u_p2_del');
  for (const [table, col] of [['deliverables', 'user_id'], ['delegations', 'user_id'], ['login_waits', 'user_id'], ['self_budget_settings', 'user_id'], ['self_turn_log', 'user_id']] as const) {
    const r = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${col}=?`).get('u_p2_del') as { n: number };
    assert.equal(r.n, 0, `${table} has no rows for deleted user`);
  }
  const v = db.prepare('SELECT count(*) AS n FROM deliverable_versions WHERE deliverable_id=?').get('d_del') as { n: number };
  assert.equal(v.n, 0, 'deliverable_versions cascades');
});

test('p2 apis require a session', async () => {
  assert.equal((await deliverablesApi.request('/')).status, 401);
  assert.equal((await delegationsApi.request('/')).status, 401);
  assert.equal((await selfBudgetApi.request('/')).status, 401);
});

test('openLoginWait reflects open rows', () => {
  insertUser('u_p2_lw');
  assert.equal(openLoginWait('u_p2_lw'), false);
  db.prepare("INSERT INTO login_waits(id,user_id,bot_id,site,origin,status,created_at) VALUES ('l1','u_p2_lw','b1','s','user','open',0)").run();
  assert.equal(openLoginWait('u_p2_lw'), true);
  db.prepare("UPDATE login_waits SET status='done' WHERE id='l1'").run();
  assert.equal(openLoginWait('u_p2_lw'), false);
  db.prepare('DELETE FROM users WHERE id=?').run('u_p2_lw');
});
