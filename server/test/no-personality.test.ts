import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now, renameOldPrimaryBots } from '../src/db.js';
import { env } from '../src/env.js';
import { api } from '../src/routes.js';
import { PRIMARY_BOT } from '../src/bot-defaults.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const t0 = now();
const user = (id: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@np.test`, id, t0);
const bot = (id: string, userId: string, b: { name: string; label: string; description: string; isPrimary: number }) =>
  db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, b.name, b.label, b.description, '', 'blob', 'black', 'personal', b.isPrimary, t0, t0);
const read = (id: string) => db.prepare('SELECT name, label, description FROM bots WHERE id=?').get(id) as any;

test('the system prompt asks for no personality', async () => {
  user('np-p');
  bot('np-p-bot', 'np-p', { name: 'Assistant', label: '', description: PRIMARY_BOT.description, isPrimary: 1 });
  const p = await systemPrompt('np-p', 'np-p-bot');
  for (const banned of ['teammate that', 'sharp colleague', 'warm']) {
    assert.ok(!p.includes(banned), `prompt still says "${banned}"`);
  }
  assert.ok(p.startsWith('You are Assistant, an agent that does tasks for np-p with its own computer and tools.'));
});

test('a new user gets a primary Bot named Assistant with no label', async () => {
  env.devLogin = true;
  const app = new Hono().route('/api', api);
  const res = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'np-new@np.test' }) });
  assert.equal(res.status, 200);
  const b = db.prepare('SELECT name, label, description, is_primary FROM bots WHERE user_id=(SELECT id FROM users WHERE email=?)').get('np-new@np.test') as any;
  assert.equal(b.name, 'Assistant');
  assert.equal(b.label, '');
  assert.equal(b.description, 'Does tasks for you and hands work to your other agents.');
  assert.equal(b.is_primary, 1);
});

test('the migration renames a primary Bot that still has the old defaults', () => {
  user('np-m');
  bot('np-m-old', 'np-m', { name: 'Quinn', label: 'Chief of Staff', description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.', isPrimary: 1 });
  assert.equal(renameOldPrimaryBots(), 1);
  assert.deepEqual(read('np-m-old'), { name: 'Assistant', label: '', description: 'Does tasks for you and hands work to your other agents.' });
  assert.equal(renameOldPrimaryBots(), 0); // second run is a no-op
  assert.equal(read('np-m-old').name, 'Assistant');
});

test('the migration leaves a Quinn the owner has edited alone', () => {
  user('np-e');
  bot('np-e-label', 'np-e', { name: 'Quinn', label: 'Research', description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.', isPrimary: 1 });
  bot('np-e-desc', 'np-e', { name: 'Quinn', label: 'Chief of Staff', description: 'My own words.', isPrimary: 1 });
  bot('np-e-name', 'np-e', { name: 'Quinn Q', label: 'Chief of Staff', description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.', isPrimary: 1 });
  assert.equal(renameOldPrimaryBots(), 0);
  for (const id of ['np-e-label', 'np-e-desc', 'np-e-name']) {
    const b = read(id);
    assert.equal(b.name, id === 'np-e-name' ? 'Quinn Q' : 'Quinn');
  }
  assert.equal(read('np-e-label').label, 'Research');
  assert.equal(read('np-e-desc').description, 'My own words.');
});