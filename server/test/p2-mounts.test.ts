import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../src/db.js';
import '../src/p2-schema.js';

const indexSrc = fs.readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');

const mounts = [
  ['/api/deliverables', 'deliverablesApi'],
  ['/api/delegations', 'delegationsApi'],
  ['/api/autonomy-budget', 'selfBudgetApi'],
] as const;

for (const [p, name] of mounts) {
  test(`index.ts mounts ${p} on ${name}`, () => {
    const re = new RegExp(`\\.route\\(\\s*['"]${p}['"]\\s*,\\s*${name}\\s*\\)`);
    assert.match(indexSrc, re, `index.ts contains app.route('${p}', ${name})`);
  });
}

test('self_budget_settings rejects a non-integer per_day', () => {
  const id = 'u_p2_mounts_bogus';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id.toUpperCase(), 0);
  assert.throws(() => db.prepare('INSERT INTO self_budget_settings(user_id,per_day) VALUES (?,?)').run(id, 'bogus'));
  db.prepare('DELETE FROM users WHERE id=?').run(id);
});