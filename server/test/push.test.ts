import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { db, now } from '../src/db.js';
import { notifyUser, pushApi, resetPushThrottleForTests, setPushFetchForTests, validEndpoint } from '../src/push.js';

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'U', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 86_400_000);
  return `taskbot_session=tok_${userId}`;
}

const EP_A = 'https://updates.push.services.mozilla.com/wpush/v2/aaaa';
const EP_B = 'https://fcm.googleapis.com/fcm/send/bbbb';

const sub = (endpoint: string, userId: string, createdAt = now()) =>
  db.prepare('INSERT OR REPLACE INTO push_subscriptions(endpoint,user_id,created_at) VALUES (?,?,?)').run(endpoint, userId, createdAt);

const subs = () =>
  (db.prepare('SELECT endpoint, user_id FROM push_subscriptions ORDER BY rowid').all() as { endpoint: string; user_id: string }[]);

function clearSubs() {
  db.prepare('DELETE FROM push_subscriptions').run();
}

let sent: { url: string; init: RequestInit }[] = [];
let replies: (Response | Error)[] = [];

function fakeFetch(): typeof fetch {
  return (async (input: any, init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next ?? new Response(null, { status: 201 });
  }) as unknown as typeof fetch;
}

const b64urlJson = (s: string): any => JSON.parse(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

function vapidFrom(headers: Record<string, unknown> | undefined) {
  const m = String(headers?.Authorization ?? '').match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(m, `Authorization header was ${String(headers?.Authorization)}`);
  const [h, c, s] = m[1].split('.');
  return {
    header: b64urlJson(h),
    claims: b64urlJson(c),
    data: `${h}.${c}`,
    sig: Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
    k: m[2],
  };
}

test.beforeEach(() => {
  sent = [];
  replies = [];
  setPushFetchForTests(fakeFetch());
  resetPushThrottleForTests();
});

test.afterEach(() => {
  setPushFetchForTests(null);
  resetPushThrottleForTests();
  clearSubs();
});

test('GET /key serves the uncompressed public key that signs the sends', async () => {
  const cookie = login('u_pk');
  const res = await pushApi.request('/key', { headers: { cookie } });
  assert.equal(res.status, 200);
  const { publicKey } = (await res.json()) as { publicKey: string };
  const raw = Buffer.from(publicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
  assert.ok(!/=$|[+/]/.test(publicKey), publicKey);

  sub(EP_A, 'u_pk');
  await notifyUser('u_pk');
  assert.equal(sent.length, 1);
  const v = vapidFrom(sent[0].init.headers as Record<string, unknown>);
  assert.equal(v.k, publicKey, 'the sent key is the served one');
  assert.deepEqual(v.header, { typ: 'JWT', alg: 'ES256' });
  assert.equal(v.claims.aud, 'https://updates.push.services.mozilla.com');
  assert.ok(Math.abs(v.claims.exp - (Math.floor(Date.now() / 1000) + 12 * 3600)) < 60, `exp was ${v.claims.exp}`);
  assert.equal(v.claims.sub, 'mailto:taskbot@localhost', 'no PUSH_SUBJECT and a non-https SERVER_URL');
  assert.equal(v.sig.length, 64);
  const pub = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
    format: 'jwk',
  });
  const opts = { key: pub, dsaEncoding: 'ieee-p1363' } as const;
  assert.equal(crypto.verify('sha256', Buffer.from(v.data), opts, v.sig), true);
  assert.equal(crypto.verify('sha256', Buffer.from(`${v.data}x`), opts, v.sig), false);
});

test('the key survives a restart: the same endpoint key is served twice', async () => {
  const cookie = login('u_pk2');
  const first = (await (await pushApi.request('/key', { headers: { cookie } })).json()) as { publicKey: string };
  const second = (await (await pushApi.request('/key', { headers: { cookie } })).json()) as { publicKey: string };
  assert.equal(first.publicKey, second.publicKey);
});

test('aud follows the endpoint origin', async () => {
  login('u_aud');
  sub(EP_B, 'u_aud');
  await notifyUser('u_aud');
  assert.equal(sent.length, 1);
  assert.equal(vapidFrom(sent[0].init.headers as Record<string, unknown>).claims.aud, 'https://fcm.googleapis.com');
});

test('the push request is payload-less and authenticated', async () => {
  login('u_req');
  sub(EP_A, 'u_req');
  await notifyUser('u_req');
  const { url, init } = sent[0];
  assert.equal(url, EP_A);
  assert.equal(init.method, 'POST');
  assert.equal(init.body, '');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  const h = init.headers as Record<string, unknown>;
  assert.equal(h.TTL, '86400');
  assert.equal(h.Urgency, 'high');
  assert.equal(h['Content-Length'], '0');
  assert.ok(String(h.Authorization).startsWith('vapid t='));
});

test('validEndpoint accepts the push services and nothing else', () => {
  for (const ok of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://web.push.apple.com/xyz',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://android.push.apple.com/xyz',
    'https://wns2.notify.windows.com/w/?token=1',
  ]) {
    assert.equal(validEndpoint(ok), true, ok);
  }
  for (const no of [
    'http://fcm.googleapis.com/x',
    'https://127.0.0.1/x',
    'https://fcm.googleapis.com.evil.test/x',
    'https://u:p@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    42,
    null,
    undefined,
    {},
    '',
    `https://fcm.googleapis.com/${'a'.repeat(2048)}`,
    'not a url',
  ]) {
    assert.equal(validEndpoint(no), false, JSON.stringify(no));
  }
});

test('POST /subscribe stores the endpoint for the session user', async () => {
  const cookie = login('u_sub');
  const res = await pushApi.request('/subscribe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: EP_A }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(subs(), [{ endpoint: EP_A, user_id: 'u_sub' }]);
});

test('POST /subscribe rejects a bad or missing endpoint with 400', async () => {
  const cookie = login('u_bad');
  for (const body of [
    JSON.stringify({ endpoint: 'http://fcm.googleapis.com/x' }),
    JSON.stringify({ endpoint: 'https://127.0.0.1/x' }),
    JSON.stringify({}),
    'null',
    'not json',
  ]) {
    const res = await pushApi.request('/subscribe', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body });
    assert.equal(res.status, 400, body);
  }
  assert.deepEqual(subs(), []);
});

test('DELETE /subscribe rejects a non-JSON or null body with 400', async () => {
  const cookie = login('u_del');
  for (const body of ['null', 'not json']) {
    const res = await pushApi.request('/subscribe', { method: 'DELETE', headers: { cookie, 'content-type': 'application/json' }, body });
    assert.equal(res.status, 400, body);
  }
});

test("DELETE /subscribe only removes the session user's row", async () => {
  const a = login('u_da');
  login('u_db');
  sub(EP_A, 'u_da');
  sub(EP_B, 'u_db');
  const res = await pushApi.request('/subscribe', {
    method: 'DELETE',
    headers: { cookie: a, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: EP_A }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(subs(), [{ endpoint: EP_B, user_id: 'u_db' }]);
});

test('POST /subscribe reassigns an endpoint another user already had', async () => {
  const cookie = login('u_take');
  login('u_old');
  sub(EP_A, 'u_old');
  const res = await pushApi.request('/subscribe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: EP_A }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(subs(), [{ endpoint: EP_A, user_id: 'u_take' }]);
});

test('POST /subscribe evicts the oldest subscription past 20', async () => {
  const cookie = login('u_cap');
  const t0 = now();
  for (let i = 0; i < 20; i++) sub(`https://fcm.googleapis.com/fcm/send/old-${i}`, 'u_cap', now() + i);
  const res = await pushApi.request('/subscribe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/new' }),
  });
  assert.equal(res.status, 200);
  const mine = subs().filter((s) => s.user_id === 'u_cap');
  assert.equal(mine.length, 20);
  assert.ok(!mine.some((s) => s.endpoint === 'https://fcm.googleapis.com/fcm/send/old-0'), 'the oldest must go');
  assert.ok(mine.some((s) => s.endpoint === 'https://fcm.googleapis.com/fcm/send/new'));

  const re = await pushApi.request('/subscribe', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/old-1' }),
  });
  assert.equal(re.status, 200);
  assert.equal(subs().filter((s) => s.user_id === 'u_cap').length, 20, 're-posting evicts nothing');
  assert.ok(subs().some((s) => s.endpoint === 'https://fcm.googleapis.com/fcm/send/old-1'));
});

test('a 410 removes the subscription, a 500 keeps it', async () => {
  login('u_gone');
  sub(EP_A, 'u_gone');
  sub(EP_B, 'u_gone');
  replies = [new Response(null, { status: 410 }), new Response(null, { status: 500 })];
  await notifyUser('u_gone');
  assert.deepEqual(subs(), [{ endpoint: EP_B, user_id: 'u_gone' }]);
});

test('a 404 removes the subscription too', async () => {
  login('u_404');
  sub(EP_A, 'u_404');
  replies = [new Response(null, { status: 404 })];
  await notifyUser('u_404');
  assert.deepEqual(subs(), []);
});

test('a rejecting fetch does not make notifyUser reject', async () => {
  login('u_err');
  sub(EP_A, 'u_err');
  replies = [new Error('socket hang up')];
  await notifyUser('u_err');
  assert.equal(sent.length, 1);
  assert.deepEqual(subs(), [{ endpoint: EP_A, user_id: 'u_err' }], 'the subscription stays');
});

test('notifyUser sends nothing when the user has no subscriptions', async () => {
  await notifyUser('u_none');
  assert.equal(sent.length, 0);
});

test('three notifyUser calls send once now and once after the window', async () => {
  const t = Date.now();
  test.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: t });
  try {
    login('u_thr');
    sub(EP_A, 'u_thr');
    await notifyUser('u_thr');
    await notifyUser('u_thr');
    await notifyUser('u_thr');
    assert.equal(sent.length, 1, 'one send for the three calls');

    test.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2, 'one trailing send at the end of the window');
    assert.ok(Date.now() - t >= 60_000);
  } finally {
    test.mock.timers.reset();
  }
});

test('the trailing send is scheduled once however many calls arrive', async () => {
  const t = Date.now();
  test.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: t });
  try {
    login('u_thr2');
    sub(EP_A, 'u_thr2');
    await notifyUser('u_thr2');
    assert.equal(sent.length, 1);
    for (let i = 0; i < 5; i++) await notifyUser('u_thr2');
    assert.equal(sent.length, 1);
    test.mock.timers.tick(30_000);
    await notifyUser('u_thr2');
    assert.equal(sent.length, 1);
    test.mock.timers.tick(30_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2, 'one trailing send, not one per call');
    test.mock.timers.tick(120_000);
    assert.equal(sent.length, 2, 'no further sends without a call');
  } finally {
    test.mock.timers.reset();
  }
});
