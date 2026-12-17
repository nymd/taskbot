import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FilePart } from '../types.js';
import { extractOffice } from './office.js';
import { transcribeOutcome, type TranscribeFailure } from './vision.js';
import { zipEntries } from './zip.js';

export interface Extraction { status: 'ready' | 'partial' | 'unreadable'; parts: FilePart[] }
export type DetectedType = 'pdf' | 'png' | 'jpeg' | 'docx' | 'xlsx' | 'csv' | 'text' | 'unsupported';

const MAX_PAGES = 50;
const MAX_TRANSCRIBES = 20;
const MAX_TOTAL_CHARS = 200_000;
const TEXT_CHUNK = 12_000;
/** A page whose extracted text is shorter than this is a scan: render it and use vision. */
const SCAN_MIN_CHARS = 10;

const execFileAsync = promisify(execFile);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function abortError(signal: AbortSignal | undefined): Error {
  return (signal?.reason as Error | undefined) ?? new Error('The operation was aborted.');
}

function isMissingBinary(err: unknown): boolean {
  const e = err as { code?: string | number; stderr?: string } | undefined;
  if (e?.code === 'ENOENT') return true;
  // prlimit itself starts fine, then exits 127 with "failed to execute" when the tool is not on PATH.
  return e?.code === 127 && /failed to execute/i.test(String(e.stderr));
}

/** Runs one poppler tool under prlimit. Never goes through a shell: the file name is an argument. */
async function poppler(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'prlimit',
      ['--as=1073741824', '--fsize=52428800', '--cpu=60', '--', cmd, ...args],
      { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 10 * 1024 * 1024, signal },
    );
    return stdout;
  } catch (err) {
    if (isMissingBinary(err)) console.error(`files/extract: ${cmd} was not found on PATH; is poppler-utils installed?`);
    throw err;
  }
}

function utf8Valid(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/** Detects the file type from its content; the name only tells .csv from other text. */
export async function detectType(path: string, name: string): Promise<DetectedType> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch {
    return 'unsupported';
  }
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  const entries = await zipEntries(path);
  if (entries) {
    if (entries.some((e) => e.name === 'word/document.xml')) return 'docx';
    if (entries.some((e) => e.name === 'xl/workbook.xml')) return 'xlsx';
  }
  if (!buf.includes(0) && utf8Valid(buf)) return /\.csv$/i.test(name) ? 'csv' : 'text';
  return 'unsupported';
}

function statusOf(parts: FilePart[]): Extraction['status'] {
  const readable = parts.some((p) => (p.status === 'ok' || p.status === 'unclear') && p.text.trim() !== '');
  if (!readable) return 'unreadable';
  return parts.every((p) => p.status === 'ok') ? 'ready' : 'partial';
}

/** Adjusts an end position so cutting text there never splits a surrogate pair. */
function cutAt(text: string, end: number): number {
  if (end >= text.length) return text.length;
  const hi = text.charCodeAt(end - 1);
  const lo = text.charCodeAt(end);
  if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return end - 1;
  return end;
}

function fmtRanges(nums: number[]): string {
  const out: string[] = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === prev + 1) { prev = nums[i]; continue; }
    out.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = nums[i];
    prev = nums[i];
  }
  out.push(start === prev ? `${start}` : `${start}-${prev}`);
  return out.join(', ');
}

function visionNote(failure: TranscribeFailure | null): string {
  if (failure === 'too-large') return 'The image is too large.';
  if (failure === 'timed-out') return 'The image transcription timed out.';
  return 'The current model cannot read images.';
}

async function extractPdf(path: string, signal?: AbortSignal): Promise<Extraction> {
  const parts: FilePart[] = [];
  let totalChars = 0;
  let transcribes = 0;
  let charCapHit = false;
  const imageOmitted: number[] = [];
  let charCutPage = 0;
  let charOmittedFrom = 0;
  let charOmittedTo = 0;

  /** Adds page text under the character cap. Returns true when the page was left out entirely. */
  const addPageText = (text: string, label: string, status: 'ok' | 'unclear', page: number): boolean => {
    const room = MAX_TOTAL_CHARS - totalChars;
    if (text.length <= room) {
      parts.push({ ord: parts.length, label, kind: 'page', text, status, note: '' });
      totalChars += text.length;
      return false;
    }
    charCapHit = true;
    if (!charCutPage) charCutPage = page;
    const cut = text.slice(0, cutAt(text, Math.max(0, room)));
    if (cut) {
      parts.push({ ord: parts.length, label, kind: 'page', text: cut, status, note: '' });
      totalChars += cut.length;
      charOmittedFrom = page + 1;
      return false;
    }
    charOmittedFrom = page;
    return true;
  };

  let pageCount = 0;
  try {
    const info = await poppler('pdfinfo', [path], signal);
    // Metadata values can contain their own "Pages:" lines; the real one is the last on its own line.
    const lines = info.match(/^Pages:\s+(\d+)\s*$/gm);
    if (lines && lines.length) pageCount = Number(lines[lines.length - 1].replace(/^Pages:\s+/, '').replace(/\s*$/, ''));
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    // A missing poppler binary is a server problem, not a broken file; say which it is.
    const note = isMissingBinary(err) ? 'Poppler is not installed on this server.' : 'The PDF could not be opened.';
    parts.push({ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note });
    return { status: statusOf(parts), parts };
  }
  if (!pageCount) {
    parts.push({ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'The PDF could not be opened.' });
    return { status: statusOf(parts), parts };
  }

  // Never loop or allocate beyond the page limit, even if the declared count is huge.
  const lastPage = Math.min(pageCount, MAX_PAGES);
  for (let n = 1; n <= lastPage; n++) {
    if (signal?.aborted) throw abortError(signal);
    if (charCapHit) {
      charOmittedTo = n;
      continue;
    }
    let text = '';
    try {
      text = await poppler('pdftotext', ['-f', String(n), '-l', String(n), '-layout', '-enc', 'UTF-8', path, '-'], signal);
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      const note = isMissingBinary(err) ? 'Poppler is not installed on this server.' : `Page ${n} could not be read.`;
      parts.push({ ord: parts.length, label: `p.${n}`, kind: 'page', text: '', status: 'skipped', note });
      continue;
    }
    const trimmed = text.trim();
    if (trimmed.length >= SCAN_MIN_CHARS) {
      const omitted = addPageText(trimmed, `p.${n}`, 'ok', n);
      if (omitted) charOmittedTo = n;
      continue;
    }
    // A scan: render the page and read it with vision.
    if (transcribes >= MAX_TRANSCRIBES) { imageOmitted.push(n); continue; }
    const dir = await mkdtemp(join(tmpdir(), 'taskbot-page-'));
    try {
      await poppler('pdftoppm', ['-f', String(n), '-l', String(n), '-r', '150', '-scale-to', '1600', '-png', '-singlefile', path, join(dir, 'page')], signal);
      const image = await readFile(join(dir, 'page.png'));
      if (signal?.aborted) throw abortError(signal);
      transcribes++;
      const outcome = await transcribeOutcome(image, 'image/png', signal);
      if (signal?.aborted) throw abortError(signal);
      if (!outcome.transcription) {
        parts.push({ ord: parts.length, label: `p.${n}`, kind: 'page', text: '', status: 'skipped', note: visionNote(outcome.failure) });
      } else {
        const omitted = addPageText(outcome.transcription.text, `p.${n}`, outcome.transcription.unclear ? 'unclear' : 'ok', n);
        if (omitted) charOmittedTo = n;
      }
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      const note = isMissingBinary(err) ? 'Poppler is not installed on this server.' : `Page ${n} could not be read.`;
      parts.push({ ord: parts.length, label: `p.${n}`, kind: 'page', text: '', status: 'skipped', note });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (signal?.aborted) throw abortError(signal);

  if (pageCount > MAX_PAGES) {
    parts.push({ ord: parts.length, label: 'document', kind: 'page', text: '', status: 'skipped', note: `Over the 50-page limit: pages ${MAX_PAGES + 1}-${pageCount} left out.` });
  }
  if (imageOmitted.length) {
    parts.push({ ord: parts.length, label: 'document', kind: 'page', text: '', status: 'skipped', note: `Over the 20-image limit: pages ${fmtRanges(imageOmitted)} left out.` });
  }
  if (charCapHit) {
    const note = charOmittedFrom && charOmittedFrom <= charOmittedTo
      ? `Over the 200000-character limit: pages ${charOmittedFrom === charOmittedTo ? `${charOmittedFrom}` : `${charOmittedFrom}-${charOmittedTo}`} left out.`
      : `Over the 200000-character limit: page ${charCutPage} was cut short.`;
    parts.push({ ord: parts.length, label: 'document', kind: 'page', text: '', status: 'skipped', note });
  }
  return { status: statusOf(parts), parts };
}

async function extractImage(path: string, mime: 'image/png' | 'image/jpeg', signal?: AbortSignal): Promise<Extraction> {
  if (signal?.aborted) throw abortError(signal);
  const buf = await readFile(path);
  if (signal?.aborted) throw abortError(signal);
  const outcome = await transcribeOutcome(buf, mime, signal);
  if (signal?.aborted) throw abortError(signal);
  const parts: FilePart[] = [];
  const t = outcome.transcription;
  if (!t) {
    parts.push({ ord: 0, label: 'image', kind: 'image', text: '', status: 'skipped', note: visionNote(outcome.failure) });
    return { status: statusOf(parts), parts };
  }
  if (t.text.length > MAX_TOTAL_CHARS) {
    parts.push({ ord: parts.length, label: 'image', kind: 'image', text: t.text.slice(0, cutAt(t.text, MAX_TOTAL_CHARS)), status: t.unclear ? 'unclear' : 'ok', note: '' });
    parts.push({ ord: parts.length, label: 'document', kind: 'image', text: '', status: 'skipped', note: 'Over the 200000-character limit: the rest of the image left out.' });
  } else {
    parts.push({ ord: 0, label: 'image', kind: 'image', text: t.text, status: t.unclear ? 'unclear' : 'ok', note: '' });
  }
  return { status: statusOf(parts), parts };
}

async function extractTextFile(path: string, signal?: AbortSignal): Promise<Extraction> {
  const buf = await readFile(path);
  if (signal?.aborted) throw abortError(signal);
  const text = buf.toString('utf8');
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = cutAt(text, Math.min(start + TEXT_CHUNK, text.length));
    chunks.push(text.slice(start, end));
    start = end;
  }
  const parts: FilePart[] = [];
  let totalChars = 0;
  let charCapHit = false;
  let firstOmitted = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw abortError(signal);
    const n = i + 1;
    if (charCapHit) { continue; }
    const room = MAX_TOTAL_CHARS - totalChars;
    const chunk = chunks[i];
    if (chunk.length <= room) {
      parts.push({ ord: parts.length, label: `text ${n}`, kind: 'text', text: chunk, status: 'ok', note: '' });
      totalChars += chunk.length;
      continue;
    }
    charCapHit = true;
    const cut = chunk.slice(0, cutAt(chunk, Math.max(0, room)));
    if (cut) {
      parts.push({ ord: parts.length, label: `text ${n}`, kind: 'text', text: cut, status: 'ok', note: '' });
      totalChars += cut.length;
      firstOmitted = n + 1;
    } else {
      firstOmitted = n;
    }
  }
  if (signal?.aborted) throw abortError(signal);
  if (charCapHit) {
    const last = chunks.length;
    const note = firstOmitted <= last
      ? `Over the 200000-character limit: text ${firstOmitted === last ? `${last}` : `${firstOmitted}-${last}`} left out.`
      : 'Over the 200000-character limit: the last chunk was cut short.';
    parts.push({ ord: parts.length, label: 'document', kind: 'text', text: '', status: 'skipped', note });
  }
  return { status: statusOf(parts), parts };
}

/** Extracts the text of one uploaded file. An aborted signal rejects; it never returns a half result. */
export async function extract(path: string, name: string, signal?: AbortSignal): Promise<Extraction> {
  if (signal?.aborted) throw abortError(signal);
  const type = await detectType(path, name);
  switch (type) {
    case 'pdf':
      return extractPdf(path, signal);
    case 'png':
      return extractImage(path, 'image/png', signal);
    case 'jpeg':
      return extractImage(path, 'image/jpeg', signal);
    case 'docx':
    case 'xlsx':
    case 'csv': {
      const parts = await extractOffice(path, type, signal);
      return { status: statusOf(parts), parts };
    }
    case 'text':
      return extractTextFile(path, signal);
    default: {
      const parts: FilePart[] = [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'This file type cannot be read.' }];
      return { status: statusOf(parts), parts };
    }
  }
}