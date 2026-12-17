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
      const cells: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (cell.isMerged && cell.master && cell.master.address !== cell.address) return;
        cells[colNumber - 1] = cellText(cell.value);
      });
      let lastNonEmpty = -1;
      for (let i = cells.length - 1; i >= 0; i--) {
        if (cells[i] !== undefined && cells[i] !== '') { lastNonEmpty = i; break; }
      }
      if (lastNonEmpty < 0) return;
      if (totalChars >= MAX_TOTAL_CHARS) { capHit = true; return; }
      const joined: string[] = [];
      for (let i = 0; i <= lastNonEmpty; i++) joined.push(cells[i] ?? '');
      const line = `${rowNumber}: ${joined.join('\t')}`;
      // Truncate the line that crosses the cap instead of building on past it.
      const room = MAX_TOTAL_CHARS - totalChars;
      if (line.length > room) {
        const cut = line.slice(0, cutAt(line, Math.max(0, room)));
        if (cut) { lines.push(cut); totalChars += cut.length; }
        capHit = true;
        return;
      }
      lines.push(line);
      totalChars += line.length;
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

async function readCsv(path: string): Promise<RawPart[]> {
  const buf = await readFile(path);
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const numbered = lines.map((line, i) => `${i + 1}: ${line.replace(/\r$/, '')}`).join('\n');
  return chunked(numbered, 'first', 'Sheet "CSV"').map((c) => ({
    label: c.label, kind: 'sheet' as const, text: c.text, status: 'ok' as const, note: '',
  }));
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