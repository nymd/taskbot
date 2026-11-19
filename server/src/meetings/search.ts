import { db, now } from '../db.js';
import { env } from '../env.js';
import { ftsQuery } from '../agent/history-search.js';
import { displayName, formatTime, withSpeakerNames } from './transcript.js';
import type { MeetingNotes, MeetingSegment } from '../types.js';

/**
 * Search over the meetings the user recorded: every speaker run of the transcript and every
 * notes item lives as one row in meeting_text, mirrored into meeting_text_fts.
 */

export interface MeetingHit {
  ref: string;
  meetingId: string;
  meeting: string;
  date: string;
  who: string;
  snippet: string;
}

export interface MeetingRead {
  meeting: string;
  date: string;
  docUrl: string | null;
  text: string;
  next?: string;
}

const SNIPPET_CHARS = 200;
const READ_LINES = 60;
const PAIR_SQL_LIMIT = 400;

function userNameOf(userId: string): string {
  const u = db.prepare('SELECT name, email FROM users WHERE id=?').get(userId) as any;
  const name = (u?.name ?? '').trim();
  return name || String(u?.email ?? '').split('@')[0];
}

function dayOf(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function parseSpeakers(raw: unknown): Record<string, { name: string | null }> {
  try {
    const obj = JSON.parse(String(raw ?? '{}'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function limitOf(limit: number | undefined): number {
  let n = limit ?? 10;
  if (!Number.isFinite(n)) n = 10;
  else {
    n = Math.floor(n);
    if (n > 30) n = 30;
    if (n < 1) n = 1;
  }
  return n;
}

function aroundOf(around: number | undefined): number {
  let a = around ?? 8;
  if (!Number.isFinite(a)) a = 8;
  else {
    a = Math.floor(a);
    if (a < 1) a = 1;
    if (a > 30) a = 30;
  }
  return a;
}

// ---------- indexing ----------

/** Rebuild one meeting's index rows: transcript runs, then the notes items. */
export function indexMeeting(meetingId: string): number {
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(meetingId) as any;
  if (!m) return 0;
  const userId = m.user_id as string;
  const userName = userNameOf(userId);
  let segments: MeetingSegment[] = [];
  try {
    const parsed = JSON.parse(m.segments ?? '[]');
    if (Array.isArray(parsed)) segments = parsed as MeetingSegment[];
  } catch {
    segments = [];
  }
  const speakers = parseSpeakers(m.speakers);

  const rows: { kind: 'line' | 'notes'; ord: number; speaker: string; at: number | null; text: string }[] = [];
  let i = 0;
  let lineOrd = 0;
  while (i < segments.length) {
    let j = i;
    while (j + 1 < segments.length && segments[j + 1].speaker === segments[i].speaker) j++;
    const run = segments.slice(i, j + 1);
    const text = run.map((s) => String(s?.text ?? '').trim()).filter((t) => t !== '').join(' ');
    if (text !== '') {
      const start = Number(run[0]?.start);
      rows.push({ kind: 'line', ord: lineOrd++, speaker: String(run[0]?.speaker ?? ''), at: Number.isFinite(start) ? start : 0, text });
    }
    i = j + 1;
  }

  if (m.notes) {
    let notes: MeetingNotes | null = null;
    try {
      notes = JSON.parse(m.notes) as MeetingNotes;
    } catch {
      notes = null;
    }
    if (notes) {
      const named = withSpeakerNames(notes, speakers, userName);
      const pair = (a: string, b: string) => {
        const x = String(a ?? '').trim();
        const y = String(b ?? '').trim();
        return x ? `${x}: ${y}` : y;
      };
      const items: string[] = [
        String(named.headline ?? '').trim(),
        String(named.summary ?? '').trim(),
        ...(named.decisions ?? []).map((d) => String(d ?? '').trim()),
        ...(named.facts ?? []).map((f) => String(f ?? '').trim()),
        ...(named.actionItems ?? []).map((a) => pair(a.owner, a.task)),
        ...(named.mentions ?? []).map((mt) => pair(mt.name, mt.said)),
      ];
      let notesOrd = 0;
      for (const text of items) if (text !== '') rows.push({ kind: 'notes', ord: notesOrd++, speaker: '', at: null, text });
    }
  }

  const write = db.transaction(() => {
    db.prepare('DELETE FROM meeting_text WHERE meeting_id=?').run(meetingId);
    const ins = db.prepare('INSERT INTO meeting_text(meeting_id,user_id,kind,ord,speaker,at,text) VALUES (?,?,?,?,?,?,?)');
    for (const r of rows) ins.run(meetingId, userId, r.kind, r.ord, r.speaker, r.at, r.text);
    db.prepare('UPDATE meetings SET indexed_at=? WHERE id=?').run(now(), meetingId);
  });
  write();
  return rows.length;
}

/** Index every finished meeting that was never indexed (meetings recorded before the index existed). */
export function backfillMeetingIndex(): number {
  const ids = (db.prepare("SELECT id FROM meetings WHERE status='done' AND indexed_at IS NULL").all() as any[]).map((r) => r.id as string);
  let done = 0;
  for (const id of ids) {
    try {
      indexMeeting(id);
      done++;
    } catch (e: any) {
      console.warn(`[meetings] index ${id}: ${e?.message ?? e}`);
    }
  }
  return done;
}

// ---------- search ----------

/** (meeting, label) pairs of this user whose display name contains the speaker word. */
function speakerPairs(userId: string, word: string): { meeting_id: string; speaker: string }[] {
  const userName = userNameOf(userId);
  const out: { meeting_id: string; speaker: string }[] = [];
  for (const m of db.prepare('SELECT id, speakers FROM meetings WHERE user_id=?').all(userId) as any[]) {
    const speakers = parseSpeakers(m.speakers);
    for (const label of new Set([...Object.keys(speakers), 'me'])) {
      if (displayName(label, speakers, userName).toLowerCase().includes(word)) out.push({ meeting_id: m.id, speaker: label });
    }
  }
  return out;
}

function toHit(r: any, userName: string): MeetingHit {
  const line = r.kind === 'line';
  return {
    ref: `${line ? 'ml' : 'mn'}:${r.meeting_id}:${r.ord}`,
    meetingId: r.meeting_id,
    meeting: r.title,
    date: dayOf(r.started_at),
    who: line ? displayName(r.speaker, parseSpeakers(r.speakers), userName) : 'notes',
    snippet: r.snippet,
  };
}

function ftsMeetings(userId: string, match: string, pairs: { meeting_id: string; speaker: string }[] | null, after: number | undefined, before: number | undefined, limit: number, userName: string): MeetingHit[] {
  const where = ['meeting_text_fts MATCH ?', 'm.user_id = ?'];
  const params: any[] = [match, userId];
  const inSql = pairs !== null && pairs.length <= PAIR_SQL_LIMIT;
  const inJs = pairs !== null && pairs.length > PAIR_SQL_LIMIT;
  if (pairs) {
    where.push("mt.kind = 'line'");
    if (inSql) {
      where.push(`(mt.meeting_id, mt.speaker) IN (VALUES ${pairs.map(() => '(?,?)').join(',')})`);
      for (const p of pairs) params.push(p.meeting_id, p.speaker);
    }
  }
  if (after !== undefined) {
    where.push('m.started_at >= ?');
    params.push(after);
  }
  if (before !== undefined) {
    where.push('m.started_at <= ?');
    params.push(before);
  }
  if (!inJs) params.push(limit);
  const rows = db
    .prepare(
      `SELECT mt.meeting_id AS meeting_id, mt.kind AS kind, mt.ord AS ord, mt.speaker AS speaker,
              m.title AS title, m.started_at AS started_at, m.speakers AS speakers,
              bm25(meeting_text_fts) AS rank, snippet(meeting_text_fts, 0, '[', ']', '…', 24) AS snippet
       FROM meeting_text_fts
       JOIN meeting_text mt ON mt.id = meeting_text_fts.rowid
       JOIN meetings m ON m.id = mt.meeting_id
       WHERE ${where.join(' AND ')}
       ORDER BY rank, m.started_at DESC
       ${inJs ? '' : 'LIMIT ?'}`
    )
    .all(...params) as any[];
  let kept = rows;
  if (inJs) {
    const set = new Set((pairs as { meeting_id: string; speaker: string }[]).map((p) => `${p.meeting_id}\u0000${p.speaker}`));
    kept = rows.filter((r) => set.has(`${r.meeting_id}\u0000${r.speaker}`)).slice(0, limit);
  }
  return kept.map((r) => toHit(r, userName));
}

/** Dates and/or speaker only: one hit per meeting, newest first. */
function browseMeetings(userId: string, pairs: { meeting_id: string; speaker: string }[] | null, after: number | undefined, before: number | undefined, limit: number, userName: string): MeetingHit[] {
  const where = ['m.user_id = ?'];
  const params: any[] = [userId];
  const inSql = pairs !== null && pairs.length <= PAIR_SQL_LIMIT;
  const inJs = pairs !== null && pairs.length > PAIR_SQL_LIMIT;
  if (after !== undefined) {
    where.push('m.started_at >= ?');
    params.push(after);
  }
  if (before !== undefined) {
    where.push('m.started_at <= ?');
    params.push(before);
  }
  if (pairs) {
    if (inSql) {
      where.push(`EXISTS (SELECT 1 FROM meeting_text mt WHERE mt.meeting_id = m.id AND mt.kind = 'line' AND (mt.meeting_id, mt.speaker) IN (VALUES ${pairs.map(() => '(?,?)').join(',')}))`);
      for (const p of pairs) params.push(p.meeting_id, p.speaker);
    } else {
      where.push(`EXISTS (SELECT 1 FROM meeting_text mt WHERE mt.meeting_id = m.id AND mt.kind = 'line')`);
    }
  }
  if (!inJs) params.push(limit);
  const meetings = db.prepare(`SELECT m.* FROM meetings m WHERE ${where.join(' AND ')} ORDER BY m.started_at DESC${inJs ? '' : ' LIMIT ?'}`).all(...params) as any[];
  const hits: MeetingHit[] = [];
  for (const m of meetings) {
    const speakers = parseSpeakers(m.speakers);
    if (pairs) {
      const labels = [...new Set(pairs.filter((p) => p.meeting_id === m.id).map((p) => p.speaker))];
      if (labels.length === 0) continue;
      const line = db
        .prepare(`SELECT ord, speaker, text FROM meeting_text WHERE meeting_id=? AND kind='line' AND speaker IN (${labels.map(() => '?').join(',')}) ORDER BY ord LIMIT 1`)
        .get(m.id, ...labels) as any;
      if (!line) continue;
      hits.push({ ref: `ml:${m.id}:${line.ord}`, meetingId: m.id, meeting: m.title, date: dayOf(m.started_at), who: displayName(line.speaker, speakers, userName), snippet: String(line.text) });
      continue;
    }
    let notes: MeetingNotes | null = null;
    try {
      notes = m.notes ? (JSON.parse(m.notes) as MeetingNotes) : null;
    } catch {
      notes = null;
    }
    const named = notes ? withSpeakerNames(notes, speakers, userName) : null;
    const headline = String(named?.headline ?? '').trim();
    const summary = String(named?.summary ?? '').slice(0, SNIPPET_CHARS);
    hits.push({ ref: `mn:${m.id}:0`, meetingId: m.id, meeting: m.title, date: dayOf(m.started_at), who: 'notes', snippet: headline ? `${headline} — ${summary}` : summary });
  }
  return inJs ? hits.slice(0, limit) : hits;
}

export function searchMeetings(userId: string, opts: { query?: string; speaker?: string; after?: number; before?: number; limit?: number }): MeetingHit[] {
  const limit = limitOf(opts.limit);
  const userName = userNameOf(userId);
  let speakerWord = String(opts.speaker ?? '').trim().toLowerCase();
  if (speakerWord.length < 2) speakerWord = '';
  const hasTime = opts.after !== undefined || opts.before !== undefined;
  const andQ = ftsQuery(opts.query ?? '', 'and');

  if (andQ === null) {
    if (!hasTime && speakerWord === '') throw new Error('Give words to search for, a speaker, or a time range.');
    const pairs = speakerWord === '' ? null : speakerPairs(userId, speakerWord);
    if (pairs && pairs.length === 0) return [];
    return browseMeetings(userId, pairs, opts.after, opts.before, limit, userName);
  }

  const pairs = speakerWord === '' ? null : speakerPairs(userId, speakerWord);
  if (pairs && pairs.length === 0) return [];
  let hits = ftsMeetings(userId, andQ, pairs, opts.after, opts.before, limit, userName);
  if (hits.length === 0) {
    const orQ = ftsQuery(opts.query ?? '', 'or');
    if (orQ) hits = ftsMeetings(userId, orQ, pairs, opts.after, opts.before, limit, userName);
  }
  return hits;
}

// ---------- reading ----------

function lineRows(meetingId: string): any[] {
  return db.prepare("SELECT ord, speaker, at, text FROM meeting_text WHERE meeting_id=? AND kind='line' ORDER BY ord").all(meetingId) as any[];
}

function lineText(r: any, speakers: Record<string, { name: string | null }>, userName: string): string {
  return `[${formatTime(Number(r.at) || 0)}] ${displayName(r.speaker, speakers, userName)}: ${r.text}`;
}

function notesBlocks(notes: MeetingNotes): string[] {
  const blocks: string[] = [];
  const headline = String(notes.headline ?? '').trim();
  if (headline) blocks.push(`## Headline\n${headline}`);
  const summary = String(notes.summary ?? '').trim();
  if (summary) blocks.push(`## Summary\n${summary}`);
  const decisions = (notes.decisions ?? []).map((d) => String(d ?? '').trim()).filter((d) => d !== '');
  if (decisions.length) blocks.push(`## Decisions\n${decisions.map((d) => `- ${d}`).join('\n')}`);
  const items = (notes.actionItems ?? []).filter((a) => String(a.owner ?? '').trim() || String(a.task ?? '').trim());
  if (items.length) blocks.push(`## Action items\n${items.map((a) => `- **${a.owner}**: ${a.task}${a.due ? ` (due ${a.due})` : ''}`).join('\n')}`);
  const facts = (notes.facts ?? []).map((f) => String(f ?? '').trim()).filter((f) => f !== '');
  if (facts.length) blocks.push(`## Facts\n${facts.map((f) => `- ${f}`).join('\n')}`);
  const mentions = notes.mentions ?? [];
  if (mentions.length) blocks.push(`## Tools and sites\n${mentions.map((mt) => (mt.url ? `- ${mt.name} (${mt.url}) – ${mt.said}` : `- ${mt.name} – ${mt.said}`)).join('\n')}`);
  return blocks;
}

function readNotes(m: any, userName: string): MeetingRead {
  const speakers = parseSpeakers(m.speakers);
  let notes: MeetingNotes | null = null;
  try {
    notes = m.notes ? (JSON.parse(m.notes) as MeetingNotes) : null;
  } catch {
    notes = null;
  }
  const blocks = notes ? notesBlocks(withSpeakerNames(notes, speakers, userName)) : [];
  const rows = lineRows(m.id);
  const shown = rows.slice(0, READ_LINES);
  blocks.push(`## Transcript\n${shown.map((r) => lineText(r, speakers, userName)).join('\n')}`);
  const out: MeetingRead = { meeting: m.title, date: dayOf(m.started_at), docUrl: m.doc_url ?? null, text: blocks.join('\n\n') + '\n' };
  if (rows.length > shown.length) out.next = `mp:${m.id}:${shown.length}`;
  return out;
}

function readAroundLine(m: any, ord: number, around: number, userName: string): MeetingRead | null {
  const speakers = parseSpeakers(m.speakers);
  const all = lineRows(m.id);
  const rows = all.filter((r) => r.ord >= ord - around && r.ord <= ord + around);
  if (rows.length === 0) return null;
  const text = rows.map((r) => `${r.ord === ord ? '>> ' : ''}${lineText(r, speakers, userName)}`).join('\n');
  const out: MeetingRead = { meeting: m.title, date: dayOf(m.started_at), docUrl: m.doc_url ?? null, text: text + '\n' };
  const after = all.find((r) => r.ord > ord + around);
  if (after) out.next = `ml:${m.id}:${after.ord}`;
  return out;
}

function readPage(m: any, start: number, userName: string): MeetingRead | null {
  const speakers = parseSpeakers(m.speakers);
  const all = lineRows(m.id);
  const rows = all.filter((r) => r.ord >= start && r.ord < start + READ_LINES);
  if (rows.length === 0) return null;
  const text = rows.map((r) => lineText(r, speakers, userName)).join('\n');
  const out: MeetingRead = { meeting: m.title, date: dayOf(m.started_at), docUrl: m.doc_url ?? null, text: `## Transcript\n${text}\n` };
  const after = all.find((r) => r.ord >= start + READ_LINES);
  if (after) out.next = `mp:${m.id}:${after.ord}`;
  return out;
}

export function readMeeting(userId: string, opts: { ref?: string; meetingId?: string; around?: number }): MeetingRead | null {
  const userName = userNameOf(userId);
  const ref = opts.ref === undefined || opts.ref === null ? '' : String(opts.ref).trim();
  if (ref !== '') {
    const m = /^(ml|mn|mp):([^:]+):(\d+)$/.exec(ref);
    if (!m) return null;
    const meeting = db.prepare('SELECT * FROM meetings WHERE id=? AND user_id=?').get(m[2], userId) as any;
    if (!meeting) return null;
    if (m[1] === 'ml') return readAroundLine(meeting, Number(m[3]), aroundOf(opts.around), userName);
    if (m[1] === 'mp') return readPage(meeting, Number(m[3]), userName);
    return readNotes(meeting, userName);
  }
  const meetingId = opts.meetingId === undefined || opts.meetingId === null ? '' : String(opts.meetingId).trim();
  if (meetingId === '') return null;
  const meeting = db.prepare('SELECT * FROM meetings WHERE id=? AND user_id=?').get(meetingId, userId) as any;
  if (!meeting) return null;
  return readNotes(meeting, userName);
}
