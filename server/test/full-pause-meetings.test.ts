import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { meetingsApi, meetingsIngestApi } from '../src/routes-meetings.js';
import {
  kickMeetings,
  runMeetingOnce,
  resumeMeetingsForTests,
  setPollMsForTests,
  setTranscriberForTests,
  startMeetings,
  stopMeetingsForTests,
} from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests, type MeetingsLlm } from '../src/meetings/llm.js';
import { isFullyPaused, setFullPause, setPaused } from '../src/agent/origin.js';
import { cancelDocRefresh, pendingRefreshesForTests, refreshDocNow } from '../src/meetings/refresh.js';
import { setAppToolRunnerForTests, type AppToolRunner } from '../src/meetings/google.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';
import { modelLeasePhaseForTests, requireLlmModel, setModelLeaseForTests } from '../src/meetings/model-lease.js';

/** A full pause stops meeting processing: the pipeline, the Doc refresh and the work routes. */

const app = new Hono().route('/api/meetings-ingest', meetingsIngestApi).route('/api', meetingsApi);

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');
const END = START + 45 * 60_000;

env.meetingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-pause-meetings-test-'));
env.meetingsUserEmail = 'owner@example.test';
env.meetingsToken = 'sekret';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ingest', 'owner@example.test', 'Owner', now());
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
  return `taskbot_session=tok_${userId}`;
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

/** Rows an earlier case left pending would skew the drain checks. */
function finishAll(): void {
  db.prepare("UPDATE meetings SET status='done', wait_reason=NULL WHERE status NOT IN ('done','failed')").run();
}

async function until(pred: () => boolean, ms = 4000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return pred();
}

const FIXTURE = {
  id: 'x',
  segments: [
    { stream: 'mic', speaker: 'me', start: 0, end: 3, text: "I'll send the deck Friday." },
    { stream: 'remote', speaker: 'S1', start: 3.2, end: 6, text: 'Great, looking forward to it.' },
  ],
  speakers: { S1: { seconds: 120, embedding: [1, 0] } },
};

const NAMING_ANSWER = { speakers: [{ label: 'S1', name: 'Bo', evidence: 'Bo, thoughts?' }] };
const NOTES = {
  title: 'Weekly sync',
  summary: 'We planned the deck.',
  decisions: ['Ship on Monday'],
  facts: [],
  actionItems: [{ owner: 'Ada', task: 'Send the deck', due: null, mine: true, evidence: "I'll send the deck Friday" }],
};

const UNNAMED_SPEAKERS = JSON.stringify({ S1: { name: null, source: null, seconds: 120, embedding: [1, 0] } });
const NAMED_SPEAKERS = JSON.stringify({ S1: { name: 'Ana', source: 'voiceprint', seconds: 120, embedding: [1, 0] } });

function seedExtracting(id: string, userId: string): string {
  return seedMeeting(id, userId, {
    status: 'extracting',
    title: 'Weekly sync',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: NAMED_SPEAKERS,
  });
}

/** A transcriber that records every submit and answers done with the fixture written. */
function countingTranscriber(submits: string[], onStatus?: (id: string) => void) {
  return {
    async submit(id: string) { submits.push(id); },
    async status(id: string) {
      onStatus?.(id);
      const dir = path.join(env.meetingsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(FIXTURE));
      return { status: 'done' };
    },
  };
}

function publishRunner(): AppToolRunner {
  return (async (_u: string, slug: string, _args: any) => {
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docX' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  }) as AppToolRunner;
}

function recordingRunner(): { runner: AppToolRunner; updates: { id: string }[] } {
  const updates: { id: string }[] = [];
  const runner: AppToolRunner = (async (_u, slug, args: any) => {
    if (slug === 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN') updates.push({ id: String(args.id) });
    return {};
  }) as AppToolRunner;
  return { runner, updates };
}

const meetingsLlm = (naming: unknown, notes: unknown): MeetingsLlm =>
  (async (_s: string, _u: string, schemaName: string) => (schemaName === 'speaker_names' ? naming : notes)) as MeetingsLlm;

// ---------- the pipeline ----------

test('a paused user\'s queued meeting is not transcribed; another user\'s is', async () => {
  finishAll();
  login('u_pa');
  login('u_pb');
  setFullPause('u_pa', true);
  const mine = seedMeeting('mtg_20260305-400000', 'u_pa');
  const before = meetingRow(mine).updated_at;
  const theirs = seedMeeting('mtg_20260305-400001', 'u_pb', { started_at: START + 60_000, ended_at: END + 60_000 });
  const submits: string[] = [];
  setTranscriberForTests(countingTranscriber(submits));
  setMeetingsLlmForTests(meetingsLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    await runMeetingOnce(mine);
    const m = meetingRow(mine);
    assert.equal(m.status, 'queued', 'the meeting keeps the step still to do');
    assert.equal(m.updated_at, before, 'a pause writes nothing');
    assert.equal(m.attempts, 0);
    assert.equal(m.error, null);
    assert.equal(m.failed_step, null);
    assert.deepEqual(submits, [], 'the transcriber was never called');

    await runMeetingOnce(theirs);
    assert.deepEqual(submits, [theirs], 'the other user\'s meeting still runs');
    assert.equal(meetingRow(theirs).status, 'done');
  } finally {
    setTranscriberForTests(null);
    setMeetingsLlmForTests(null);
    setAppToolRunnerForTests(null);
    setFullPause('u_pa', false);
  }
});

test('a pause during transcription stops before naming and resumes at naming', async () => {
  finishAll();
  const user = 'u_pm';
  login(user);
  makeBot(user, 'b_pm', 1);
  const id = seedMeeting('mtg_20260305-400002', user);
  const submits: string[] = [];
  setTranscriberForTests(countingTranscriber(submits, () => setFullPause(user, true)));
  let llmCalls = 0;
  setMeetingsLlmForTests((async (_s: string, _u: string, schemaName: string) => {
    llmCalls++;
    return schemaName === 'speaker_names' ? NAMING_ANSWER : NOTES;
  }) as MeetingsLlm);
  setAppToolRunnerForTests(publishRunner());
  try {
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.status, 'naming', 'the finished transcription is kept, naming is still to do');
    assert.equal(m.error, null);
    assert.equal(m.failed_step, null);
    assert.equal(m.attempts, 0);
    assert.equal(JSON.parse(m.segments).length, FIXTURE.segments.length);
    assert.equal(llmCalls, 0, 'naming did not run');

    setFullPause(user, false);
    resumeMeetingsForTests();
    kickMeetings();
    assert.ok(await until(() => meetingRow(id).status === 'done'), 'the meeting finishes after the resume');
    assert.deepEqual(submits, [id], 'the transcription is not repeated');
  } finally {
    setTranscriberForTests(null);
    setMeetingsLlmForTests(null);
    setAppToolRunnerForTests(null);
    setFullPause(user, false);
    await stopMeetingsForTests();
  }
});

test('the self-work pause alone stops nothing', async () => {
  finishAll();
  const user = 'u_ps';
  login(user);
  makeBot(user, 'b_ps', 1);
  setPaused(user, true);
  assert.equal(isFullyPaused(user), false);
  const id = seedMeeting('mtg_20260305-400003', user);
  const submits: string[] = [];
  setTranscriberForTests(countingTranscriber(submits));
  setMeetingsLlmForTests(meetingsLlm(NAMING_ANSWER, NOTES));
  setAppToolRunnerForTests(publishRunner());
  try {
    await runMeetingOnce(id);
    assert.deepEqual(submits, [id]);
    assert.equal(meetingRow(id).status, 'done');
  } finally {
    setTranscriberForTests(null);
    setMeetingsLlmForTests(null);
    setAppToolRunnerForTests(null);
    setPaused(user, false);
  }
});

// ---------- the model lease ----------

const LEASE_MODEL = 'shop-inkling2-mini';
const LEASE_ORIG_ENV = {
  modelLeaseUrl: env.modelLeaseUrl,
  modelLeaseToken: env.modelLeaseToken,
  modelLeaseProfile: env.modelLeaseProfile,
  modelLeaseHolder: env.modelLeaseHolder,
  llmModel: env.llmModel,
  llmIsXai: env.llmIsXai,
};

const HELD_VIEW = { state: 'held', holders: ['taskbot'], model: LEASE_MODEL, idle_seconds: 1, idle_needed: 1 };

function leaseOn(): void {
  env.modelLeaseUrl = 'http://127.0.0.1:8091';
  env.modelLeaseToken = 'tok';
  env.modelLeaseProfile = 'shop-inkling';
  env.modelLeaseHolder = 'taskbot';
  env.llmModel = LEASE_MODEL;
  env.llmIsXai = false;
}

function leaseOff(): void {
  setModelLeaseForTests(null);
  Object.assign(env, LEASE_ORIG_ENV);
}

interface LeaseCall { method: string; url: string }

function makeLeaseFetch() {
  const calls: LeaseCall[] = [];
  const routes: { method: string; pred: (url: string) => boolean; fn: (url: string) => unknown }[] = [];
  const json = (status: number, body: unknown) => {
    const text = JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() { return text; },
      async json() { return JSON.parse(text); },
    };
  };
  const fetchImpl = async (url: string, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    for (const r of routes) if (r.method === method && r.pred(url)) return r.fn(url);
    return json(200, {});
  };
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    calls,
    on: (method: string, pred: (url: string) => boolean, fn: (url: string) => unknown) => { routes.push({ method, pred, fn }); },
    count: (method: string, pred: (url: string) => boolean) => calls.filter((c) => c.method === method && pred(c.url)).length,
    json,
  };
}

const isModelsUrl = (url: string) => url.endsWith('/models');
const isLeaseUrl = (url: string) => url.endsWith('/lease');
const isLeaseDelete = (url: string) => url.includes('/lease?');

test('a paused user\'s running step keeps the model until it returns', async () => {
  finishAll();
  leaseOn();
  const user = 'u_pl';
  login(user);
  makeBot(user, 'b_pl', 1);
  const id = seedExtracting('mtg_20260305-400004', user);
  let modelsServed = false;
  let entered!: () => void;
  const enteredP = new Promise<void>((r) => { entered = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => f.json(200, modelsServed ? { data: [{ id: LEASE_MODEL }] } : { data: [{ id: 'other-model' }] }));
  f.on('GET', isLeaseUrl, () => f.json(200, HELD_VIEW));
  f.on('POST', isLeaseUrl, () => f.json(200, HELD_VIEW));
  f.on('DELETE', isLeaseDelete, () => f.json(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  setMeetingsLlmForTests((async (_s: string, _u: string, schemaName: string) => {
    entered();
    await gate;
    return schemaName === 'speaker_names' ? NAMING_ANSWER : NOTES;
  }) as MeetingsLlm);
  try {
    // Adopt the held lease first: with the model unserved requireLlmModel takes the lease and
    // leaves the phase 'held', so a later release is observable.
    await requireLlmModel().catch(() => {});
    assert.equal(modelLeasePhaseForTests(), 'held');
    modelsServed = true;
    resumeMeetingsForTests();
    startMeetings();
    const running = runMeetingOnce(id);
    await enteredP;
    setFullPause(user, true);
    const ticks = f.count('GET', isLeaseUrl);
    assert.ok(await until(() => f.count('GET', isLeaseUrl) >= ticks + 2), 'lease ticks ran');
    assert.equal(f.count('DELETE', isLeaseDelete), 0, 'the running step keeps the model');
    assert.equal(modelLeasePhaseForTests(), 'held');

    release();
    await running;
    assert.ok(await until(() => f.count('DELETE', isLeaseDelete) === 1), 'the model goes back once the step returns');
    assert.equal(modelLeasePhaseForTests(), 'idle');
    assert.equal(meetingRow(id).status, 'saving');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    setAppToolRunnerForTests(null);
    setFullPause(user, false);
    leaseOff();
  }
});

test('a paused user\'s queued meeting that is not in flight does not keep the model lease', async () => {
  finishAll();
  leaseOn();
  const user = 'u_pq';
  login(user);
  makeBot(user, 'b_pq', 1);
  const id = seedMeeting('mtg_20260305-400010', user);
  let modelsServed = false;
  const f = makeLeaseFetch();
  f.on('GET', isModelsUrl, () => f.json(200, modelsServed ? { data: [{ id: LEASE_MODEL }] } : { data: [{ id: 'other-model' }] }));
  f.on('GET', isLeaseUrl, () => f.json(200, HELD_VIEW));
  f.on('POST', isLeaseUrl, () => f.json(200, HELD_VIEW));
  f.on('DELETE', isLeaseDelete, () => f.json(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5000, modelsTtlMs: 0 });
  try {
    setFullPause(user, true);
    // Adopt the held lease first: with the model unserved requireLlmModel takes the lease and
    // leaves the phase 'held', so a later release is observable.
    await requireLlmModel().catch(() => {});
    assert.equal(modelLeasePhaseForTests(), 'held');
    modelsServed = true;
    resumeMeetingsForTests();
    startMeetings();
    assert.ok(await until(() => f.count('DELETE', isLeaseDelete) === 1), 'the model goes back even though the queued meeting is still there');
    assert.equal(modelLeasePhaseForTests(), 'idle');
    assert.equal(meetingRow(id).status, 'queued', 'the meeting keeps the step still to do');
  } finally {
    await stopMeetingsForTests();
    setMeetingsLlmForTests(null);
    setFullPause(user, false);
    leaseOff();
  }
});

test('pausing drops the wait reason of a meeting that waits on the model', async () => {
  finishAll();
  const user = 'u_pwr';
  login(user);
  makeBot(user, 'b_pwr', 1);
  const id = seedMeeting('mtg_20260305-400011', user, { wait_reason: 'switching the model' });
  try {
    setFullPause(user, true);
    await runMeetingOnce(id);
    const m = meetingRow(id);
    assert.equal(m.wait_reason, null, 'the wait reason is dropped');
    assert.equal(m.status, 'queued', 'the meeting keeps the step still to do');
    assert.equal(m.error, null);
  } finally {
    setFullPause(user, false);
  }
});

// ---------- the Doc refresh ----------

test('a paused user\'s Doc stays dirty and is not rescheduled', async () => {
  finishAll();
  const user = 'u_pd';
  login(user);
  setFullPause(user, true);
  const id = seedMeeting('mtg_20260305-400005', user, {
    status: 'done',
    doc_id: 'docX',
    doc_dirty: 1,
    segments: JSON.stringify(FIXTURE.segments),
    speakers: NAMED_SPEAKERS,
    notes: JSON.stringify(NOTES),
  });
  const { runner, updates } = recordingRunner();
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(id);
    assert.deepEqual(updates, []);
    assert.equal(meetingRow(id).doc_dirty, 1, 'the Doc is still dirty');
    assert.equal(pendingRefreshesForTests(), 0, 'nothing was rescheduled');

    setFullPause(user, false);
    await refreshDocNow(id);
    assert.equal(updates.length, 1);
    assert.equal(meetingRow(id).doc_dirty, 0);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
    setFullPause(user, false);
  }
});

// ---------- the routes ----------

test('retry and rename answer 409 while paused and change nothing; another user\'s meeting stays 404', async () => {
  finishAll();
  const user = 'u_pr';
  const cookie = login(user);
  setFullPause(user, true);
  const other = 'u_pr2';
  login(other);
  const failed = seedMeeting('mtg_20260305-400006', user, { status: 'failed', failed_step: 'extracting', error: 'boom', failed_at: now(), attempts: 2 });
  const renameable = seedMeeting('mtg_20260305-400007', user, {
    status: 'done',
    doc_id: 'docX',
    segments: JSON.stringify(FIXTURE.segments),
    speakers: JSON.stringify({ S1: { name: null, source: null, seconds: 120, embedding: [1, 0] } }),
    notes: JSON.stringify(NOTES),
  });
  const foreign = seedMeeting('mtg_20260305-400008', other);
  try {
    const retry = await app.request(`/api/meetings/${failed}/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(retry.status, 409);
    assert.deepEqual(await retry.json(), { error: 'Taskbot is paused.' });
    const row = meetingRow(failed);
    assert.equal(row.status, 'failed');
    assert.equal(row.failed_step, 'extracting');
    assert.equal(row.error, 'boom');
    assert.equal(row.attempts, 2);

    const patch = await app.request(`/api/meetings/${renameable}/speakers/S1`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bart' }),
    });
    assert.equal(patch.status, 409);
    assert.deepEqual(await patch.json(), { error: 'Taskbot is paused.' });
    const row2 = meetingRow(renameable);
    assert.equal(JSON.parse(row2.speakers).S1.name, null, 'the name is unchanged');
    assert.equal(row2.doc_rev, 0);
    assert.equal(row2.doc_dirty, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM voiceprints WHERE meeting_id=?').get(renameable) as any).n, 0);
    assert.equal(pendingRefreshesForTests(), 0);

    const notMine = await app.request(`/api/meetings/${foreign}/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(notMine.status, 404, 'ownership is checked before the pause');
  } finally {
    setFullPause(user, false);
  }
});

test('ingest still stores a paused user\'s recording as queued', async () => {
  finishAll();
  setFullPause('u_ingest', true);
  const id = 'mtg_20260305-400009';
  const dir = path.join(env.meetingsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mic.wav'), 'x');
  try {
    const res = await app.request('/api/meetings-ingest', {
      method: 'POST', headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' },
      body: JSON.stringify({ id, startedAt: START, endedAt: END, app: 'zoom', trigger: 'auto' }),
    });
    assert.equal(res.status, 202);
    assert.equal((await res.json() as any).id, id);
    assert.equal(meetingRow(id).status, 'queued');
  } finally {
    setFullPause('u_ingest', false);
    fs.rmSync(dir, { recursive: true, force: true });
    db.prepare('DELETE FROM meetings WHERE id=?').run(id);
  }
});