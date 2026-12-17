import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type ExcelJS from 'exceljs';
import { extractOffice, setForkForTests, setOfficeLimitsForTests, workerExecArgvForTests } from '../src/files/office.js';

// exceljs is CommonJS; require it directly because tsx mangles some of its dependency shims under ESM import.
// tsx also rewrites their require.mjs entries through esbuild, which mis-compiles a string-named re-export.
// Point those entries at their CommonJS index.js so exceljs loads under the test runner.
const Module = module as unknown as {
  _resolveFilename(request: string, parent: unknown, isMain: boolean, options?: unknown): string;
};
const tsxResolve = Module._resolveFilename;
Module._resolveFilename = function (request: string, ...rest: unknown[]): string {
  const resolved = tsxResolve.call(this, request, ...(rest as []));
  if (resolved.endsWith('/require.mjs')) {
    const cjs = resolved.slice(0, -'require.mjs'.length) + 'index.js';
    if (existsSync(cjs)) return cjs;
  }
  return resolved;
};
const { Workbook } = createRequire(import.meta.url)('exceljs');

let dir: string;
let counter = 0;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'taskbot-office-test-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  setOfficeLimitsForTests(null);
  setForkForTests(null);
});

async function fixture(name: string, content: string | Buffer): Promise<string> {
  const path = join(dir, `${String(++counter).padStart(3, '0')}-${name}`);
  await writeFile(path, content);
  return path;
}

function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const b of buf) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** Builds a zip with stored (uncompressed) entries: everything a minimal docx needs. */
function buildZip(entries: Array<{ name: string; data: string; uncompressedSize?: number }>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.data, 'utf8');
    const crc = crc32(data);
    const declaredSize = e.uncompressedSize ?? data.length;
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
    ch.writeUInt32LE(declaredSize, 24);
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

async function buildXlsx(build: (wb: InstanceType<typeof Workbook>) => void): Promise<string> {
  const wb = new Workbook();
  build(wb);
  const path = await fixture(`book-${counter}.xlsx`, await wb.xlsx.writeBuffer());
  return path;
}

/** A minimal docx: one XML part; mammoth turns <w:t> runs into paragraph text. */
function buildDocx(paragraphs: string[]): Buffer {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  return buildZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: 'word/document.xml', data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>` },
  ]);
}

/** True when a node process is running the office worker (matched on the command line, not on task text). */
function workerRunning(): boolean {
  try {
    const out = execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8' });
    return out.split('\n').some((line) => line.trimStart().startsWith('node ') && line.includes('office-worker'));
  } catch {
    return false;
  }
}

test('an xlsx with two sheets reports labels, row numbers, formulas and dates', async () => {
  const path = await buildXlsx((wb) => {
    const s1 = wb.addWorksheet('Budget');
    s1.getCell('A1').value = 'Item';
    s1.getCell('B1').value = 'Amount';
    s1.getCell('A2').value = 'Rent';
    s1.getCell('B2').value = { formula: '1000+500', result: 1500 };
    const s2 = wb.addWorksheet('Dates');
    s2.getCell('A1').value = new Date(Date.UTC(2024, 2, 15));
    s2.getCell('A2').value = new Date(Date.UTC(2024, 2, 15, 13, 30));
    s2.getCell('A3').value = { error: '#DIV/0!' };
  });
  const parts = await extractOffice(path, 'xlsx');
  const ok = parts.filter((p) => p.status === 'ok');
  assert.deepEqual(ok.map((p) => p.label), ['Sheet "Budget"', 'Sheet "Dates"']);
  assert.ok(ok.every((p) => p.kind === 'sheet'));
  assert.equal(ok[0].text, '1: Item\tAmount\n2: Rent\t1500');
  assert.equal(ok[1].text, '1: 2024-03-15\n2: 2024-03-15 13:30:00\n3: #DIV/0!');
  assert.deepEqual(parts.map((p) => p.ord), [0, 1]);
});

test('a docx reports its text as numbered text parts', async () => {
  const path = await fixture('doc.docx', buildDocx(['Hello world', 'Second paragraph']));
  const parts = await extractOffice(path, 'docx');
  assert.equal(parts.length, 1);
  assert.equal(parts[0].label, 'text 1');
  assert.equal(parts[0].kind, 'text');
  assert.equal(parts[0].status, 'ok');
  assert.match(parts[0].text, /Hello world/);
  assert.match(parts[0].text, /Second paragraph/);
});

test('a csv reports numbered lines under Sheet "CSV"', async () => {
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  const parts = await extractOffice(path, 'csv');
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0], { ord: 0, label: 'Sheet "CSV"', kind: 'sheet', text: '1: a,b\n2: 1,2', status: 'ok', note: '' });
});

test('a formula without a cached result shows the formula text', async () => {
  const path = await buildXlsx((wb) => {
    const ws = wb.addWorksheet('Raw');
    ws.getCell('A1').value = { formula: 'SUM(B1:B2)', result: undefined };
    ws.getCell('A2').value = { richText: [{ text: 'bold ' }, { text: 'word' }], font: { bold: true } };
    ws.getCell('A3').value = { text: 'link', hyperlink: 'https://example.com' };
  });
  const parts = await extractOffice(path, 'xlsx');
  assert.equal(parts[0].text, '1: =SUM(B1:B2)\n2: bold word\n3: link');
});

test('long sheets and text are split at 12000 characters on line ends', async () => {
  const lines: string[] = [];
  for (let i = 0; i < 300; i++) lines.push(`row ${String(i).padStart(4, '0')} ${'x'.repeat(50)}`);
  const path = await fixture('big.csv', `${lines.join('\n')}\n`);
  const parts = await extractOffice(path, 'csv');
  assert.ok(parts.length > 1);
  assert.equal(parts[0].label, 'Sheet "CSV"');
  assert.equal(parts[1].label, 'Sheet "CSV" (2)');
  for (const p of parts) {
    assert.ok(p.text.length <= 12_000, `part of ${p.text.length} characters`);
    assert.ok(!p.text.startsWith(' ') || p.label !== 'Sheet "CSV"');
  }
  assert.equal(parts.map((p) => p.text).join('').split('\n').length, 300);
  assert.deepEqual(parts.map((p) => p.ord), parts.map((_, i) => i));
});

test('the 200000-character cap truncates the crossing part and notes the rest', async () => {
  // 2800 lines of ~74 characters cross the 200000 cap inside one sheet.
  const lines: string[] = [];
  for (let i = 0; i < 2800; i++) lines.push(`row ${String(i).padStart(4, '0')} ${'y'.repeat(64)}`);
  const path = await fixture('huge.csv', `${lines.join('\n')}\n`);
  const parts = await extractOffice(path, 'csv');
  const total = parts.filter((p) => p.status === 'ok').reduce((sum, p) => sum + p.text.length, 0);
  assert.ok(total <= 200_000);
  assert.ok(total > 190_000);
  const skipped = parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /200000-character limit/);
  assert.deepEqual(parts.map((p) => p.ord), parts.map((_, i) => i));
});

test('a 20 MB csv is capped without building the whole file in memory', async () => {
  // Building the file whole peaked near 220 MB RSS; the line-by-line worker stays
  // near 120 MB, so the 160 MB limit must not kill it.
  setOfficeLimitsForTests({ maxRssBytes: 160 * 1024 * 1024 });
  const lines: string[] = [];
  for (let i = 0; i < 280_000; i++) lines.push(`row ${String(i).padStart(6, '0')} ${'y'.repeat(64)}`);
  const path = await fixture('huge20.csv', `${lines.join('\n')}\n`);
  const parts = await extractOffice(path, 'csv');
  const total = parts.filter((p) => p.status === 'ok').reduce((sum, p) => sum + p.text.length, 0);
  assert.ok(total <= 200_000);
  assert.ok(total > 190_000);
  const skipped = parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /200000-character limit/);
  assert.deepEqual(parts.map((p) => p.ord), parts.map((_, i) => i));
});

test('a huge xlsx row is capped and the crossing sheet is left out with a note', async () => {
  const path = await buildXlsx((wb) => {
    const first = wb.addWorksheet('First');
    first.getCell('A1').value = 'kept content';
    const wide = wb.addWorksheet('Wide');
    for (let c = 1; c <= 200; c++) wide.getCell(1, c).value = `c${c}${'x'.repeat(2000)}`;
  });
  const parts = await extractOffice(path, 'xlsx');
  const ok = parts.filter((p) => p.status === 'ok');
  assert.deepEqual(ok.map((p) => [p.label, p.text]), [['Sheet "First"', '1: kept content']]);
  const skipped = parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /200000-character limit/);
  assert.deepEqual(parts.map((p) => p.ord), parts.map((_, i) => i));
});

test('a sheet starting in a far column near the cap still reports the limit note', async () => {
  // Fill the first sheet to just under the cap, then add a second sheet whose only
  // content starts at column AZ (52). The empty cells before AZ consume the budget, so
  // eachCell stops early and lastNonEmpty stays -1; without recording that the row
  // stopped early, capHit is never set and later rows vanish with no note.
  const path = await buildXlsx((wb) => {
    const first = wb.addWorksheet('First');
    // Build a sheet just under the cap: ~2351 lines of ~80 chars each = ~199,916 chars,
    // leaving only ~84 budget for the next sheet. The 51 empty cells before AZ consume
    // all of it, so eachCell stops before reaching the content at column AZ.
    for (let i = 1; i <= 2351; i++) first.getCell(`A${i}`).value = `r${i} ${'x'.repeat(73)}`;
    const far = wb.addWorksheet('Far');
    // Add rows with content at column AZ (52), leaving columns A-AY empty.
    for (let i = 1; i <= 5; i++) {
      far.getCell(i, 52).value = `row ${i} in AZ`;
    }
  });
  const parts = await extractOffice(path, 'xlsx');
  const skipped = parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /200000-character limit/);
});

test('over 20 sheets are left out with a note naming the limit', async () => {
  const path = await buildXlsx((wb) => {
    for (let i = 1; i <= 23; i++) {
      const ws = wb.addWorksheet(`S${i}`);
      ws.getCell('A1').value = `content of sheet ${i}`;
    }
  });
  const parts = await extractOffice(path, 'xlsx');
  const ok = parts.filter((p) => p.status === 'ok');
  assert.equal(ok.length, 20);
  const skipped = parts.filter((p) => p.status === 'skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].note, /20-sheet limit/);
  assert.ok(skipped[0].note.includes('21-23'));
});

test('a zip declaring over 200 MB uncompressed is refused without starting a child', async () => {
  const path = await fixture('bomb.docx', buildZip([
    { name: 'word/document.xml', data: '<doc/>', uncompressedSize: 201 * 1024 * 1024 },
  ]));
  const parts = await extractOffice(path, 'docx');
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0], { ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'Over the 200 MB uncompressed-size limit.' });
  assert.ok(!workerRunning());
});

test('a corrupt xlsx gives one skipped part', async () => {
  const path = await fixture('broken.xlsx', buildZip([{ name: 'xl/workbook.xml', data: 'this is not a workbook' }]));
  const parts = await extractOffice(path, 'xlsx');
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, 'skipped');
  assert.equal(parts[0].text, '');
  assert.ok(parts[0].note.length > 0 && parts[0].note.length < 120);
});

test('a 1 ms timeout kills the child and gives one skipped part', async () => {
  setOfficeLimitsForTests({ timeoutMs: 1 });
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  const parts = await extractOffice(path, 'csv');
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, 'skipped');
  assert.ok(!workerRunning());
});

test('a 1-byte RSS limit kills the child and gives one skipped part', async () => {
  setOfficeLimitsForTests({ maxRssBytes: 1 });
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  const parts = await extractOffice(path, 'csv');
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, 'skipped');
  assert.ok(!workerRunning());
});

test('an aborted signal rejects', async () => {
  const controller = new AbortController();
  controller.abort();
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  await assert.rejects(() => extractOffice(path, 'csv', controller.signal));
});

test('a child that fails to spawn settles at once, without a close that never comes', async () => {
  // A child that cannot be spawned emits 'error' and may never emit 'exit' or
  // 'close': the promise must settle on the error instead of waiting for them.
  const fake = new EventEmitter();
  setForkForTests((() => fake as unknown as ChildProcess) as typeof fork);
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  setImmediate(() => fake.emit('error', new Error('spawn ENOENT')));
  const parts = await extractOffice(path, 'csv');
  assert.equal(parts.length, 1);
  assert.equal(parts[0].status, 'skipped');
  assert.match(parts[0].note, /could not be parsed/);
});

test('no child is left running after extraction', async () => {
  const path = await fixture('data.csv', 'a,b\n1,2\n');
  const parts = await extractOffice(path, 'csv');
  assert.equal(parts[0].status, 'ok');
  assert.ok(!workerRunning());
});

test('the worker never inherits an --env-file flag that would reload the parent secrets', async () => {
  const envFile = join(dir, 'fake.env');
  await writeFile(envFile, 'OFFICE_TEST_SECRET=hunter2\n');
  const argv = [
    `--env-file=${envFile}`,
    '--env-file', envFile,
    `--env-file-if-exists=${envFile}`,
    '--env-file-if-exists', envFile,
    '--import', 'tsx',
    '--import=tsx',
    '--max-old-space-size=4096',
    '--test',
  ];
  const out = workerExecArgvForTests(argv);
  assert.ok(!out.some((f) => f.startsWith('--env-file')), `env-file flag leaked: ${out.join(' ')}`);
  assert.ok(!out.some((f) => f.startsWith('--test')), `test flag leaked: ${out.join(' ')}`);
  assert.ok(!out.some((f) => f.startsWith('--import') || f.startsWith('--loader') || f.startsWith('--require')));
  assert.ok(!out.some((f) => f.startsWith('--max-old-space-size=4096')));
  assert.ok(out.includes('--max-old-space-size=512'));
});
