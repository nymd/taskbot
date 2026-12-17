import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FilePart } from '../types.js';
import { zipEntries } from './zip.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RSS_BYTES = 700 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const MAX_TOTAL_UNCOMPRESSED = 200 * 1024 * 1024;
const RSS_CHECK_MS = 100;

let testTimeoutMs: number | undefined;
let testMaxRssBytes: number | undefined;
let forkImpl: typeof fork = fork;

export function setOfficeLimitsForTests(limits: { timeoutMs?: number; maxRssBytes?: number } | null): void {
  testTimeoutMs = limits?.timeoutMs;
  testMaxRssBytes = limits?.maxRssBytes;
}

/** Test hook: replaces the child_process fork that starts the worker child. */
export function setForkForTests(impl: typeof fork | null): void {
  forkImpl = impl ?? fork;
}

function abortError(signal: AbortSignal | undefined): Error {
  return (signal?.reason as Error | undefined) ?? new Error('The operation was aborted.');
}

/** Refuses hostile archives before parsing: an unreadable zip, too many entries, or a decompression bomb. */
async function refuseReason(path: string): Promise<string | null> {
  const entries = await zipEntries(path);
  if (!entries) return 'The file could not be opened.';
  if (entries.length > MAX_ENTRIES) return `Over the 2000-entry limit: ${entries.length} entries in the archive.`;
  const total = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
  if (total > MAX_TOTAL_UNCOMPRESSED) return 'Over the 200 MB uncompressed-size limit.';
  return null;
}

function skipped(note: string): FilePart[] {
  return [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note }];
}

const KINDS = new Set(['page', 'sheet', 'text', 'image']);
const STATUSES = new Set(['ok', 'unclear', 'skipped']);

/** Trusts the child no more than any other process: validates every part before using it. */
function validParts(parts: unknown): FilePart[] | null {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const out: FilePart[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') return null;
    const part = p as Record<string, unknown>;
    if (typeof part.ord !== 'number' || part.ord !== out.length) return null;
    if (typeof part.label !== 'string' || !part.label) return null;
    if (typeof part.kind !== 'string' || !KINDS.has(part.kind)) return null;
    if (typeof part.text !== 'string') return null;
    if (typeof part.status !== 'string' || !STATUSES.has(part.status)) return null;
    if (typeof part.note !== 'string') return null;
    out.push({
      ord: part.ord,
      label: part.label,
      kind: part.kind as FilePart['kind'],
      text: part.text,
      status: part.status as FilePart['status'],
      note: part.note,
    });
  }
  return out;
}

function readVmrssKb(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^VmRSS:\s+(\d+) kB$/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function isVmrssOverLimit(pid: number, maxBytes: number): boolean {
  const kb = readVmrssKb(pid);
  return kb !== null && kb * 1024 > maxBytes;
}

function hasProc(): boolean {
  return existsSync('/proc');
}

function workerPath(): string {
  const url = new URL(import.meta.url.endsWith('.ts') ? './office-worker.ts' : './office-worker.js', import.meta.url);
  return fileURLToPath(url);
}

/**
 * The child must run as plain node, not under the test runner or a loader: tsx cannot
 * compile some CommonJS dependencies of exceljs, and a hostile file must not reach a
 * process that carries test hooks. --env-file flags must go too: they reload the secrets
 * of the parent process into the child that parses untrusted files.
 */
function workerExecArgv(): string[] {
  return workerExecArgvForTests(process.execArgv);
}

/** Test hook: the flags the worker child is started with, filtered from the given argv. */
export function workerExecArgvForTests(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag.startsWith('--test')) continue;
    if (flag === '--env-file' || flag === '--env-file-if-exists') { i++; continue; }
    if (flag.startsWith('--env-file')) continue;
    if (flag === '--import' || flag === '--loader' || flag === '--require') { i++; continue; }
    if (flag.startsWith('--import=') || flag.startsWith('--loader=') || flag.startsWith('--require=')) continue;
    if (flag.startsWith('--max-old-space-size=')) continue;
    out.push(flag);
  }
  out.push('--max-old-space-size=512');
  return out;
}

/**
 * Runs the worker child and settles when it has exited. Resolves with its parts,
 * or with one skipped part for a crash, kill, timeout or missing message. Rejects
 * only when the signal was aborted.
 */
function runWorker(path: string, type: 'docx' | 'xlsx' | 'csv', signal?: AbortSignal): Promise<FilePart[]> {
  const timeoutMs = testTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRssBytes = testMaxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
  return new Promise<FilePart[]>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = forkImpl(workerPath(), [path, type], {
        execArgv: workerExecArgv(),
        env: {},
      });
    } catch {
      resolve(skipped('The file could not be parsed.'));
      return;
    }
    let parts: unknown = null;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let rssCheck: ReturnType<typeof setInterval> | undefined;
    let onAbort: (() => void) | undefined;

    const cleanup = (): void => {
      if (timeout) clearTimeout(timeout);
      if (rssCheck) clearInterval(rssCheck);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      child.removeAllListeners();
      if (child.connected) {
        try { child.disconnect(); } catch { /* the channel is already gone */ }
      }
    };

    const deliver = (result: FilePart[]): void => {
      if (signal?.aborted) reject(abortError(signal));
      else resolve(result);
    };

    /** Settles at once, without waiting for the child to be gone. */
    const settle = (result: FilePart[]): void => {
      if (settled) return;
      settled = true;
      cleanup();
      deliver(result);
    };

    const finish = (result: FilePart[]): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // The parent must not report before the child is really gone: settle on 'close',
      // which fires after the process exited and its streams drained. A child killed by
      // a signal before it ever ran may never emit 'close', so 'exit' is the fallback.
      let closed = false;
      child.once('close', () => { closed = true; deliver(result); });
      child.once('exit', () => {
        setTimeout(() => { if (!closed) deliver(result); }, 50);
      });
    };

    child.once('message', (msg: unknown) => {
      if (msg && typeof msg === 'object') parts = (msg as { parts?: unknown }).parts;
    });
    // A child that cannot be spawned emits 'error' and may never emit 'exit' or 'close';
    // settle at once rather than wait for them.
    child.once('error', () => settle(skipped('The file could not be parsed.')));
    child.once('exit', () => {
      const checked = Array.isArray(parts) ? validParts(parts) : null;
      finish(checked ?? skipped('The file could not be parsed.'));
    });

    if (signal) {
      onAbort = () => {
        child.kill('SIGKILL');
        finish(skipped('The operation was aborted.'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(skipped('The file took too long to read.'));
    }, timeoutMs);
    if (hasProc()) {
      rssCheck = setInterval(() => {
        const pid = child.pid;
        if (pid && isVmrssOverLimit(pid, maxRssBytes)) {
          child.kill('SIGKILL');
          finish(skipped('The file used too much memory to read.'));
        }
      }, RSS_CHECK_MS);
    }
  });
}

/** Extracts the text of a docx, xlsx or csv file. An aborted signal rejects; it never returns a half result. */
export async function extractOffice(path: string, type: 'docx' | 'xlsx' | 'csv', signal?: AbortSignal): Promise<FilePart[]> {
  if (signal?.aborted) throw abortError(signal);
  if (type !== 'csv') {
    const reason = await refuseReason(path);
    if (reason) return skipped(reason);
    if (signal?.aborted) throw abortError(signal);
  }
  return runWorker(path, type, signal);
}
