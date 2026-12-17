import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { db, now } from './db.js';
import './db-config.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { MeetingAttendee, MeetingDetail, MeetingNotes, MeetingSpeaker, MeetingStatus, MeetingSummary } from './types.js';
import { isFullyPaused } from './agent/origin.js';
import { kickMeetings, type StoredSpeaker } from './meetings/pipeline.js';
import { indexMeeting } from './meetings/search.js';
import { cancelDocRefresh, scheduleDocRefresh } from './meetings/refresh.js';

/**
 * Meeting HTTP surface:
 * meetingsIngestApi mounts at /api/meetings-ingest (bearer token), meetingsApi at /api (session).
 */
export const meetingsIngestApi = new Hono();

const ID_RE = /^mtg_\d{8}-\d{6}$/;

meetingsIngestApi.post('/', async (c) => {
  if (!env.meetingsToken) return c.json({ error: 'not found' }, 404);

  const auth = c.req.header('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
  const expected = env.meetingsToken;
  if (!token || Buffer.byteLength(token) !== Buffer.byteLength(expected) || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'bad request' }, 400); }
  const id = body?.id;
  const startedAt = body?.startedAt;
  const endedAt = body?.endedAt;
  const app = body?.app ?? '';
  const trigger = body?.trigger ?? 'auto';
  if (
    typeof id !== 'string' || !ID_RE.test(id) ||
    typeof startedAt !== 'number' || !Number.isFinite(startedAt) ||
    typeof endedAt !== 'number' || !Number.isFinite(endedAt) ||
    !(startedAt < endedAt) ||
    typeof app !== 'string' ||
    (trigger !== 'auto' && trigger !== 'manual')
  ) {
    return c.json({ error: 'bad request' }, 400);
  }

  const user = db.prepare('SELECT id FROM users WHERE lower(email)=?').get(env.meetingsUserEmail) as any;
  if (!user) return c.json({ error: 'no such user' }, 503);

  const existing = db.prepare('SELECT status FROM meetings WHERE id=?').get(id) as any;
  if (existing) return c.json({ id, status: existing.status }, 200);

  const dir = path.join(env.meetingsDir, id);
  const hasMic = fs.existsSync(path.join(dir, 'mic.wav'));
  const hasRemote = fs.existsSync(path.join(dir, 'remote.wav'));
  if (!hasMic && !hasRemote) return c.json({ error: 'audio missing' }, 400);

  if (endedAt - startedAt < 60_000) {
    fs.rmSync(dir, { recursive: true, force: true });
    return c.json({ error: 'too short' }, 422);
  }

  const t = now();
  db.prepare(`INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'queued',?,?)`).run(id, user.id, app, trigger, startedAt, endedAt, t, t);
  hub.emit(user.id, { type: 'meetings' });
  kickMeetings();
  return c.json({ id }, 202);
});

// ---------- session routes ----------

export const meetingsApi = new Hono<AuthVars>();

for (const p of ['/meetings', '/meetings/*']) meetingsApi.use(p, requireUser);

function toSummary(r: any): MeetingSummary {
  const notes = r.notes ? (JSON.parse(r.notes) as MeetingNotes) : null;
  const todoCount = notes ? notes.actionItems.filter((a) => a.mine).length : 0;
  return {
    id: r.id,
    title: r.title,
    app: r.app,
    trigger: r.trigger,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    status: r.status as MeetingStatus,
    error: r.status === 'failed' ? (r.error ?? null) : null,
    docUrl: r.doc_url ?? null,
    todoCount,
    waiting: r.status !== 'done' && r.status !== 'failed' ? (r.wait_reason || null) : null,
  };
}

function speakerLabelCompare(a: string, b: string): number {
  const na = /^S(\d+)$/.exec(a);
  const nb = /^S(\d+)$/.exec(b);
  if (na && nb) return Number(na[1]) - Number(nb[1]);
  if (na) return -1;
  if (nb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function toDetail(r: any): MeetingDetail {
  const speakersObj = JSON.parse(r.speakers) as Record<string, StoredSpeaker>;
  const speakers: MeetingSpeaker[] = Object.keys(speakersObj).sort(speakerLabelCompare).map((label) => ({
    label,
    name: speakersObj[label].name,
    source: speakersObj[label].source,
    seconds: speakersObj[label].seconds,
  }));
  return {
    ...toSummary(r),
    attendees: JSON.parse(r.attendees) as MeetingAttendee[],
    speakers,
    segments: JSON.parse(r.segments),
    notes: r.notes ? (JSON.parse(r.notes) as MeetingNotes) : null,
  };
}

const ownMeeting = (userId: string, id: string) => db.prepare('SELECT * FROM meetings WHERE id=? AND user_id=?').get(id, userId) as any;

meetingsApi.get('/meetings', (c) => {
  const rows = db.prepare('SELECT * FROM meetings WHERE user_id=? ORDER BY started_at DESC LIMIT 100').all(c.get('user').id) as any[];
  return c.json({ meetings: rows.map(toSummary) });
});

meetingsApi.get('/meetings/:id', (c) => {
  const m = ownMeeting(c.get('user').id, c.req.param('id'));
  if (!m) return c.json({ error: 'not found' }, 404);
  return c.json({ meeting: toDetail(m) });
});

meetingsApi.patch('/meetings/:id/speakers/:label', async (c) => {
  const userId = c.get('user').id;
  const m = ownMeeting(userId, c.req.param('id'));
  if (!m) return c.json({ error: 'not found' }, 404);
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  const label = c.req.param('label');
  // Labels are S<n>; anything else (__proto__, constructor, ...) must 404,
  // not reach Object.prototype or a prototype-key write.
  if (!/^S\d+$/.test(label)) return c.json({ error: 'not found' }, 404);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'bad request' }, 400); }
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > 80) return c.json({ error: 'bad name' }, 400);
  const speakers = JSON.parse(m.speakers) as Record<string, StoredSpeaker>;
  if (!speakers[label]) return c.json({ error: 'not found' }, 404);
  speakers[label].name = name;
  speakers[label].source = 'user';
  const sp = speakers[label];
  // Name change, voiceprint rewrite, re-index and the Doc dirty flag all land together: a throw in
  // any of them (e.g. the index) rolls the whole rename back.
  db.transaction(() => {
    db.prepare('UPDATE meetings SET speakers=?, updated_at=? WHERE id=?').run(JSON.stringify(speakers), now(), m.id);
    if (sp.seconds >= 10 && Array.isArray(sp.embedding) && sp.embedding.length) {
      const embedding = JSON.stringify(sp.embedding);
      // A rename is the same voice: drop the voiceprint this meeting already stored for this
      // speaker (fixing a typo replaces the first name instead of keeping both).
      db.prepare('DELETE FROM voiceprints WHERE user_id=? AND meeting_id=? AND embedding=?').run(userId, m.id, embedding);
      db.prepare('INSERT INTO voiceprints(id,user_id,name,embedding,meeting_id,created_at) VALUES (?,?,?,?,?,?)')
        .run(newId('vp'), userId, name, embedding, m.id, now());
      const keep = (db.prepare('SELECT id FROM voiceprints WHERE user_id=? AND name=? ORDER BY created_at DESC, rowid DESC LIMIT 10').all(userId, name) as any[]).map((r) => r.id as string);
      if (keep.length) {
        db.prepare(`DELETE FROM voiceprints WHERE user_id=? AND name=? AND id NOT IN (${keep.map(() => '?').join(',')})`).run(userId, name, ...keep);
      }
    }
    // The notes are indexed with "Speaker 2" style placeholders: re-index so the new name is findable.
    indexMeeting(m.id);
    // The Doc already in Drive still has the old names: bump the rename counter, mark it dirty.
    db.prepare('UPDATE meetings SET doc_rev=doc_rev+1, doc_dirty=1 WHERE id=?').run(m.id);
  })();
  scheduleDocRefresh(m.id);
  hub.emit(userId, { type: 'meetings' });
  const fresh = db.prepare('SELECT * FROM meetings WHERE id=?').get(m.id) as any;
  return c.json({ meeting: toDetail(fresh) });
});

meetingsApi.post('/meetings/:id/retry', (c) => {
  const userId = c.get('user').id;
  const m = ownMeeting(userId, c.req.param('id'));
  if (!m) return c.json({ error: 'not found' }, 404);
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  if (m.status !== 'failed') return c.json({ error: 'not failed' }, 409);
  const step = (m.failed_step ?? 'queued') as MeetingStatus;
  if (step === 'queued' || step === 'transcribing') {
    const dir = path.join(env.meetingsDir, m.id);
    const present = ['mic.wav', 'remote.wav', 'transcript.json'].some((f) => fs.existsSync(path.join(dir, f)));
    if (!present) return c.json({ error: 'audio deleted' }, 409);
  }
  db.prepare("UPDATE meetings SET status=?, attempts=0, error=NULL, failed_step=NULL, updated_at=? WHERE id=?").run(step, now(), m.id);
  hub.emit(userId, { type: 'meetings' });
  kickMeetings();
  return c.json({ ok: true });
});

meetingsApi.delete('/meetings/:id', (c) => {
  const userId = c.get('user').id;
  const m = ownMeeting(userId, c.req.param('id'));
  if (!m) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM meetings WHERE id=?').run(m.id);
  fs.rmSync(path.join(env.meetingsDir, m.id), { recursive: true, force: true });
  cancelDocRefresh(m.id);
  hub.emit(userId, { type: 'meetings' });
  return c.json({ ok: true });
});
