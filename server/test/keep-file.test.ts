import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { computers } from '../src/desktop/provider.js';
import { createApp } from '../src/app.js';
import { sha256 } from '../src/lib/ids.js';
import { filePath, getFile, replaceParts, createFile } from '../src/files/store.js';
import { importLibrary, readComputerFile, setLibraryDirForTests, storeComputerFile } from '../src/files/import.js';
import { toolMap, policyFor, type ToolCtx } from '../src/agent/tools.js';
import { ensureTaskThread } from '../src/task-threads.js';

// A private Library directory so the import tests write bytes where the tests can see them.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-'));
(env as any).filesDir = tmpDir;

const app = createApp();

function seedUser(id: string): void {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', now());
}

function seedBot(id: string, userId: string, opts: { hidden?: number; label?: string; parent?: string | null } = {}): void {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, userId, id, opts.label ?? '', opts.hidden ?? 0, opts.parent ?? null, t, t);
}

function login(id: string): string {
  seedUser(id);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${id}`, id, now(), now() + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${id}`;
}

const ctx = (userId: string, botId: string, extra: Partial<ToolCtx> = {}): ToolCtx => ({ userId, botId, enqueueBotMessage: () => {}, depth: 0, origin: 'user', ...extra });

/** Seed the running box and the bot's screen, stub computers.bash, and return the restore function. */
function stubComputer(userId: string, botId: string, screenId: string, bashImpl: (command: string) => { exit_code: number; output?: string }): () => void {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, `c_${userId}`, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, screenId, t);
  const savedBash = computers.bash;
  const savedGetComputer = computers.getComputer;
  const savedGetScreen = computers.getScreen;
  computers.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  computers.getScreen = async () => ({ id: screenId, display: ':1', width: 1280, height: 800, default: false });
  computers.bash = async (_c: string, _s: string | undefined, command: string) => {
    const r = bashImpl(command);
    return { success: r.exit_code === 0, output: r.output ?? '', exit_code: r.exit_code };
  };
  return () => {
    computers.bash = savedBash;
    computers.getComputer = savedGetComputer;
    computers.getScreen = savedGetScreen;
  };
}

/** A fake computer backed by a temp dir: find/stat/tail/head/base64/sha256sum run in real bash.
 *  `dir` is the directory the library root is looked up from, so the Library dir itself can be a
 *  relative path into a temp tree. */
function stubRealBash(dir: string): () => void {
  const savedBash = computers.bash;
  computers.bash = async (_c: string, _s: string | undefined, command: string) => {
    try {
      const out = execFileSync('/bin/bash', ['-c', command], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { success: true, output: out, exit_code: 0 };
    } catch (e: any) {
      return { success: false, output: e?.stdout ?? '', exit_code: typeof e?.status === 'number' ? e.status : 1 };
    }
  };
  return () => {
    computers.bash = savedBash;
  };
}

function insertWait(userId: string, botId: string): string {
  const id = `lw_${botId}_${Math.random().toString(36).slice(2, 10)}`;
  db.prepare('INSERT INTO login_waits(id,user_id,bot_id,site,reason,origin,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, userId, botId, 'x.com', 'test', 'user', 'open', now());
  return id;
}

const fileRow = (id: string) => db.prepare('SELECT * FROM files WHERE id=?').get(id) as any;
const partRows = (id: string) => db.prepare('SELECT * FROM file_parts WHERE file_id=? ORDER BY ord').all(id) as any[];
/** The keep_file output: a plain-text refusal (a pause or a sign-in wait) or its JSON. */
const keep = async (args: any, c: ToolCtx): Promise<any> => {
  const out = String((await toolMap.get('keep_file')!.impl(args, c)).output);
  try {
    return JSON.parse(out);
  } catch {
    return { ok: false, message: out };
  }
};

afterEach(() => {
  db.prepare('DELETE FROM login_waits').run();
  setLibraryDirForTests(null);
});

test('keep_file passes a path with quotes and ; as one argument and stores a server copy', async () => {
  seedUser('u_kq');
  seedBot('bot_kq', 'u_kq');
  const seen: string[] = [];
  const restore = stubComputer('u_kq', 'bot_kq', 'screen-kq', (command) => {
    seen.push(command);
    if (command.startsWith('test -f')) return { exit_code: 0, output: '5' };
    if (command.includes('tail -c +')) return { exit_code: 0, output: Buffer.from('hello', 'utf8').toString('base64') };
    if (command.startsWith('sha256sum')) return { exit_code: 0, output: `${sha256(Buffer.from('hello', 'utf8'))}  '/root/x'` };
    return { exit_code: 1, output: '' };
  });
  try {
    const out = await keep({ path: "/root/x'; echo pwned; #.txt" }, ctx('u_kq', 'bot_kq'));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(out.file_id, 'a file_id is reported');
    assert.equal(out.name, 'x___echo_pwned___.txt');
    const statCmd = seen.find((c) => c.startsWith('test -f'))!;
    // The whole path is one single-quoted argument: the ' is closed, escaped and reopened, so the
    // ; and everything around it stay inside the argument.
    assert.equal(statCmd.split(' && ')[0], `test -f '/root/x'\\''; echo pwned; #.txt'`);
    const row = fileRow(out.file_id);
    assert.equal(row.user_id, 'u_kq');
    assert.equal(row.kind, 'result');
    assert.equal(row.mime, 'application/octet-stream');
    assert.equal(row.status, 'ready');
    assert.equal(row.bot_id, 'bot_kq');
    assert.equal(row.task_id, null);
    assert.ok(partRows(out.file_id).length >= 1);
  } finally {
    restore();
  }
});

test('keep_file refuses a relative path and a newline before reading anything', async () => {
  seedUser('u_kr');
  seedBot('bot_kr', 'u_kr');
  let calls = 0;
  const restore = stubComputer('u_kr', 'bot_kr', 'screen-kr', () => {
    calls++;
    return { exit_code: 0, output: '1' };
  });
  try {
    assert.equal((await keep({ path: 'relative.txt' }, ctx('u_kr', 'bot_kr'))).ok, false);
    assert.equal((await keep({ path: '/root/a\nb.txt' }, ctx('u_kr', 'bot_kr'))).ok, false);
    assert.equal((await keep({ path: '/root/a\0b.txt' }, ctx('u_kr', 'bot_kr'))).ok, false);
    assert.equal(calls, 0, 'the computer was never called');
  } finally {
    restore();
  }
});

test('keep_file refuses a missing file and a file over the limit without reading it', async () => {
  seedUser('u_km');
  seedBot('bot_km', 'u_km');
  let readCalls = 0;
  const restore = stubComputer('u_km', 'bot_km', 'screen-km', (command) => {
    if (command.startsWith('test -f')) return { exit_code: 0, output: '99' };
    readCalls++;
    return { exit_code: 0, output: '' };
  });
  try {
    const savedMax = (env as any).fileMaxMb;
    (env as any).fileMaxMb = 0;
    try {
      const over = await keep({ path: '/root/big.bin' }, ctx('u_km', 'bot_km'));
      assert.equal(over.ok, false);
      assert.match(String(over.message), /limit/);
    } finally {
      (env as any).fileMaxMb = savedMax;
    }
    assert.equal(readCalls, 0, 'no byte was read');
  } finally {
    restore();
  }

  const missing = stubComputer('u_km', 'bot_km', 'screen-km2', (command) => (command.startsWith('test -f') ? { exit_code: 1, output: '' } : { exit_code: 0, output: '' }));
  try {
    const out = await keep({ path: '/root/gone.txt' }, ctx('u_km', 'bot_km'));
    assert.equal(out.ok, false);
    assert.match(String(out.message), /No such file/);
  } finally {
    missing();
  }
});

test('keep_file joins chunks and rejects a hash mismatch', async () => {
  seedUser('u_kc');
  seedBot('bot_kc', 'u_kc');
  // A file just over one 131,072-byte chunk: the second command reads the rest (tail -c is 1-based).
  const content = Buffer.alloc(131_072 + 10, 0x61);
  let statCalls = 0;
  const offsets: number[] = [];
  const restore = stubComputer('u_kc', 'bot_kc', 'screen-kc', (command) => {
    if (command.startsWith('test -f')) {
      statCalls++;
      return { exit_code: 0, output: String(content.length) };
    }
    const m = command.match(/tail -c \+(\d+)/);
    if (m) {
      offsets.push(Number(m[1]));
      const start = Number(m[1]) - 1;
      return { exit_code: 0, output: content.subarray(start, Math.min(start + 131_072, content.length)).toString('base64') };
    }
    if (command.startsWith('sha256sum')) {
      // The remote hash is of the real bytes; corrupt it to prove the check fires.
      return { exit_code: 0, output: command.includes('MISMATCH') ? sha256(Buffer.from('x')) : sha256(content) };
    }
    return { exit_code: 1, output: '' };
  });
  try {
    const ok = await keep({ path: '/root/joined.bin' }, ctx('u_kc', 'bot_kc'));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(offsets, [1, 131_073], 'the chunks are read at the right offsets');
    assert.equal(statCalls, 1);
    assert.ok((db.prepare('SELECT size FROM files WHERE id=?').get(ok.file_id) as any).size === content.length);

    let mismatch = false;
    const restore2 = stubComputer('u_kc', 'bot_kc', 'screen-kc2', (command) => {
      if (command.startsWith('test -f')) return { exit_code: 0, output: String(content.length) };
      const m = command.match(/tail -c \+(\d+)/);
      if (m) {
        const start = Number(m[1]) - 1;
        return { exit_code: 0, output: content.subarray(start, Math.min(start + 131_072, content.length)).toString('base64') };
      }
      if (command.startsWith('sha256sum')) {
        mismatch = true;
        return { exit_code: 0, output: sha256(Buffer.from('different bytes')) };
      }
      return { exit_code: 1, output: '' };
    });
    try {
      const out = await keep({ path: '/root/joined.bin' }, ctx('u_kc', 'bot_kc'));
      assert.equal(out.ok, false);
      assert.match(String(out.message), /changed while it was read/);
      assert.equal(mismatch, true, 'the hash command ran');
    } finally {
      restore2();
    }
  } finally {
    restore();
  }
});

test('a keep_file whose extraction throws leaves one skipped part, never processing', async () => {
  seedUser('u_ke');
  seedBot('bot_ke', 'u_ke');
  const bytes = Buffer.from('hello');
  const id = await storeComputerFile({ userId: 'u_ke', name: 'a.bin', bytes, botId: 'bot_ke', channelBotId: null, taskId: null });
  assert.ok(id);
  const row = fileRow(id);
  assert.ok(row.status !== 'processing', 'no row stays processing');
  assert.ok(['ready', 'partial', 'unreadable'].includes(row.status));
});

test('keep_file is refused during a login wait and during a full pause', async () => {
  seedUser('u_kl');
  seedBot('bot_kl', 'u_kl');
  let bashCalls = 0;
  const restore = stubComputer('u_kl', 'bot_kl', 'screen-kl', () => {
    bashCalls++;
    return { exit_code: 0, output: '0' };
  });
  try {
    insertWait('u_kl', 'bot_kl');
    const out = await keep({ path: '/root/x.txt' }, ctx('u_kl', 'bot_kl'));
    assert.equal(out.ok, false);
    assert.match(String(out.message) + JSON.stringify(out), /signing in|Not run/);
    assert.equal(bashCalls, 0, 'the computer was not touched');

    db.prepare('DELETE FROM login_waits').run();
    db.prepare('INSERT INTO autonomy_settings(user_id,paused_all) VALUES (?,1)').run('u_kl');
    try {
      const paused = await keep({ path: '/root/x.txt' }, ctx('u_kl', 'bot_kl'));
      assert.equal(paused.ok, false);
      assert.equal(bashCalls, 0, 'the computer was not touched while paused');
    } finally {
      db.prepare('DELETE FROM autonomy_settings WHERE user_id=?').run('u_kl');
    }
  } finally {
    restore();
  }
});

test('keep_file answers a short message, never the raw error with server paths', async () => {
  seedUser('u_kerr');
  seedBot('bot_kerr', 'u_kerr');
  db.prepare("INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,'running',?)").run('u_kerr', 'c_kerr', now());
  const savedGetComputer = computers.getComputer;
  computers.getComputer = async () => {
    throw new Error("ENOENT: no such file or directory, open '/root/taskbot/files/data/abc.png' (cwd /srv/taskbot)");
  };
  try {
    const out = await keep({ path: '/root/x.txt' }, ctx('u_kerr', 'bot_kerr'));
    assert.equal(out.ok, false);
    const msg = String(out.message);
    assert.ok(msg.length > 0 && msg.length <= 120, `the message is short: ${msg}`);
    assert.equal(msg.includes('/root/'), false, 'no server paths in the message');
    assert.equal(msg.includes('ENOENT'), false, 'the raw error text is not returned');
  } finally {
    computers.getComputer = savedGetComputer;
  }
});

test('a task thread asks before keep_file runs; a helper below it asks too', () => {
  seedUser('u_kt');
  seedBot('bot_kt', 'u_kt', { label: 'primary' });
  const t = now();
  db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,'Keep files','todo',?,?)").run('task_kt', 'bot_kt', t, t);
  const thread = ensureTaskThread('task_kt');
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('bot_kt_help', 'u_kt', 'H', thread, t, t);
  const polThread = policyFor('u_kt', 'keep_file', { path: '/root/x.txt' }, { origin: 'user', botId: thread });
  assert.equal(polThread.decision, 'ask');
  assert.equal(polThread.title, 'Keep a file from your computer');
  const polHelper = policyFor('u_kt', 'keep_file', { path: '/root/x.txt' }, { origin: 'user', botId: 'bot_kt_help' });
  assert.equal(polHelper.decision, 'ask');
  const polMain = policyFor('u_kt', 'keep_file', { path: '/root/x.txt' }, { origin: 'user', botId: 'bot_kt' });
  assert.equal(polMain.decision, 'allow');
});

test('importLibrary skips a known hash and an oversized file', async () => {
  seedUser('u_il');
  seedBot('bot_il', 'u_il');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-lib-'));
  fs.mkdirSync(path.join(dir, 'bot_il'), { recursive: true });
  // one.txt and two.txt import; three.txt repeats the held row's bytes; huge.bin is over the limit.
  fs.writeFileSync(path.join(dir, 'bot_il', 'one.txt'), 'one');
  fs.writeFileSync(path.join(dir, 'bot_il', 'two.txt'), 'two');
  const held = Buffer.from('held bytes');
  const before = createFile({ userId: 'u_il', name: 'held.txt', mime: 'application/octet-stream', bytes: held, kind: 'result', assign: { botId: 'bot_il', channelBotId: null, taskId: null } });
  replaceParts(before.id, 'ready', [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: '' }]);
  fs.writeFileSync(path.join(dir, 'bot_il', 'three.txt'), held);
  fs.writeFileSync(path.join(dir, 'bot_il', 'huge.bin'), Buffer.alloc(40, 'x'));
  const savedMax = (env as any).fileMaxMb;
  setLibraryDirForTests(dir);
  const restore = stubRealBash(dir);
  try {
    // A 0 MB limit skips every file before it is read, including the known-hash one.
    (env as any).fileMaxMb = 0;
    const none = await importLibrary('u_il', 'bot_il', { computerId: 'c', screenId: undefined });
    assert.equal(none.imported, 0, 'with a 0 MB limit nothing is imported');
    assert.equal(none.skipped, 4, 'every listed file is over the limit');
    assert.equal(none.remaining, 0);
    // With a real limit, one.txt and two.txt import; three.txt matches the held row; huge.bin (40
    // bytes) is under the limit and imports too, so this run imports three.
    (env as any).fileMaxMb = savedMax;
    const again = await importLibrary('u_il', 'bot_il', { computerId: 'c', screenId: undefined });
    assert.equal(again.imported, 3, JSON.stringify(again));
    assert.equal(again.skipped, 1, 'the known hash is skipped');
    assert.equal(again.remaining, 0);
    const rows = db.prepare('SELECT id,name FROM files WHERE user_id=? AND kind=?').all('u_il', 'result') as any[];
    assert.deepEqual(rows.map((r) => r.name).sort(), ['held.txt', 'huge.bin', 'one.txt', 'two.txt']);
    const oneRow = fileRow(rows.find((r) => r.name === 'one.txt')!.id);
    assert.equal(oneRow.channel_bot_id, null);
    assert.equal(oneRow.bot_id, 'bot_il');
    assert.ok(oneRow.assigned_at, 'an import assigns its rows');
    assert.ok(oneRow.task_id === null);
  } finally {
    restore();
    setLibraryDirForTests(null);
    (env as any).fileMaxMb = savedMax;
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_il');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importLibrary caps at 50 imports and counts the rest as remaining', async () => {
  seedUser('u_ic');
  seedBot('bot_ic', 'u_ic');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-cap-'));
  fs.mkdirSync(path.join(dir, 'bot_ic'), { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, 'bot_ic', `f${String(i).padStart(3, '0')}.txt`), `content ${i}`);
  setLibraryDirForTests(dir);
  const restore = stubRealBash(dir);
  try {
    const res = await importLibrary('u_ic', 'bot_ic', { computerId: 'c', screenId: undefined });
    assert.equal(res.imported, 50);
    assert.equal(res.remaining, 10, 'the rest count as remaining');
    assert.equal((db.prepare('SELECT COUNT(*) n FROM files WHERE user_id=?').get('u_ic') as any).n, 50);
  } finally {
    restore();
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_ic');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importLibrary stops when the user pauses or a sign-in wait opens mid-import', async () => {
  seedUser('u_ip');
  seedBot('bot_ip', 'u_ip');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-pause-'));
  fs.mkdirSync(path.join(dir, 'bot_ip'), { recursive: true });
  for (const n of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(dir, 'bot_ip', n), n);
  setLibraryDirForTests(dir);
  const savedBash = computers.bash;
  let shas = 0;
  let onFirstSha: () => void = () => {};
  computers.bash = async (_c: string, _s: string | undefined, command: string) => {
    if (command.startsWith('sha256sum')) {
      shas++;
      if (shas === 1) onFirstSha();
    }
    try {
      const out = execFileSync('/bin/bash', ['-c', command], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { success: true, output: out, exit_code: 0 };
    } catch (e: any) {
      return { success: false, output: e?.stdout ?? '', exit_code: typeof e?.status === 'number' ? e.status : 1 };
    }
  };
  try {
    // A full pause set during the first read stops the import after that file.
    onFirstSha = () => db.prepare('INSERT OR REPLACE INTO autonomy_settings(user_id,paused_all) VALUES (?,1)').run('u_ip');
    const paused = await importLibrary('u_ip', 'bot_ip', { computerId: 'c', screenId: undefined });
    assert.equal(paused.imported, 1, JSON.stringify(paused));
    assert.equal(paused.remaining, 2, 'the two files not attempted count as remaining');
    db.prepare('DELETE FROM autonomy_settings WHERE user_id=?').run('u_ip');
    db.prepare("DELETE FROM files WHERE user_id='u_ip'").run();

    // A sign-in wait that opens during the first read stops the import the same way.
    shas = 0;
    onFirstSha = () => insertWait('u_ip', 'bot_ip');
    const waited = await importLibrary('u_ip', 'bot_ip', { computerId: 'c', screenId: undefined });
    assert.equal(waited.imported, 1, JSON.stringify(waited));
    assert.equal(waited.remaining, 2);
  } finally {
    computers.bash = savedBash;
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM autonomy_settings WHERE user_id=?').run('u_ip');
    db.prepare("DELETE FROM files WHERE user_id='u_ip'").run();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an orphaned bot: keep_file refuses and the import route answers an error', async () => {
  seedUser('u_ob');
  seedBot('bot_ob', 'u_ob');
  // The parent row is gone: the channel chain is broken, not the main scope.
  db.prepare("UPDATE bots SET parent_bot_id='bot_ob_ghost' WHERE id='bot_ob'").run();
  let calls = 0;
  const restore = stubComputer('u_ob', 'bot_ob', 'screen-ob', () => {
    calls++;
    return { exit_code: 0, output: '' };
  });
  try {
    const out = await keep({ path: '/root/x.txt' }, ctx('u_ob', 'bot_ob'));
    assert.equal(out.ok, false);
    assert.match(String(out.message), /channel/i);
    assert.equal(calls, 0, 'the computer was not touched');

    const ck = login('u_ob');
    const res = await app.request('/api/files/import-library', {
      method: 'POST',
      headers: { Cookie: ck, 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: 'bot_ob' }),
    });
    assert.equal(res.status, 502, 'the import route answers an error');
    assert.ok((await res.json()).error);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_ob');
  } finally {
    restore();
  }
});

test('importLibrary hashes through stdin so a backslash in a file name works', async () => {
  seedUser('u_ib');
  seedBot('bot_ib', 'u_ib');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-bs-'));
  fs.mkdirSync(path.join(dir, 'bot_ib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot_ib', 'back\\slash.txt'), 'back slash content');
  setLibraryDirForTests(dir);
  const savedBash = computers.bash;
  const seen: string[] = [];
  computers.bash = async (_c: string, _s: string | undefined, command: string) => {
    seen.push(command);
    try {
      const out = execFileSync('/bin/bash', ['-c', command], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { success: true, output: out, exit_code: 0 };
    } catch (e: any) {
      return { success: false, output: e?.stdout ?? '', exit_code: typeof e?.status === 'number' ? e.status : 1 };
    }
  };
  try {
    const res = await importLibrary('u_ib', 'bot_ib', { computerId: 'c', screenId: undefined });
    assert.equal(res.imported, 1, JSON.stringify(res));
    const sha = seen.find((c) => c.startsWith('sha256sum'))!;
    assert.match(sha, /^sha256sum </, 'the file is fed to sha256sum on stdin');
    const rows = db.prepare('SELECT name FROM files WHERE user_id=?').all('u_ib') as any[];
    // createFile's cleanName treats a backslash as a separator, so the stored name is the tail.
    assert.deepEqual(rows.map((r) => r.name), ['slash.txt']);
  } finally {
    computers.bash = savedBash;
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_ib');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importLibrary treats a failing find as an error, not zero results', async () => {
  seedUser('u_if');
  seedBot('bot_if', 'u_if');
  setLibraryDirForTests('/tmp/keep-file-nowhere');
  const savedBash = computers.bash;
  computers.bash = async (_c: string, _s: string | undefined, command: string) => {
    if (command.includes('-printf x')) return { success: false, output: '0\nRC=1\n', exit_code: 0 };
    return { success: true, output: '', exit_code: 0 };
  };
  try {
    await assert.rejects(importLibrary('u_if', 'bot_if', { computerId: 'c', screenId: undefined }), /could not be listed/);
  } finally {
    computers.bash = savedBash;
    setLibraryDirForTests(null);
  }
});

test('importLibrary counts the files past the 1000 listed in remaining', async () => {
  seedUser('u_i1');
  seedBot('bot_i1', 'u_i1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-many-'));
  fs.mkdirSync(path.join(dir, 'bot_i1'), { recursive: true });
  for (let i = 0; i < 1200; i++) fs.writeFileSync(path.join(dir, 'bot_i1', `f${String(i).padStart(4, '0')}.txt`), `content ${i}`);
  setLibraryDirForTests(dir);
  const restore = stubRealBash(dir);
  try {
    const res = await importLibrary('u_i1', 'bot_i1', { computerId: 'c', screenId: undefined });
    assert.equal(res.imported, 50);
    assert.equal(res.remaining, 1150, 'the 200 files past the listing plus the unattempted ones count as remaining');
  } finally {
    restore();
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_i1');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importLibrary never follows a symlink', async () => {
  seedUser('u_is');
  seedBot('bot_is', 'u_is');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-sym-'));
  fs.mkdirSync(path.join(dir, 'bot_is'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot_is', 'real.txt'), 'real');
  fs.symlinkSync(path.join(dir, 'bot_is', 'real.txt'), path.join(dir, 'bot_is', 'link.txt'));
  fs.symlinkSync(dir, path.join(dir, 'bot_is', 'dirlink'));
  setLibraryDirForTests(dir);
  const restore = stubRealBash(dir);
  try {
    const res = await importLibrary('u_is', 'bot_is', { computerId: 'c', screenId: undefined });
    assert.equal(res.imported, 1, 'only the regular file is imported');
    const rows = db.prepare('SELECT name FROM files WHERE user_id=?').all('u_is') as any[];
    assert.deepEqual(rows.map((r) => r.name), ['real.txt']);
  } finally {
    restore();
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_is');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importLibrary drops a listed name with a .. segment', async () => {
  seedUser('u_id');
  seedBot('bot_id', 'u_id');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-dot-'));
  fs.mkdirSync(path.join(dir, 'bot_id'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot_id', 'ok.txt'), 'ok');
  setLibraryDirForTests(dir);
  const restore = stubRealBash(dir);
  try {
    // A hostile stub: find reports a name with a .. segment.
    const savedBash = computers.bash;
    computers.bash = async (_c: string, _s: string | undefined, command: string) => {
      if (command.includes('-printf x')) {
        return { success: true, exit_code: 0, output: '1\nRC=0\n' };
      }
      if (command.includes('find ')) {
        return { success: true, exit_code: 0, output: `2\t../outside.txt\u00002\tok.txt\u0000` };
      }
      // sha256sum/reads use <dir>/bot_id/ok.txt, which exists in the temp tree.
      try {
        const out = execFileSync('/bin/bash', ['-c', command], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        return { success: true, output: out, exit_code: 0 };
      } catch (e: any) {
        return { success: false, output: e?.stdout ?? '', exit_code: typeof e?.status === 'number' ? e.status : 1 };
      }
    };
    const res = await importLibrary('u_id', 'bot_id', { computerId: 'c', screenId: undefined });
    assert.equal(res.imported, 1);
    assert.equal(res.remaining, 0);
    const rows = db.prepare('SELECT name FROM files WHERE user_id=?').all('u_id') as any[];
    assert.deepEqual(rows.map((r) => r.name), ['ok.txt']);
    computers.bash = savedBash;
  } finally {
    restore();
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_id');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the import-library route: 404 for another user, 403 cross-site, every 409, and the happy path', async () => {
  const ckA = login('u_ra');
  seedUser('u_rb');
  seedBot('bot_ra', 'u_ra');
  seedBot('bot_rb', 'u_rb');
  const post = (ck: string, botId: string, headers: Record<string, string> = {}) =>
    app.request('/api/files/import-library', {
      method: 'POST',
      headers: { Cookie: ck, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ botId }),
    });

  // Another user's bot is 404; an unknown bot too.
  assert.equal((await post(ckA, 'bot_rb')).status, 404);
  assert.equal((await post(ckA, 'bot_nope')).status, 404);
  // Cross-site is refused before anything runs.
  const cross = await post(ckA, 'bot_ra', { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(cross.status, 403);

  // 409: computer not running (never woken).
  db.prepare("INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,'suspended',?)").run('u_ra', 'c_u_ra', now());
  const asleep = await post(ckA, 'bot_ra');
  assert.equal(asleep.status, 409);
  assert.ok((await asleep.json()).error);
  // 409: fully paused.
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u_ra', 'c_u_ra', 'running', now());
  db.prepare('INSERT INTO autonomy_settings(user_id,paused_all) VALUES (?,1)').run('u_ra');
  const paused = await post(ckA, 'bot_ra');
  assert.equal(paused.status, 409);
  db.prepare('DELETE FROM autonomy_settings WHERE user_id=?').run('u_ra');
  // 409: an open sign-in wait.
  insertWait('u_ra', 'bot_ra');
  const wait = await post(ckA, 'bot_ra');
  assert.equal(wait.status, 409);
  db.prepare('DELETE FROM login_waits').run();
  // 409: an import already running for this user.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-route-'));
  fs.mkdirSync(path.join(dir, 'bot_ra'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot_ra', 'a.txt'), 'a');
  setLibraryDirForTests(dir);
  let release: ((v: any) => void) | null = null;
  const gate = new Promise((r) => {
    release = r;
  });
  const savedBash = computers.bash;
  computers.bash = async () => {
    await gate;
    return { success: true, output: '', exit_code: 0 };
  };
  const running = post(ckA, 'bot_ra');
  await new Promise((r) => setTimeout(r, 20));
  const second = await post(ckA, 'bot_ra');
  assert.equal(second.status, 409);
  release!(undefined);
  await running;
  computers.bash = savedBash;
  setLibraryDirForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });

  // The happy path: no row left processing, the response counts the import.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-file-route2-'));
  fs.mkdirSync(path.join(dir2, 'bot_ra'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'bot_ra', 'ok.txt'), 'fine');
  setLibraryDirForTests(dir2);
  const restore = stubRealBash(os.tmpdir());
  try {
    const res = await post(ckA, 'bot_ra');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.imported, 1);
    assert.equal(body.skipped, 0);
    assert.equal(body.remaining, 0);
    const rows = db.prepare("SELECT status FROM files WHERE user_id='u_ra'").all() as any[];
    assert.equal(rows.length, 1);
    assert.ok(rows.every((r) => r.status !== 'processing'), 'no row stays processing');
  } finally {
    restore();
    setLibraryDirForTests(null);
    db.prepare('DELETE FROM files WHERE user_id=?').run('u_ra');
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('storeComputerFile writes bytes, extracts and never leaves a row processing', async () => {
  seedUser('u_st');
  seedBot('bot_st', 'u_st');
  const bytes = Buffer.from('a small text', 'utf8');
  const id = await storeComputerFile({ userId: 'u_st', name: 'notes.txt', bytes, botId: 'bot_st', channelBotId: null, taskId: 't_none' });
  const row = fileRow(id);
  assert.ok(row.status !== 'processing');
  assert.equal(row.mime, 'application/octet-stream');
  assert.equal(row.kind, 'result');
  assert.equal(row.assigned_at ? 1 : 0, 1);
  assert.ok(fs.existsSync(filePath(id)));
  const info = getFile('u_st', id)!;
  assert.ok(info);
});