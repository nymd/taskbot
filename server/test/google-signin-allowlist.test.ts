import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { composio } from '../src/composio.js';
import { api } from '../src/routes.js';

const t0 = now();

/** Seed one sign-in attempt and stub the Google profile lookup (no network). */
function stubProfile(email: string) {
  return mock.method(composio.tools, 'proxyExecute', async () => ({ emailAddress: email }));
}

function seedAttempt(id: string, provisional: string, connectedAccountId: string | null) {
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)')
    .run(id, provisional, connectedAccountId, t0);
}

test('a refused Google sign-in deletes the new connection before answering 403', async () => {
  process.env.ALLOWED_EMAILS = 'owner@ok.test';
  seedAttempt('ga_refused', 'usr_prov', 'ca_refused');
  const profile = stubProfile('stranger@else.test');
  const deleted: string[] = [];
  const del = mock.method(composio.connectedAccounts, 'delete', async (id: string) => { deleted.push(id); return {}; });
  try {
    const app = new Hono().route('/api', api);
    const res = await app.request('/api/auth/google/callback?attempt=ga_refused&connected_account_id=ca_refused');
    assert.equal(res.status, 403);
    assert.deepEqual(deleted, ['ca_refused']);
    assert.equal(db.prepare('SELECT 1 FROM users WHERE id=?').get('usr_prov'), undefined);
    assert.equal(db.prepare('SELECT 1 FROM login_attempts WHERE id=?').get('ga_refused'), undefined);
  } finally {
    del.mock.restore();
    profile.mock.restore();
    delete process.env.ALLOWED_EMAILS;
  }
});

test('a refused sign-in whose delete fails still answers 403', async () => {
  process.env.ALLOWED_EMAILS = 'owner@ok.test';
  seedAttempt('ga_fail', 'usr_prov2', 'ca_fail');
  const profile = stubProfile('stranger@else.test');
  const del = mock.method(composio.connectedAccounts, 'delete', async () => { throw new Error('composio down'); });
  try {
    const app = new Hono().route('/api', api);
    const res = await app.request('/api/auth/google/callback?attempt=ga_fail&connected_account_id=ca_fail');
    assert.equal(res.status, 403);
    assert.equal(del.mock.calls.length, 1);
  } finally {
    del.mock.restore();
    profile.mock.restore();
    delete process.env.ALLOWED_EMAILS;
  }
});
