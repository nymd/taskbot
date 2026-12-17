import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import type { FilePart } from '../types.js';

// exceljs is CommonJS; require it directly because tsx mangles some of its dependency shims under ESM import.
const { Workbook } = createRequire(import.meta.url)('exceljs') as { Workbook: new () => import('exceljs').Workbook };

const MAX_PART_CHARS = 12_000;
const MAX_TOTAL_CHARS = 200_000;
const MAX_SHEETS = 20;

function flatten(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ');
}

/** Sheet names are limited to 31 characters; keep the label short and predictable. */
function sheetLabel(name: string): string {
  return name.length > 31 ? `${name.slice(0, 31)}…` : name;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

const pad = (n: number) => String(n).padStart(2, '0');

function fmtDate(d: Date): string {
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const s = d.getUTCSeconds();
  if (!h && !m && !s) return date;
  return `${date} ${pad(h)}:${pad(m)}:${pad(s)}`;
}

function isErrorValue(v: unknown): v is { error: string } {
  return isPlainObject(v) && typeof v.error === 'string';
}

/** Formats one cell value as text for its row line. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return fmtDate(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return flatten(value);
  if (isErrorValue(value)) return value.error;
  if (isPlainObject(value)) {
    if (Array.isArray(value.richText)) {
      return flatten(value.richText.map((r: unknown) => (isPlainObject(r) && typeof r.text === 'string' ? r.text : '')).join(''));
    }
    if (typeof value.text === 'string') return flatten(value.text);
    if (typeof value.formula === 'string') {
      if (value.result === undefined) return `=${value.formula}`;
      return cellText(value.result);
    }
    if (typeof value.sharedFormula === 'string') {
      if (value.result === undefined) return `=${value.sharedFormula}`;
      return cellText(value.result);
    }
  }
  return '';
}

interface RawPart { label: string; kind: FilePart['kind']; text: string; status: FilePart['status']; note: string }

/** Adjusts an end position so cutting text there never splits a surrogate pair. */
function cutAt(text: string, end: number): number {
  if (end >= text.length) return text.length;
  const hi = text.charCodeAt(end - 1);
  const lo = text.charCodeAt(end);
  if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return end - 1;
  return end;
}

/** Splits one part into chunks of at most MAX_PART_CHARS, at line ends where possible, never inside a surrogate pair. */
function splitPart(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_PART_CHARS) {
    const window = rest.slice(0, MAX_PART_CHARS + 1);
    const lastNewline = window.lastIndexOf('\n');
    let end = lastNewline >= 1 ? lastNewline + 1 : cutAt(rest, MAX_PART_CHARS);
    if (end <= 0) end = cutAt(rest, MAX_PART_CHARS);
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Splits one part and pairs each chunk with its label. */
function chunked(text: string, label: 'first' | 'plain' | 'number', fixedLabel: string): Array<{ label: string; text: string }> {
  const chunks = splitPart(text);
  return chunks.map((chunk, i) => {
    if (label === 'number') return { label: `${fixedLabel} ${i + 1}`, text: chunk };
    if (label === 'plain') return { label: fixedLabel, text: chunk };
    return { label: i === 0 ? fixedLabel : `${fixedLabel} (${i + 1})`, text: chunk };
  });
}

async function readXlsx(path: string): Promise<RawPart[]> {
  const wb = new Workbook();
  await wb.xlsx.readFile(path);
  const raw: RawPart[] = [];
  const sheets = wb.worksheets.slice(0, MAX_SHEETS);
  // Characters counted so far across all sheets: the total cap must also hold the
  // line-number prefixes, so stop building lines once it is reached.
  let totalChars = 0;
  for (const ws of sheets) {
    const lines: string[] = [];
    let capHit = false;
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      // Stop collecting cells once the row can carry no more of the cap: one huge row
      // must not be built whole before the cap is applied.
      const budget = Math.max(0, MAX_TOTAL_CHARS - totalChars);
      const cells: string[] = [];
      let cellChars = 0;
      let rowStoppedEarly = false;
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (cellChars > budget) { rowStoppedEarly = true; return; }
        if (cell.isMerged && cell.master && cell.master.address !== cell.address) return;
        const text = cellText(cell.value);
        cells[colNumber - 1] = text;
        // The +1 stands for the tab that will separate this cell from the next one.
        cellChars += text.length + 1;
      });
      let lastNonEmpty = -1;
      for (let i = cells.length - 1; i >= 0; i--) {
        if (cells[i] !== undefined && cells[i] !== '') { lastNonEmpty = i; break; }
      }
      // A row whose only non-empty cells were skipped by the budget must still count as
      // hitting the cap: otherwise it returns here and every later row vanishes with no note.
      if (lastNonEmpty < 0) {
        if (rowStoppedEarly) capHit = true;
        return;
      }
      if (totalChars >= MAX_TOTAL_CHARS) { capHit = true; return; }
      const joined: string[] = [];
      for (let i = 0; i <= lastNonEmpty; i++) joined.push(cells[i] ?? '');
      const line = `${rowNumber}: ${joined.join('\t')}`;
      // Truncate the line that crosses the cap instead of building on past it.
      const room = MAX_TOTAL_CHARS - totalChars;
      if (line.length > room) {
        const cut = line.slice(0, cutAt(line, Math.max(0, room)));
        if (cut) { lines.push(cut); totalChars += cut.length + 1; }
        capHit = true;
        return;
      }
      lines.push(line);
      // The +1 stands for the newline the lines of this sheet are joined with.
      totalChars += line.length + 1;
    });
    if (capHit) {
      raw.push({ label: 'document', kind: 'text', text: '', status: 'skipped', note: 'Over the 200000-character limit: the rest of the document was left out.' });
      break;
    }
    if (!lines.length) continue;
    const text = lines.join('\n');
    const base = `Sheet "${sheetLabel(ws.name)}"`;
    for (const c of chunked(text, 'first', base)) {
      raw.push({ label: c.label, kind: 'sheet', text: c.text, status: 'ok', note: '' });
    }
  }
  if (wb.worksheets.length > MAX_SHEETS) {
    raw.push({ label: 'document', kind: 'sheet', text: '', status: 'skipped', note: `Over the 20-sheet limit: sheets ${MAX_SHEETS + 1}-${wb.worksheets.length} left out.` });
  }
  return raw;
}

/**
 * Mammoth's raw text separates paragraphs with line breaks, and those breaks must be
 * kept. Collapse runs of spaces and tabs, and runs of blank lines down to one blank
 * line, so the text stays readable without losing the paragraph structure.
 */
function normalizeDocx(text: string): string {
  return text
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[^\S\n]+\n/g, '\n')
    .trim();
}

async function readDocx(path: string): Promise<RawPart[]> {
  const result = await mammoth.extractRawText({ path });
  const value = normalizeDocx(result.value);
  if (!value) {
    return [{ label: 'document', kind: 'text', text: '', status: 'skipped', note: 'The document contains no text.' }];
  }
  return chunked(value, 'number', 'text').map((c) => ({ label: c.label, kind: 'text' as const, text: c.text, status: 'ok' as const, note: '' }));
}

/** Moves a byte end back so a slice never ends inside a multi-byte character. */
function charEnd(buf: Buffer, start: number, end: number): number {
  if (end <= start) return end;
  let p = end;
  while (p > start && (buf[p - 1] & 0xc0) === 0x80) p--;
  const s = p < end ? p - 1 : end - 1;
  if (s < start) return end;
  const lead = buf[s];
  const len = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return s + len <= end ? end : s;
}

async function readCsv(path: string): Promise<RawPart[]> {
  const buf = await readFile(path);
  const raw: RawPart[] = [];
  const lines: string[] = [];
  let totalChars = 0;
  let capHit = false;
  let lineNo = 0;
  let start = 0;
  // Build lines one at a time and stop at the cap: a large file must never be
  // decoded, split and numbered whole before the cap is applied.
  while (!capHit && start <= buf.length) {
    const nl = buf.indexOf(0x0a, start);
    const end = nl === -1 ? buf.length : nl;
    const last = nl === -1;
    const size = end - start;
    const lineStart = start;
    start = last ? buf.length + 1 : end + 1;
    // The piece after the final newline is not a line, as with a trailing '\n'.
    if (!size && last) break;
    const room = MAX_TOTAL_CHARS - totalChars;
    if (room <= 0) { capHit = true; break; }
    // Decode at most what the cap can hold: four bytes per character, plus slack
    // for the number prefix. Back off to a character boundary so the slice never
    // ends inside a multi-byte character.
    const stop = charEnd(buf, lineStart, Math.min(lineStart + room * 4 + 8, end));
    const text = buf.toString('utf8', lineStart, stop).replace(/\r$/, '');
    const numbered = `${++lineNo}: ${text}`;
    // The +1 stands for the newline the lines are joined with, so the cap accounts
    // for every character the parts will carry.
    if (numbered.length > room) {
      const cut = numbered.slice(0, cutAt(numbered, Math.max(0, room)));
      if (cut) { lines.push(cut); totalChars += cut.length + 1; }
      capHit = true;
      break;
    }
    lines.push(numbered);
    totalChars += numbered.length + 1;
  }
  if (lines.length) {
    const text = lines.join('\n');
    for (const c of chunked(text, 'first', 'Sheet "CSV"')) {
      raw.push({ label: c.label, kind: 'sheet', text: c.text, status: 'ok', note: '' });
    }
  }
  if (capHit) {
    raw.push({ label: 'document', kind: 'text', text: '', status: 'skipped', note: 'Over the 200000-character limit: the rest of the document was left out.' });
  }
  return raw;
}

async function main(): Promise<void> {
  const [path, type] = process.argv.slice(2);
  let raw: RawPart[];
  switch (type) {
    case 'xlsx': raw = await readXlsx(path); break;
    case 'docx': raw = await readDocx(path); break;
    case 'csv': raw = await readCsv(path); break;
    default: raw = [{ label: 'document', kind: 'text', text: '', status: 'skipped', note: 'This file type cannot be read.' }];
  }
  const parts: FilePart[] = [];
  let total = 0;
  let capNote = '';
  for (const part of raw) {
    if (capNote) {
      parts.push({ ord: parts.length, label: 'document', kind: 'text', text: '', status: 'skipped', note: capNote });
      break;
    }
    if (part.status === 'skipped') {
      if (!part.note) continue;
      parts.push({ ord: parts.length, label: part.label, kind: part.kind, text: '', status: 'skipped', note: part.note });
      continue;
    }
    const room = MAX_TOTAL_CHARS - total;
    if (part.text.length <= room) {
      parts.push({ ord: parts.length, label: part.label, kind: part.kind, text: part.text, status: part.status, note: '' });
      total += part.text.length;
      continue;
    }
    const cut = part.text.slice(0, cutAt(part.text, Math.max(0, room)));
    if (cut) {
      parts.push({ ord: parts.length, label: part.label, kind: part.kind, text: cut, status: part.status, note: '' });
      total += cut.length;
    }
    capNote = 'Over the 200000-character limit: the rest of the document was left out.';
  }
  process.send?.({ parts });
}

// Do not call process.exit() right after sending: a large IPC message may still be in flight,
// and exit() would truncate it. Let the event loop drain the channel instead.
main().then(() => {
  process.exitCode = 0;
}, () => {
  process.exitCode = 1;
});