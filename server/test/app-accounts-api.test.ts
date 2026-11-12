import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { appendRow, getRow } from '../src/store.js';
import {
  AppAccountError,
  clearAccountCache,
  disconnectAccount,
  listAccounts,
  reconnectAccount,
  resolveAccount,
  setAccountsApiForTests,
  setAlias,
  startConnect,
  withLock,
  type AccountsApi,
} from '../src/composio.js';
import { api } from '../src/routes.js';

interface RawItem {
  id: string;
  toolkit: { slug: string };
  alias: string | null;
  status: string;
  createdAt?: string;
  state?: any;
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
    async authorize(userId, toolkit, _callbackUrl, alias) {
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
    async refresh(accountId, _redirectUrl) {
      calls.push(`refresh:${accountId}`);
      return { redirectUrl: `https://reconnect.test/${accountId}` };
    },
  };
  const seed = (userId: string, ...its: RawItem[]) => items.set(userId, its);
  return { fake, calls, seed };
}

const gmail = (id: string, alias: string | null, status = 'ACTIVE', createdAt?: string): RawItem => ({
  id,
  toolkit: { slug: 'gmail' },
  alias,
  status,
  ...(createdAt ? { createdAt } : {}),
});

test('startConnect with no accounts authorizes once without alias', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const r = await startConnect('u_none', 'gmail', 'https://cb.test/cb');
  assert.equal(r.redirectUrl, 'https://connect.test/ca_new1');
  assert.equal(r.connectedAccountId, 'ca_new1');
  assert.deepEqual(f.calls.filter((c) => c.startsWith('authorize:')), ['authorize:u_none:gmail:']);
});

test('startConnect with one unlabeled account: no alias -> 400; alias work relabels then authorizes', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_one', gmail('ca_old', null));
  await assert.rejects(startConnect('u_one', 'gmail', 'https://cb.test/cb'), (e: unknown) => e instanceof AppAccountError && e.status === 400);
  const r = await startConnect('u_one', 'gmail', 'https://cb.test/cb', 'work');
  assert.equal(r.connectedAccountId, 'ca_new1');
  const iSet = f.calls.indexOf('setAlias:ca_old:main');
  const iAuth = f.calls.indexOf('authorize:u_one:gmail:work');
  assert.ok(iSet >= 0 && iAuth >= 0 && iSet < iAuth, `setAlias before authorize: ${f.calls.join(',')}`);
});

test('startConnect removes stale accounts with the same alias before authorizing', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_stale', gmail('ca_i', 'work', 'INITIALIZING'), gmail('ca_p', 'personal'));
  await startConnect('u_stale', 'gmail', 'https://cb.test/cb', 'work');
  const iRem = f.calls.indexOf('remove:ca_i');
  const iAuth = f.calls.indexOf('authorize:u_stale:gmail:work');
  assert.ok(iRem >= 0 && iAuth >= 0 && iRem < iAuth, f.calls.join(','));
  assert.ok(!f.calls.includes('remove:ca_p'));
});

test('startConnect with an ACTIVE account of the same alias -> 409, nothing removed or authorized', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_taken', gmail('ca_w', 'work'));
  await assert.rejects(startConnect('u_taken', 'gmail', 'https://cb.test/cb', 'work'), (e: unknown) => e instanceof AppAccountError && e.status === 409);
  assert.ok(!f.calls.some((c) => c.startsWith('remove:')));
  assert.ok(!f.calls.some((c) => c.startsWith('authorize:')));
});

test('concurrent startConnect calls relabel the unlabeled account exactly once', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_race', gmail('ca_u', null));
  await Promise.all([startConnect('u_race', 'gmail', 'https://cb.test/a', 'a'), startConnect('u_race', 'gmail', 'https://cb.test/b', 'b')]);
  assert.equal(f.calls.filter((c) => c === 'setAlias:ca_u:main').length, 1);
});

test('setAlias: 404 for foreign id or wrong toolkit, 409 for taken label, valid renames', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_own', gmail('ca_a', 'work'), gmail('ca_b', 'taken'));
  f.seed('u_other', gmail('ca_foreign', 'x'));
  await assert.rejects(setAlias('u_own', 'gmail', 'ca_foreign', 'new'), (e: unknown) => e instanceof AppAccountError && e.status === 404);
  await assert.rejects(setAlias('u_own', 'github', 'ca_a', 'new'), (e: unknown) => e instanceof AppAccountError && e.status === 404);
  await assert.rejects(setAlias('u_own', 'gmail', 'ca_a', 'taken'), (e: unknown) => e instanceof AppAccountError && e.status === 409);
  const account = await setAlias('u_own', 'gmail', 'ca_a', 'Renamed');
  assert.equal(account.alias, 'renamed');
  const listed = await listAccounts('u_own');
  assert.equal(listed.find((a) => a.id === 'ca_a')?.alias, 'renamed');
});

test('disconnectAccount removes only that id and pauses its bound routines', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_dis', gmail('ca_d1', 'a'), gmail('ca_d2', 'b'));
  try { db.exec('ALTER TABLE routines ADD COLUMN trigger_account TEXT'); } catch { /* already there */ }
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_dis', 'u_dis@example.test', 'D', t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_dis', 'u_dis', 'B', t, t);
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at,trigger_account) VALUES (?,?,?,?,?,1,?,?)')
    .run('r_dis', 'b_dis', 'Watch inbox', 'p', 'event:GMAIL_NEW_GMAIL_MESSAGE', t, 'ca_d1');
  await disconnectAccount('u_dis', 'gmail', 'ca_d1');
  assert.ok(f.calls.includes('remove:ca_d1'));
  assert.ok(!f.calls.includes('remove:ca_d2'));
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('r_dis') as any).enabled, 0);
});

test('listAccounts never exposes raw state credentials', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_secret', { ...gmail('ca_s', null), state: { val: { access_token: 'secret' } } });
  const json = JSON.stringify(await listAccounts('u_secret'));
  assert.ok(!json.includes('secret'), json);
});

test('resolveAccount picks by alias and rejects ambiguous selection', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_pick', gmail('ca_work', 'work'), gmail('ca_personal', 'personal'));
  assert.equal(await resolveAccount('u_pick', 'gmail', 'work'), 'ca_work');
  await assert.rejects(resolveAccount('u_pick', 'gmail'), /Several gmail accounts/);
});

test('listAccounts caches for 30s; clearAccountCache forces a refetch', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_cache', gmail('ca_c', null));
  await listAccounts('u_cache');
  await listAccounts('u_cache');
  assert.equal(f.calls.filter((c) => c === 'list:u_cache').length, 1);
  clearAccountCache('u_cache');
  await listAccounts('u_cache');
  assert.equal(f.calls.filter((c) => c === 'list:u_cache').length, 2);
});

test('a rejected withLock fn does not poison the chain', async () => {
  await assert.rejects(withLock('lk:test', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withLock('lk:test', async () => 'ok'), 'ok');
});

test('reconnectAccount: 409 for INITIALIZING, refresh for EXPIRED', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  f.seed('u_rec', gmail('ca_init', 'i', 'INITIALIZING'), gmail('ca_exp', 'e', 'EXPIRED'));
  await assert.rejects(reconnectAccount('u_rec', 'gmail', 'ca_init', 'https://cb.test/r'), (e: unknown) => e instanceof AppAccountError && e.status === 409);
  const r = await reconnectAccount('u_rec', 'gmail', 'ca_exp', 'https://cb.test/r');
  assert.ok(f.calls.includes('refresh:ca_exp'));
  assert.equal(r.redirectUrl, 'https://reconnect.test/ca_exp');
});

// ---------- routes ----------

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `grokbot_session=tok_${userId}`;
}

function stubCatalogFetch(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    if (String(input).includes('/toolkits')) {
      return new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } });
    }
    return real(input);
  }) as typeof globalThis.fetch;
  return () => { globalThis.fetch = real; };
}

test('routes: PATCH account alias to a taken label -> 409 { error }', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const cookie = login('u_rt1');
  f.seed('u_rt1', gmail('ca_x', 'work'), gmail('ca_y', 'taken'));
  const res = await app.request('/api/apps/gmail/accounts/ca_x', {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ alias: 'taken' }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json() as any).error, 'gmail already has an account labelled "taken".');
});

test('routes: DELETE another user\'s account id -> 404', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const cookie = login('u_rt2');
  f.seed('u_other2', gmail('ca_foreign', null));
  const res = await app.request('/api/apps/gmail/accounts/ca_foreign', { method: 'DELETE', headers: { cookie } });
  assert.equal(res.status, 404);
});

test('routes: callback flips the connect card only when the account is ACTIVE', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const restore = stubCatalogFetch();
  try {
    const cookie = login('u_rt3');
    const t = now();
    db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_rt3', 'u_rt3', 'B', t, t);
    f.seed('u_rt3', gmail('ca_ok', null, 'ACTIVE'), gmail('ca_init', null, 'INITIALIZING'));

    const card = appendRow('b_rt3', 'card', { type: 'card', card: 'connect', toolkitName: 'Gmail', status: 'pending' } as any);
    const resOk = await app.request(`/api/apps/callback?slug=gmail&bot=b_rt3&seq=${card.seq}&connected_account_id=ca_ok`, { headers: { cookie } });
    assert.equal(resOk.status, 200);
    assert.equal((getRow('b_rt3', card.seq) as any).body.status, 'connected');

    const card2 = appendRow('b_rt3', 'card', { type: 'card', card: 'connect', toolkitName: 'Gmail', status: 'pending' } as any);
    await app.request(`/api/apps/callback?slug=gmail&bot=b_rt3&seq=${card2.seq}&connected_account_id=ca_missing`, { headers: { cookie } });
    assert.equal((getRow('b_rt3', card2.seq) as any).body.status, 'pending');
  } finally {
    restore();
  }
});

test('routes: callback slug is sanitized, no script breakout in HTML', async () => {
  const res = await app.request(`/api/apps/callback?slug=${encodeURIComponent('</script><script>x')}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(!html.includes('</script><script>'), html);
});

test('routes: GET /apps returns accounts and connectedApps with accounts', async () => {
  const f = makeFake();
  setAccountsApiForTests(f.fake);
  const restore = stubCatalogFetch();
  try {
    const cookie = login('u_rt4');
    f.seed('u_rt4', gmail('ca_live', 'work', 'ACTIVE'), gmail('ca_dead', 'old', 'EXPIRED'));
    const res = await app.request('/api/apps', { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.ok(body.accounts.gmail.some((a: any) => a.id === 'ca_live'));
    assert.ok(body.accounts.gmail.some((a: any) => a.id === 'ca_dead')); // EXPIRED is a live status
    assert.equal(body.connectedApps[0].slug, 'gmail');
    assert.ok(body.connectedApps[0].accounts.some((a: any) => a.id === 'ca_live'));
  } finally {
    restore();
  }
});

after(() => {
  setAccountsApiForTests(null);
});
