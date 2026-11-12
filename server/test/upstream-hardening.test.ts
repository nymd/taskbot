import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { db, now } from '../src/db.js';
import { policyFor, assertCronInterval } from '../src/agent/tools.js';
import { resolveApproval } from '../src/agent/loop.js';
import { userFromCookieHeader } from '../src/lib/auth.js';
import { attachVncRelay } from '../src/vnc.js';
import { appendRow, listRows } from '../src/store.js';

before(() => {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u1', 'u1@test.co', 'U1', Date.now());
});

// ---------- upstream #5: Composio meta-tools cannot bypass approval ----------

test('code-running and raw-API COMPOSIO meta-tools need approval as themselves', () => {
  for (const name of ['COMPOSIO_REMOTE_WORKBENCH', 'COMPOSIO_REMOTE_BASH_TOOL', 'COMPOSIO_PROXY_EXECUTE']) {
    assert.equal(policyFor('u1', name, {}).decision, 'ask', name);
  }
});

test('discovery meta-tools stay approval-free', () => {
  assert.equal(policyFor('u1', 'COMPOSIO_SEARCH_TOOLS', { query: 'email' }).decision, 'allow');
});

test('COMPOSIO_MULTI_EXECUTE_TOOL still approves its inner items', () => {
  const r = policyFor('u1', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] });
  assert.equal(r.decision, 'ask');
  assert.equal(r.key, 'GMAIL_SEND_EMAIL');
});

// ---------- upstream #6: a malformed cookie must not throw ----------

test('userFromCookieHeader survives a lone percent-escape', () => {
  assert.equal(userFromCookieHeader('grokbot_session=%'), null);
});

// ---------- upstream #4: a bad upgrade request must not crash the server ----------

test('malformed WebSocket upgrade closes the socket and the server keeps serving', async () => {
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  attachVncRelay(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.on('error', reject);
      sock.on('close', () => resolve());
      sock.setTimeout(5000, () => reject(new Error('upgrade socket was not closed')));
      sock.write('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    const res = await new Promise<{ code: number; body: string }>((resolve, reject) => {
      const req = http.get({ port, host: '127.0.0.1', path: '/' }, (r) => {
        let body = '';
        r.on('data', (b) => (body += b));
        r.on('end', () => resolve({ code: r.statusCode ?? 0, body }));
      });
      req.on('error', reject);
    });
    assert.equal(res.code, 200);
    assert.equal(res.body, 'ok');
  } finally {
    server.close();
  }
});

// ---------- upstream #7: an unknown approval decision is rejected ----------

test('resolveApproval rejects a decision that is not allow/always/deny and leaves the row pending', () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_h1', 'u1', 'B', t, t);
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('apr_h1', 'b_h1', 1, 'call_h1', 'GMAIL_SEND_EMAIL', 'pending', t);
  assert.throws(() => resolveApproval('u1', 'apr_h1', 'pwn' as any), /invalid decision/);
  const ap = db.prepare('SELECT status FROM approvals WHERE id=?').get('apr_h1') as any;
  assert.equal(ap.status, 'pending');
  db.prepare('DELETE FROM approvals WHERE id=?').run('apr_h1');
  db.prepare('DELETE FROM bots WHERE id=?').run('b_h1');
});

// ---------- upstream #8: schedules that run more than once a minute are rejected ----------

test('assertCronInterval rejects per-second schedules but accepts minute-granular ones', () => {
  assert.throws(() => assertCronInterval('* * * * * *', 'UTC'));
  assert.throws(() => assertCronInterval('*/30 * * * * *', 'UTC'));
  assertCronInterval('* * * * *', 'UTC');
  assertCronInterval('*/5 * * * *', 'UTC');
  assertCronInterval('0 9 * * *', 'UTC');
  assert.throws(() => assertCronInterval('not a cron', 'UTC'));
});

// ---------- upstream #3 (store clamp): listRows limit is clamped to 1..500 ----------

test('listRows clamps the limit: -1 gives one row, NaN and 1000 give all rows', () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_h2', 'u1', 'B', t, t);
  for (let i = 0; i < 3; i++) appendRow('b_h2', 'text', { type: 'text', text: `m${i}` } as any);
  assert.equal(listRows('b_h2', { limit: -1 }).length, 1);
  assert.equal(listRows('b_h2', { limit: NaN }).length, 3);
  assert.equal(listRows('b_h2', { limit: 1000 }).length, 3);
  db.prepare('DELETE FROM rows WHERE bot_id=?').run('b_h2');
  db.prepare('DELETE FROM bots WHERE id=?').run('b_h2');
});
