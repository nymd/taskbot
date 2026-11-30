import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { meetingsApi, meetingsIngestApi } from '../src/routes-meetings.js';
import { kickMeetings, pickLink, runMeetingOnce, setParkRetryMsForTests, setPollMsForTests, setTranscribeTimeoutMsForTests, setTranscriberForTests, startMeetings, stopMeetingsForTests, resumeMeetingsForTests } from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests, setMeetingsLlmClientForTests, type MeetingsLlm } from '../src/meetings/llm.js';
import {
  ModelSwitchFailedError,
  ModelUnavailableError,
  checkLeaseConfig,
  modelLeaseEnabled,
  requireLlmModel,
  setModelLeaseForTests,
} from '../src/meetings/model-lease.js';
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

// ---------- model lease ----------

const LEASE_MODEL = 'shop-inkling2-mini';
const LEASE_ORIG_ENV = {
  modelLeaseUrl: env.modelLeaseUrl,
  modelLeaseToken: env.modelLeaseToken,
  modelLeaseProfile: env.modelLeaseProfile,
  modelLeaseHolder: env.modelLeaseHolder,
  llmModel: env.llmModel,
  llmIsXai: env.llmIsXai,
};

const UNNAMED_SPEAKERS = JSON.stringify({
  S1: { name: null, source: null, seconds: 120, embedding: [1, 0] },
  S2: { name: null, source: null, seconds: 40, embedding: [0, 1] },
});
const NAMED_SPEAKERS = JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } });
const NAMING_ANSWER = { speakers: [{ label: 'S1', name: 'Ana', evidence: 'Ana, thoughts?' }, { label: 'S2', name: 'Bo', evidence: 'Bo, agreed?' }] };

const leaseSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitLease(pred: () => boolean, ms = 4000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await leaseSleep(5);
  }
  return pred();
}

/** True once the lease poll stops asking (two quiet samples in a row). */
async function waitPollQuiet(f: LeaseFetch, ms = 2000): Promise<boolean> {
  let last = -1;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const n = leaseCalls(f, 'GET', isLeaseUrl);
    if (n === last && n > 0) return true;
    last = n;
    await leaseSleep(30);
  }
  return false;
}

function leaseOn(): void {
  env.modelLeaseUrl = 'http://127.0.0.1:8091';
  env.modelLeaseToken = 'tok';
  env.modelLeaseProfile = 'shop-inkling';
  env.modelLeaseHolder = 'grokbot';
  env.llmModel = LEASE_MODEL;
  env.llmIsXai = false;
}

function leaseOff(): void {
  setModelLeaseForTests(null);
  Object.assign(env, LEASE_ORIG_ENV);
}

/** Rows another case left pending or failed would skew the drain and requeue checks. */
function cleanLeaseRows(): void {
  db.prepare("UPDATE meetings SET status='done' WHERE status NOT IN ('done','failed')").run();
  db.prepare("DELETE FROM meetings WHERE status='failed' AND error LIKE '%does not exist%'").run();
}

interface LeaseCall { method: string; url: string }

interface LeaseFetch {
  fetch: typeof fetch;
  calls: LeaseCall[];
  on: (method: string, pred: (url: string) => boolean, fn: (url: string) => unknown) => void;
}

/** One transport for both the model server's /models and the lease API. */
function makeLeaseFetch(): LeaseFetch {
  const calls: LeaseCall[] = [];
  const routes: { method: string; pred: (url: string) => boolean; fn: (url: string) => unknown }[] = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    for (const r of routes) {
      if (r.method === method && r.pred(url)) return r.fn(url) ?? jsonReply(200, {});
    }
    return jsonReply(200, {});
  };
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    calls,
    on: (method, pred, fn) => {
      routes.push({ method, pred, fn });
    },
  };
}

function jsonReply(status: number, body: unknown): unknown {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

const isModelsUrl = (url: string) => url.endsWith('/models');
const isLeaseUrl = (url: string) => url.endsWith('/lease');
const isLeaseDelete = (url: string) => url.includes('/lease?');

function leaseCalls(f: LeaseFetch, method: string, pred: (url: string) => boolean): number {
  return f.calls.filter((c) => c.method === method && pred(c.url)).length;
}

/** A model-server stub that first asks the lease for LLM_MODEL, like the real one. */
function leaseLlm(naming: unknown, notes: unknown): MeetingsLlm {
  return (async (_s: string, _u: string, schemaName: string) => {
    await requireLlmModel();
    return schemaName === 'speaker_names' ? naming : notes;
  }) as MeetingsLlm;
}

const WAITING_VIEW = { state: 'waiting', model: LEASE_MODEL, idle_seconds: 10, idle_needed: 60 };
const NOT_SERVED = { data: [{ id: 'other-model' }] };
const PROFILE_MAPS = { lease_models: { 'shop-inkling': LEASE_MODEL } };

function seedNaming(id: string, userId: string, over: Record<string, unknown> = {}) {
  return seedMeeting(id, userId, { status: 'naming', segments: JSON.stringify(FIXTURE.segments), speakers: UNNAMED_SPEAKERS, ...over });
}

function seedExtracting(id: string, userId: string, over: Record<string, unknown> = {}) {
  return seedMeeting(id, userId, {
    status: 'extracting',
    title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: NAMED_SPEAKERS,
    ...over,
  });
}

test('lease: naming waits for the model, then completes once it is served', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls1');
  makeBot('u_ls1', 'b_ls1', 1);
  const id = seedNaming('mtg_20260305-180000', 'u_ls1');
  let modelsBody: unknown = NOT_SERVED;
  let leaseView: Record<string, unknown> = { state: 'none', ...PROFILE_MAPS };
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, modelsBody));
  f.on('GET', isLeaseUrl, () => jsonReply(200, leaseView));
  f.on('POST', isLeaseUrl, () => {
    leaseView = { ...leaseView, ...WAITING_VIEW };
    return jsonReply(200, leaseView);
  });
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason !== null), 'expected a wait_reason');
    const parked = meetingRow(id);
    assert.equal(parked.status, 'naming', 'a wait is not a failure');
    assert.equal(parked.failed_step, null);
    assert.match(parked.wait_reason, /waiting/);
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'exactly one lease request');

    leaseView = { state: 'held', holders: ['grokbot'], model: LEASE_MODEL, idle_seconds: 1, idle_needed: 1 };
    modelsBody = { data: [{ id: LEASE_MODEL }] };
    assert.ok(await waitLease(() => meetingRow(id).status === 'done'), 'the held lease runs the meeting');
    assert.equal(meetingRow(id).wait_reason, null);
    assert.ok(await waitLease(() => leaseCalls(f, 'DELETE', isLeaseDelete) === 1), 'the empty queue releases the lease');
    assert.equal(leaseCalls(f, 'DELETE', isLeaseDelete), 1);
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'still one lease request');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease: a parked meeting does not block the next meeting', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls2');
  makeBot('u_ls2', 'b_ls2', 1);
  const stuck = seedNaming('mtg_20260305-180001', 'u_ls2');
  const next = seedNaming('mtg_20260305-180002', 'u_ls2', { started_at: START + 60_000, ended_at: END + 60_000, status: 'transcribing' });
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('POST', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setTranscriberForTests(runTranscriber(FIXTURE, { fail: false }));
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(stuck).wait_reason !== null), 'the first meeting parks');
    assert.equal(meetingRow(stuck).status, 'naming');
    assert.ok(await waitLease(() => meetingRow(next).status === 'naming'), 'the second meeting still transcribes');
    assert.notEqual(meetingRow(next).wait_reason, null);
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease: two meetings waiting on the model share one request and one release after the last one', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls3');
  makeBot('u_ls3', 'b_ls3', 1);
  const first = seedNaming('mtg_20260305-180003', 'u_ls3');
  const second = seedNaming('mtg_20260305-180004', 'u_ls3', { started_at: START + 60_000, ended_at: END + 60_000 });
  let modelsBody: unknown = NOT_SERVED;
  let leaseView: Record<string, unknown> = { ...WAITING_VIEW };
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, modelsBody));
  f.on('GET', isLeaseUrl, () => jsonReply(200, leaseView));
  f.on('POST', isLeaseUrl, () => jsonReply(200, leaseView));
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  let lastModelUseAt = 0;
  setMeetingsLlmForTests((async (_s: string, _u: string, schemaName: string) => {
    lastModelUseAt = f.calls.length;
    await requireLlmModel();
    return schemaName === 'speaker_names' ? NAMING_ANSWER : NOTES;
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(first).wait_reason !== null && meetingRow(second).wait_reason !== null), 'both meetings park');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'one lease request for both meetings');

    leaseView = { state: 'held', holders: ['grokbot'], model: LEASE_MODEL, idle_seconds: 1, idle_needed: 1 };
    modelsBody = { data: [{ id: LEASE_MODEL }] };
    assert.ok(await waitLease(() => meetingRow(first).status === 'done' && meetingRow(second).status === 'done'), 'both meetings finish');
    assert.ok(await waitLease(() => leaseCalls(f, 'DELETE', isLeaseDelete) === 1), 'exactly one release');
    assert.ok(f.calls.findIndex((c) => c.method === 'DELETE') > lastModelUseAt, 'the release comes after the last model call');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1);
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease: deleting the only parked meeting releases the lease and stops the poll', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls4');
  makeBot('u_ls4', 'b_ls4', 1);
  const id = seedNaming('mtg_20260305-180005', 'u_ls4');
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('POST', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason !== null), 'the meeting parks');
    db.prepare('DELETE FROM meetings WHERE id=?').run(id);
    assert.ok(await waitLease(() => leaseCalls(f, 'DELETE', isLeaseDelete) === 1), 'one poll tick releases the lease');
    assert.ok(await waitPollQuiet(f), 'the poll stops once nothing is parked');
    assert.equal(leaseCalls(f, 'DELETE', isLeaseDelete), 1);
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('a lost model parks the meeting instead of failing it', async () => {
  cleanLeaseRows();
  login('u_ls5');
  makeBot('u_ls5', 'b_ls5', 1);
  const id = seedExtracting('mtg_20260305-180006', 'u_ls5');
  setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'meeting_notes') throw new ModelUnavailableError("404 The model 'shop-inkling2-mini' does not exist");
    return NAMING_ANSWER;
  }) as MeetingsLlm);
  try {
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'extracting');
    assert.equal(m.failed_step, null);
    assert.equal(m.wait_reason, 'the model was switched away');
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('with the lease off a model switch failure is swallowed in naming and fails extracting', async () => {
  cleanLeaseRows();
  leaseOn();
  const f = makeLeaseFetch();
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'none', lease_models: { 'shop-inkling': 'other-model' } }));
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const origError = console.error;
  console.error = () => {};
  try {
    await checkLeaseConfig();
  } finally {
    console.error = origError;
  }
  assert.equal(modelLeaseEnabled(), false, 'a profile serving another model disables the lease');
  login('u_ls6');
  makeBot('u_ls6', 'b_ls6', 1);
  const id = seedNaming('mtg_20260305-180007', 'u_ls6');
  setMeetingsLlmForTests(((() => {
    throw new ModelSwitchFailedError('switch failed: exit 2');
  }) as MeetingsLlm));
  setAppToolRunnerForTests(publishRunner());
  try {
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'failed');
    assert.equal(m.failed_step, 'extracting', 'naming still only warns while the lease is off');
    assert.equal(m.error, 'model switch failed: switch failed: exit 2');
    assert.equal(JSON.parse(m.speakers).S1.name, null);
  } finally {
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('three ended leases fail naming with model switch failed and are never requeued', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls7');
  makeBot('u_ls7', 'b_ls7', 1);
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'none', last_error: 'switch failed: exit 2 (the model does not exist)', ...PROFILE_MAPS }));
  f.on('POST', isLeaseUrl, () => jsonReply(404, { error: 'switch failed: exit 2 (the model does not exist)' }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const id = seedNaming('mtg_20260305-180008', 'u_ls7');
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  try {
    await runMeetingOnce(id);
    assert.match(meetingRow(id).wait_reason, /switch failed: exit 2/);
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1);
    await runMeetingOnce(id);
    assert.equal(meetingRow(id).status, 'naming', 'the second try still waits');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 2);
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'failed', 'the third ended lease fails the meeting at naming');
    assert.equal(m.failed_step, 'naming');
    assert.equal(m.error, 'model switch failed: switch failed: exit 2 (the model does not exist)');
    startMeetings();
    assert.equal(meetingRow(id).status, 'failed', 'a switch failure is not requeued');
    assert.equal(meetingRow(id).model_retries, 0);
  } finally {
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('a parked meeting that turns done or failed leaves the park and stops the poll', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls8');
  makeBot('u_ls8', 'b_ls8', 1);
  const first = seedNaming('mtg_20260305-180009', 'u_ls8');
  const second = seedNaming('mtg_20260305-180010', 'u_ls8', { started_at: START + 60_000, ended_at: END + 60_000 });
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('POST', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(first).wait_reason !== null && meetingRow(second).wait_reason !== null), 'both meetings park');
    db.prepare("UPDATE meetings SET status='done' WHERE id=?").run(first);
    const before = leaseCalls(f, 'GET', isLeaseUrl);
    await leaseSleep(40);
    assert.ok(leaseCalls(f, 'GET', isLeaseUrl) > before, 'the other park keeps the poll alive');
    db.prepare("UPDATE meetings SET status='failed' WHERE id=?").run(second);
    assert.ok(await waitPollQuiet(f), 'no park left, the poll stops');
    assert.equal(leaseCalls(f, 'DELETE', isLeaseDelete), 1, 'the drained queue releases the lease');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease: a model already served asks for no lease and releases nothing', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls9');
  makeBot('u_ls9', 'b_ls9', 1);
  const id = seedNaming('mtg_20260305-180011', 'u_ls9');
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, { data: [{ id: LEASE_MODEL }] }));
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'none', ...PROFILE_MAPS }));
  f.on('POST', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    await runMeetingOnce(id);
    assert.equal(meetingRow(id).status, 'done');
    assert.ok(leaseCalls(f, 'GET', isModelsUrl) >= 1, 'the model server is asked');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 0);
    assert.equal(leaseCalls(f, 'DELETE', isLeaseDelete), 0);
  } finally {
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease off: a missing-model error fails the meeting with its own text, and naming still swallows it', async () => {
  cleanLeaseRows();
  leaseOff();
  login('u_ls10');
  makeBot('u_ls10', 'b_ls10', 1);
  const modelError = () => Object.assign(new Error("404 The model 'shop-inkling2-mini' does not exist"), { status: 404 });
  const extract = seedExtracting('mtg_20260305-180012', 'u_ls10');
  const naming = seedNaming('mtg_20260305-180013', 'u_ls10', { started_at: START + 60_000, ended_at: END + 60_000 });
  setAppToolRunnerForTests(publishRunner());
  try {
    setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
      if (schemaName === 'meeting_notes') throw modelError();
      return NAMING_ANSWER;
    }) as MeetingsLlm);
    await runMeetingOnce(extract);
    let m = meetingRow(extract);
    assert.equal(m.status, 'failed');
    assert.equal(m.failed_step, 'extracting');
    assert.equal(m.error, "404 The model 'shop-inkling2-mini' does not exist");
    assert.equal(m.wait_reason, null);

    setMeetingsLlmForTests(((_s: string, _u: string, schemaName: string) => {
      if (schemaName === 'speaker_names') throw modelError();
      return NOTES;
    }) as MeetingsLlm);
    await runMeetingOnce(naming);
    m = meetingRow(naming);
    assert.equal(m.status, 'done');
    assert.equal(JSON.parse(m.speakers).S1.name, null);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('lease: the poll keeps running while a meeting is parked and refreshes wait_reason only', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls11');
  makeBot('u_ls11', 'b_ls11', 1);
  const id = seedNaming('mtg_20260305-180014', 'u_ls11');
  let leaseView: Record<string, unknown> = { ...WAITING_VIEW };
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, leaseView));
  f.on('POST', isLeaseUrl, () => jsonReply(200, leaseView));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason !== null), 'the meeting parks');
    await stopMeetingsForTests();
    leaseView = { state: 'none', last_error: 'the GPU gave up', ...PROFILE_MAPS };
    const before = meetingRow(id);
    const seen = leaseCalls(f, 'GET', isLeaseUrl);
    await leaseSleep(40);
    const after = meetingRow(id);
    assert.ok(leaseCalls(f, 'GET', isLeaseUrl) > seen, 'an ended lease keeps the poll going while a meeting is parked');
    assert.equal(after.status, 'naming');
    assert.equal(after.updated_at, before.updated_at, 'the wait reason does not bump updated_at');
    assert.equal(after.wait_reason, 'the GPU gave up');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('lease: a lease already held under our holder is adopted without a second request', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls12');
  makeBot('u_ls12', 'b_ls12', 1);
  const id = seedNaming('mtg_20260305-180015', 'u_ls12', { wait_reason: 'the model was switched away' });
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'requested', holders: ['grokbot'], model: LEASE_MODEL, idle_seconds: 5, idle_needed: 60 }));
  f.on('POST', isLeaseUrl, () => jsonReply(200, WAITING_VIEW));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  try {
    resumeMeetingsForTests();
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason === 'waiting for the model'), 'the meeting was retried against the adopted lease');
    assert.equal(leaseCalls(f, 'GET', isLeaseUrl) >= 1, true);
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 0, 'an existing lease under our holder is not requested again');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    leaseOff();
  }
});

test('requeue: a failed missing-model meeting goes back to its step only with the lease on', async () => {
  cleanLeaseRows();
  login('u_rq');
  makeBot('u_rq', 'b_rq', 1);
  const failSeed = (id: string, over: Record<string, unknown> = {}) =>
    seedMeeting(id, 'u_rq', {
      status: 'failed',
      failed_step: 'extracting',
      error: "404 The model 'shop-inkling2-mini' does not exist",
      failed_at: now(),
      segments: JSON.stringify(FIXTURE.segments),
      speakers: NAMED_SPEAKERS,
      ...over,
    });
  const fresh = failSeed('mtg_20260305-180016');
  const tried = failSeed('mtg_20260305-180017', { model_retries: 3 });
  const old = failSeed('mtg_20260305-180018', { failed_at: now() - 8 * DAY });
  const switchFail = failSeed('mtg_20260305-180019', { error: "model switch failed: 404 The model 'shop-inkling2-mini' does not exist" });
  leaseOn();
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, NOT_SERVED));
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'none', ...PROFILE_MAPS }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  startMeetings();
  let m = meetingRow(fresh);
  assert.equal(m.status, 'extracting');
  assert.equal(m.model_retries, 1);
  assert.equal(m.error, null);
  assert.equal(m.failed_step, null);
  assert.equal(m.failed_at, null);
  assert.equal(m.wait_reason, null);
  for (const id of [tried, old, switchFail]) {
    assert.equal(meetingRow(id).status, 'failed', id);
    assert.equal(meetingRow(id).model_retries, id === tried ? 3 : 0, id);
  }
  leaseOff();
  const off = failSeed('mtg_20260305-180020');
  startMeetings();
  assert.equal(meetingRow(off).status, 'failed', 'no requeue while the lease is off');
  assert.equal(meetingRow(off).model_retries, 0);
});

test('lease: poll ticks alone resume a parked meeting when the held listener never fires', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls13');
  makeBot('u_ls13', 'b_ls13', 1);
  const id = seedNaming('mtg_20260305-180021', 'u_ls13');
  let modelsBody: unknown = NOT_SERVED;
  const heldView = { state: 'held', holders: ['grokbot'], model: LEASE_MODEL, idle_seconds: 1, idle_needed: 1 };
  let leaseView: Record<string, unknown> = { state: 'none', ...PROFILE_MAPS };
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, modelsBody));
  f.on('GET', isLeaseUrl, () => jsonReply(200, leaseView));
  // The POST answers `held` while the model is not served yet: the lease client
  // never fires the held listener again, only the poll's reason listener runs.
  f.on('POST', isLeaseUrl, () => {
    leaseView = heldView;
    return jsonReply(200, leaseView);
  });
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setParkRetryMsForTests(5);
  setMeetingsLlmForTests(leaseLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    resumeMeetingsForTests();
    // startMeetings also installs the lease listeners; a bare kick does not.
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason !== null), 'the meeting parks on the un-served model');
    assert.equal(meetingRow(id).status, 'naming', 'a wait is not a failure');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'one lease request');
    const before = meetingRow(id);
    // No-op retries (the model is still away) park the meeting again without touching the row.
    await leaseSleep(40);
    const idle = meetingRow(id);
    assert.equal(idle.status, 'naming');
    assert.equal(idle.updated_at, before.updated_at, 'a no-op retry does not bump updated_at');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'a held lease is not requested again');
    // The model appears while the lease is already held: only a poll tick notices.
    modelsBody = { data: [{ id: LEASE_MODEL }] };
    assert.ok(await waitLease(() => meetingRow(id).status === 'done'), 'poll ticks alone run the parked meeting');
    assert.notEqual(meetingRow(id).updated_at, before.updated_at, 'the real retry does run the step');
    assert.ok(await waitLease(() => leaseCalls(f, 'DELETE', isLeaseDelete) === 1), 'the empty queue releases the lease');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'still one lease request');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    setParkRetryMsForTests(30_000);
    leaseOff();
  }
});

test('lease: a poll tick re-requests the lease for a meeting parked on a switched-away model', async () => {
  cleanLeaseRows();
  leaseOn();
  login('u_ls14');
  makeBot('u_ls14', 'b_ls14', 1);
  const id = seedExtracting('mtg_20260305-180022', 'u_ls14');
  let modelsBody: unknown = { data: [{ id: LEASE_MODEL }] };
  let leaseView: Record<string, unknown> = { state: 'none', ...PROFILE_MAPS };
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, modelsBody));
  f.on('GET', isLeaseUrl, () => jsonReply(200, leaseView));
  f.on('POST', isLeaseUrl, () => {
    leaseView = { state: 'held', holders: ['grokbot'], model: LEASE_MODEL, idle_seconds: 1, idle_needed: 1 };
    return jsonReply(200, leaseView);
  });
  f.on('DELETE', isLeaseDelete, () => jsonReply(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setParkRetryMsForTests(60_000);
  let modelGoneReported = false;
  setMeetingsLlmForTests((async (_s: string, _u: string, schemaName: string) => {
    if (schemaName === 'meeting_notes' && !modelGoneReported) {
      modelGoneReported = true;
      throw new ModelUnavailableError("404 The model 'shop-inkling2-mini' does not exist");
    }
    return schemaName === 'speaker_names' ? NAMING_ANSWER : NOTES;
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  try {
    resumeMeetingsForTests();
    startMeetings();
    assert.ok(await waitLease(() => meetingRow(id).wait_reason === 'the model was switched away'), 'the switched-away model parks the meeting');
    assert.equal(meetingRow(id).status, 'extracting');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 0, 'the park itself asks for no lease');
    // The model is off the server now; the next poll ticks must re-request the lease.
    modelsBody = NOT_SERVED;
    setParkRetryMsForTests(5);
    assert.ok(await waitLease(() => leaseCalls(f, 'POST', isLeaseUrl) === 1), 'a poll tick re-requests the lease');
    const before = meetingRow(id);
    await leaseSleep(40);
    const idle = meetingRow(id);
    assert.equal(idle.status, 'extracting');
    assert.equal(idle.updated_at, before.updated_at, 'the re-request parks it again without touching the row');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'a held lease is not requested again');
    // The model comes back; a later tick runs the step to the end.
    modelsBody = { data: [{ id: LEASE_MODEL }] };
    assert.ok(await waitLease(() => meetingRow(id).status === 'done'), 'the meeting finishes once the model is back');
    assert.ok(await waitLease(() => leaseCalls(f, 'DELETE', isLeaseDelete) === 1), 'the empty queue releases the lease');
    assert.equal(leaseCalls(f, 'POST', isLeaseUrl), 1, 'still one lease request');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    setParkRetryMsForTests(30_000);
    leaseOff();
  }
});

/** Run the meetings LLM call against a real client whose transport is a failing stub. */
function failingLlmClient(status: number | null, name: string | null) {
  const chatBody = JSON.stringify({ choices: [{ message: { content: '{}' } }] });
  const chatRes = {
    status,
    ok: status !== null && status >= 200 && status < 300,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return chatBody; },
    async json() { return JSON.parse(chatBody); },
  };
  const err = new TypeError(name === 'APIConnectionError' ? 'Connection error.' : `fetch failed (${name})`, { cause: { code: name ?? 'ECONNREFUSED' } });
  if (name) err.name = name;
  const client: any = {
    chat: { completions: { create: async () => { if (status === null) throw err; return chatRes; } } },
    responses: { create: async () => { if (status === null) throw err; return chatRes; } },
  };
  return client;
}

const GONE_ORIG = { llmBaseUrl: env.llmBaseUrl, llmKey: env.llmKey, llmIsXai: env.llmIsXai };

test('lease on: an LLM call that dies with a connection error parks the meeting, not failed', async () => {
  cleanLeaseRows();
  leaseOn();
  env.llmBaseUrl = 'http://127.0.0.1:9/v1';
  env.llmKey = 'k';
  login('u_gone');
  makeBot('u_gone', 'b_gone', 1);
  const id = seedExtracting('mtg_20260305-180023', 'u_gone');
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => jsonReply(200, { data: [{ id: LEASE_MODEL }] }));
  f.on('GET', isLeaseUrl, () => jsonReply(200, { state: 'none', ...PROFILE_MAPS }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  setAppToolRunnerForTests(publishRunner());
  setMeetingsLlmClientForTests(failingLlmClient(null, 'APIConnectionError'));
  try {
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'extracting', 'the meeting stays at its step');
    assert.equal(m.failed_step, null);
    assert.equal(m.error, null);
    assert.ok(m.wait_reason, 'a wait_reason is set');
  } finally {
    setMeetingsLlmClientForTests(null);
    leaseOff();
    Object.assign(env, GONE_ORIG);
  }
});

test('lease off: the same connection error still fails the meeting', async () => {
  cleanLeaseRows();
  leaseOff();
  env.llmBaseUrl = 'http://127.0.0.1:9/v1';
  env.llmKey = 'k';
  login('u_gone2');
  makeBot('u_gone2', 'b_gone2', 1);
  const id = seedExtracting('mtg_20260305-180024', 'u_gone2');
  setAppToolRunnerForTests(publishRunner());
  setMeetingsLlmClientForTests(failingLlmClient(null, 'APIConnectionError'));
  try {
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'failed');
    assert.equal(m.failed_step, 'extracting');
    assert.equal(m.wait_reason, null);
  } finally {
    setMeetingsLlmClientForTests(null);
    Object.assign(env, GONE_ORIG);
  }
});
