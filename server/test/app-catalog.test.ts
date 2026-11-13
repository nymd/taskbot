import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_GROUPS, filterByCategory, groupsFor, popularRank, sortPopularFirst } from '../src/app-catalog.js';

test('sortPopularFirst puts curated slugs first in rank order, rest stable', () => {
  const out = sortPopularFirst([{ slug: 'zzz' }, { slug: 'slack' }, { slug: 'gmail' }, { slug: 'aaa' }]);
  assert.deepEqual(out.map((x) => x.slug), ['gmail', 'slack', 'zzz', 'aaa']);
});

test('popularRank', () => {
  assert.equal(popularRank('gmail'), 0);
  assert.equal(popularRank('unknown'), Infinity);
});

test('groupsFor keeps only groups with catalog slugs, in APP_GROUPS order', () => {
  const groups = groupsFor(new Set(['gmail', 'github']));
  assert.deepEqual(groups, [
    { id: 'communication', label: 'Communication', slugs: ['gmail'] },
    { id: 'code', label: 'Code', slugs: ['github'] },
  ]);
  const order = groupsFor(new Set(APP_GROUPS.flatMap((g) => g.slugs))).map((g) => g.id);
  assert.deepEqual(order, APP_GROUPS.map((g) => g.id));
});

test('filterByCategory group id: curated slugs in group order, then category matches', () => {
  const items = [
    { slug: 'github', categories: ['developer tools'] },
    { slug: 'foo', categories: ['developer tools'] },
    { slug: 'bar', categories: ['crm'] },
  ];
  assert.deepEqual(filterByCategory(items, 'code').map((t) => t.slug), ['github', 'foo']);
});

test('filterByCategory non-group id is the exact-category filter (case-insensitive)', () => {
  const items = [
    { slug: 'github', categories: ['developer tools'] },
    { slug: 'foo', categories: ['developer tools'] },
    { slug: 'bar', categories: ['crm'] },
  ];
  assert.deepEqual(filterByCategory(items, 'crm').map((t) => t.slug), ['bar']);
  assert.deepEqual(filterByCategory(items, 'CRM').map((t) => t.slug), ['bar']);
});

test('filterByCategory group id de-duplicates and matches categories case-insensitively', () => {
  const items = [{ slug: 'github', categories: ['Developer Tools'] }];
  assert.deepEqual(filterByCategory(items, 'code').map((t) => t.slug), ['github']);
  assert.deepEqual(filterByCategory([{ slug: 'foo', categories: ['Developer Tools'] }], 'code').map((t) => t.slug), ['foo']);
});

test('every slug in APP_GROUPS appears once', () => {
  const all = APP_GROUPS.flatMap((g) => g.slugs);
  assert.equal(new Set(all).size, all.length);
});
