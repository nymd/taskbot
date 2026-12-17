import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { planConnect } from '../src/app-accounts.js';
import type { AppAccount } from '../src/types.js';
import {
  clearAccountCache,
  disconnect,
  listAccounts,
  narrowAlwaysAllowForSecondAccount,
  setAccountsApiForTests,
  setAlias,
  startConnect,
  type AccountsApi,
} from '../src/composio.js';
import { policyFor } from '../src/agent/tools.js';
import { resolveApproval } from '../src/agent/loop.js';
import { api } from '../src/routes.js';

interface RawItem {
  id: string;
  toolkit: { slug: string };
  alias: string | null;
  status: string;
  createdAt?: string;
}

function makeFake() {
  const items = new Map<string, RawItem[]>();
  const calls: string[] = [];
  let n = 0;
  const fake: AccountsApi = {
    async list(userId) {
      calls.push(`list:${userId}`);
      return (items.get(userId) ?? []).map((i) => ({ ...i }));
    },
    async authorize(userId, toolkit, _cb, alias) {
      calls.push(`authorize:${userId}:${toolkit}:${alias ?? ''}`);
      const id = `ca_new${++n}`;
      items.set(userId, [...(items.get(userId) ?? []), { id, toolkit: { slug: toolkit }, alias: alias ?? null, status: 'INITIALIZING' }]);
      return { id, redirectUrl: `https://connect.test/${id}` };
    },
    async setAlias(accountId, alias) {
      calls.push(`setAlias:${accountId}:${alias}`);
      for (const list of items.values()) for (const it of list) if (it.id === accountId) it.alias = alias;
    },
    async remove(accountId) {
      calls.push(`remove:${accountId}`);
      for (const [u, list] of items) items.set(u, list.filter((it) => it.id !== accountId));
    },
    async refresh(accountId) {
      calls.push(`refresh:${accountId}`);
      return { redirectUrl: `https://reconnect.test/${accountId}` };
    },
  };
  const seed = (userId: string, ...its: RawItem[]) => items.set(userId, its);
  return { fake, calls, seed };
}

const gmail = (id: string, alias: string | null, status = 'ACTIVE'): RawItem => ({ id, toolkit: { slug: 'gmail' }, alias, status });
const acct = (id: string, toolkit: string, alias: string | null, status: string): AppAccount => ({ id, toolkit, alias, status });

function addUser(id: string) {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', now());
}

// ---------- 1. stale aliases in planConnect ----------

test('planConnect: a stale account holding "main" pushes the auto-label to main-2', () => {
  const plan = planConnect([acct('ca_i', 'gmail', 'main', 'INITIALIZING'), acct('ca_a', 'gmail', null, 'ACTIVE')], 'gmail', 'work');
  assert.deepEqual(plan.relabel, [{ id: 'ca_a', alias: 'main-2' }]);
  assert.deepEqual(plan.remove, []);
});

// ---------- 1b. setAlias removes a stale holder before the PATCH ----------

test('setAlias removes a stale account holding the wanted label before setting it', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_sa', gmail('ca_stale', 'work', 'INITIALIZING'), gmail('ca_act', null));
  await setAlias('u_sa', 'gmail', 'ca_act', 'work');
  const iRem = f.calls.indexOf('remove:ca_stale');
  const iSet = f.calls.indexOf('setAlias:ca_act:work');
  assert.ok(iRem >= 0 && iSet >= 0 && iRem < iSet, f.calls.join(','));
});

// ---------- 2. account-scoped always-allow narrowing ----------

const policyRows = (userId: string) =>
  new Map((db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(userId) as any[]).map((r) => [r.tool, r.mode]));

test('startConnect alone leaves tool-wide always-allow rows untouched', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  addUser('u_pol');
  f.seed('u_pol', gmail('ca_only', null));
  const ins = db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)');
  ins.run('u_pol', 'GMAIL_SEND_EMAIL', 'always_allow');
  ins.run('u_pol', 'GMAIL_DELETE_EMAIL', 'blocked');
  ins.run('u_pol', 'SLACK_SEND_MESSAGE', 'always_allow');
  await startConnect('u_pol', 'gmail', 'https://cb.test/cb', 'work');
  const rows = policyRows('u_pol');
  assert.equal(rows.get('GMAIL_SEND_EMAIL'), 'always_allow');
  assert.ok(!rows.has('GMAIL_SEND_EMAIL@main'));
  assert.equal(rows.get('GMAIL_DELETE_EMAIL'), 'blocked');
  assert.equal(rows.get('SLACK_SEND_MESSAGE'), 'always_allow');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_pol');
});

test('narrowAlwaysAllowForSecondAccount narrows once a second live account exists', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  addUser('u_pol2');
  f.seed('u_pol2', gmail('ca_main', 'main'), gmail('ca_two', null));
  const ins = db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)');
  ins.run('u_pol2', 'GMAIL_SEND_EMAIL', 'always_allow');
  ins.run('u_pol2', 'GMAIL_DELETE_EMAIL', 'blocked');
  ins.run('u_pol2', 'SLACK_SEND_MESSAGE', 'always_allow');
  await narrowAlwaysAllowForSecondAccount('u_pol2', 'gmail', 'ca_two');
  const rows = policyRows('u_pol2');
  assert.equal(rows.get('GMAIL_SEND_EMAIL@main'), 'always_allow');
  assert.ok(!rows.has('GMAIL_SEND_EMAIL'));
  assert.equal(rows.get('GMAIL_DELETE_EMAIL'), 'blocked');
  assert.equal(rows.get('SLACK_SEND_MESSAGE'), 'always_allow');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_pol2');
});

test('narrowAlwaysAllowForSecondAccount does nothing with three live accounts', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  addUser('u_pol3');
  f.seed('u_pol3', gmail('ca_main', 'main'), gmail('ca_two', null), gmail('ca_three', null));
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_pol3', 'GMAIL_SEND_EMAIL', 'always_allow');
  await narrowAlwaysAllowForSecondAccount('u_pol3', 'gmail', 'ca_three');
  const rows = policyRows('u_pol3');
  assert.equal(rows.get('GMAIL_SEND_EMAIL'), 'always_allow');
  assert.ok(!rows.has('GMAIL_SEND_EMAIL@main'));
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_pol3');
});

// ---------- 3. always-allow for every account in a batch ----------

test('policyFor returns every approval key in item order; a multi-key "always" is a one-off allow', () => {
  addUser('u_keys');
  const pol = policyFor('u_keys', 'COMPOSIO_MULTI_EXECUTE_TOOL', {
    tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }, { tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' }],
  });
  assert.deepEqual(pol.keys, ['GMAIL_SEND_EMAIL@work', 'GMAIL_SEND_EMAIL@personal']);
  assert.equal(pol.key, 'GMAIL_SEND_EMAIL@personal');

  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_keys', 'u_keys', 'B', t, t);
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('apr_keys', 'b_keys', 1, 'call_1', pol.keys.join(','), 'pending', t);
  resolveApproval('u_keys', 'apr_keys', 'always');
  // A card that names no single tool has no single grant the card could describe: its "always" is a
  // one-off allow for that call alone, whatever the client sent, and writes no standing row.
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get('apr_keys')!.status, 'allowed');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM policies WHERE user_id=?').get('u_keys') as any).n, 0);
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_keys');
  db.prepare('DELETE FROM approvals WHERE id=?').run('apr_keys');
  db.prepare('DELETE FROM bots WHERE id=?').run('b_keys');
});

// ---------- 4. callback alias is validated, never echoed raw ----------

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  addUser(userId);
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

function stubFetch(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    if (String(input).includes('/toolkits')) {
      return new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'nope', code: 1, status: 400 } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return () => { globalThis.fetch = real; };
}

test('callback ignores an invalid alias query; the system message never contains it', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const restore = stubFetch();
  try {
    const cookie = login('u_cb');
    const t = now();
    db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_cb', 'u_cb', 'B', t, t);
    f.seed('u_cb', gmail('ca_ok', null, 'ACTIVE'));
    await app.request(`/api/apps/callback?slug=gmail&bot=b_cb&connected_account_id=ca_ok&alias=${encodeURIComponent('<script>alert(1)</script>')}`, { headers: { cookie } });
    await new Promise((r) => setImmediate(r));
    const items = (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY idx ASC').all('b_cb') as any[]).map((r) => JSON.parse(r.item));
    const notice = items.find((it) => typeof it?.content === 'string' && it.content.includes('System notice'));
    assert.ok(notice, 'expected a system notice in history');
    assert.ok(!notice.content.includes('<script>'), notice.content);
    db.prepare('DELETE FROM bots WHERE id=?').run('b_cb');
  } finally {
    restore();
  }
});

// ---------- 5. cache generation guards a stale fetch ----------

test('a listAccounts fetch that resolves after clearAccountCache does not repopulate the cache', async () => {
  let listCount = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fake: AccountsApi = {
    async list() { listCount++; await gate; return []; },
    async authorize() { return { redirectUrl: 'x' }; },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: 'x' }; },
  };
  setAccountsApiForTests(fake);
  const first = listAccounts('u_gen');
  clearAccountCache('u_gen');
  release();
  await first;
  await listAccounts('u_gen');
  assert.equal(listCount, 2);
});

// ---------- 6. disconnect pauses legacy NULL-account routines for the toolkit ----------

test('disconnect pauses a NULL-account gmail event routine and leaves a slack one enabled', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  try { db.exec('ALTER TABLE routines ADD COLUMN trigger_account TEXT'); } catch { /* already there */ }
  addUser('u_dis');
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_dis', 'u_dis', 'B', t, t);
  const ins = db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at,trigger_account) VALUES (?,?,?,?,?,1,?,?)');
  ins.run('r_gmail', 'b_dis', 'Watch inbox', 'p', 'event:GMAIL_NEW_GMAIL_MESSAGE', t, null);
  ins.run('r_slack', 'b_dis', 'Watch slack', 'p', 'event:SLACK_RECEIVE_MESSAGE', t, null);
  await disconnect('u_dis', 'gmail');
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('r_gmail') as any).enabled, 0);
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('r_slack') as any).enabled, 1);
  db.prepare('DELETE FROM routines WHERE bot_id=?').run('b_dis');
  db.prepare('DELETE FROM bots WHERE id=?').run('b_dis');
});

after(() => {
  setAccountsApiForTests(null);
});
