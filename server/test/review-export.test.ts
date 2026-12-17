import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// exceljs is CommonJS and tsx mangles some of its dependency shims, so both the route and this
// test load the self-contained CommonJS bundle the package publishes, the same way the route does.
const exceljs = (await import('exceljs/dist/exceljs.bare.js')) as any;
const Workbook: new () => any = exceljs.default?.Workbook ?? exceljs.Workbook;

import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';

const app = createApp();
const T0 = now();
const USER = 'u_re_a';
const OTHER = 'u_re_b';

for (const u of [USER, OTHER]) {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(u, `${u}@example.test`, u.toUpperCase(), T0);
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${u}`, u, T0, T0 + 30 * 86_400_000);
}

const cookie = (u: string) => `taskbot_session=tok_${u}`;
const req = (userId: string | null, path: string) =>
  app.request(`/api/review${path}`, { headers: userId === null ? {} : { Cookie: cookie(userId) } });
const json = async (res: Response) => (await res.json()) as any;

function seedDoc(id: string, opts: { userId?: string; taskId?: string | null; updatedAt?: number; versions: { version: number; title: string; text: string; format?: string; status?: string }[] } = { versions: [] }) {
  const userId = opts.userId ?? USER;
  const t = opts.updatedAt ?? now();
  db.prepare('INSERT OR REPLACE INTO deliverables(id,user_id,task_id,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(id, userId, opts.taskId ?? null, t, t);
  for (const v of opts.versions) {
    db.prepare('INSERT OR REPLACE INTO deliverable_versions(deliverable_id,version,title,text,origin,status,format,sources,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, v.version, v.title, v.text, v.status === 'proposed' ? 'routine' : 'user', v.status ?? 'accepted', v.format ?? 'csv', '[]', t);
  }
}

function seedFile(id: string, opts: { userId?: string; name: string; assigned?: boolean; createdAt?: number; taskId?: string | null } = { name: 'x' }) {
  const t = opts.createdAt ?? now();
  db.prepare('INSERT OR REPLACE INTO files(id,user_id,task_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, opts.userId ?? USER, opts.taskId ?? null, opts.assigned === false ? null : t, opts.name, 'text/plain', 3, 'sha', 'upload', 'ready', t);
}

/** The cells of the first worksheet of an exported xlsx, as written. */
async function cellsOf(body: Uint8Array): Promise<any[][]> {
  const wb = new Workbook();
  await wb.xlsx.load(Buffer.from(body));
  const sheet = wb.worksheets[0];
  assert.equal(sheet.name, 'Sheet1');
  const out: any[][] = [];
  sheet.eachRow((row: any) => out.push(row.values.slice(1).map((v: any) => (v !== undefined && v !== null ? v.text ?? v : null))));
  return out;
}

const exportDoc = async (id: string, version?: number) => {
  const res = await req(USER, `/documents/${id}/export.xlsx${version === undefined ? '' : `?version=${version}`}`);
  assert.equal(res.status, 200);
  return cellsOf(new Uint8Array(await res.arrayBuffer()));
};

beforeEach(() => {
  db.prepare("DELETE FROM deliverable_versions WHERE deliverable_id LIKE 're_%'").run();
  db.prepare("DELETE FROM deliverables WHERE id LIKE 're_%'").run();
  db.prepare("DELETE FROM files WHERE id LIKE 're_%'").run();
});

test('a csv document exports as a spreadsheet with quoting, numbers and formula guards', async () => {
  seedDoc('re_d1', {
    versions: [{ version: 1, title: 'Sales', text: 'name,note,value,code\n"quoted ""inner""","two\nlines",-50,007\n=1+1,+x,@y,-abc,1234567890123456\n' }],
  });
  const res = await req(USER, '/documents/re_d1/export.xlsx');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(res.headers.get('content-disposition')!, /^attachment; filename="Sales\.xlsx"; filename\*=UTF-8''Sales\.xlsx$/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const cells = await cellsOf(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(cells[0], ['name', 'note', 'value', 'code']);
  assert.deepEqual(cells[1], ['quoted "inner"', 'two\nlines', -50, '007']);
  assert.deepEqual(cells[2], ["'=1+1", "'+x", "'@y", "'-abc", '1234567890123456']);

  // XML-invalid control characters are dropped before the formula guard, so a value that only
  // looks like a formula after stripping is guarded like any other formula.
  seedDoc('re_d1c', { versions: [{ version: 1, title: 'X', text: 'a\n\u0007=1+1\n\u0000plain\n' }] });
  const ctrl = await exportDoc('re_d1c');
  assert.equal(ctrl[1][0], "'=1+1");
  assert.equal(ctrl[2][0], 'plain');

  // A 16-digit number is text, not a number.
  seedDoc('re_d2', { versions: [{ version: 1, title: 'N', text: 'a\n123456789012345\n1234567890123456\n-0.5\n' }] });
  const digits = await exportDoc('re_d2');
  assert.equal(digits[1][0], 123456789012345);
  assert.equal(digits[2][0], '1234567890123456');
  assert.equal(digits[3][0], -0.5);
});

test('an explicit version exports that version, and a leading BOM is dropped', async () => {
  seedDoc('re_d3', {
    versions: [
      { version: 1, title: 'Old', text: 'a\n1\n' },
      { version: 2, title: 'New', text: '\uFEFFa\n2\n' },
    ],
  });
  assert.deepEqual(await exportDoc('re_d3', 1), [['a'], [1]]);
  assert.deepEqual(await exportDoc('re_d3', 2), [['a'], [2]]);
  assert.deepEqual(await exportDoc('re_d3'), [['a'], [2]]);
});

test('a trailing newline adds no row and an unterminated quote takes the rest', async () => {
  seedDoc('re_d4', { versions: [{ version: 1, title: 'X', text: 'a,b\r\n1,2\r\n' }] });
  assert.deepEqual(await exportDoc('re_d4'), [['a', 'b'], [1, 2]]);
  seedDoc('re_d5', { versions: [{ version: 1, title: 'X', text: 'a,"un\nfinished' }] });
  assert.deepEqual(await exportDoc('re_d5'), [['a', 'un\nfinished']]);
  // A final quoted empty record with no trailing newline is a real empty field, not dropped.
  seedDoc('re_d5b', { versions: [{ version: 1, title: 'X', text: 'a,""' }] });
  assert.deepEqual(await exportDoc('re_d5b'), [['a', '']]);
  seedDoc('re_d5c', { versions: [{ version: 1, title: 'X', text: 'a,' }] });
  assert.deepEqual(await exportDoc('re_d5c'), [['a', '']]);
});

test('the row, column and cell caps are 413', async () => {
  const rowLine = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`).join(',');
  // 5,000 rows include the header.
  seedDoc('re_d6', { versions: [{ version: 1, title: 'X', text: `${rowLine(200)}\r\n${Array.from({ length: 4_999 }, () => `${rowLine(200)}\n`).join('')}` }] });
  assert.equal((await exportDoc('re_d6')).length, 5_000);
  seedDoc('re_d6b', { versions: [{ version: 1, title: 'X', text: `${rowLine(200)}\r\n${Array.from({ length: 5_000 }, () => `${rowLine(200)}\n`).join('')}` }] });
  assert.equal((await req(USER, '/documents/re_d6b/export.xlsx')).status, 413);

  seedDoc('re_d7', { versions: [{ version: 1, title: 'X', text: `${rowLine(200)}\n${rowLine(201)}\n` }] });
  assert.equal((await req(USER, '/documents/re_d7/export.xlsx')).status, 413);

  seedDoc('re_d8', { versions: [{ version: 1, title: 'X', text: `a\n${'x'.repeat(32_767)}\n` }] });
  assert.equal((await exportDoc('re_d8'))[1][0].length, 32_767);
  seedDoc('re_d9', { versions: [{ version: 1, title: 'X', text: `a\n${'x'.repeat(32_766)}\n` }] });
  assert.equal((await exportDoc('re_d9'))[1][0].length, 32_766);
  // The formula prefix counts towards the cell.
  seedDoc('re_d10', { versions: [{ version: 1, title: 'X', text: `a\n=${'x'.repeat(32_767)}\n` }] });
  assert.equal((await req(USER, '/documents/re_d10/export.xlsx')).status, 413);
  seedDoc('re_d10b', { versions: [{ version: 1, title: 'X', text: `a\n${'x'.repeat(32_768)}\n` }] });
  assert.equal((await req(USER, '/documents/re_d10b/export.xlsx')).status, 413);
});

test('a non-csv document is 400, a bad or unknown version is 400 or 404', async () => {
  seedDoc('re_d11', { versions: [{ version: 1, title: 'M', text: 'a\n1\n', format: 'markdown' }] });
  assert.equal((await req(USER, '/documents/re_d11/export.xlsx')).status, 400);

  seedDoc('re_d12', { versions: [{ version: 1, title: 'X', text: 'a\n1\n' }] });
  for (const v of ['0', '-1', 'x', '1.5', '']) assert.equal((await req(USER, `/documents/re_d12/export.xlsx?version=${v}`)).status, 400, v);
  assert.equal((await req(USER, '/documents/re_d12/export.xlsx?version=2')).status, 404);
});

test('the owner only, and only signed in', async () => {
  seedDoc('re_d13', { userId: OTHER, versions: [{ version: 1, title: 'Theirs', text: 'a\n1\n' }] });
  assert.equal((await req(USER, '/documents/re_d13/export.xlsx')).status, 404);
  assert.equal((await req(OTHER, '/documents/re_d13/export.xlsx')).status, 200);
  assert.equal((await req(null, '/documents/re_d13/export.xlsx')).status, 401);
  assert.equal((await req(null, '/collection')).status, 401);
});

test('the collection is this user only, assigned files only, newest first, and q is literal', async () => {
  seedDoc('re_doc_a', { updatedAt: T0 + 5, versions: [{ version: 1, title: 'Alpha', text: 'a\n1\n' }] });
  seedDoc('re_doc_b', { updatedAt: T0 + 4, taskId: 't1', versions: [{ version: 1, title: 'Old', text: 'a\n1\n' }, { version: 2, title: 'Beta', text: 'a\n1\n', status: 'proposed' }] });
  seedDoc('re_doc_c', { userId: OTHER, updatedAt: T0 + 9, versions: [{ version: 1, title: 'Alpha', text: 'a\n1\n' }] });
  seedFile('re_file_1', { name: '100%_done.pdf', assigned: false, createdAt: T0 + 8 });
  seedFile('re_file_2', { name: '100%_done.pdf', createdAt: T0 + 7 });
  seedFile('re_file_3', { name: 'notes.txt', userId: OTHER, createdAt: T0 + 6 });

  const all = await json(await req(USER, '/collection'));
  assert.deepEqual(
    all.items.map((i: any) => [i.type, i.id, i.title, i.updatedAt]),
    [
      ['file', 're_file_2', '100%_done.pdf', T0 + 7],
      ['document', 're_doc_a', 'Alpha', T0 + 5],
      ['document', 're_doc_b', 'Beta', T0 + 4],
    ],
  );
  assert.deepEqual(all.items[2], { type: 'document', id: 're_doc_b', title: 'Beta', updatedAt: T0 + 4, taskId: 't1', status: 'proposed' });

  const pct = await json(await req(USER, '/collection?q=100%'));
  assert.deepEqual(pct.items.map((i: any) => i.id), ['re_file_2'], 'a % in q is literal, not a wildcard');
  const under = await json(await req(USER, '/collection?q=%'));
  assert.deepEqual(under.items.map((i: any) => i.id), ['re_file_2'], 'an escaped % matches only that character');
  const none = await json(await req(USER, '/collection?q=zzz'));
  assert.deepEqual(none.items, []);

  assert.equal((await req(USER, '/collection?q=x'.concat('y'.repeat(199)))).status, 200);
  assert.equal((await req(USER, `/collection?q=${'y'.repeat(201)}`)).status, 400);
});

test('the collection is capped at 200 items', async () => {
  for (let i = 0; i < 120; i++) seedDoc(`re_cap_d${i}`, { updatedAt: T0 + i, versions: [{ version: 1, title: `D${i}`, text: 'a\n1\n' }] });
  for (let i = 0; i < 120; i++) seedFile(`re_cap_f${i}`, { name: `F${i}.txt`, createdAt: T0 + 1_000 + i });
  const res = await json(await req(USER, '/collection'));
  assert.equal(res.items.length, 200);
  assert.equal(res.items[0].id, 're_cap_f119');
  assert.equal(res.items[199].id, 're_cap_d40');
});