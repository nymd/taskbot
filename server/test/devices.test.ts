import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { db } from '../src/db.js';
import { deviceUrl, mintCode, pairDevice, userIdForDeviceToken, listDevices, revokeDevice } from '../src/devices.js';

const URL = 'https://devices.example.com';
let saved: string | undefined;

before(() => {
  saved = process.env.GROKBOT_DEVICE_URL;
  process.env.GROKBOT_DEVICE_URL = URL;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('du1', 'du1@test.co', 'DU1', Date.now());
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('du2', 'du2@test.co', 'DU2', Date.now());
});

after(() => {
  if (saved === undefined) delete process.env.GROKBOT_DEVICE_URL;
  else process.env.GROKBOT_DEVICE_URL = saved;
});

test('deviceUrl reads the env var at call time and requires https://', () => {
  assert.equal(deviceUrl(), URL);
  process.env.GROKBOT_DEVICE_URL = 'http://insecure.example.com';
  assert.equal(deviceUrl(), null);
  delete process.env.GROKBOT_DEVICE_URL;
  assert.equal(deviceUrl(), null);
  process.env.GROKBOT_DEVICE_URL = URL;
});

test('mintCode stores a hashed code with 5 minute expiry and clears older codes', () => {
  const first = mintCode('du1');
  assert.ok(first.code.length >= 32);
  assert.ok(first.expiresAt > Date.now() + 4 * 60 * 1000 && first.expiresAt <= Date.now() + 5 * 60 * 1000 + 1000);
  const hash = crypto.createHash('sha256').update(first.code).digest('hex');
  const row = db.prepare('SELECT user_id, expires_at FROM device_codes WHERE code_hash=?').get(hash) as { user_id: string; expires_at: number } | undefined;
  assert.ok(row);
  assert.equal(row.user_id, 'du1');

  const second = mintCode('du1');
  const codes = db.prepare('SELECT code_hash FROM device_codes WHERE user_id=?').all('du1') as { code_hash: string }[];
  assert.equal(codes.length, 1);
  assert.notEqual(second.code, first.code);

  mintCode('du2');
  assert.equal((db.prepare('SELECT count(*) AS n FROM device_codes WHERE user_id=?').get('du1') as { n: number }).n, 1);
});

test('pairDevice consumes the code once and returns a token', () => {
  const { code } = mintCode('du1');
  const pair = pairDevice(code, 'Phone');
  assert.ok(pair);
  assert.ok(pair.token.length >= 32);
  assert.equal(userIdForDeviceToken(pair.token), 'du1');

  const again = pairDevice(code, 'Phone again');
  assert.equal(again, null);
});

test('an expired code fails to pair', () => {
  const { code } = mintCode('du1');
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  db.prepare('UPDATE device_codes SET expires_at=? WHERE code_hash=?').run(Date.now() - 1000, hash);
  assert.equal(pairDevice(code, 'Late'), null);
});

test('two pairs with one code give exactly one token', () => {
  const { code } = mintCode('du1');
  const before = (db.prepare('SELECT count(*) AS n FROM devices WHERE user_id=?').get('du1') as { n: number }).n;
  assert.ok(pairDevice(code, 'A'));
  assert.equal(pairDevice(code, 'B'), null);
  const afterCount = (db.prepare('SELECT count(*) AS n FROM devices WHERE user_id=?').get('du1') as { n: number }).n;
  assert.equal(afterCount - before, 1);
});

test('feature is off without the env var: pair and token lookup return null', () => {
  const { code } = mintCode('du1');
  process.env.GROKBOT_DEVICE_URL = '';
  assert.equal(deviceUrl(), null);
  assert.equal(pairDevice(code, 'Phone'), null);
  assert.equal(userIdForDeviceToken('anything'), null);
  // the code was not consumed while the feature is off
  process.env.GROKBOT_DEVICE_URL = URL;
  assert.ok(pairDevice(code, 'Phone'));
});

test('listDevices and revokeDevice are scoped by user', () => {
  const { code } = mintCode('du1');
  const pair = pairDevice(code, 'Tablet');
  assert.ok(pair);
  const devices = listDevices('du1');
  assert.equal(devices.length, 4);
  const tablet = devices.find((d) => d.name === 'Tablet');
  assert.ok(tablet);
  assert.ok(typeof tablet.createdAt === 'number');

  assert.equal(revokeDevice('du2', tablet.id), false);
  assert.equal(userIdForDeviceToken(pair.token), 'du1');

  assert.equal(revokeDevice('du1', tablet.id), true);
  assert.equal(listDevices('du1').length, 3);
  assert.equal(revokeDevice('du1', tablet.id), false);
});