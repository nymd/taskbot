import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectType, extract } from '../src/files/extract.js';
import { transcribe, setVisionForTests, resetVisionCacheForTests } from '../src/files/vision.js';
import { zipEntries } from '../src/files/zip.js';

const serverDir = fileURLToPath(new URL('..', import.meta.url));

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'taskbot-extract-test-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  setVisionForTests(null);
  resetVisionCacheForTests();
});

/** Builds a minimal valid PDF with one page per string; an empty string is a blank page. */
function buildPdf(pageTexts: string[]): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  const offsets: number[] = [];
  const push = (s: string) => { const b = Buffer.from(s, 'latin1'); chunks.push(b); offset += b.length; };
  push('%PDF-1.4\n');
  const startObj = (num: number) => { offsets[num] = offset; push(`${num} 0 obj\n`); };
  const pageCount = pageTexts.length;
  startObj(1); push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  startObj(2);
  const kids = pageTexts.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`);
  const fontObj = 3 + pageCount * 2;
  for (let i = 0; i < pageCount; i++) {
    startObj(3 + i * 2);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObj} 0 R >> >> /Contents ${4 + i * 2} 0 R >>\nendobj\n`);
    const stream = pageTexts[i] ? `BT /F1 18 Tf 72 720 Td (${pageTexts[i]}) Tj ET` : 'BT ET';
    startObj(4 + i * 2);
    push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }
  startObj(fontObj);
  push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  const xrefOffset = offset;
  const totalObjs = fontObj + 1;
  push(`xref\n0 ${totalObjs}\n`);
  push('0000000000 65535 f \n');
  for (let n = 1; n <= fontObj; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const b of buf) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** Builds a zip with stored (uncompressed) entries, which is all the central directory needs. */
function buildZip(entries: Array<{ name: string; data: string }>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.data, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, eocd]);
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x7f]);

async function fixture(name: string, content: Buffer | string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

test('detectType identifies files by content, not by name', async () => {
  const pdf = await fixture('notes.txt', buildPdf(['Hello', 'World']));
  assert.equal(await detectType(pdf, 'notes.txt'), 'pdf');
  const png = await fixture('report.pdf', Buffer.concat([PNG_HEADER, BINARY]));
  assert.equal(await detectType(png, 'report.pdf'), 'png');
  const jpeg = await fixture('pic.png', Buffer.concat([JPEG_HEADER, BINARY]));
  assert.equal(await detectType(jpeg, 'pic.png'), 'jpeg');
  const docx = await fixture('doc.docx', buildZip([{ name: 'word/document.xml', data: '<doc/>' }]));
  assert.equal(await detectType(docx, 'doc.docx'), 'docx');
  const xlsx = await fixture('sheet.xlsx', buildZip([{ name: 'xl/workbook.xml', data: '<wb/>' }]));
  assert.equal(await detectType(xlsx, 'sheet.xlsx'), 'xlsx');
  const plainZip = await fixture('other.zip', buildZip([{ name: 'readme.txt', data: 'hi' }]));
  assert.equal(await detectType(plainZip, 'other.zip'), 'unsupported');
  const csv = await fixture('data.csv', 'a,b,c\n1,2,3\n');
  assert.equal(await detectType(csv, 'data.csv'), 'csv');
  const text = await fixture('data.txt', 'a,b,c\n1,2,3\n');
  assert.equal(await detectType(text, 'data.txt'), 'text');
  const binary = await fixture('blob.bin', BINARY);
  assert.equal(await detectType(binary, 'blob.bin'), 'unsupported');
  assert.equal(await detectType(join(dir, 'missing.pdf'), 'missing.pdf'), 'unsupported');
});

test('zipEntries reads the central directory and rejects non-zips', async () => {
  const docx = await fixture('dir.docx', buildZip([{ name: 'word/document.xml', data: '<doc>hello</doc>' }]));
  const entries = await zipEntries(docx);
  assert.ok(entries);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'word/document.xml');
  assert.equal(entries[0].uncompressedSize, '<doc>hello</doc>'.length);
  const textPath = await fixture('dir.txt', 'plain text');
  assert.equal(await zipEntries(textPath), null);
  assert.equal(await zipEntries(join(dir, 'nope.docx')), null);
  const noEocd = await fixture('trunc.docx', buildZip([{ name: 'word/document.xml', data: 'x' }]).subarray(0, 10));
  assert.equal(await zipEntries(noEocd), null);
});

test('extract reads a two-page PDF with text and scans the blank page with vision', async () => {
  const pdf = await fixture('two-one.pdf', buildPdf(['Hello page one', 'Second page text', '']));
  const calls: string[] = [];
  setVisionForTests(async (_image, mime) => {
    calls.push(mime);
    return { text: 'Scanned content of page three', unclear: false };
  });
  const res = await extract(pdf, 'doc.pdf');
  assert.equal(res.status, 'ready');
  assert.deepEqual(calls, ['image/png']);
  assert.equal(res.parts.length, 3);
  assert.deepEqual(res.parts[0], { ord: 0, label: 'p.1', kind: 'page', text: 'Hello page one', status: 'ok', note: '' });
  assert.equal(res.parts[1].label, 'p.2');
  assert.equal(res.parts[1].text, 'Second page text');
  assert.deepEqual(res.parts[2], { ord: 2, label: 'p.3', kind: 'page', text: 'Scanned content of page three', status: 'ok', note: '' });
});

test('a PDF scan with no vision backend is skipped and the file stays partial', async () => {
  const pdf = await fixture('no-vision.pdf', buildPdf(['Hello page one', 'Second page text', '']));
  setVisionForTests(async () => null);
  const res = await extract(pdf, 'doc.pdf');
  assert.equal(res.status, 'partial');
  assert.equal(res.parts[2].status, 'skipped');
  assert.equal(res.parts[2].note, 'The current model cannot read images.');
  assert.equal(res.parts[0].status, 'ok');
});

test('an unclear transcription marks the part and the file partial', async () => {
  const pdf = await fixture('unclear.pdf', buildPdf(['Hello page one', '', '']));
  setVisionForTests(async () => ({ text: 'Total: [unclear] dollars', unclear: true }));
  const res = await extract(pdf, 'doc.pdf');
  assert.equal(res.status, 'partial');
  const scanned = res.parts.filter((p) => p.status === 'unclear');
  assert.equal(scanned.length, 2);
  assert.ok(scanned.every((p) => p.text.includes('[unclear]')));
});

test('an image file is transcribed, or reported unreadable when vision is off', async () => {
  const png = await fixture('photo.png', Buffer.concat([PNG_HEADER, BINARY]));
  const jpegs: string[] = [];
  setVisionForTests(async (_image, mime) => {
    jpegs.push(mime);
    return { text: 'A street sign', unclear: false };
  });
  let res = await extract(png, 'photo.png');
  assert.equal(res.status, 'ready');
  assert.equal(jpegs[0], 'image/png');
  assert.deepEqual(res.parts, [{ ord: 0, label: 'image', kind: 'image', text: 'A street sign', status: 'ok', note: '' }]);
  const jpeg = await fixture('photo.jpg', Buffer.concat([JPEG_HEADER, BINARY]));
  res = await extract(jpeg, 'photo.jpg');
  assert.equal(res.status, 'ready');
  assert.equal(jpegs[1], 'image/jpeg');
  setVisionForTests(async () => null);
  res = await extract(png, 'photo.png');
  assert.equal(res.status, 'unreadable');
  assert.equal(res.parts.length, 1);
  assert.equal(res.parts[0].status, 'skipped');
  assert.equal(res.parts[0].note, 'The current model cannot read images.');
});

test('a text file is chunked into 12000-character parts', async () => {
  const text = 'a'.repeat(30_000);
  const path = await fixture('big.txt', text);
  const res = await extract(path, 'big.txt');
  assert.equal(res.status, 'ready');
  assert.equal(res.parts.length, 3);
  assert.deepEqual(res.parts.map((p) => p.text.length), [12_000, 12_000, 6_000]);
  assert.deepEqual(res.parts.map((p) => p.label), ['text 1', 'text 2', 'text 3']);
  assert.ok(res.parts.every((p) => p.kind === 'text' && p.status === 'ok'));
  assert.equal(res.parts.map((p) => p.text).join(''), text);
});

test('a text file over the character cap is truncated with a skipped part', async () => {
  const path = await fixture('huge.txt', 'a'.repeat(205_000));
  const res = await extract(path, 'huge.txt');
  assert.equal(res.status, 'partial');
  const ok = res.parts.filter((p) => p.status === 'ok');
  const skipped = res.parts.filter((p) => p.status === 'skipped');
  assert.equal(ok.length, 17);
  assert.equal(ok.reduce((n, p) => n + p.text.length, 0), 200_000);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].note, 'Over the 200000-character limit: text 18 left out.');
});

test('the character cut never splits a surrogate pair', async () => {
  const text = 'x'.repeat(11_999) + '\u{1F600}' + 'y'.repeat(13_000);
  const path = await fixture('emoji.txt', text);
  const res = await extract(path, 'emoji.txt');
  assert.equal(res.status, 'ready');
  assert.equal(res.parts[0].text.length, 11_999);
  assert.ok(!/[\uD800-\uDBFF]$/.test(res.parts[0].text));
  assert.ok(res.parts[1].text.startsWith('\u{1F600}'));
  assert.equal(res.parts.map((p) => p.text).join(''), text);
});

test('an empty text file is unreadable with no parts', async () => {
  const path = await fixture('empty.txt', '');
  const res = await extract(path, 'empty.txt');
  assert.equal(res.status, 'unreadable');
  assert.deepEqual(res.parts, []);
});

test('a broken PDF reports one unreadable part', async () => {
  const path = await fixture('broken.pdf', '%PDF-1.4\n1 0 obj << /Type /Nonsense >>\ntrailer <<\n%%EOF\n');
  const res = await extract(path, 'broken.pdf');
  assert.equal(res.status, 'unreadable');
  assert.equal(res.parts.length, 1);
  assert.deepEqual(res.parts[0], { ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'The PDF could not be opened.' });
});

test('office and csv files report the not-yet-read stub as unreadable', async () => {
  for (const [name, content] of [
    ['stub.docx', buildZip([{ name: 'word/document.xml', data: '<doc/>' }])],
    ['stub.xlsx', buildZip([{ name: 'xl/workbook.xml', data: '<wb/>' }])],
    ['stub.csv', 'a,b\n1,2\n'],
  ] as const) {
    const path = await fixture(name, content);
    const res = await extract(path, name);
    assert.equal(res.status, 'unreadable', name);
    assert.equal(res.parts.length, 1, name);
    assert.equal(res.parts[0].status, 'skipped', name);
    assert.equal(res.parts[0].note, 'Office files cannot be read yet.', name);
  }
});

test('a file type that cannot be read is reported, even with a .pdf name', async () => {
  const path = await fixture('mystery.pdf', BINARY);
  const res = await extract(path, 'mystery.pdf');
  assert.equal(res.status, 'unreadable');
  assert.deepEqual(res.parts[0], { ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'This file type cannot be read.' });
});

test('pages over the 50-page limit are left out', async () => {
  const pdf = await fixture('fiftyfive.pdf', buildPdf(Array.from({ length: 55 }, (_, i) => `Page ${i + 1} of 55 content`)));
  let calls = 0;
  setVisionForTests(async () => { calls++; return { text: 'scan', unclear: false }; });
  const res = await extract(pdf, 'fiftyfive.pdf');
  assert.equal(res.status, 'partial');
  assert.equal(calls, 0);
  const ok = res.parts.filter((p) => p.status === 'ok');
  assert.equal(ok.length, 50);
  const skipped = res.parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /Over the 50-page limit/);
  assert.ok(skipped[0].note.includes('51-55'));
});

test('transcribe calls are capped at 20 per file', async () => {
  const pdf = await fixture('blank25.pdf', buildPdf(Array.from({ length: 25 }, () => '')));
  let calls = 0;
  setVisionForTests(async () => { calls++; return { text: 'scanned', unclear: false }; });
  const res = await extract(pdf, 'blank25.pdf');
  assert.equal(calls, 20);
  assert.equal(res.status, 'partial');
  const ok = res.parts.filter((p) => p.status === 'ok');
  assert.equal(ok.length, 20);
  const skipped = res.parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /Over the 20-image limit/);
  assert.ok(skipped[0].note.includes('21-25'));
});

test('an aborted signal rejects instead of returning a half result', async () => {
  const pdf = await fixture('abort.pdf', buildPdf(['Hello page one', 'Second page text', '']));
  const ac = new AbortController();
  ac.abort(new Error('stopped by the caller'));
  await assert.rejects(() => extract(pdf, 'abort.pdf', ac.signal), /stopped by the caller/);
  const text = await fixture('abort.txt', 'some text');
  await assert.rejects(() => extract(text, 'abort.txt', ac.signal));
});

test('transcribe returns null when no backend can read images', async () => {
  setVisionForTests(null);
  resetVisionCacheForTests();
  const res = await transcribe(Buffer.concat([PNG_HEADER, BINARY]), 'image/png');
  assert.equal(res, null);
  const big = Buffer.alloc(11 * 1024 * 1024, 7);
  assert.equal(await transcribe(big, 'image/png'), null);
});

test('FILE_MAX_MB falls back to 25 unless it is a positive number', () => {
  function loadFileMaxMb(extra: Record<string, string>) {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SESSION_SECRET: 'test-secret', LLM_BASE_URL: 'http://127.0.0.1:9/v1', ...extra };
    const r = spawnSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('./src/env.ts').then((m) => console.log(m.env.fileMaxMb))"],
      { cwd: serverDir, env },
    );
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
    return Number(r.stdout.toString().trim());
  }
  assert.equal(loadFileMaxMb({}), 25);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: '' }), 25);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: 'abc' }), 25);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: '0' }), 25);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: '-3' }), 25);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: '40' }), 40);
  assert.equal(loadFileMaxMb({ FILE_MAX_MB: '12.5' }), 12.5);
});