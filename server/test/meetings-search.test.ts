import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { meetingsApi } from '../src/routes-meetings.js';
import { runMeetingOnce, setPollMsForTests, setTranscriberForTests, stopMeetingsForTests } from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests, type MeetingsLlm } from '../src/meetings/llm.js';
import { setAppToolRunnerForTests, type AppToolRunner } from '../src/meetings/google.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';
import { backfillMeetingIndex, indexMeeting, readMeeting, searchMeetings } from '../src/meetings/search.js';
import { TOOLS, type ToolCtx } from '../src/agent/tools.js';
import type { MeetingSegment } from '../src/types.js';

const app = new Hono().route('/api', meetingsApi);

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');
const END = START + 45 * 60_000;

env.meetingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetings-search-test-'));
setPollMsForTests(0);
void stopMeetingsForTests();

const noAccounts: AccountsApi = {
  async list() { return []; },
  async authorize() { throw new Error('unused'); },
  async setAlias() {},
  async remove() {},
  async refresh() { return { redirectUrl: '' }; },
};
setAccountsApiForTests(noAccounts);

function login(userId: string, name = 'Ada'): string {
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, name, t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * DAY);
  return `grokbot_session=tok_${userId}`;
}

function makeBot(userId: string, id: string, primary = 1) {
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, 'B', primary, t, t);
}

function seedMeeting(id: string, userId: string, over: Record<string, unknown> = {}) {
  const t = now();
  const row = {
    id, user_id: userId, app: 'zoom', trigger: 'auto', started_at: START, ended_at: END,
    title: '', status: 'queued', attendees: '[]', speakers: '{}', segments: '[]', notes: null, saved: 0,
    created_at: t, updated_at: t, ...over,
  };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO meetings(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => (row as any)[k]));
  return id;
}

const meetingRow = (id: string) => db.prepare('SELECT * FROM meetings WHERE id=?').get(id) as any;
const textRows = (id: string, kind: string) => db.prepare('SELECT * FROM meeting_text WHERE meeting_id=? AND kind=? ORDER BY ord').all(id, kind) as any[];

const seg = (stream: 'mic' | 'remote', speaker: string, start: number, end: number, text: string): MeetingSegment => ({ stream, speaker, start, end, text });

const SEGMENTS = [
  seg('mic', 'me', 0, 3, 'I will send the deck Friday.'),
  seg('mic', 'me', 3, 5, 'It has twelve slides.'),
  seg('remote', 'S2', 6.4, 9, 'Bart wants a budget slide.'),
];

const NOTES = {
  title: 'Weekly sync',
  headline: 'Roadmap chat',
  summary: 'We planned the deck.',
  decisions: ['Ship on Monday'],
  facts: ['The budget is 40k'],
  actionItems: [{ owner: 'Speaker 2', task: 'Send the budget slide', due: null, mine: false, evidence: 'Bart wants a budget slide' }],
  mentions: [{ name: 'Linear', url: null, said: 'Bart tracks issues there.', query: 'Linear' }],
};

const speakersJson = (named: Record<string, string | null>) =>
  JSON.stringify(Object.fromEntries(Object.entries(named).map(([label, name]) => [label, { name, source: name ? 'user' : null, seconds: 30, embedding: [] }])));

// ---------- indexMeeting ----------

test('indexMeeting stores one row per speaker run and per notes item, and re-indexing replaces them', () => {
  login('u_idx');
  const id = seedMeeting('mtg_20260305-200000', 'u_idx', {
    status: 'done',
    title: 'Weekly sync',
    segments: JSON.stringify(SEGMENTS),
    speakers: speakersJson({ S2: null }),
    notes: JSON.stringify(NOTES),
  });
  assert.equal(indexMeeting(id), 8);

  const lines = textRows(id, 'line');
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((r) => [r.ord, r.speaker, r.at]), [[0, 'me', 0], [1, 'S2', 6.4]]);
  assert.equal(lines[0].text, 'I will send the deck Friday. It has twelve slides.');
  assert.equal(lines[1].text, 'Bart wants a budget slide.');

  const notes = textRows(id, 'notes');
  assert.deepEqual(notes.map((r) => r.text), [
    'Roadmap chat',
    'We planned the deck.',
    'Ship on Monday',
    'The budget is 40k',
    'Speaker 2: Send the budget slide',
    'Linear: Bart tracks issues there.',
  ]);
  assert.ok(notes.every((r) => r.speaker === '' && r.at === null));

  assert.equal(indexMeeting(id), 8);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM meeting_text WHERE meeting_id=?').get(id) as any).n, 8);
  assert.ok(meetingRow(id).indexed_at !== null);
  assert.equal(indexMeeting('mtg_19990101-000000'), 0);
});

// ---------- searchMeetings ----------

test('searchMeetings finds lines and notes, and reports the current speaker name', () => {
  login('u_search');
  const id = seedMeeting('mtg_20260305-200001', 'u_search', {
    status: 'done',
    title: 'Weekly sync',
    segments: JSON.stringify(SEGMENTS),
    speakers: speakersJson({ S2: null }),
    notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);

  const lineHit = searchMeetings('u_search', { query: 'budget slide' }).find((h) => h.ref === `ml:${id}:1`);
  assert.ok(lineHit, 'the speaker run is a hit');
  assert.equal(lineHit.meeting, 'Weekly sync');
  assert.equal(lineHit.date, '2026-03-05');
  assert.equal(lineHit.who, 'Speaker 2');

  // A rename in the speakers JSON is enough for lines: no re-index needed.
  db.prepare('UPDATE meetings SET speakers=? WHERE id=?').run(speakersJson({ S2: 'Bart' }), id);
  assert.equal(searchMeetings('u_search', { query: 'budget slide' }).find((h) => h.ref === `ml:${id}:1`)?.who, 'Bart');

  const noteHits = searchMeetings('u_search', { query: 'ship monday' });
  assert.ok(noteHits.length > 0);
  assert.ok(noteHits.every((h) => h.ref.startsWith(`mn:${id}:`)));
  assert.equal(noteHits[0].who, 'notes');
});

test("searchMeetings never returns another user's meeting", () => {
  login('u_priv_a');
  login('u_priv_b');
  const mine = seedMeeting('mtg_20260305-200002', 'u_priv_a', {
    status: 'done', title: 'Mine', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'kangaroo plans')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  const theirs = seedMeeting('mtg_20260305-200003', 'u_priv_b', {
    status: 'done', title: 'Theirs', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'kangaroo plans')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  indexMeeting(mine);
  indexMeeting(theirs);
  assert.deepEqual(searchMeetings('u_priv_a', { query: 'kangaroo' }).map((h) => h.ref), [`ml:${mine}:0`]);
  assert.deepEqual(searchMeetings('u_priv_b', { query: 'kangaroo' }).map((h) => h.ref), [`ml:${theirs}:0`]);
});

test('searchMeetings speaker keeps only that speaker lines', () => {
  login('u_speaker');
  const id = seedMeeting('mtg_20260305-200004', 'u_speaker', {
    status: 'done',
    title: 'Weekly sync',
    segments: JSON.stringify([
      seg('mic', 'me', 0, 2, 'Bart, what about the budget?'),
      seg('remote', 'S2', 3, 6, 'The budget is fine, Ada.'),
      seg('mic', 'me', 7, 9, 'Good, budget agreed.'),
    ]),
    speakers: speakersJson({ S2: 'Bart' }),
    notes: JSON.stringify({ ...NOTES, summary: 'The budget was discussed.', decisions: [] }),
  });
  indexMeeting(id);

  const hits = searchMeetings('u_speaker', { query: 'budget', speaker: 'bart' });
  assert.ok(hits.length > 0);
  assert.ok(hits.every((h) => h.ref.startsWith(`ml:${id}:`)), 'notes rows are dropped');
  assert.ok(hits.every((h) => h.who === 'Bart'));
  assert.ok(hits.some((h) => h.ref === `ml:${id}:1`));
  assert.ok(!hits.some((h) => h.ref === `ml:${id}:0`), "Ada's line is not kept");
});

test('searchMeetings date filters and no-query browse (one hit per meeting, newest first)', () => {
  login('u_dates');
  const old = seedMeeting('mtg_20260101-100000', 'u_dates', {
    status: 'done', title: 'Old call', started_at: Date.parse('2026-01-01T10:00:00.000Z'), ended_at: Date.parse('2026-01-01T10:30:00.000Z'),
    segments: JSON.stringify([seg('mic', 'me', 0, 2, 'old walrus notes')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  const fresh = seedMeeting('mtg_20260305-200005', 'u_dates', {
    status: 'done', title: 'New call', started_at: START, ended_at: END,
    segments: JSON.stringify([seg('mic', 'me', 0, 2, 'new walrus notes')]), speakers: '{}', notes: JSON.stringify({ ...NOTES, headline: '' }),
  });
  indexMeeting(old);
  indexMeeting(fresh);

  assert.deepEqual(searchMeetings('u_dates', { query: 'walrus', after: Date.parse('2026-02-01T00:00:00.000Z') }).map((h) => h.ref), [`ml:${fresh}:0`]);
  assert.deepEqual(searchMeetings('u_dates', { query: 'walrus', before: Date.parse('2026-02-01T00:00:00.000Z') }).map((h) => h.ref), [`ml:${old}:0`]);

  const browse = searchMeetings('u_dates', { after: Date.parse('2025-12-01T00:00:00.000Z'), before: Date.parse('2026-04-01T00:00:00.000Z') });
  assert.deepEqual(browse.map((h) => h.ref), [`mn:${fresh}:0`, `mn:${old}:0`]);
  assert.equal(browse[1].snippet, 'Roadmap chat — We planned the deck.');
  assert.equal(browse[0].snippet, 'We planned the deck.');

  const bySpeaker = searchMeetings('u_dates', { speaker: 'ada' });
  assert.deepEqual(bySpeaker.map((h) => h.ref), [`ml:${fresh}:0`, `ml:${old}:0`]);
  assert.equal(bySpeaker[0].snippet, 'new walrus notes');

  assert.throws(() => searchMeetings('u_dates', {}), /Give words to search for, a speaker, or a time range\./);
});

// ---------- readMeeting ----------

const MANY = Array.from({ length: 65 }, (_unused, i) => seg(i % 2 === 0 ? 'mic' : 'remote', i % 2 === 0 ? 'me' : 'S2', i * 10, i * 10 + 9, `line number ${i}`));

test('readMeeting around a line ref marks the hit and reads its neighbours', () => {
  login('u_read');
  const id = seedMeeting('mtg_20260305-200006', 'u_read', {
    status: 'done', title: 'Weekly sync', segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);

  const page = readMeeting('u_read', { ref: `ml:${id}:1`, around: 1 });
  assert.ok(page);
  assert.equal(page.meeting, 'Weekly sync');
  assert.equal(page.date, '2026-03-05');
  const lines = page.text.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('[0:00] Ada: I will send the deck Friday. It has twelve slides.'));
  assert.ok(lines[1].startsWith('>> [0:06] Bart: Bart wants a budget slide.'));

  assert.equal(readMeeting('u_read', { ref: `ml:${id}:99` }), null);
  assert.equal(readMeeting('u_read', { ref: 'nope:1:1' }), null);
  assert.equal(readMeeting('u_read', {}), null);
});

test("readMeeting of another user's meeting or ref is null", () => {
  login('u_foreign');
  const id = seedMeeting('mtg_20260305-200007', 'u_foreign', {
    status: 'done', title: 'Private', segments: JSON.stringify(SEGMENTS), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);
  assert.equal(readMeeting('u_nobody', { ref: `ml:${id}:0` }), null);
  assert.equal(readMeeting('u_nobody', { meetingId: id }), null);
});

test('readMeeting with a meeting id gives the notes and the first 60 lines, with a next ref', () => {
  login('u_long');
  const id = seedMeeting('mtg_20260305-200008', 'u_long', {
    status: 'done',
    title: 'Long call',
    doc_url: 'https://docs.google.com/document/d/abc/edit',
    segments: JSON.stringify(MANY),
    speakers: speakersJson({ S2: 'Bart' }),
    notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);

  const page = readMeeting('u_long', { meetingId: id });
  assert.ok(page);
  assert.equal(page.docUrl, 'https://docs.google.com/document/d/abc/edit');
  assert.ok(page.text.includes('## Summary\nWe planned the deck.'));
  assert.ok(page.text.includes('## Decisions\n- Ship on Monday'));
  assert.ok(page.text.includes('## Action items\n- **Bart**: Send the budget slide'));
  assert.ok(page.text.includes('## Tools and sites\n- Linear – Bart tracks issues there.'));
  assert.ok(page.text.includes('[0:00] Ada: line number 0'));
  assert.ok(page.text.includes('[9:50] Bart: line number 59'));
  assert.ok(!page.text.includes('line number 60'));
  assert.equal(page.next, `mp:${id}:60`);

  const viaNotesRef = readMeeting('u_long', { ref: `mn:${id}:2` });
  assert.equal(viaNotesRef?.text, page.text);
});

// ---------- backfill ----------

test('backfillMeetingIndex indexes only finished meetings that were never indexed', () => {
  login('u_back');
  const done = seedMeeting('mtg_20260305-200009', 'u_back', { status: 'done', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'walrus notes')]), notes: JSON.stringify(NOTES) });
  const indexed = seedMeeting('mtg_20260305-200010', 'u_back', { status: 'done', indexed_at: now(), segments: JSON.stringify([seg('mic', 'me', 0, 2, 'walrus notes')]), notes: JSON.stringify(NOTES) });
  const failed = seedMeeting('mtg_20260305-200011', 'u_back', { status: 'failed', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'walrus notes')]), notes: JSON.stringify(NOTES) });
  const queued = seedMeeting('mtg_20260305-200012', 'u_back', { status: 'queued', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'walrus notes')]), notes: JSON.stringify(NOTES) });

  assert.equal(backfillMeetingIndex(), 1);
  assert.equal(textRows(done, 'line').length, 1);
  assert.equal(textRows(indexed, 'line').length, 0);
  assert.equal(textRows(failed, 'line').length, 0);
  assert.equal(textRows(queued, 'line').length, 0);
  assert.equal(backfillMeetingIndex(), 0);
});

// ---------- index hygiene ----------

test('re-indexing drops the old words and deleting a meeting drops its hits', () => {
  login('u_hyg');
  const id = seedMeeting('mtg_20260305-200013', 'u_hyg', {
    status: 'done', title: 'Weekly sync', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'the zebra deck')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);
  assert.equal(searchMeetings('u_hyg', { query: 'zebra' }).length, 1);

  db.prepare('UPDATE meetings SET segments=? WHERE id=?').run(JSON.stringify([seg('mic', 'me', 0, 2, 'the giraffe deck')]), id);
  indexMeeting(id);
  assert.deepEqual(searchMeetings('u_hyg', { query: 'zebra' }), []);
  assert.equal(searchMeetings('u_hyg', { query: 'giraffe' }).length, 1);

  db.prepare('DELETE FROM meetings WHERE id=?').run(id);
  assert.deepEqual(searchMeetings('u_hyg', { query: 'giraffe' }), []);
  assert.deepEqual(searchMeetings('u_hyg', { query: 'roadmap' }), []);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM meeting_text WHERE meeting_id=?').get(id) as any).n, 0);
});

// ---------- tools ----------

test('search_meetings and read_meeting are scoped to the ctx user', async () => {
  login('u_tool_a', 'Ada');
  login('u_tool_b', 'Bo');
  makeBot('u_tool_a', 'b_tool_a');
  const mine = seedMeeting('mtg_20260305-200014', 'u_tool_a', {
    status: 'done', title: 'Mine', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'otter budget plans')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  const theirs = seedMeeting('mtg_20260305-200015', 'u_tool_b', {
    status: 'done', title: 'Theirs', segments: JSON.stringify([seg('mic', 'me', 0, 2, 'otter budget plans')]), speakers: '{}', notes: JSON.stringify(NOTES),
  });
  indexMeeting(mine);
  indexMeeting(theirs);

  const ctx = { userId: 'u_tool_a', botId: 'b_tool_a', depth: 0, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  const search = TOOLS.find((t) => t.name === 'search_meetings')!;
  const read = TOOLS.find((t) => t.name === 'read_meeting')!;

  const hits = JSON.parse(String((await search.impl({ query: 'otter' }, ctx)).output)).hits;
  assert.deepEqual(hits.map((h: any) => h.ref), [`ml:${mine}:0`]);

  const empty = JSON.parse(String((await search.impl({ query: 'kangaroo' }, ctx)).output));
  assert.deepEqual(empty.hits, []);
  assert.ok(empty.note);

  assert.equal(String((await search.impl({ query: 'budget', after: 'yesterday' }, ctx)).output), 'Use a date like 2026-11-03 or 2026-11-03T14:00');
  assert.equal(String((await search.impl({}, ctx)).output), 'Give words to search for, a speaker, or a time range.');

  assert.equal(String((await read.impl({ ref: `ml:${theirs}:0` }, ctx)).output), 'Unknown ref.');
  assert.equal(String((await read.impl({ ref: `ml:${mine}:0` }, ctx)).output).includes('otter budget plans'), true);
  const own = JSON.parse(String((await read.impl({ meeting: mine, around: '4' }, ctx)).output));
  assert.equal(own.meeting, 'Mine');
  assert.ok(own.text.includes('[0:00] Ada: otter budget plans'));
});

// ---------- wiring ----------

const FIXTURE = {
  segments: [
    { stream: 'mic', speaker: 'me', start: 0, end: 3, text: 'Pineapple is the plan.' },
    { stream: 'remote', speaker: 'S2', start: 3.2, end: 6, text: 'Sounds good.' },
  ],
  speakers: { S2: { seconds: 40, embedding: [0, 1] } },
};

function runTranscriber(fixture: unknown) {
  return {
    async submit() {},
    async status(id: string) {
      const dir = path.join(env.meetingsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(fixture));
      return { status: 'done' };
    },
  };
}

function meetingsLlm(naming: unknown, notes: unknown): MeetingsLlm {
  return (async (_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'speaker_names') return naming;
    return notes;
  }) as MeetingsLlm;
}

const publishRunner: AppToolRunner = (async (_u: string, slug: string) => {
  if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docX' };
  if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
  return { id: 'docX' };
}) as AppToolRunner;

test('the runner indexes the meeting after saving', async () => {
  login('u_wire');
  makeBot('u_wire', 'b_wire');
  const id = seedMeeting('mtg_20260305-200016', 'u_wire');
  setTranscriberForTests(runTranscriber(FIXTURE));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bart', evidence: 'Bart?' }] }, NOTES));
  setAppToolRunnerForTests(publishRunner);

  await runMeetingOnce(id);
  assert.equal(meetingRow(id).status, 'done');
  assert.ok(meetingRow(id).indexed_at !== null);
  const hits = searchMeetings('u_wire', { query: 'pineapple' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ref, `ml:${id}:0`);
  assert.equal(hits[0].who, 'Ada');
});

test('a PATCH rename re-indexes so the notes match the new name', async () => {
  const cookie = login('u_patchidx', 'Ada');
  const id = seedMeeting('mtg_20260305-200017', 'u_patchidx', {
    status: 'done',
    title: 'Weekly sync',
    segments: JSON.stringify([seg('remote', 'S2', 0, 4, 'I will send it.')]),
    speakers: speakersJson({ S2: null }),
    notes: JSON.stringify({ ...NOTES, decisions: ['Speaker 2 sends the deck'], actionItems: [], facts: [], mentions: [], headline: '' }),
  });
  indexMeeting(id);
  assert.equal(searchMeetings('u_patchidx', { query: 'speaker' })[0].ref, `mn:${id}:1`);

  const res = await app.request(`/api/meetings/${id}/speakers/S2`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bart' }) });
  assert.equal(res.status, 200);

  assert.deepEqual(searchMeetings('u_patchidx', { query: 'speaker' }), []);
  const hits = searchMeetings('u_patchidx', { query: 'bart' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ref, `mn:${id}:1`);
  assert.ok(hits[0].snippet.includes('Bart'));
});

// ---------- paging ----------

const MANY150 = Array.from({ length: 150 }, (_unused, i) => seg(i % 2 === 0 ? 'mic' : 'remote', i % 2 === 0 ? 'me' : 'S2', i * 10, i * 10 + 9, `line number ${i}`));

test('readMeeting pages a long transcript with mp: refs', () => {
  login('u_page');
  const id = seedMeeting('mtg_20260305-200018', 'u_page', {
    status: 'done', title: 'Very long call',
    segments: JSON.stringify(MANY150), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);

  const first = readMeeting('u_page', { meetingId: id });
  assert.ok(first);
  assert.equal(first.next, `mp:${id}:60`);
  assert.ok(first.text.includes('line number 0'));
  assert.ok(first.text.includes('line number 59'));
  assert.ok(!first.text.includes('line number 60'));

  const second = readMeeting('u_page', { ref: `mp:${id}:60` });
  assert.ok(second);
  assert.ok(second.text.includes('line number 60'));
  assert.ok(second.text.includes('line number 119'));
  assert.ok(!second.text.includes('line number 120'));
  assert.equal(second.next, `mp:${id}:120`);

  const third = readMeeting('u_page', { ref: `mp:${id}:120` });
  assert.ok(third);
  assert.ok(third.text.includes('line number 120'));
  assert.ok(third.text.includes('line number 149'));
  assert.equal(third.next, undefined);

  const middle = readMeeting('u_page', { ref: `ml:${id}:75` });
  assert.ok(middle);
  assert.equal(middle.next, `ml:${id}:84`);
});

// ---------- null speaker argument and meetingId in hits ----------

test('search_meetings treats a null speaker as no filter and returns meetingId', async () => {
  login('u_nullsp', 'Ada');
  makeBot('u_nullsp', 'b_nullsp');
  const id = seedMeeting('mtg_20260305-200019', 'u_nullsp', {
    status: 'done', title: 'Budget call',
    segments: JSON.stringify([seg('mic', 'me', 0, 2, 'the budget is set')]),
    speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  indexMeeting(id);

  const ctx = { userId: 'u_nullsp', botId: 'b_nullsp', depth: 0, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  const search = TOOLS.find((t) => t.name === 'search_meetings')!;
  const out = JSON.parse(String((await search.impl({ query: 'budget', speaker: null }, ctx)).output));
  assert.ok(out.hits.length > 0, 'a null speaker is not the string "null"');
  assert.ok(out.hits.every((h: any) => h.meetingId === id), 'every hit carries the meeting id');
});
