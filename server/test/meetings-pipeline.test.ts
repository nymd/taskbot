import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { meetingsApi, meetingsIngestApi } from '../src/routes-meetings.js';
import { kickMeetings, pickLink, runMeetingOnce, setPollMsForTests, setTranscribeTimeoutMsForTests, setTranscriberForTests, startMeetings, stopMeetingsForTests, resumeMeetingsForTests } from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests, type MeetingsLlm } from '../src/meetings/llm.js';
import { clearFolderCacheForTests, setAppToolRunnerForTests, type AppToolRunner } from '../src/meetings/google.js';
import { setWebFetch } from '../src/agent/websearch.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';

const app = new Hono().route('/api/meetings-ingest', meetingsIngestApi).route('/api', meetingsApi);

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');
const END = START + 45 * 60_000;
const DATE = '2026-03-05';

env.meetingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetings-test-'));
env.meetingsUserEmail = 'owner@example.test';
env.meetingsToken = 'sekret';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ingest', 'owner@example.test', 'Owner', now());
setPollMsForTests(0);
// Keep the background runner off for every case except the explicit no-spin test.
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
const hangTranscriber = { submit: () => new Promise<void>(() => {}), status: async () => null as any };

function runTranscriber(fixture: unknown, state: { fail: boolean }) {
  return {
    async submit(_id: string) {},
    async status(id: string) {
      if (state.fail) return { status: 'error', error: 'boom' };
      const dir = path.join(env.meetingsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(fixture));
      return { status: 'done' };
    },
  };
}

const FIXTURE = {
  id: 'x',
  segments: [
    { stream: 'mic', speaker: 'me', start: 0, end: 3, text: "I'll send the deck Friday." },
    { stream: 'remote', speaker: 'S1', start: 3.2, end: 6, text: 'Great, looking forward to it.' },
    { stream: 'remote', speaker: 'S2', start: 6.5, end: 9, text: 'Sounds good to me.' },
  ],
  speakers: { S1: { seconds: 120, embedding: [1, 0] }, S2: { seconds: 40, embedding: [0, 1] } },
};

const NOTES = {
  title: 'Weekly sync',
  summary: 'We planned the deck.',
  decisions: ['Ship on Monday', 'Hire a designer'],
  facts: ['The budget is 40k'],
  actionItems: [
    { owner: 'Ada', task: 'Send the deck', due: 'Friday', mine: true, evidence: "I'll send the deck Friday" },
    { owner: 'Bo', task: 'Review the deck', due: null, mine: false, evidence: 'I will review it' },
  ],
};

function meetingsLlm(naming: unknown, notes: unknown): MeetingsLlm {
  return (async (_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'speaker_names') return naming;
    return notes;
  }) as MeetingsLlm;
}

let capturedMarkdown = '';
function publishRunner(impl?: (slug: string) => any): AppToolRunner {
  return (async (_u: string, slug: string, args: any) => {
    if (impl) return impl(slug);
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') { capturedMarkdown = String(args.markdown_text ?? ''); return { document_id: 'docX' }; }
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  }) as AppToolRunner;
}

interface AppCall { slug: string; args: any }

/** publishRunner that also records every app-tool call; impl may override a slug's answer. */
function recordingPublishRunner(impl?: (slug: string, args: any) => any): { runner: AppToolRunner; calls: AppCall[] } {
  const calls: AppCall[] = [];
  const runner: AppToolRunner = async (_u, slug, args) => {
    calls.push({ slug, args });
    const custom = impl?.(slug, args);
    if (custom !== undefined) return custom;
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') { capturedMarkdown = String(args.markdown_text ?? ''); return { document_id: 'docX' }; }
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  };
  return { runner, calls };
}

/** One active Google Calendar account, so findCalendarEvent asks the runner for events. */
const oneCalendarAccount: AccountsApi = {
  async list() { return [{ id: 'ca_1', toolkit: { slug: 'googlecalendar' }, alias: null, status: 'ACTIVE' }]; },
  async authorize() { throw new Error('unused'); },
  async setAlias() {},
  async remove() {},
  async refresh() { return { redirectUrl: '' }; },
};

const calEvent = (summary: string, startMs: number, endMs: number, attendees: any[] = []) => ({
  summary,
  status: 'confirmed',
  start: { dateTime: new Date(startMs).toISOString() },
  end: { dateTime: new Date(endMs).toISOString() },
  attendees,
});

// ---------- ingest ----------

test('ingest: no token configured -> 404', async () => {
  const saved = env.meetingsToken;
  env.meetingsToken = '';
  try {
    const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'mtg_20260305-100000', startedAt: START, endedAt: END }) });
    assert.equal(res.status, 404);
  } finally {
    env.meetingsToken = saved;
  }
});

test('ingest: wrong token -> 401', async () => {
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'mtg_20260305-100000', startedAt: START, endedAt: END }) });
  assert.equal(res.status, 401);
});

test('ingest: bad id -> 400', async () => {
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'nope', startedAt: START, endedAt: END }) });
  assert.equal(res.status, 400);
});

test('ingest: missing audio -> 400', async () => {
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'mtg_20260305-100001', startedAt: START, endedAt: END }) });
  assert.equal(res.status, 400);
});

test('ingest: 30s -> 422 and dir gone', async () => {
  const id = 'mtg_20260305-100002';
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: JSON.stringify({ id, startedAt: START, endedAt: START + 30_000 }) });
  assert.equal(res.status, 422);
  assert.equal(fs.existsSync(dir), false);
});

test('ingest: good -> 202 and a queued row', async () => {
  setTranscriberForTests(hangTranscriber);
  const id = 'mtg_20260305-100003';
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: JSON.stringify({ id, startedAt: START, endedAt: END, app: 'zoom', trigger: 'auto' }) });
  assert.equal(res.status, 202);
  assert.equal((await res.json() as any).id, id);
  assert.equal(meetingRow(id).status, 'queued');
});

test('ingest: same id again -> 200 with status', async () => {
  const id = 'mtg_20260305-100003';
  const res = await app.request('/api/meetings-ingest', { method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: JSON.stringify({ id, startedAt: START, endedAt: END }) });
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.equal(body.id, id);
  assert.equal(body.status, meetingRow(id).status);
});

// ---------- full run ----------

test('full run: transcribe, name, extract, save, publish', async () => {
  const cookie = login('u_run');
  makeBot('u_run', 'b_run', 1);
  db.prepare('INSERT INTO voiceprints(id,user_id,name,embedding,created_at) VALUES (?,?,?,?,?)').run('vp_run', 'u_run', 'Ana', JSON.stringify([1, 0]), now());
  const id = seedMeeting('mtg_20260305-110000', 'u_run');
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo, thoughts?' }, { label: 'S1', name: 'Wrong', evidence: 'x' }] }, NOTES));
  capturedMarkdown = '';
  setAppToolRunnerForTests(publishRunner());

  await runMeetingOnce(id);

  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(fs.existsSync(path.join(env.meetingsDir, id)), false);
  const speakers = JSON.parse(m.speakers);
  assert.deepEqual({ name: speakers.S1.name, source: speakers.S1.source }, { name: 'Ana', source: 'voiceprint' });
  assert.deepEqual({ name: speakers.S2.name, source: speakers.S2.source }, { name: 'Bo', source: 'llm' });

  const tasks = db.prepare("SELECT * FROM tasks WHERE bot_id='b_run'").all() as any[];
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].state, 'todo');
  assert.equal(tasks[0].title, 'Send the deck');
  assert.equal(tasks[0].note, `From "Weekly sync" (${DATE}), due Friday: "I'll send the deck Friday"`);

  const mems = db.prepare("SELECT * FROM memories WHERE bot_id='b_run'").all() as any[];
  assert.equal(mems.length, 3);
  assert.ok(mems.every((x) => x.source === 'meeting'));

  const events = (db.prepare("SELECT body FROM rows WHERE bot_id='b_run' AND kind='event'").all() as any[]).map((r) => JSON.parse(r.body));
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'meeting');
  assert.equal(events[0].ref, id);

  assert.equal(m.doc_url, 'https://docs.google.com/document/d/docX/edit');
  assert.ok(capturedMarkdown.includes("I'll send the deck Friday"));
  void cookie;
});

test('task note and memory dates use the desktop timezone, not UTC', async () => {
  login('u_tz');
  makeBot('u_tz', 'b_tz', 1);
  const savedTz = env.desktopTimezone;
  env.desktopTimezone = 'America/Vancouver';
  try {
    const startedAt = Date.parse('2026-11-18T02:00:00.000Z');
    const id = seedMeeting('mtg_20261118-020000', 'u_tz', {
      status: 'saving',
      started_at: startedAt,
      ended_at: startedAt + 45 * 60_000,
      title: 'Weekly sync',
      segments: JSON.stringify(FIXTURE.segments),
      speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } }),
      notes: JSON.stringify(NOTES),
    });
    setAppToolRunnerForTests(publishRunner());
    await runMeetingOnce(id);
    assert.equal(meetingRow(id).status, 'done');
    const tasks = db.prepare("SELECT * FROM tasks WHERE bot_id='b_tz'").all() as any[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].note, `From "Weekly sync" (2026-11-17), due Friday: "I'll send the deck Friday"`);
    const mems = db.prepare("SELECT text FROM memories WHERE bot_id='b_tz'").all() as any[];
    assert.equal(mems.length, 3);
    assert.ok(mems.every((x) => x.text.startsWith('2026-11-17 ')));
  } finally {
    env.desktopTimezone = savedTz;
  }
});

test('LLM naming does not overwrite a voiceprint name', async () => {
  login('u_ovr');
  makeBot('u_ovr', 'b_ovr', 1);
  db.prepare('INSERT INTO voiceprints(id,user_id,name,embedding,created_at) VALUES (?,?,?,?,?)').run('vp_ovr', 'u_ovr', 'Ana', JSON.stringify([1, 0]), now());
  const id = seedMeeting('mtg_20260305-110001', 'u_ovr', {
    status: 'naming',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 120, embedding: [1, 0] }, S2: { name: null, source: null, seconds: 40, embedding: [0, 1] } }),
  });
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S1', name: 'Impostor', evidence: 'x' }, { label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, NOTES));
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const speakers = JSON.parse(meetingRow(id).speakers);
  assert.deepEqual({ name: speakers.S1.name, source: speakers.S1.source }, { name: 'Ana', source: 'voiceprint' });
  assert.deepEqual({ name: speakers.S2.name, source: speakers.S2.source }, { name: 'Bo', source: 'llm' });
});

// ---------- transcriber failure + retry ----------

test('transcriber error 3x -> failed at transcribing, audio kept; retry resumes', async () => {
  const cookie = login('u_err');
  makeBot('u_err', 'b_err', 1);
  const id = seedMeeting('mtg_20260305-110002', 'u_err');
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  const state = { fail: true };
  setTranscriberForTests(runTranscriber(FIXTURE, state));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, NOTES));
  setAppToolRunnerForTests(publishRunner());

  await runMeetingOnce(id);
  let m = meetingRow(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.failed_step, 'transcribing');
  assert.equal(m.attempts, 3);
  assert.ok(fs.existsSync(path.join(dir, 'mic.wav')));

  state.fail = false;
  const res = await app.request(`/api/meetings/${id}/retry`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  await runMeetingOnce(id);
  m = meetingRow(id);
  assert.equal(m.status, 'done');
});

test('transcriber submit fails twice then succeeds -> done', async () => {
  login('u_sub1');
  makeBot('u_sub1', 'b_sub1', 1);
  const id = seedMeeting('mtg_20260305-130000', 'u_sub1');
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  let submits = 0;
  setTranscriberForTests({
    async submit() { submits++; if (submits <= 2) throw new Error('connection refused'); },
    async status(mid) {
      const d = path.join(env.meetingsDir, mid);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'transcript.json'), JSON.stringify(FIXTURE));
      return { status: 'done' };
    },
  });
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, NOTES));
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(submits, 3);
});

test('transcriber submit always fails -> failed at transcribing after 3 attempts', async () => {
  login('u_sub2');
  const id = seedMeeting('mtg_20260305-130001', 'u_sub2');
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  let submits = 0;
  setTranscriberForTests({
    async submit() { submits++; throw new Error('connection refused'); },
    async status() { return null; },
  });
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.failed_step, 'transcribing');
  assert.equal(m.attempts, 3);
  assert.equal(submits, 3);
});

test('transcriber stuck at running -> timed out at transcribing', async () => {
  login('u_tmo');
  makeBot('u_tmo', 'b_tmo', 1);
  const id = seedMeeting('mtg_20260305-130006', 'u_tmo');
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  setTranscriberForTests({ async submit() {}, async status() { return { status: 'running' }; } });
  setTranscribeTimeoutMsForTests(50);
  try {
    await runMeetingOnce(id);
  } finally {
    setTranscribeTimeoutMsForTests(null);
  }
  const m = meetingRow(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.failed_step, 'transcribing');
  assert.match(m.error, /^transcriber: timed out after \d+ min$/);
});

// ---------- crash window: one UPDATE stores segments, speakers and status='naming' ----------

test('crash window: transcribe stores segments and status=naming in one UPDATE; no speech still ends done', async () => {
  login('u_crash');
  makeBot('u_crash', 'b_crash', 1);
  const id = seedMeeting('mtg_20260305-130002', 'u_crash');
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  let statusDuringNaming = '';
  setTranscriberForTests(runTranscriber({ segments: [], speakers: { S1: { seconds: 30, embedding: [1, 0] } } }, { fail: false }));
  setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'speaker_names') {
      statusDuringNaming = meetingRow(id).status;
      return { speakers: [{ label: 'S1', name: 'Bo', evidence: 'Bo?' }] };
    }
    return NOTES;
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.deepEqual(JSON.parse(m.segments), []);
  assert.equal(statusDuringNaming, 'naming');
});

test('restart after the transcribe UPDATE resumes at naming without re-submitting', async () => {
  login('u_crash2');
  makeBot('u_crash2', 'b_crash2', 1);
  const id = seedMeeting('mtg_20260305-130007', 'u_crash2', {
    status: 'naming',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 120, embedding: [1, 0] }, S2: { name: null, source: null, seconds: 40, embedding: [0, 1] } }),
  });
  let submitCalls = 0;
  setTranscriberForTests({
    async submit() { submitCalls++; },
    async status() { return null; },
  });
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, NOTES));
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(submitCalls, 0);
});

// ---------- naming keeps a user rename made during naming ----------

test('naming keeps a user rename made during the naming step', async () => {
  login('u_rename');
  makeBot('u_rename', 'b_rename', 1);
  const id = seedMeeting('mtg_20260305-130003', 'u_rename', {
    status: 'naming',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 120, embedding: [1, 0] }, S2: { name: null, source: null, seconds: 40, embedding: [0, 1] } }),
  });
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'speaker_names') {
      const row = db.prepare('SELECT speakers FROM meetings WHERE id=?').get(id) as any;
      const sp = JSON.parse(row.speakers);
      sp.S1.name = 'Real User Name';
      sp.S1.source = 'user';
      db.prepare('UPDATE meetings SET speakers=? WHERE id=?').run(JSON.stringify(sp), id);
      return { speakers: [{ label: 'S1', name: 'LLM Guess', evidence: 'x' }, { label: 'S2', name: 'Bo', evidence: 'Bo?' }] };
    }
    return NOTES;
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const speakers = JSON.parse(meetingRow(id).speakers);
  assert.deepEqual({ name: speakers.S1.name, source: speakers.S1.source }, { name: 'Real User Name', source: 'user' });
  assert.deepEqual({ name: speakers.S2.name, source: speakers.S2.source }, { name: 'Bo', source: 'llm' });
});

test('no segments: extract skips the LLM and stores placeholder notes', async () => {
  login('u_noseg');
  makeBot('u_noseg', 'b_noseg', 1);
  const id = seedMeeting('mtg_20260305-150003', 'u_noseg', {
    status: 'extracting',
    title: 'Quiet call',
    segments: '[]',
    speakers: JSON.stringify({ S1: { name: 'Bo', source: 'llm', seconds: 30, embedding: [1, 0] } }),
  });
  let extractCalls = 0;
  setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'meeting_notes') extractCalls++;
    return { speakers: [{ label: 'S1', name: 'Bo', evidence: 'x' }] };
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(extractCalls, 0);
  assert.deepEqual(JSON.parse(m.notes), { title: 'Quiet call', headline: '', summary: 'No speech recorded.', decisions: [], facts: [], actionItems: [], mentions: [] });
  assert.equal(m.title, 'Quiet call');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tasks WHERE bot_id='b_noseg'").get() as any).n, 0);
});

// ---------- detail speaker ordering ----------

test('detail sorts speakers by the number in S<n> (S1, S2, S10)', async () => {
  const cookie = login('u_sort');
  const id = seedMeeting('mtg_20260305-130004', 'u_sort', {
    speakers: JSON.stringify({
      S10: { name: null, source: null, seconds: 1, embedding: [] },
      S2: { name: null, source: null, seconds: 1, embedding: [] },
      S1: { name: null, source: null, seconds: 1, embedding: [] },
    }),
  });
  const res = await app.request(`/api/meetings/${id}`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const detail = (await res.json() as any).meeting;
  assert.deepEqual(detail.speakers.map((s: any) => s.label), ['S1', 'S2', 'S10']);
});

// ---------- publishing failure + retry (no duplicate tasks) ----------

test('publishing fails -> failed at publishing; retry does not duplicate tasks/memories', async () => {
  const cookie = login('u_pub');
  makeBot('u_pub', 'b_pub', 1);
  const id = seedMeeting('mtg_20260305-110003', 'u_pub', {
    status: 'saving',
    title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] }, S2: { name: 'Bo', source: 'llm', seconds: 40, embedding: [0, 1] } }),
    notes: JSON.stringify(NOTES),
  });
  let docCalls = 0;
  setAppToolRunnerForTests(publishRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') {
      docCalls++;
      if (docCalls === 1) throw new Error('GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN: create boom');
      return { document_id: 'docY' };
    }
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderY' }] };
    return { id: 'docY' };
  }));

  await runMeetingOnce(id);
  let m = meetingRow(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.failed_step, 'publishing');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tasks WHERE bot_id='b_pub'").get() as any).n, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM memories WHERE bot_id='b_pub'").get() as any).n, 3);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM rows WHERE bot_id='b_pub' AND kind='event'").get() as any).n, 1);

  const res = await app.request(`/api/meetings/${id}/retry`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  await runMeetingOnce(id);
  m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(m.doc_url, 'https://docs.google.com/document/d/docY/edit');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tasks WHERE bot_id='b_pub'").get() as any).n, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM memories WHERE bot_id='b_pub'").get() as any).n, 3);
});

test('publishing: the meeting deleted before publish is not published', async () => {
  login('u_del');
  makeBot('u_del', 'b_del', 1);
  const id = seedMeeting('mtg_20260305-150004', 'u_del', {
    status: 'publishing',
    title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } }),
    notes: JSON.stringify(NOTES),
  });
  let docCalls = 0;
  setAppToolRunnerForTests(publishRunner((slug) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') {
      docCalls++;
      return { document_id: 'docZ' };
    }
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderZ' }] };
    return { id: 'docZ' };
  }));
  // The user deletes the meeting after the pipeline marked it 'publishing' but before
  // publishNotes runs: it must not create the doc.
  db.prepare('DELETE FROM meetings WHERE id=?').run(id);
  await runMeetingOnce(id);
  assert.equal(docCalls, 0);
});

// ---------- series folder, Doc title, mention links ----------

test('pickLink matches the tool name against the result hostnames', () => {
  assert.equal(pickLink('Cursor', [{ url: 'https://www.cursor.com/' }]), 'https://www.cursor.com/');
  assert.equal(pickLink('Linear', [{ url: 'https://news.com/linear' }, { url: 'https://linear.app/' }]), 'https://linear.app/');
  assert.equal(pickLink('AI', [{ url: 'https://ai-company.com/' }]), null);
  assert.equal(pickLink('Linear', [{ url: 'not a url' }, { url: 'https://other.com/' }]), null);
  assert.equal(pickLink('Linear', []), null);
});

test('pickLink matches the registrable label only, http(s) results only', () => {
  assert.equal(pickLink('Cursor', [{ url: 'https://cursor.com.evil.net' }]), null);
  assert.equal(pickLink('Cursor', [{ url: 'https://notcursor.io' }]), null);
  assert.equal(pickLink('Cursor', [{ url: 'javascript://cursor.com/x' }]), null);
  assert.equal(pickLink('Google Docs', [{ url: 'https://docs.google.com/' }]), 'https://docs.google.com/');
  assert.equal(pickLink('BBC', [{ url: 'https://bbc.co.uk/' }]), 'https://bbc.co.uk/');
  assert.equal(pickLink('GrokBot', [{ url: 'https://grok.com/' }]), null);
  assert.equal(pickLink('Cursor', [{ url: 'https://cursor.com/' }]), 'https://cursor.com/');
  assert.equal(pickLink('Claude / Opus / Sonnet', [{ url: 'https://claude.com/' }]), 'https://claude.com/');
});

test('calendar match: series folder, dated Doc title and a searched mention link', async () => {
  login('u_cal');
  makeBot('u_cal', 'b_cal', 1);
  clearFolderCacheForTests();
  const id = seedMeeting('mtg_20260305-160000', 'u_cal');
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  const notes = {
    ...NOTES,
    headline: 'Roadmap review',
    mentions: [{ name: 'Linear', url: null, said: 'We track issues in Linear.', query: 'Linear issue tracker' }],
  };
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, notes));
  const { runner, calls } = recordingPublishRunner((slug) =>
    slug === 'GOOGLECALENDAR_EVENTS_LIST'
      ? { items: [calEvent('Weekly sync', START + 5 * 60_000, START + 40 * 60_000, [{ email: 'ana@x.test', displayName: 'Ana', responseStatus: 'accepted' }])] }
      : undefined,
  );
  setAppToolRunnerForTests(runner);
  setAccountsApiForTests(oneCalendarAccount);
  setWebFetch(async () => new Response(JSON.stringify({ results: [{ title: 'Linear', url: 'https://linear.app/', content: 'Issue tracking' }] }), { status: 200 }));
  try {
    await runMeetingOnce(id);
  } finally {
    setWebFetch(null);
    setAccountsApiForTests(noAccounts);
  }

  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(m.calendar_title, 'Weekly sync');
  assert.equal(JSON.parse(m.notes).mentions[0].url, 'https://linear.app/');

  const creates = calls.filter((c) => c.slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].args.title, `${DATE} \u2013 Roadmap review`);
  assert.deepEqual(calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').map((c) => c.args.name_exact), [env.meetingsNotesFolder, 'Weekly sync']);
  assert.ok(capturedMarkdown.includes('## Tools and sites mentioned'));
});

test('link lookup: MEETINGS_LINK_LOOKUP=false skips the search; a failing search leaves the url null', async () => {
  login('u_lk');
  makeBot('u_lk', 'b_lk', 1);
  const lookupNotes = () => ({
    ...NOTES,
    headline: 'H',
    mentions: [
      { name: 'Linear', url: null, said: 's', query: 'Linear' },
      { name: 'Cursor', url: null, said: 's', query: 'Cursor' },
    ],
  });
  const seed = (id: string) =>
    seedMeeting(id, 'u_lk', {
      status: 'extracting',
      title: 'T',
      segments: JSON.stringify(FIXTURE.segments),
      speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } }),
    });
  const saved = env.meetingsLinkLookup;
  const savedSearx = env.searxngUrl;
  env.searxngUrl = 'http://searx.test';
  try {
    env.meetingsLinkLookup = false;
    setMeetingsLlmForTests(meetingsLlm({ speakers: [] }, lookupNotes()));
    setAppToolRunnerForTests(publishRunner());
    let fetched = 0;
    setWebFetch(async () => { fetched++; return new Response(JSON.stringify({ results: [] }), { status: 200 }); });
    try {
      await runMeetingOnce(seed('mtg_20260305-170000'));
      assert.equal(fetched, 0, 'no SearXNG call with the lookup off');
      assert.deepEqual(
        (JSON.parse(meetingRow('mtg_20260305-170000').notes).mentions as any[]).map((m) => m.url),
        [null, null],
      );
    } finally {
      setWebFetch(null);
    }

    setMeetingsLlmForTests(meetingsLlm({ speakers: [] }, lookupNotes()));
    setWebFetch(async () => { throw new Error('searx down'); });
    try {
      await runMeetingOnce(seed('mtg_20260305-170001'));
      assert.equal(meetingRow('mtg_20260305-170001').status, 'done');
      assert.deepEqual(
        (JSON.parse(meetingRow('mtg_20260305-170001').notes).mentions as any[]).map((m) => m.url),
        [null, null],
      );
    } finally {
      setWebFetch(null);
    }
  } finally {
    env.meetingsLinkLookup = saved;
    env.searxngUrl = savedSearx;
  }
});

test('no calendar match: the Doc goes to Unscheduled and calendar_title stays null', async () => {
  login('u_nocal');
  makeBot('u_nocal', 'b_nocal', 1);
  clearFolderCacheForTests();
  const id = seedMeeting('mtg_20260305-160001', 'u_nocal', {
    status: 'publishing',
    title: 'Ad hoc call',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } }),
    notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingPublishRunner();
  setAppToolRunnerForTests(runner);
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(m.calendar_title, null);
  assert.deepEqual(calls.filter((c) => c.slug === 'GOOGLEDRIVE_FIND_FOLDER').map((c) => c.args.name_exact), [env.meetingsNotesFolder, 'Unscheduled']);
});

test('a failed move into the folder fails the meeting with the Doc stored; Retry moves it', async () => {
  const cookie = login('u_move');
  makeBot('u_move', 'b_move', 1);
  clearFolderCacheForTests();
  const id = seedMeeting('mtg_20260305-160002', 'u_move', {
    status: 'publishing',
    title: 'Weekly sync',
    calendar_title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } }),
    notes: JSON.stringify(NOTES),
  });
  let moveFails = true;
  const { runner, calls } = recordingPublishRunner((slug) => {
    if (slug === 'GOOGLEDRIVE_MOVE_FILE' && moveFails) throw new Error('GOOGLEDRIVE_MOVE_FILE: move boom');
    return undefined;
  });
  setAppToolRunnerForTests(runner);

  await runMeetingOnce(id);
  let m = meetingRow(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.failed_step, 'publishing');
  assert.equal(m.doc_id, 'docX');
  assert.equal(m.doc_url, 'https://docs.google.com/document/d/docX/edit');
  assert.match(m.error, /notes folder: could not move the Doc into its folder/);

  moveFails = false;
  const res = await app.request(`/api/meetings/${id}/retry`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  await runMeetingOnce(id);
  m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(calls.filter((c) => c.slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN').length, 1);
  const moves = calls.filter((c) => c.slug === 'GOOGLEDRIVE_MOVE_FILE');
  assert.equal(moves[moves.length - 1].args.add_parents, 'folderX');
});

test('naming with no calendar match keeps the stored calendar_title', async () => {
  login('u_keep');
  makeBot('u_keep', 'b_keep', 1);
  const id = seedMeeting('mtg_20260305-160003', 'u_keep', {
    status: 'naming',
    calendar_title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] }, S2: { name: 'Bo', source: 'llm', seconds: 40, embedding: [0, 1] } }),
  });
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [] }, NOTES));
  setAppToolRunnerForTests(publishRunner());
  await runMeetingOnce(id);
  const m = meetingRow(id);
  assert.equal(m.status, 'done');
  assert.equal(m.calendar_title, 'Weekly sync');
});

// ---------- PATCH speakers ----------

test('PATCH speaker renames, stores a voiceprint and prunes to 10', async () => {
  const cookie = login('u_patch');
  const ids: string[] = [];
  for (let i = 0; i < 11; i++) {
    ids.push(seedMeeting(`mtg_20260305-1400${10 + i}`, 'u_patch', {
      speakers: JSON.stringify({ S2: { name: null, source: null, seconds: 30, embedding: [0, 1] } }),
    }));
  }
  const res = await app.request(`/api/meetings/${ids[0]}/speakers/S2`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bo Lee' }) });
  assert.equal(res.status, 200);
  const detail = (await res.json() as any).meeting;
  const s2 = detail.speakers.find((s: any) => s.label === 'S2');
  assert.deepEqual({ name: s2.name, source: s2.source }, { name: 'Bo Lee', source: 'user' });
  assert.equal((db.prepare("SELECT COUNT(*) n FROM voiceprints WHERE user_id='u_patch' AND name='Bo Lee'").get() as any).n, 1);

  for (const id of ids.slice(1)) {
    const r = await app.request(`/api/meetings/${id}/speakers/S2`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bo Lee' }) });
    assert.equal(r.status, 200);
  }
  assert.equal((db.prepare("SELECT COUNT(*) n FROM voiceprints WHERE user_id='u_patch' AND name='Bo Lee'").get() as any).n, 10);
});

test('PATCH rename twice replaces this meeting\'s voiceprint (typo fix)', async () => {
  const cookie = login('u_patch2');
  const id = seedMeeting('mtg_20260305-140030', 'u_patch2', {
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 30, embedding: [1, 0] } }),
  });
  for (const name of ['Bo', 'Bob']) {
    const res = await app.request(`/api/meetings/${id}/speakers/S1`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    assert.equal(res.status, 200);
  }
  const prints = db.prepare('SELECT name FROM voiceprints WHERE user_id=? AND meeting_id=?').all('u_patch2', id) as any[];
  assert.equal(prints.length, 1);
  assert.equal(prints[0].name, 'Bob');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM voiceprints WHERE user_id='u_patch2' AND name='Bo'").get() as any).n, 0);
});

test('PATCH speaker label that is not S<n> -> 404 and nothing changed', async () => {
  const cookie = login('u_patch3');
  const id = seedMeeting('mtg_20260305-150005', 'u_patch3', {
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 30, embedding: [1, 0] } }),
  });
  for (const label of ['__proto__', 'constructor', 'S', 'S1x']) {
    const res = await app.request(`/api/meetings/${id}/speakers/${label}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Evil' }) });
    assert.equal(res.status, 404, label);
  }
  const speakers = JSON.parse(meetingRow(id).speakers);
  assert.deepEqual(speakers, { S1: { name: null, source: null, seconds: 30, embedding: [1, 0] } });
  assert.equal((db.prepare("SELECT COUNT(*) n FROM voiceprints WHERE user_id='u_patch3'").get() as any).n, 0);
});

// ---------- ownership ----------

test("another user's meeting -> 404 on GET/PATCH/DELETE", async () => {
  login('u_owner2');
  const cookie = login('u_intruder');
  const id = seedMeeting('mtg_20260305-110005', 'u_owner2');
  const get = await app.request(`/api/meetings/${id}`, { headers: { cookie } });
  assert.equal(get.status, 404);
  const patch = await app.request(`/api/meetings/${id}/speakers/S1`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'X' }) });
  assert.equal(patch.status, 404);
  const del = await app.request(`/api/meetings/${id}`, { method: 'DELETE', headers: { cookie } });
  assert.equal(del.status, 404);
  assert.notEqual(meetingRow(id), undefined);
});

// ---------- sweep ----------

test('sweep deletes the dir of a meeting failed 8 days ago and keeps one failed 1 day ago', () => {
  login('u_sweep');
  const old = seedMeeting('mtg_20260305-110006', 'u_sweep', { status: 'failed', failed_step: 'transcribing', failed_at: now() - 8 * DAY });
  const fresh = seedMeeting('mtg_20260305-110007', 'u_sweep', { status: 'failed', failed_step: 'transcribing', failed_at: now() - 1 * DAY });
  for (const id of [old, fresh]) {
    const dir = path.join(env.meetingsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  }
  startMeetings();
  assert.equal(fs.existsSync(path.join(env.meetingsDir, old)), false);
  assert.ok(fs.existsSync(path.join(env.meetingsDir, fresh)));
});

test('sweep removes the dir of a meeting that is past transcribing (crash between UPDATE and rmSync)', () => {
  login('u_sweep2');
  const naming = seedMeeting('mtg_20260305-150000', 'u_sweep2', { status: 'naming', segments: '[]', speakers: '{}' });
  const done = seedMeeting('mtg_20260305-150001', 'u_sweep2', { status: 'done' });
  const transcribing = seedMeeting('mtg_20260305-150002', 'u_sweep2');
  for (const id of [naming, done, transcribing]) {
    const dir = path.join(env.meetingsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  }
  startMeetings();
  assert.equal(fs.existsSync(path.join(env.meetingsDir, naming)), false);
  assert.equal(fs.existsSync(path.join(env.meetingsDir, done)), false);
  assert.ok(fs.existsSync(path.join(env.meetingsDir, transcribing)));
});

test('sweep leaves stray entries that are not meeting dirs alone', () => {
  const stray = path.join(env.meetingsDir, 'notes.txt');
  fs.writeFileSync(stray, 'keep me');
  const old = new Date(Date.now() - 8 * DAY);
  fs.utimesSync(stray, old, old);
  startMeetings();
  assert.ok(fs.existsSync(stray));
  assert.equal(fs.readFileSync(stray, 'utf8'), 'keep me');
});

// ---------- runner must not spin ----------

test('kickMeetings does not spin when the only candidate makes no progress', async () => {
  login('u_spin');
  db.prepare("UPDATE meetings SET status='done' WHERE status NOT IN ('done','failed')").run();
  const id = seedMeeting('mtg_20260305-120000', 'u_spin');
  let release!: () => void;
  let released = false;
  setTranscriberForTests({
    submit: () => (released ? Promise.resolve() : new Promise<void>((r) => { release = () => { released = true; r(); }; })),
    status: async () => ({ status: 'error', error: 'stopped' }),
  });
  // Hold the meeting in flight: runMeetingOnce is running but its submit never resolves,
  // so the loop can neither run it (in flight) nor make progress on it.
  const held = runMeetingOnce(id);
  resumeMeetingsForTests();
  kickMeetings();
  await new Promise((r) => setImmediate(r));
  const outcome = await Promise.race([
    stopMeetingsForTests().then(() => 'stopped'),
    new Promise((r) => setTimeout(() => r('timeout'), 1000)),
  ]);
  release();
  await held;
  assert.equal(outcome, 'stopped');
});
