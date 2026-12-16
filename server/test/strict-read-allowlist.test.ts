import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strictReadOnly } from '../src/agent/tools.js';

test('strictReadOnly accepts known noun-first read slugs, also lowercase', () => {
  for (const slug of [
    'GOOGLECALENDAR_EVENTS_LIST',
    'GOOGLECALENDAR_EVENTS_GET',
    'GOOGLECALENDAR_EVENTS_INSTANCES',
    'GOOGLECALENDAR_CALENDAR_LIST_GET',
    'GOOGLECALENDAR_SETTINGS_LIST',
  ]) {
    assert.equal(strictReadOnly(slug), true, slug);
    assert.equal(strictReadOnly(slug.toLowerCase()), true, slug.toLowerCase());
  }
});

test('strictReadOnly rejects writes and near-miss lookalikes', () => {
  for (const slug of [
    'GOOGLECALENDAR_EVENTS_DELETE',
    'GOOGLECALENDAR_EVENTS_LIST_AND_DELETE',
    'GOOGLECALENDAR_EVENTS_INSERT',
    'GOOGLECALENDAR_EVENTS_LISTX',
    'XGOOGLECALENDAR_EVENTS_LIST',
    'TWITTER_FOLLOW_LIST',
  ]) {
    assert.equal(strictReadOnly(slug), false, slug);
  }
});