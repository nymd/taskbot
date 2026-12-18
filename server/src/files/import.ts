import { db } from '../db.js';
import { env } from '../env.js';
import { sha256 } from '../lib/ids.js';
import { computers } from '../desktop/provider.js';
import { channelScopeOrBroken } from '../channels.js';
import { isFullyPaused } from '../agent/origin.js';
import { openLoginWait } from '../login-waits.js';
import { createFile, replaceParts, filePath } from './store.js';
import { extract } from './extract.js';
import '../p2-schema.js';

/**
 * Copying files from a Bot's computer into the server Library: `keep_file` reads one absolute path
 * off the running box, and a library import walks <library dir>/<botId>. Every path reaches the
 * computer only through single-quote escaping, and every byte is verified against a sha256sum taken
 * on the computer before the row is written.
 */

export interface ImportBox {
  computerId: string;
  screenId?: string;
}

export type ReadResult = { ok: true; bytes: Buffer } | { ok: false; error: string };

/** Bytes of one chunk read off the computer per computer call. */
const CHUNK = 131_072;
/** Most files one importLibrary call stores. */
const MAX_IMPORTS = 50;
/** No new import starts once the call has run this long. */
const IMPORT_WINDOW_MS = 60_000;
/** Files one find may report; past this the rest count as remaining. */
const MAX_LISTED = 1000;

/** Where a Bot's Library lives on its computer. Test seam: real bash runs against a temp dir. */
let libraryDir = '/root/taskbot/files';

/** Test seam: point the Library directory elsewhere (used with real bash tests); null restores. */
export function setLibraryDirForTests(dir: string | null): void {
  libraryDir = dir ?? '/root/taskbot/files';
}

/** Single-quote escape: the only way any path enters a command. */
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

async function bash(computerId: string, screenId: string | undefined, command: string, timeoutSec = 30): Promise<{ exit_code: number; output: string }> {
  const r = await computers.bash(computerId, screenId, command, timeoutSec);
  return { exit_code: r.exit_code, output: r.output ?? '' };
}

/** The hex sha256 of a file on the computer, or null when it could not be read. The file is fed on
 *  stdin so a name with backslashes is never re-interpreted as escapes by the tool. */
async function remoteHash(computerId: string, screenId: string | undefined, path: string): Promise<string | null> {
  const r = await bash(computerId, screenId, `sha256sum < ${shq(path)}`, 15);
  if (r.exit_code !== 0) return null;
  const m = r.output.trim().match(/^([0-9a-fA-F]{64})/);
  return m ? m[1].toLowerCase() : null;
}

/** Copy one regular file off the running computer. The size is checked before the first byte is
 *  read; the total length and a sha256sum against what arrived are checked at the end. Errors are
 *  short and never carry a server path. */
export async function readComputerFile(computerId: string, screenId: string | undefined, path: string): Promise<ReadResult> {
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, error: 'The path must be absolute.' };
  // A NUL cannot cross the shell at all; a newline is rejected so the path stays one argument.
  if (/[\0\n]/.test(path)) return { ok: false, error: 'The path contains a control character.' };
  const q = shq(path);
  const size = await bash(computerId, screenId, `test -f ${q} && stat -L -c %s ${q}`, 20);
  if (size.exit_code !== 0) return { ok: false, error: 'No such file.' };
  const bytes = Number(size.output.trim());
  if (!Number.isInteger(bytes) || bytes < 0) return { ok: false, error: 'The file could not be read.' };
  const limit = env.fileMaxMb * 1024 * 1024;
  if (bytes > limit) return { ok: false, error: `The file is over the ${env.fileMaxMb} MB limit.` };
  const chunks: Buffer[] = [];
  let got = 0;
  // tail -c +N is 1-based: byte 1 of the file is N=1.
  let offset = 1;
  while (got < bytes) {
    const want = Math.min(CHUNK, bytes - got);
    const r = await bash(computerId, screenId, `tail -c +${offset} ${q} | head -c ${want} | base64 -w0`, 30);
    if (r.exit_code !== 0) return { ok: false, error: 'The file could not be read.' };
    const b64 = r.output.trim();
    if (!/^[0-9A-Za-z+/]*={0,2}$/.test(b64)) return { ok: false, error: 'The file could not be read.' };
    let buf: Buffer;
    try {
      buf = Buffer.from(b64, 'base64');
    } catch {
      return { ok: false, error: 'The file could not be read.' };
    }
    // A chunk of the wrong length means the file changed under the read.
    if (buf.length !== want) return { ok: false, error: 'The file changed while it was read.' };
    chunks.push(buf);
    got += buf.length;
    offset += buf.length;
  }
  const joined = Buffer.concat(chunks);
  const remote = await remoteHash(computerId, screenId, path);
  if (remote === null) return { ok: false, error: 'The file could not be read.' };
  if (remote !== sha256(joined)) return { ok: false, error: 'The file changed while it was read.' };
  return { ok: true, bytes: joined };
}

/** Store bytes read off a computer as one result file of the turn: create, write, extract, then
 *  replaceParts. An extraction that throws still leaves one skipped part, so no row stays
 *  `processing`. Returns the file id. */
export async function storeComputerFile(input: {
  userId: string;
  name: string;
  bytes: Buffer;
  botId: string;
  channelBotId: string | null;
  taskId: string | null;
}): Promise<string> {
  const file = createFile({
    userId: input.userId,
    name: input.name,
    mime: 'application/octet-stream',
    bytes: input.bytes,
    kind: 'result',
    assign: { botId: input.botId, channelBotId: input.channelBotId, taskId: input.taskId },
  });
  try {
    const res = await extract(filePath(file.id), input.name, AbortSignal.timeout(30_000));
    replaceParts(file.id, res.status, res.parts);
  } catch {
    replaceParts(file.id, 'unreadable', [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'This file could not be read.' }]);
  }
  return file.id;
}

/** Whether a hash belongs to a file the user already has in the same channel scope: an assigned
 *  row (the dedupe base) of this user and scope. */
function knownInScope(userId: string, scope: string | null, hash: string): boolean {
  const row = db
    .prepare('SELECT 1 FROM files WHERE user_id=? AND assigned_at IS NOT NULL AND channel_bot_id IS ? AND sha256=? LIMIT 1')
    .get(userId, scope, hash);
  return !!row;
}

/** Copy the regular files of the bot's Library directory (three levels deep) into the Library.
 *  Skips files whose hash the user already has in this channel scope, files over the size limit
 *  and files that fail to read; stores at most 50 per call and starts no new one after 60 s. A full
 *  pause or an open sign-in wait that starts mid-run stops the import too, and a failing find is an
 *  error, not zero results.
 *  `remaining` counts the files neither attempted nor skipped, past the 1000 the find lists. */
export async function importLibrary(userId: string, botId: string, box: ImportBox): Promise<{ imported: number; skipped: number; remaining: number }> {
  if (!/^[A-Za-z0-9_-]+$/.test(botId)) throw new Error('bad bot id');
  const dir = `${libraryDir}/${botId}`;
  // The number of files in the Library directory and find's own exit status: a failing find is an
  // error, not zero results. The count feeds `remaining` for the files past the listed ones.
  const counted = await bash(
    box.computerId,
    box.screenId,
    `find ${shq(dir)} -maxdepth 3 -type f -printf x 2>/dev/null | wc -c; printf 'RC=%d\\n' "\${PIPESTATUS[0]}"`,
    30,
  );
  const cm = counted.output.match(/^(\d+)\nRC=(\d+)/);
  if (!cm || cm[2] !== '0') throw new Error('the library directory could not be listed');
  const totalFiles = Number(cm[1]);
  const listed = await bash(box.computerId, box.screenId, `find ${shq(dir)} -maxdepth 3 -type f -printf '%s\\t%P\\0' 2>/dev/null | head -z -n ${MAX_LISTED}`, 30);
  const entries: { size: number; name: string }[] = [];
  for (const rec of listed.output.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const size = Number(rec.slice(0, tab));
    const name = rec.slice(tab + 1);
    if (!Number.isInteger(size) || size < 0 || !name) continue;
    // A find name is relative; drop anything with a .. segment.
    if (name.split('/').includes('..')) continue;
    entries.push({ size, name });
  }
  // The channel scope the stored rows belong to: the bot's channel thread, or null for the main
  // scope. A broken parent chain (undefined) is an error: the rows would land in no scope at all.
  const scope = channelScopeOrBroken(botId);
  if (scope === undefined) throw new Error('the bot has no channel scope: a parent row is missing');
  const started = Date.now();
  const seen = new Set<string>();
  let imported = 0;
  let skipped = 0;
  for (const e of entries) {
    if (imported >= MAX_IMPORTS) break;
    if (Date.now() - started > IMPORT_WINDOW_MS) break;
    // A pause or a sign-in wait that opened during the import stops it here; the files not yet
    // attempted stay in `remaining`.
    if (isFullyPaused(userId) || openLoginWait(userId)) break;
    // A listed size over the limit is skipped before the computer is touched again; the read
    // checks the size again itself.
    if (e.size > env.fileMaxMb * 1024 * 1024) {
      skipped++;
      continue;
    }
    const hash = await remoteHash(box.computerId, box.screenId, `${dir}/${e.name}`);
    // Unreadable or already held in this scope: skipped.
    if (hash === null || seen.has(hash) || knownInScope(userId, scope, hash)) {
      skipped++;
      continue;
    }
    const read = await readComputerFile(box.computerId, box.screenId, `${dir}/${e.name}`);
    if (!read.ok) {
      skipped++;
      continue;
    }
    await storeComputerFile({
      userId,
      name: e.name.split('/').pop() ?? 'file',
      bytes: read.bytes,
      botId,
      channelBotId: scope,
      // A library import is never assigned to a task: the row carries the bot and the scope only.
      taskId: null,
    });
    imported++;
    seen.add(hash);
  }
  return { imported, skipped, remaining: Math.max(0, totalFiles - imported - skipped) };
}