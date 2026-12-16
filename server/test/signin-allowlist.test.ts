import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { api } from '../src/routes.js';
import { userFromCookieHeader } from '../src/lib/auth.js';

const t0 = now();
const mkUser = (id: string, email: string) =>
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, id, t0);
const mkSession = (userId: string): string => {
  const t = `tok-${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, t0, t0 + 3600_000);
  return t;
};
const userRow = (email: string) => db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email);

test('empty ALLOWED_EMAILS leaves sign-in unchanged', async () => {
  delete process.env.ALLOWED_EMAILS;
  env.devLogin = true;
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'al-anyone@al.test' }) });
  assert.equal(res.status, 200);
  assert.ok(userRow('al-anyone@al.test'));
});

test('an allowed email signs in regardless of case', async () => {
  process.env.ALLOWED_EMAILS = ' Owner@Allowed.test , other@allowed.test ';
  env.devLogin = true;
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'OWNER@allowed.TEST' }) });
  assert.equal(res.status, 200);
  assert.ok(userRow('OWNER@allowed.TEST'));
  delete process.env.ALLOWED_EMAILS;
});

test('a surrounding-whitespace email is normalised for the check, the lookup and the insert', async () => {
  process.env.ALLOWED_EMAILS = ' owner@ok.test ';
  env.devLogin = true;
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: ' Owner@Ok.Test ' }) });
  assert.equal(res.status, 200);
  const row = db.prepare('SELECT email FROM users WHERE id=(SELECT user_id FROM auth_sessions ORDER BY created_at DESC LIMIT 1)').get();
  assert.ok(row, 'user row exists');
  assert.equal((row as any).email, 'owner@ok.test', 'stored email is normalised');
  delete process.env.ALLOWED_EMAILS;
});

test('a disallowed email gets 403 and no user row', async () => {
  process.env.ALLOWED_EMAILS = 'owner@allowed.test';
  env.devLogin = true;
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'stranger@else.test' }) });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'This grokbot is private.');
  assert.equal(userRow('stranger@else.test'), undefined);
  delete process.env.ALLOWED_EMAILS;
});

test('a session of a removed email is rejected by an API route and userFromCookieHeader', async () => {
  mkUser('al-gone', 'gone@allowed.test');
  const t = mkSession('al-gone');
  process.env.ALLOWED_EMAILS = 'owner@allowed.test';
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/bots', { headers: { cookie: `grokbot_session=${t}` } });
  assert.equal(res.status, 401);
  assert.equal(userFromCookieHeader(`grokbot_session=${t}`), null);
  delete process.env.ALLOWED_EMAILS;
  assert.ok(userFromCookieHeader(`grokbot_session=${t}`));
});

test('dev login behind a proxy answers 404 whatever DEV_LOGIN says', async () => {
  const app = new Hono().route('/api', api);
  for (const devLogin of [true, false]) {
    env.devLogin = devLogin;
    delete process.env.ALLOWED_EMAILS;
    const res = await app.request('/api/auth/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
      body: JSON.stringify({ email: 'anyone@any.test' }),
    });
    assert.equal(res.status, 404);
  }
  const res2 = await app.request('/api/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/json', forwarded: 'for=203.0.113.7' },
    body: JSON.stringify({ email: 'anyone@any.test' }),
  });
  assert.equal(res2.status, 404);
  assert.equal(userRow('anyone@any.test'), undefined);
  // A proxy header with an empty value is still a sign of a proxy: 404, not truthiness.
  const res3 = await app.request('/api/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '' },
    body: JSON.stringify({ email: 'anyone@any.test' }),
  });
  assert.equal(res3.status, 404);
  assert.equal(userRow('anyone@any.test'), undefined);
});
