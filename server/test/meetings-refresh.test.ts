import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { meetingsApi } from '../src/routes-meetings.js';
import { buildNotesMarkdown, runMeetingOnce, setPollMsForTests, setTranscriberForTests, stopMeetingsForTests } from '../src/meetings/pipeline.js';
import { setMeetingsLlmForTests, type MeetingsLlm } from '../src/meetings/llm.js';
import { setAppToolRunnerForTests, type AppToolRunner } from '../src/meetings/google.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';
import { cancelDocRefresh, pendingRefreshesForTests, refreshDocNow, resumeDirtyDocs, scheduleDocRefresh, setRefreshDelayForTests } from '../src/meetings/refresh.js';

const app = new Hono().route('/api', meetingsApi);

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');
const END = START + 45 * 60_000;

env.meetingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetings-refresh-test-'));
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

const speakersJson = (named: Record<string, string | null>) =>
  JSON.stringify(Object.fromEntries(Object.entries(named).map(([label, name]) => [label, { name, source: name ? 'user' : null, seconds: 30, embedding: [] }])));

const SEGMENTS = [{ stream: 'remote', speaker: 'S2', start: 0, end: 4, text: 'I will send the deck.' }];
const NOTES = { title: 'Weekly sync', headline: '', summary: 'Speaker 2 will send the deck.', decisions: [], facts: [], actionItems: [], mentions: [] };

interface AppCall { slug: string; args: any }

function recordingRunner(impl?: (slug: string, args: any) => any): { runner: AppToolRunner; calls: AppCall[] } {
  const calls: AppCall[] = [];
  const runner: AppToolRunner = async (_u, slug, args) => {
    calls.push({ slug, args });
    const custom = impl?.(slug, args);
    if (custom !== undefined) return custom;
    return {};
  };
  return { runner, calls };
}

/** A runner that also answers the publish tool chain, so a full pipeline reaches 'done'. */
function publishRunner(impl?: (slug: string, args: any) => any): { runner: AppToolRunner; calls: AppCall[] } {
  const calls: AppCall[] = [];
  const runner: AppToolRunner = async (_u, slug, args) => {
    calls.push({ slug, args });
    const custom = impl?.(slug, args);
    if (custom !== undefined) return custom;
    if (slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN') return { document_id: 'docX' };
    if (slug === 'GOOGLEDRIVE_FIND_FOLDER') return { files: [{ id: 'folderX' }] };
    if (slug === 'GOOGLEDRIVE_MOVE_FILE') return { id: 'docX' };
    return {};
  };
  return { runner, calls };
}

const updates = (calls: AppCall[]) => calls.filter((c) => c.slug === 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN');

// ---------- refreshDocNow on a done meeting ----------

test('refreshDocNow rewrites the Doc with the renamed speaker and clears doc_dirty', async () => {
  login('u_ref');
  const id = seedMeeting('mtg_20260305-300000', 'u_ref', {
    status: 'done',
    title: 'Weekly sync',
    doc_id: 'docX',
    doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS),
    speakers: speakersJson({ S2: 'Bart' }),
    notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingRunner();
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(id);
    const u = updates(calls);
    assert.equal(u.length, 1);
    assert.equal(u[0].args.id, 'docX');
    const md = String(u[0].args.markdown);
    assert.ok(md.includes('Bart: I will send the deck.'), 'transcript uses the new name');
    assert.ok(md.includes('Bart will send the deck.'), 'summary placeholder replaced');
    assert.ok(!md.includes('Speaker 2'), 'no Speaker 2 left');
    assert.equal(meetingRow(id).doc_dirty, 0);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

test('a failed Doc update leaves doc_dirty=1 and does not throw', async () => {
  login('u_ref_fail');
  const id = seedMeeting('mtg_20260305-300001', 'u_ref_fail', {
    status: 'done',
    title: 'Weekly sync',
    doc_id: 'docX',
    doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS),
    speakers: speakersJson({ S2: 'Bart' }),
    notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingRunner((slug) => {
    if (slug === 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN') throw new Error('GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN: update boom');
    return undefined;
  });
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(id);
    assert.equal(updates(calls).length, 1);
    assert.equal(meetingRow(id).doc_dirty, 1);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

// ---------- deleted / not-yet-published ----------

test('a deleted meeting gets no Doc update', async () => {
  login('u_ref_del');
  const id = seedMeeting('mtg_20260305-300002', 'u_ref_del', {
    status: 'done', doc_id: 'docX', doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  db.prepare('DELETE FROM meetings WHERE id=?').run(id);
  const { runner, calls } = recordingRunner();
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(id);
    assert.equal(updates(calls).length, 0);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

test('a publishing meeting with no doc_id schedules a retry instead of updating', async () => {
  login('u_ref_pub');
  const id = seedMeeting('mtg_20260305-300003', 'u_ref_pub', {
    status: 'publishing', doc_id: null, doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingRunner();
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(id);
    assert.equal(updates(calls).length, 0);
    assert.equal(pendingRefreshesForTests(), 1);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

test('doc_id null with status done or failed: no update and no timer', async () => {
  login('u_ref_nodoc');
  const done = seedMeeting('mtg_20260305-300004', 'u_ref_nodoc', {
    status: 'done', doc_id: null, doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  const failed = seedMeeting('mtg_20260305-300005', 'u_ref_nodoc', {
    status: 'failed', doc_id: null, doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingRunner();
  setAppToolRunnerForTests(runner);
  try {
    await refreshDocNow(done);
    await refreshDocNow(failed);
    assert.equal(updates(calls).length, 0);
    assert.equal(pendingRefreshesForTests(), 0);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(done);
    cancelDocRefresh(failed);
  }
});

// ---------- route wiring ----------

test('PATCH rename marks the Doc dirty and schedules a refresh; DELETE cancels it', async () => {
  const cookie = login('u_ref_patch');
  const id = seedMeeting('mtg_20260305-300006', 'u_ref_patch', {
    status: 'done', doc_id: 'docX',
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: null }), notes: JSON.stringify(NOTES),
  });
  try {
    const res = await app.request(`/api/meetings/${id}/speakers/S2`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bart' }) });
    assert.equal(res.status, 200);
    assert.equal(meetingRow(id).doc_dirty, 1);
    assert.equal(pendingRefreshesForTests(), 1);

    const del = await app.request(`/api/meetings/${id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal(del.status, 200);
    assert.equal(pendingRefreshesForTests(), 0);
  } finally {
    cancelDocRefresh(id);
  }
});

// ---------- resumeDirtyDocs ----------

test('resumeDirtyDocs schedules only dirty meetings that have a Doc', () => {
  login('u_ref_resume');
  db.prepare('UPDATE meetings SET doc_dirty=0').run();
  const dirtyWithDoc = seedMeeting('mtg_20260305-300007', 'u_ref_resume', { status: 'done', doc_id: 'docX', doc_dirty: 1 });
  const dirtyNoDoc = seedMeeting('mtg_20260305-300008', 'u_ref_resume', { status: 'done', doc_id: null, doc_dirty: 1 });
  const cleanWithDoc = seedMeeting('mtg_20260305-300009', 'u_ref_resume', { status: 'done', doc_id: 'docY', doc_dirty: 0 });
  try {
    assert.equal(resumeDirtyDocs(), 1);
    assert.equal(pendingRefreshesForTests(), 1);
    void dirtyNoDoc;
    void cleanWithDoc;
  } finally {
    cancelDocRefresh(dirtyWithDoc);
  }
});

// ---------- buildNotesMarkdown matches what the pipeline published ----------

const PIPE_FIXTURE = {
  segments: [
    { stream: 'mic', speaker: 'me', start: 0, end: 3, text: "I'll send the deck Friday." },
    { stream: 'remote', speaker: 'S2', start: 6.5, end: 9, text: 'Sounds good to me.' },
  ],
  speakers: { S2: { seconds: 40, embedding: [0, 1] } },
};
const PIPE_NOTES = { title: 'Weekly sync', summary: 'We planned the deck.', decisions: [], facts: [], actionItems: [] };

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

test('the published Doc markdown equals buildNotesMarkdown of the finished row', async () => {
  login('u_ref_full');
  makeBot('u_ref_full', 'b_ref_full', 1);
  const id = seedMeeting('mtg_20260305-300010', 'u_ref_full');
  setTranscriberForTests(runTranscriber(PIPE_FIXTURE));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, PIPE_NOTES));
  const { runner, calls } = publishRunner();
  setAppToolRunnerForTests(runner);
  try {
    await runMeetingOnce(id);
    assert.equal(meetingRow(id).status, 'done');
    const create = calls.find((c) => c.slug === 'GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN');
    assert.ok(create, 'the Doc was created');
    assert.equal(String(create.args.markdown_text), buildNotesMarkdown(meetingRow(id)));
  } finally {
    setAppToolRunnerForTests(null);
    setTranscriberForTests(null);
    setMeetingsLlmForTests(null);
  }
});

// ---------- reschedule cap ----------

test('a meeting stuck publishing with no doc_id stops rescheduling after 30 tries', async () => {
  login('u_ref_cap');
  const id = seedMeeting('mtg_20260305-300011', 'u_ref_cap', {
    status: 'publishing', doc_id: null, doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  const { runner, calls } = recordingRunner();
  setAppToolRunnerForTests(runner);
  setRefreshDelayForTests(1);
  try {
    await refreshDocNow(id);
    for (let i = 0; i < 1000 && pendingRefreshesForTests() > 0; i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(pendingRefreshesForTests(), 0);
    assert.equal(updates(calls).length, 0);
  } finally {
    setRefreshDelayForTests(null);
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

// ---------- one refresh in flight ----------

test('a second refresh while one runs schedules a retry and keeps one call in flight', async () => {
  login('u_ref_inflight');
  const id = seedMeeting('mtg_20260305-300012', 'u_ref_inflight', {
    status: 'done', doc_id: 'docX', doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let inFlight = 0;
  let peak = 0;
  const runner: AppToolRunner = (async (_u, slug) => {
    if (slug === 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN') {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await gate;
      inFlight--;
    }
    return {};
  }) as AppToolRunner;
  setAppToolRunnerForTests(runner);
  try {
    const first = refreshDocNow(id);
    await new Promise((r) => setImmediate(r));
    await refreshDocNow(id);
    assert.equal(peak, 1, 'only one update call in flight');
    assert.equal(pendingRefreshesForTests(), 1, 'the second refresh scheduled a retry');
    release();
    await first;
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

// ---------- doc_rev crash window ----------

test('a rename during a held Doc update leaves doc_dirty=1', async () => {
  login('u_ref_race');
  const id = seedMeeting('mtg_20260305-300013', 'u_ref_race', {
    status: 'done', doc_id: 'docX', doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let bumped!: () => void;
  const bumpHappened = new Promise<void>((r) => { bumped = r; });
  const runner: AppToolRunner = (async (_u, slug) => {
    if (slug === 'GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN') {
      db.prepare('UPDATE meetings SET doc_rev=doc_rev+1, doc_dirty=1 WHERE id=?').run(id);
      bumped();
      await gate;
    }
    return {};
  }) as AppToolRunner;
  setAppToolRunnerForTests(runner);
  try {
    const first = refreshDocNow(id);
    await bumpHappened;
    release();
    await first;
    assert.equal(meetingRow(id).doc_dirty, 1, 'the rename during the call keeps the flag set');
    assert.equal(meetingRow(id).doc_rev, 1);
  } finally {
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

test('a publish that creates the Doc leaves doc_dirty=0 even if a rename set it earlier', async () => {
  login('u_ref_pubdirty');
  makeBot('u_ref_pubdirty', 'b_ref_pubdirty', 1);
  const id = seedMeeting('mtg_20260305-300014', 'u_ref_pubdirty', { doc_dirty: 1 });
  setTranscriberForTests(runTranscriber(PIPE_FIXTURE));
  setMeetingsLlmForTests(meetingsLlm({ speakers: [{ label: 'S2', name: 'Bo', evidence: 'Bo?' }] }, PIPE_NOTES));
  const { runner } = publishRunner();
  setAppToolRunnerForTests(runner);
  try {
    await runMeetingOnce(id);
    assert.equal(meetingRow(id).status, 'done');
    assert.equal(meetingRow(id).doc_dirty, 0);
  } finally {
    setAppToolRunnerForTests(null);
    setTranscriberForTests(null);
    setMeetingsLlmForTests(null);
  }
});

test('after the reschedule cap is hit, a new rename schedules again', async () => {
  login('u_ref_cap2');
  const id = seedMeeting('mtg_20260305-300015', 'u_ref_cap2', {
    status: 'publishing', doc_id: null, doc_dirty: 1,
    segments: JSON.stringify(SEGMENTS), speakers: speakersJson({ S2: 'Bart' }), notes: JSON.stringify(NOTES),
  });
  const { runner } = recordingRunner();
  setAppToolRunnerForTests(runner);
  setRefreshDelayForTests(1);
  try {
    await refreshDocNow(id);
    for (let i = 0; i < 1000 && pendingRefreshesForTests() > 0; i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(pendingRefreshesForTests(), 0, 'the cap stopped rescheduling');
    scheduleDocRefresh(id);
    await refreshDocNow(id);
    assert.equal(pendingRefreshesForTests(), 1, 'a fresh rename starts the count from 0 again');
  } finally {
    setRefreshDelayForTests(null);
    setAppToolRunnerForTests(null);
    cancelDocRefresh(id);
  }
});

// ---------- rename transaction ----------

test('a rename rolls back when the re-index throws', async () => {
  const cookie = login('u_ref_rollback');
  const speakers = JSON.stringify({ S2: { name: null, source: null, seconds: 30, embedding: [0, 1] } });
  const id = seedMeeting('mtg_20260305-300016', 'u_ref_rollback', {
    status: 'done', doc_id: 'docX', speakers,
    segments: JSON.stringify(SEGMENTS), notes: JSON.stringify(NOTES),
  });
  db.exec('DROP TABLE meeting_text_fts');
  try {
    const res = await app.request(`/api/meetings/${id}/speakers/S2`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bart' }) });
    assert.notEqual(res.status, 200);
    const row = meetingRow(id);
    assert.equal(JSON.parse(row.speakers).S2.name, null, 'the name change rolled back');
    assert.equal(row.doc_rev, 0, 'doc_rev not bumped');
    assert.equal((db.prepare('SELECT COUNT(*) n FROM voiceprints WHERE meeting_id=?').get(id) as any).n, 0, 'no voiceprint written');
  } finally {
    db.exec("CREATE VIRTUAL TABLE meeting_text_fts USING fts5(text, content='meeting_text', content_rowid='id', tokenize='porter unicode61')");
    cancelDocRefresh(id);
  }
});
