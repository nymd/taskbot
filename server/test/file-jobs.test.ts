import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { createFile, deleteFile, getFile, replaceParts } from '../src/files/store.js';
import type { Extraction } from '../src/files/extract.js';
import type { Extractor } from '../src/files/jobs.js';
import { cancelExtraction, enqueueExtraction, isExtracting, resetJobsForTests, setExtractorForTests, setJobTimingsForTests, startExtractionJobs, waitForJobsForTests } from '../src/files/jobs.js';
import { setFullPause } from '../src/agent/origin.js';
import type { FilePart } from '../src/types.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-jobs-'));
(env as any).filesDir = tmpDir;

const app = createApp();

function login(id: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${id}`, id, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${id}`;
}

const user = (id: string): string => {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', now());
  return id;
};

function create(userId: string, name: string): { id: string } {
  return createFile({ userId, name, mime: 'text/plain', bytes: Buffer.from(name), kind: 'upload' });
}

const attemptsOf = (id: string): number => (db.prepare('SELECT attempts FROM files WHERE id=?').get(id) as any).attempts;

const readyResult = (): Extraction => ({
  status: 'ready',
  parts: [{ ord: 0, label: 'text 1', kind: 'text', text: 'hello', status: 'ok', note: '' }],
});

const readablePart = (): FilePart => ({ ord: 0, label: 'p', kind: 'text', text: 'old text', status: 'ok', note: '' });

const fastTimings = () => setJobTimingsForTests({ recheckMs: 20, pollMs: 20, timeoutMs: 30_000 });

/** An extractor whose results are released by the test; each call pushes a gate. */
function gatedExtractor(): { fn: Extractor; gates: { signal: AbortSignal | null; settle: () => void }[] } {
  const gates: { signal: AbortSignal | null; settle: () => void }[] = [];
  const fn: Extractor = (_p, _n, signal) =>
    new Promise((resolve, reject) => {
      gates.push({ signal: signal ?? null, settle: () => resolve(readyResult()) });
      signal?.addEventListener('abort', () => reject(signal!.reason ?? new Error('aborted')));
    });
  return { fn, gates };
}

const reread = (cookieHeader: string, id: string) =>
  app.request(`/api/files/${id}/reread`, { method: 'POST', headers: { Cookie: cookieHeader } });

test('an upload is processed to ready once the queue started', async () => {
  resetJobsForTests();
  setExtractorForTests(async () => readyResult());
  startExtractionJobs();
  const ck = login('fjUpload');
  const fd = new FormData();
  fd.set('file', new File(['hello'], 'a.txt', { type: 'text/plain' }));
  const res = await app.request('/api/files', { method: 'POST', headers: { Cookie: ck }, body: fd });
  assert.equal(res.status, 200);
  const { file } = (await res.json()) as any;
  assert.equal(file.status, 'processing');
  await waitForJobsForTests();
  const f = getFile('fjUpload', file.id)!;
  assert.equal(f.status, 'ready');
  assert.equal(f.parts.length, 1);
  assert.equal(f.parts[0].status, 'ok');
  assert.equal(attemptsOf(file.id), 0);
});

test('nothing runs before startExtractionJobs', async () => {
  resetJobsForTests();
  let calls = 0;
  setExtractorForTests(async () => {
    calls++;
    return readyResult();
  });
  const info = create(user('fjBefore'), 'x.txt');
  enqueueExtraction(info.id);
  assert.equal(isExtracting(info.id), true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0);
  assert.equal(getFile('fjBefore', info.id)!.status, 'processing');
  assert.equal(attemptsOf(info.id), 0);
  deleteFile('fjBefore', info.id);
});

test('a restart re-queues processing rows oldest first', async () => {
  resetJobsForTests();
  const seen: string[] = [];
  setExtractorForTests(async (_p, name) => {
    seen.push(name);
    return readyResult();
  });
  const uid = user('fjRestart');
  const older = create(uid, 'old.txt');
  const newer = create(uid, 'new.txt');
  db.prepare('UPDATE files SET created_at=? WHERE id=?').run(now() - 60_000, older.id);
  startExtractionJobs();
  await waitForJobsForTests();
  assert.deepEqual(seen, ['old.txt', 'new.txt']);
  assert.equal(getFile(uid, older.id)!.status, 'ready');
  assert.equal(getFile(uid, newer.id)!.status, 'ready');
});

test('two failures leave the file unreadable', async () => {
  resetJobsForTests();
  fastTimings();
  let runs = 0;
  setExtractorForTests(async () => {
    runs++;
    throw new Error('boom');
  });
  const uid = user('fjFail');
  const info = create(uid, 'x.txt');
  startExtractionJobs();
  await waitForJobsForTests();
  assert.equal(runs, 2);
  const f = getFile(uid, info.id)!;
  assert.equal(f.status, 'unreadable');
  assert.deepEqual(f.parts, [{ ord: 0, label: 'document', kind: 'text', status: 'skipped', note: 'This file could not be read.' }]);
  assert.equal(attemptsOf(info.id), 2);
});

test("a paused user's job waits while another's runs, then runs after unpause", async () => {
  resetJobsForTests();
  fastTimings();
  const seen: string[] = [];
  setExtractorForTests(async (_p, name) => {
    seen.push(name);
    return readyResult();
  });
  const pausedUid = user('fjPaused');
  const otherUid = user('fjOther');
  setFullPause('fjPaused', true);
  const a = create(pausedUid, 'paused.txt');
  const b = create(otherUid, 'other.txt');
  enqueueExtraction(a.id);
  enqueueExtraction(b.id);
  startExtractionJobs();
  await waitForJobsForTests();
  assert.deepEqual(seen, ['other.txt']);
  assert.equal(getFile(otherUid, b.id)!.status, 'ready');
  assert.equal(getFile(pausedUid, a.id)!.status, 'processing');
  assert.equal(isExtracting(a.id), true);
  setFullPause('fjPaused', false);
  await waitForJobsForTests();
  assert.deepEqual(seen, ['other.txt', 'paused.txt']);
  assert.equal(getFile(pausedUid, a.id)!.status, 'ready');
  assert.equal(attemptsOf(a.id), 0);
});

test('pausing aborts a running job and refunds the attempt', async () => {
  resetJobsForTests();
  fastTimings();
  const { fn, gates } = gatedExtractor();
  setExtractorForTests(fn);
  const uid = user('fjPauseRun');
  const info = create(uid, 'pa.txt');
  startExtractionJobs();
  assert.equal(isExtracting(info.id), true);
  setFullPause('fjPauseRun', true);
  await waitForJobsForTests();
  assert.equal(gates[0].signal?.aborted, true);
  assert.equal(getFile(uid, info.id)!.status, 'processing');
  assert.equal(attemptsOf(info.id), 0);
  assert.equal(isExtracting(info.id), true);
  setFullPause('fjPauseRun', false);
  // The recheck timer starts the job again; release its gate, then wait for it to finish.
  await new Promise((resolve) => {
    const check = () => {
      if (gates.length >= 2) {
        gates[1].settle();
        resolve(undefined);
      } else setTimeout(check, 5);
    };
    check();
  });
  await waitForJobsForTests();
  assert.equal(getFile(uid, info.id)!.status, 'ready');
  assert.equal(attemptsOf(info.id), 0);
});

test('deleting a file aborts its running job and another user cannot cancel it', async () => {
  resetJobsForTests();
  fastTimings();
  const { fn, gates } = gatedExtractor();
  setExtractorForTests(fn);
  const uid = user('fjDelete');
  const info = create(uid, 'd.txt');
  startExtractionJobs();
  assert.equal(isExtracting(info.id), true);
  const wrong = await app.request(`/api/files/${info.id}`, { method: 'DELETE', headers: { Cookie: login('fjDeleteOther') } });
  assert.equal(wrong.status, 404);
  assert.equal(isExtracting(info.id), true);
  const del = await app.request(`/api/files/${info.id}`, { method: 'DELETE', headers: { Cookie: login('fjDelete') } });
  assert.equal(del.status, 200);
  await waitForJobsForTests();
  assert.equal(isExtracting(info.id), false);
  assert.equal(gates[0].signal?.aborted, true);
  assert.equal(getFile(uid, info.id), null);
});

test('reread: 404, 403 cross-site, 409 when paused or processing, single-flight 409, and it re-reads', async () => {
  resetJobsForTests();
  fastTimings();
  const { fn, gates } = gatedExtractor();
  setExtractorForTests(fn);
  startExtractionJobs();
  const ck = login('fjReread');
  const uid = 'fjReread';
  assert.equal((await reread(ck, 'nope')).status, 404);
  const foreign = create(user('fjRereadOther'), 'o.txt');
  assert.equal((await reread(ck, foreign.id)).status, 404);
  const info = create(uid, 'r.txt');
  replaceParts(info.id, 'ready', [readablePart()]);
  const cross = await app.request(`/api/files/${info.id}/reread`, { method: 'POST', headers: { Cookie: ck, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(cross.status, 403);
  setFullPause('fjReread', true);
  assert.equal((await reread(ck, info.id)).status, 409);
  setFullPause('fjReread', false);
  const processing = create(uid, 'p.txt');
  assert.equal((await reread(ck, processing.id)).status, 409);
  const first = await reread(ck, info.id);
  assert.equal(first.status, 200);
  const body = (await first.json()) as any;
  assert.equal(body.file.id, info.id);
  assert.equal(body.file.status, 'processing');
  // The old parts stay readable until the new result replaces them.
  const rows = db.prepare('SELECT text FROM file_parts WHERE file_id=?').all(info.id) as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'old text');
  // A second reread while the first one extracts is 409.
  assert.equal((await reread(ck, info.id)).status, 409);
  gates[0].settle();
  await waitForJobsForTests();
  assert.equal(getFile(uid, info.id)!.status, 'ready');
  assert.equal((await reread(ck, info.id)).status, 200);
  gates[1].settle();
  await waitForJobsForTests();
  assert.equal(getFile(uid, info.id)!.status, 'ready');
  deleteFile(uid, processing.id);
});

test('a failed reread keeps the old parts and marks the file partial', async () => {
  resetJobsForTests();
  fastTimings();
  setExtractorForTests(async () => {
    throw new Error('boom');
  });
  const uid = user('fjRereadFail');
  const ck = login('fjRereadFail');
  const info = create(uid, 'f.txt');
  replaceParts(info.id, 'ready', [readablePart()]);
  startExtractionJobs();
  const res = await reread(ck, info.id);
  assert.equal(res.status, 200);
  await waitForJobsForTests();
  const f = getFile(uid, info.id)!;
  assert.equal(f.status, 'partial');
  assert.equal(f.parts.length, 1);
  assert.equal(f.parts[0].status, 'ok');
  const rows = db.prepare('SELECT text,status FROM file_parts WHERE file_id=?').all(info.id) as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'old text');
  assert.equal(rows[0].status, 'ok');
});

test('cancelExtraction drops a queued job', async () => {
  resetJobsForTests();
  fastTimings();
  const { fn, gates } = gatedExtractor();
  setExtractorForTests(fn);
  const uid = user('fjCancel');
  const a = create(uid, 'a.txt');
  const b = create(uid, 'b.txt');
  enqueueExtraction(a.id);
  enqueueExtraction(b.id);
  startExtractionJobs();
  // One runs and the other stays queued; cancel drops the queued one.
  assert.equal(isExtracting(a.id), true);
  assert.equal(isExtracting(b.id), true);
  cancelExtraction(b.id);
  assert.equal(isExtracting(b.id), false);
  gates[0].settle();
  await waitForJobsForTests();
  assert.equal(getFile(uid, a.id)!.status, 'ready');
  assert.equal(getFile(uid, b.id)!.status, 'processing');
  deleteFile(uid, b.id);
});

test('a new unreadable result keeps readable old parts and sets the file partial', async () => {
  resetJobsForTests();
  fastTimings();
  setExtractorForTests(async () => ({ status: 'unreadable', parts: [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'x' }] }));
  const uid = user('fjUnreadable');
  startExtractionJobs();
  const info = create(uid, 'u.txt');
  replaceParts(info.id, 'ready', [readablePart()]);
  enqueueExtraction(info.id);
  await waitForJobsForTests();
  const f = getFile(uid, info.id)!;
  assert.equal(f.status, 'partial');
  const rows = db.prepare('SELECT text FROM file_parts WHERE file_id=?').all(info.id) as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'old text');
});

test('a database failure in the job bookkeeping is logged and the queue keeps pumping', async () => {
  resetJobsForTests();
  // A slow recheck means only the job's own recovery can start the next job.
  setJobTimingsForTests({ recheckMs: 30_000, pollMs: 20, timeoutMs: 30_000 });
  const { fn, gates } = gatedExtractor();
  setExtractorForTests(fn);
  const pausedUid = user('fjDbPaused');
  const otherUid = user('fjDbOther');
  const a = create(pausedUid, 'a.txt');
  const b = create(otherUid, 'b.txt');
  enqueueExtraction(a.id);
  enqueueExtraction(b.id);
  startExtractionJobs();
  assert.equal(isExtracting(a.id), true);
  // The pause aborts the running job and its catch block refunds the attempt; that write fails.
  const origPrepare = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    if (sql.includes('attempts=attempts-1')) throw new Error('disk full');
    return origPrepare(sql);
  };
  try {
    setFullPause(pausedUid, true);
    await new Promise<void>((resolve, reject) => {
      let tries = 0;
      const check = () => {
        if (gates.length >= 2) {
          gates[1].settle();
          resolve();
        } else if (++tries > 200) {
          reject(new Error('the next job never started after the failed bookkeeping'));
        } else {
          setTimeout(check, 5);
        }
      };
      check();
    });
    await waitForJobsForTests();
    assert.equal(getFile(otherUid, b.id)!.status, 'ready');
    assert.equal(isExtracting(a.id), false);
    assert.equal(getFile(pausedUid, a.id)!.status, 'processing');
  } finally {
    (db as any).prepare = origPrepare;
    setFullPause(pausedUid, false);
    // The failed refund leaves the file processing; clear it so later tests do not re-queue it.
    deleteFile(pausedUid, a.id);
    deleteFile(otherUid, b.id);
  }
});

test('two overall timeouts end the file unreadable', async () => {
  resetJobsForTests();
  setJobTimingsForTests({ recheckMs: 20, pollMs: 20, timeoutMs: 50 });
  let runs = 0;
  // The extractor never settles on its own; only the job timeout aborts it.
  setExtractorForTests((_p, _n, signal) =>
    new Promise((_resolve, reject) => {
      runs++;
      const onAbort = () => reject(new Error('timed out'));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    })
  );
  const uid = user('fjTimeout');
  const info = create(uid, 't.txt');
  startExtractionJobs();
  await waitForJobsForTests();
  assert.equal(runs, 2);
  const f = getFile(uid, info.id)!;
  assert.equal(f.status, 'unreadable');
  assert.deepEqual(f.parts, [{ ord: 0, label: 'document', kind: 'text', status: 'skipped', note: 'This file could not be read.' }]);
  assert.equal(attemptsOf(info.id), 2);
});

test('a row already at attempts=2 is finished without running the extractor', async () => {
  resetJobsForTests();
  fastTimings();
  let runs = 0;
  setExtractorForTests(async () => {
    runs++;
    return readyResult();
  });
  const uid = user('fjStale');
  const info = create(uid, 's.txt');
  db.prepare('UPDATE files SET attempts=2 WHERE id=?').run(info.id);
  startExtractionJobs();
  await waitForJobsForTests();
  assert.equal(runs, 0);
  const f = getFile(uid, info.id)!;
  assert.equal(f.status, 'unreadable');
  assert.equal(attemptsOf(info.id), 2);
});