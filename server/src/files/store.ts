import fs from 'node:fs';
import path from 'node:path';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId, sha256 } from '../lib/ids.js';
import type { FilePart, FileStatus, FileInfo } from '../types.js';
import { enqueueExtraction } from './jobs.js';

export interface Assignment { botId: string; channelBotId: string | null; taskId: string | null }

export interface FilePage {
  id: string;
  name: string;
  /** The requested part. */
  ord: number;
  /** How many parts the file has. */
  parts: number;
  label: string;
  status: FilePart['status'];
  note: string;
  text: string;
  nextOffset: number | null;
}

type FileRow = {
  id: string;
  name: string;
  mime: string;
  size: number;
  status: FileStatus;
  kind: 'upload' | 'result';
  channel_bot_id: string | null;
  bot_id: string | null;
  task_id: string | null;
  assigned_at: number | null;
  sha256: string;
  created_at: number;
};

db.exec(`
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_bot_id TEXT, bot_id TEXT, task_id TEXT,
  assigned_at INTEGER,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('upload','result')),
  status TEXT NOT NULL CHECK (status IN ('processing','ready','partial','unreadable')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS file_parts (
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL, note TEXT NOT NULL,
  PRIMARY KEY (file_id, ord)
);`);

db.exec(`
CREATE TRIGGER IF NOT EXISTS files_bots_delete AFTER DELETE ON bots
BEGIN
  UPDATE files SET bot_id = NULL WHERE bot_id = OLD.id;
END;`);
db.exec(`
CREATE TRIGGER IF NOT EXISTS files_tasks_delete AFTER DELETE ON tasks
BEGIN
  UPDATE files SET task_id = NULL WHERE task_id = OLD.id;
END;`);

/** Absolute path of the stored bytes for a file id: filesDir/<id>. The user's file name is never
 *  part of a path. */
export function filePath(id: string): string {
  return path.join(env.filesDir, id);
}

const cleanName = (name: string): string => {
  const base = (name ?? '')
    .split(/[/\\]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  let out = base.slice(0, 200);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out.trim() || 'file';
};

const summarize = (status: FileStatus, parts: { status: FilePart['status'] }[]): string => {
  if (status === 'processing') return 'Reading…';
  let ok = 0;
  let unclear = 0;
  let skipped = 0;
  for (const p of parts) {
    if (p.status === 'ok') ok++;
    else if (p.status === 'unclear') unclear++;
    else skipped++;
  }
  return `${ok} read, ${unclear} unclear, ${skipped} skipped`;
};

const infoOf = (r: FileRow, parts: { ord: number; label: string; kind: FilePart['kind']; status: FilePart['status']; note: string }[]): FileInfo => ({
  id: r.id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  status: r.status,
  summary: summarize(r.status, parts),
  kind: r.kind,
  botId: r.bot_id,
  taskId: r.task_id,
  createdAt: r.created_at,
  parts: parts.map((p) => ({ ord: p.ord, label: p.label, kind: p.kind, status: p.status, note: p.note })),
});

const rowInfo = (userId: string, id: string): FileInfo | null => {
  const r = db.prepare('SELECT * FROM files WHERE id=? AND user_id=?').get(id, userId) as FileRow | undefined;
  if (!r) return null;
  const parts = db.prepare('SELECT ord,label,kind,status,note FROM file_parts WHERE file_id=? ORDER BY ord').all(id) as any[];
  return infoOf(r, parts);
};

/** The user's file with its parts, or null when it is not theirs. */
export function getFile(userId: string, id: string): FileInfo | null {
  return rowInfo(userId, id);
}

export function createFile(input: {
  userId: string;
  name: string;
  mime: string;
  bytes: Buffer;
  kind: 'upload' | 'result';
  assign?: Assignment;
}): FileInfo {
  fs.mkdirSync(env.filesDir, { recursive: true });
  const id = newId('file');
  fs.writeFileSync(filePath(id), input.bytes);
  const t = now();
  const name = cleanName(input.name);
  // A result is always assigned; an upload with an assign starts assigned too. Unassigned uploads
  // keep assigned_at NULL, which is what cleanup uses.
  const assign = input.assign;
  const assigned = input.kind === 'result' || !!assign;
  const botId = assign?.botId ?? null;
  const channelBotId = assign?.channelBotId ?? null;
  const taskId = assign?.taskId ?? null;
  db.prepare(
    'INSERT INTO files (id,user_id,channel_bot_id,bot_id,task_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, input.userId, channelBotId, botId, taskId, assigned ? t : null, name, input.mime, input.bytes.length, sha256(input.bytes), input.kind, 'processing', t);
  return rowInfo(input.userId, id)!;
}

/** First use assigns the file itself, even into a channel scope. A later use in the same channel
 *  scope returns the same id, keeping its bot and filling a null bot/task without resetting
 *  assigned_at; in another scope it copies row, bytes and parts, queues the copy when the row is
 *  still processing, and returns the new id. Null when the file is not the user's. */
export function assignFile(userId: string, id: string, to: Assignment): string | null {
  /** The copy's id when the copied row is still processing: it joins the queue after the commit. */
  let processingCopy: string | null = null;
  const assignedId = db.transaction((): string | null => {
    const r = db.prepare('SELECT * FROM files WHERE id=? AND user_id=?').get(id, userId) as FileRow | undefined;
    if (!r) return null;
    const t = now();
    if (r.assigned_at == null) {
      db.prepare('UPDATE files SET assigned_at=?, channel_bot_id=?, bot_id=?, task_id=? WHERE id=?').run(t, to.channelBotId, to.botId, to.taskId, id);
      return id;
    }
    const sameScope = r.channel_bot_id === to.channelBotId;
    if (sameScope) {
      db.prepare('UPDATE files SET bot_id=COALESCE(bot_id,?), task_id=COALESCE(task_id,?) WHERE id=?').run(to.botId, to.taskId, id);
      return id;
    }
    const newIdStr = newId('file');
    fs.mkdirSync(env.filesDir, { recursive: true });
    fs.copyFileSync(filePath(id), filePath(newIdStr));
    db.prepare(
      'INSERT INTO files (id,user_id,channel_bot_id,bot_id,task_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(newIdStr, userId, to.channelBotId, to.botId, to.taskId, t, r.name, r.mime, r.size, r.sha256, r.kind, r.status, r.created_at);
    db.prepare('INSERT INTO file_parts (file_id,ord,label,kind,text,status,note) SELECT ?,ord,label,kind,text,status,note FROM file_parts WHERE file_id=?').run(newIdStr, id);
    if (r.status === 'processing') processingCopy = newIdStr;
    return newIdStr;
  })();
  // The copy keeps the source's status, so a copy of a row still being read would show "Reading…"
  // until a restart re-queues it. Queue it like a fresh upload; the call stays inside the function
  // because jobs.ts imports this module (an import cycle), so nothing may run at module top level.
  if (processingCopy) enqueueExtraction(processingCopy);
  return assignedId;
}

/** Characters of one page of text per readParts call. */
const PAGE_CHARS = 12_000;

/** For bots: only assigned files whose channel_bot_id IS `scope` (null = main chat). Pages
 *  `PAGE_CHARS` characters of part `part` (default 0) from `offset`, never splitting a surrogate
 *  pair. Null when the file is not assigned, not the user's, in another scope, has no parts, or the
 *  part is missing. */
export function readParts(userId: string, scope: string | null, id: string, part = 0, offset = 0): FilePage | null {
  const r = db
    .prepare('SELECT * FROM files WHERE id=? AND user_id=? AND assigned_at IS NOT NULL AND channel_bot_id IS ?')
    .get(id, userId, scope) as FileRow | undefined;
  if (!r) return null;
  const parts = db.prepare('SELECT * FROM file_parts WHERE file_id=? ORDER BY ord').all(id) as any[];
  if (!parts.length) return null;
  const base = { id: r.id, name: r.name, parts: parts.length, nextOffset: null as number | null };
  const target = parts.find((p) => p.ord === part);
  if (!target) return null;
  let start = Math.max(0, Math.trunc(offset));
  if (start > target.text.length) start = target.text.length;
  let end = Math.min(target.text.length, start + PAGE_CHARS);
  // Never cut a surrogate pair in half.
  if (end < target.text.length && target.text.charCodeAt(end - 1) >= 0xd800 && target.text.charCodeAt(end - 1) <= 0xdbff) end--;
  const text = target.text.slice(start, end);
  return { ...base, ord: part, label: target.label, status: target.status, note: target.note, text, nextOffset: end < target.text.length ? end : null };
}

/** One transaction: replace all parts and set status. False when the file is gone. */
export function replaceParts(id: string, status: FileStatus, parts: FilePart[]): boolean {
  return db.transaction((): boolean => {
    if (!db.prepare('SELECT 1 FROM files WHERE id=?').get(id)) return false;
    db.prepare('DELETE FROM file_parts WHERE file_id=?').run(id);
    const ins = db.prepare('INSERT INTO file_parts (file_id,ord,label,kind,text,status,note) VALUES (?,?,?,?,?,?,?)');
    for (const p of parts) ins.run(id, p.ord, p.label, p.kind, p.text, p.status, p.note);
    db.prepare('UPDATE files SET status=? WHERE id=?').run(status, id);
    return true;
  })();
}

const unlinkBytes = (id: string): void => {
  try {
    fs.unlinkSync(filePath(id));
  } catch {
    // The bytes may already be gone; the row is the source of truth.
  }
};

export function deleteFile(userId: string, id: string): boolean {
  const r = db.prepare('SELECT 1 FROM files WHERE id=? AND user_id=?').get(id, userId);
  if (!r) return false;
  db.prepare('DELETE FROM files WHERE id=?').run(id);
  unlinkBytes(id);
  return true;
}

/** Deletes rows and bytes where assigned_at IS NULL and created_at is older than at - 24 h, plus
 *  byte files older than that with no row. Returns the number of rows deleted. */
export function cleanupUnassigned(at: number): number {
  const cutoff = at - 24 * 3600 * 1000;
  const stale = db.prepare('SELECT id FROM files WHERE assigned_at IS NULL AND created_at < ?').all(cutoff) as { id: string }[];
  const ids = stale.map((s) => s.id);
  if (ids.length) {
    db.transaction(() => {
      const del = db.prepare('DELETE FROM file_parts WHERE file_id=?');
      for (const fid of ids) del.run(fid);
      for (const fid of ids) db.prepare('DELETE FROM files WHERE id=?').run(fid);
    })();
  }
  for (const s of stale) unlinkBytes(s.id);
  const rows = ids.length;
  let orphans = 0;
  try {
    for (const entry of fs.readdirSync(env.filesDir)) {
      const p = path.join(env.filesDir, entry);
      const st = fs.lstatSync(p);
      if (!st.isFile() || !/^file_[A-Za-z0-9_-]{12}$/.test(entry)) continue;
      if (st.mtimeMs >= cutoff) continue;
      if (db.prepare('SELECT 1 FROM files WHERE id=?').get(entry)) continue;
      fs.unlinkSync(p);
      orphans++;
    }
  } catch {
    // A missing filesDir simply has nothing to sweep.
  }
  return rows + orphans;
}

export function startFileCleanup(): void {
  const sweep = () => {
    try {
      cleanupUnassigned(now());
    } catch (e: any) {
      console.warn(`[files] cleanup: ${e?.message ?? e}`);
    }
  };
  sweep();
  const timer = setInterval(sweep, 3600 * 1000);
  timer.unref();
}