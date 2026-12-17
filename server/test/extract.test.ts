import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdir, mkdtemp, symlink, writeFile, rm } from 'node:fs/promises';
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
function buildPdf(pageTexts: string[], title?: string): Buffer {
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
  let infoObj = 0;
  if (title !== undefined) {
    infoObj = fontObj + 1;
    startObj(infoObj);
    push(`<< /Title (${title}) >>\nendobj\n`);
  }
  const xrefOffset = offset;
  const totalObjs = (infoObj || fontObj) + 1;
  push(`xref\n0 ${totalObjs}\n`);
  push('0000000000 65535 f \n');
  for (let n = 1; n <= fontObj; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  if (infoObj) push(`${String(offsets[infoObj]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${totalObjs} /Root 1 0 R${infoObj ? ` /Info ${infoObj} 0 R` : ''} >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** A one-page PDF whose text is drawn on a very tall page, so all of it stays inside the MediaBox. */
function buildTallPdf(text: string): Buffer {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += 40) lines.push(text.slice(i, i + 40));
  const height = 20 + lines.length * 14;
  const stream = lines.map((l, i) => `BT /F1 12 Tf 72 ${height - 10 - i * 14} Td (${l}) Tj ET`).join('\n');
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    'trailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF\n',
  ];
  return Buffer.concat(parts.map((p) => Buffer.from(p, 'latin1')));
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
function buildZip(entries: Array<{ name: string; data: string }>, gapBytes = 0): Buffer {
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
  return Buffer.concat([...local, centralBuf, Buffer.alloc(gapBytes, 0x41), eocd]);
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x7f]);

async function fixture(name: string, content: Buffer | string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

/** A fake model server: /props says it has vision; completions either reply empty or hang. */
function startFakeServer(mode: 'empty' | 'hang'): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/props') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ modalities: { vision: true } }));
        return;
      }
      if (mode === 'empty') {
        req.on('data', () => undefined);
        req.on('end', () => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }));
        });
      }
      // 'hang': never answer, so the request times out.
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
      });
    });
  });
}

/** Runs a vision script in a child process with a controlled LLM_BASE_URL. */
function runVisionChild(script: string, llmBaseUrl: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SESSION_SECRET: 'test-secret', LLM_BASE_URL: llmBaseUrl };
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { cwd: serverDir, env });
    let out = '';
    let err = '';
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) { reject(new Error(`child exited ${code}: ${err}`)); return; }
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        reject(new Error(`child output was not JSON: ${out}\n${err}`));
      }
    });
  });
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

test('a forged Pages line inside PDF metadata does not drive the page loop', async () => {
  const pdf = await fixture('forged.pdf', buildPdf(['Hello page one', 'Second page text'], 'x\nPages: 2000000000'));
  const res = await extract(pdf, 'forged.pdf');
  assert.equal(res.status, 'ready');
  assert.equal(res.parts.length, 2);
  assert.deepEqual(res.parts.map((p) => p.label), ['p.1', 'p.2']);
});

test('an abort while pdfinfo runs rejects instead of returning a half result', async () => {
  const pdf = await fixture('abort-info.pdf', buildPdf(['Hello page one']));
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stopped during pdfinfo')), 0);
  await assert.rejects(() => extract(pdf, 'abort-info.pdf', ac.signal), /stopped during pdfinfo/);
});

test('an abort during a page scan rejects instead of returning a half result', async () => {
  const pdf = await fixture('abort-scan.pdf', buildPdf(['Hello page one', '']));
  const ac = new AbortController();
  setVisionForTests(async () => {
    ac.abort(new Error('stopped during vision'));
    return { text: 'late text', unclear: false };
  });
  await assert.rejects(() => extract(pdf, 'abort-scan.pdf', ac.signal), /stopped during vision/);
});

test('a character-cap cut on the last page of a PDF still reports a skipped part', async () => {
  const pdf = await fixture('cap-last.pdf', buildTallPdf('a'.repeat(250_000)));
  const res = await extract(pdf, 'cap-last.pdf');
  assert.equal(res.status, 'partial');
  const skipped = res.parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /200000-character limit/);
});

test('a character-cap cut on the last text chunk does not report a reversed range', async () => {
  const path = await fixture('cap-last.txt', 'a'.repeat(204_000));
  const res = await extract(path, 'cap-last.txt');
  assert.equal(res.status, 'partial');
  const skipped = res.parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.doesNotMatch(skipped[0].note, /18-17/);
  assert.match(skipped[0].note, /200000-character limit/);
});

test('zipEntries rejects a zip whose central directory does not end at the end record', async () => {
  const gapped = await fixture('gap.zip', buildZip([{ name: 'word/document.xml', data: '<doc/>' }], 8));
  assert.equal(await zipEntries(gapped), null);
  const tight = await fixture('tight.zip', buildZip([{ name: 'word/document.xml', data: '<doc/>' }]));
  assert.ok(await zipEntries(tight));
});

test('zipEntries rejects a zip whose record count does not match the directory', async () => {
  const buf = buildZip([{ name: 'word/document.xml', data: '<doc/>' }]);
  const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  buf.writeUInt16LE(2, eocdPos + 10);
  const path = await fixture('count.zip', buf);
  assert.equal(await zipEntries(path), null);
});

test('an image over 10 MB is reported as too large, not as an unreadable model', async () => {
  const big = await fixture('big.png', Buffer.concat([PNG_HEADER, Buffer.alloc(11 * 1024 * 1024, 3)]));
  setVisionForTests(async () => ({ text: 'never called', unclear: false }));
  const res = await extract(big, 'big.png');
  assert.equal(res.status, 'unreadable');
  assert.equal(res.parts.length, 1);
  assert.equal(res.parts[0].note, 'The image is too large.');
});

test('an empty vision reply is a blank page, not a missing backend', async () => {
  const server = await startFakeServer('empty');
  try {
    const out = await runVisionChild(
      "import('./src/files/vision.ts').then(async (m) => { console.log(JSON.stringify(await m.transcribe(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'))); })",
      server.url,
    );
    assert.deepEqual(out, { text: '', unclear: false });
  } finally {
    await server.close();
  }
});

test('a vision timeout is reported as timed out', async () => {
  const server = await startFakeServer('hang');
  try {
    const out = await runVisionChild(
      "import('./src/files/vision.ts').then(async (m) => { m.setRequestTimeoutForTests(300); console.log(JSON.stringify(await m.transcribeOutcome(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'))); })",
      server.url,
    );
    assert.deepEqual(out, { transcription: null, failure: 'timed-out' });
  } finally {
    await server.close();
  }
});

test('a missing poppler binary is reported as a server problem, not a bad file', async () => {
  const pdf = await fixture('nopath.pdf', buildPdf(['Hello page one']));
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e',
      "import('./src/files/extract.ts').then(async (m) => { console.log(JSON.stringify(await m.extract(process.argv[1], 'x.pdf'))); })",
      pdf],
    {
      cwd: serverDir,
      env: { PATH: '', HOME: process.env.HOME, SESSION_SECRET: 'test-secret', LLM_BASE_URL: 'http://127.0.0.1:9/v1' },
    },
  );
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  const res = JSON.parse(r.stdout.toString().trim());
  assert.equal(res.status, 'unreadable');
  assert.equal(res.parts.length, 1);
  assert.equal(res.parts[0].note, 'Poppler is not installed on this server.');
});

test('a poppler tool missing under a present prlimit is a server problem, not a bad file', async () => {
  const prlimit = spawnSync('which', ['prlimit'], { encoding: 'utf8' }).stdout?.trim();
  assert.ok(prlimit, 'prlimit must be installed for this test');
  const binDir = join(dir, 'only-prlimit');
  await mkdir(binDir, { recursive: true });
  await symlink(prlimit, join(binDir, 'prlimit'));
  const pdf = await fixture('no-tool.pdf', buildPdf(['Hello page one']));
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e',
      "import('./src/files/extract.ts').then(async (m) => { console.log(JSON.stringify(await m.extract(process.argv[1], 'x.pdf'))); })",
      pdf],
    {
      cwd: serverDir,
      env: { PATH: binDir, HOME: process.env.HOME, SESSION_SECRET: 'test-secret', LLM_BASE_URL: 'http://127.0.0.1:9/v1' },
    },
  );
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  const res = JSON.parse(r.stdout.toString().trim());
  assert.equal(res.status, 'unreadable');
  assert.equal(res.parts.length, 1);
  assert.equal(res.parts[0].note, 'Poppler is not installed on this server.');
  assert.match(r.stderr.toString(), /pdfinfo was not found on PATH/);
});