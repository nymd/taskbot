import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { db } from '../src/db.js';
import { delegationsApi, delegationsTick, setRunnerForTests, setDelegationsDirForTests, startDelegatedRun, type Runner } from '../src/delegations.js';
import { DELEGATION_TOOLS } from '../src/agent/tools-delegations.js';

const AT = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 3_600_000;
const tool = DELEGATION_TOOLS[0];

interface Call {
  userId: string;
  command: string;
  timeoutSec: number;
}

let calls: Call[];
let handler: (call: Call) => { output: string; exit_code: number } | Promise<{ output: string; exit_code: number }>;

const recordRunner: Runner = async (userId, command, timeoutSec) => {
  const call: Call = { userId, command, timeoutSec };
  calls.push(call);
  return handler(call);
};

function seedUser(id: string): void {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', AT);
}

function login(userId: string): string {
  seedUser(userId);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, Date.now(), Date.now() + 30 * 24 * HOUR);
  return `grokbot_session=tok_${userId}`;
}

function seedRow(id: string, userId: string, status: string, opts: { executor?: string; startedAt?: number; result?: string } = {}): void {
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, 'b_d', 'user', opts.executor ?? 'codex', '', 'brief', status, opts.result ?? '', opts.startedAt ?? AT, AT, AT);
}

const row = (id: string) => db.prepare('SELECT * FROM delegations WHERE id=?').get(id) as any;
const inboxItems = (id: string) => db.prepare('SELECT * FROM inbox_items WHERE dedupe_key=?').all(`delegation:${id}`) as any[];

function ctx(userId = 'u_d', botId = 'b_d') {
  return { userId, botId, enqueueBotMessage: () => {}, depth: 0, origin: 'user' as const };
}

beforeEach(() => {
  calls = [];
  handler = () => ({ output: 'started', exit_code: 0 });
  setRunnerForTests(recordRunner);
  db.prepare('DELETE FROM delegations').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM auth_sessions').run();
});

afterEach(() => {
  setRunnerForTests(null);
  setDelegationsDirForTests(null);
});

// ---------- start ----------

test('start inserts a running row whose command carries the base64 brief and never the raw text', async () => {
  seedUser('u_d');
  const brief = 'fix $(rm -rf /) and handle "quotes" & $HOME';
  const res = await tool.impl({ executor: 'codex', brief }, ctx());
  const out = JSON.parse(res.output as string);
  assert.equal(out.status, 'running');
  const id = out.id;
  assert.match(id, /^[A-Za-z0-9_-]+$/);
  const r = row(id);
  assert.equal(r.status, 'running');
  assert.equal(r.user_id, 'u_d');
  assert.equal(r.bot_id, 'b_d');
  assert.equal(r.origin, 'user');
  assert.equal(r.executor, 'codex');
  assert.equal(r.brief, brief);
  assert.ok(r.started_at > 0, 'the row records when it started');
  assert.equal(calls.length, 1);
  const b64 = Buffer.from(brief, 'utf8').toString('base64');
  assert.ok(calls[0].command.includes(b64), 'the command carries the base64 of the brief');
  assert.ok(!calls[0].command.includes('rm -rf /'), 'the raw brief is not interpolated');
  assert.ok(!calls[0].command.includes('"quotes"'), 'the raw brief is not interpolated');
  assert.ok(calls[0].command.includes('/root/grokbot/delegations/'), 'the run directory is created');
});

test('the brief reaches the coding agent after -- for both executors', async () => {
  seedUser('u_d');
  await tool.impl({ executor: 'codex', brief: 'add --version to the script' }, ctx());
  assert.ok(calls[0].command.includes('codex exec --skip-git-repo-check --sandbox workspace-write -- "$(cat ../brief.txt)"'));
  calls = [];
  await tool.impl({ executor: 'claude-code', brief: 'x' }, ctx());
  assert.ok(calls[0].command.includes('claude -p --permission-mode acceptEdits -- "$(cat ../brief.txt)"'));
});

test('an unknown executor is refused and the runner is never called', async () => {
  seedUser('u_d');
  const res = await tool.impl({ executor: 'x; id', brief: 'go' }, ctx());
  assert.notEqual(res.output, JSON.stringify({ id: 'anything', status: 'running' }));
  assert.equal(calls.length, 0, 'the runner is never called');
  assert.equal((db.prepare('SELECT count(*) AS n FROM delegations').get() as any).n, 0, 'no row is inserted');
});

test('a throwing runner yields the fixed string and a failed row, with SECRET nowhere', async () => {
  seedUser('u_d');
  handler = () => {
    throw new Error('SECRET');
  };
  const res = await tool.impl({ executor: 'codex', brief: 'go' }, ctx());
  assert.equal(res.output, 'could not start the coding agent');
  assert.ok(!(res.summary ?? '').includes('SECRET'), 'the summary carries no error message');
  const r = row((db.prepare('SELECT id FROM delegations').get() as any).id);
  assert.equal(r.status, 'failed');
  assert.ok(!JSON.stringify(res).includes('SECRET'), 'no output contains SECRET');
});

test('a 4th concurrent delegation is refused and nothing starts', async () => {
  seedUser('u_d');
  const a = await tool.impl({ executor: 'codex', brief: 'a' }, ctx());
  const b = await tool.impl({ executor: 'codex', brief: 'b' }, ctx());
  const c = await tool.impl({ executor: 'codex', brief: 'c' }, ctx());
  assert.ok(a.output && b.output && c.output);
  calls = [];
  const res = await tool.impl({ executor: 'codex', brief: 'd' }, ctx());
  assert.notEqual(res.output, JSON.stringify({ id: 'x', status: 'running' }));
  assert.equal(calls.length, 0, 'nothing started');
});

// ---------- the generated commands really run under bash ----------

function bash(command: string, cwd: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
}

function withStubBin(name: string, body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-bin-'));
  fs.writeFileSync(path.join(dir, name), body);
  fs.chmodSync(path.join(dir, name), 0o755);
  return dir;
}

test('an uncreatable run directory makes the start command exit non-zero', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-root-'));
  const inner = path.join(root, 'inner');
  fs.mkdirSync(inner);
  fs.chmodSync(inner, 0o500);
  setDelegationsDirForTests(inner);
  let command = '';
  setRunnerForTests(async (_u, c) => {
    command = c;
    return { output: '', exit_code: 0 };
  });
  await startDelegatedRun('u_d', 'g_bash1', 'codex', 'brief');
  const out = bash(command, os.tmpdir());
  assert.notEqual(out.status, 0, `bash exits non-zero when the run directory cannot be created; stderr: ${out.stderr}`);
});

test('the start command returns in under 2 s with a 5 s stub agent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-root-'));
  const bin = withStubBin('codex', '#!/bin/sh\nsleep 5\n');
  setDelegationsDirForTests(root);
  let command = '';
  setRunnerForTests(async (_u, c) => {
    command = c;
    return { output: '', exit_code: 0 };
  });
  await startDelegatedRun('u_d', 'g_bash2', 'codex', 'brief');
  const started = Date.now();
  const out = bash(command, os.tmpdir(), { PATH: `${bin}:${process.env.PATH}` });
  const elapsed = Date.now() - started;
  assert.equal(out.status, 0);
  assert.ok(elapsed < 2000, `stdout closed in ${elapsed} ms, expected under 2000 ms`);
});

test('a non-zero exit_code from the start call marks the row failed', async () => {
  seedUser('u_d');
  handler = () => ({ output: 'nope', exit_code: 1 });
  const res = await tool.impl({ executor: 'codex', brief: 'go' }, ctx());
  assert.equal(res.output, 'could not start the coding agent');
  const r = row((db.prepare('SELECT id FROM delegations').get() as any).id);
  assert.equal(r.status, 'failed');
});

// ---------- tick ----------

test('tick: exit 0 moves the row to review and files one inbox item without the output text', async () => {
  seedUser('u_d');
  seedRow('g_rev', 'u_d', 'running', { executor: 'codex' });
  handler = () => ({ output: '0\n---\nthe secret agent output', exit_code: 0 });
  await delegationsTick(AT);
  const r = row('g_rev');
  assert.equal(r.status, 'review');
  assert.equal(r.result, 'the secret agent output');
  const items = inboxItems('g_rev');
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'finding');
  assert.ok(items[0].title.includes('codex'), 'the title names the executor');
  assert.ok(!items[0].title.includes('secret agent output') && !(items[0].body ?? '').includes('secret agent output'), 'no output text in the item');
});

test('tick: a non-zero exit moves the row to failed', async () => {
  seedUser('u_d');
  seedRow('g_fail', 'u_d', 'running');
  handler = () => ({ output: '1\n---\nboom', exit_code: 0 });
  await delegationsTick(AT);
  const r = row('g_fail');
  assert.equal(r.status, 'failed');
  assert.equal(r.result, 'boom');
  assert.equal(inboxItems('g_fail').length, 1);
});

test('tick: a young row with no exit is left unchanged', async () => {
  seedUser('u_d');
  seedRow('g_young', 'u_d', 'running', { startedAt: AT - HOUR });
  handler = () => ({ output: 'none\n---\n', exit_code: 0 });
  await delegationsTick(AT);
  assert.equal(row('g_young').status, 'running');
  assert.equal(calls.some((c) => c.command.includes('pkill')), false, 'no kill for a young row');
});

test('tick: older than 2 hours with no exit kills (pkill -TERM -s) then fails; a throwing kill leaves it running', async () => {
  seedUser('u_d');
  seedRow('g_old', 'u_d', 'running', { startedAt: AT - 3 * HOUR });
  handler = (call) => (call.command.includes('pkill -TERM -s') ? { output: '', exit_code: 0 } : { output: 'none\n---\n', exit_code: 0 });
  await delegationsTick(AT);
  const kills = calls.filter((c) => c.command.includes('pkill -TERM -s'));
  assert.equal(kills.length, 1, 'exactly one kill ran');
  assert.ok(kills[0].command.includes('/root/grokbot/delegations/g_old'), 'the kill names the run directory');
  assert.ok(kills[0].command.includes('/cancel'), 'the kill marks the run cancelled');
  assert.equal(row('g_old').status, 'failed');
  assert.equal(row('g_old').result, 'timed out after 2 hours');

  seedRow('g_old2', 'u_d', 'running', { startedAt: AT - 3 * HOUR });
  calls = [];
  handler = (call) => {
    if (call.command.includes('pkill -TERM -s')) throw new Error('unreachable');
    return { output: 'none\n---\n', exit_code: 0 };
  };
  await delegationsTick(AT);
  assert.equal(row('g_old2').status, 'running', 'a failed kill leaves the row running');
});

test('tick: older than 24 hours fails even when the computer is unreachable', async () => {
  seedUser('u_d');
  seedRow('g_vold', 'u_d', 'running', { startedAt: AT - 25 * HOUR });
  handler = () => {
    throw new Error('unreachable');
  };
  await delegationsTick(AT);
  assert.equal(row('g_vold').status, 'failed');
});

test('tick: a throwing poll leaves a young row alone', async () => {
  seedUser('u_d');
  seedRow('g_poll', 'u_d', 'running', { startedAt: AT - HOUR });
  handler = () => {
    throw new Error('unreachable');
  };
  await delegationsTick(AT);
  assert.equal(row('g_poll').status, 'running');
  assert.equal(inboxItems('g_poll').length, 0);
});

// ---------- cancel ----------

test('cancel while the start call is pending runs the kill after start returns', async () => {
  seedUser('u_d');
  const cookie = login('u_d');
  let releaseStart: () => void = () => {};
  let startResolved = false;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  handler = (call) => {
    if (call.command.includes('nohup setsid')) {
      return startGate.then(() => {
        startResolved = true;
        return { output: 'started', exit_code: 0 };
      });
    }
    return { output: '', exit_code: 0 };
  };
  const pending = tool.impl({ executor: 'codex', brief: 'go' }, ctx('u_d'));
  const id = (db.prepare('SELECT id FROM delegations WHERE status=\'running\'').get() as any).id;
  const res = await delegationsApi.request(`/${id}/cancel`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(row(id).status, 'failed');
  assert.equal(row(id).result, 'cancelled');
  releaseStart();
  const out = await pending;
  assert.ok(startResolved, 'the start call had returned before the late kill');
  const kills = calls.filter((c) => c.command.includes('pkill -TERM -s'));
  assert.equal(kills.length, 2, 'cancel kills, and the tool kills again after start returns');
  assert.equal(out.output, 'could not start the coding agent');
});

test('cancel while a poll is pending keeps the row cancelled and files no inbox item', async () => {
  seedUser('u_d');
  const cookie = login('u_d');
  seedRow('g_race', 'u_d', 'running', { startedAt: AT });
  let releasePoll: (v: { output: string; exit_code: number }) => void = () => {};
  const pollGate = new Promise<{ output: string; exit_code: number }>((resolve) => {
    releasePoll = resolve;
  });
  handler = (call) => (call.command.includes('tail -c 20000') ? pollGate : { output: '', exit_code: 0 });
  const ticking = delegationsTick(AT);
  const res = await delegationsApi.request('/g_race/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  releasePoll({ output: '0\n---\ndone', exit_code: 0 });
  await ticking;
  const r = row('g_race');
  assert.equal(r.status, 'failed');
  assert.equal(r.result, 'cancelled');
  assert.equal(inboxItems('g_race').length, 0, 'the cancelled row files no inbox item');
});

// ---------- accept / reject / cancel and their guards ----------

test('accept, reject and cancel move rows; a wrong status is 409', async () => {
  seedUser('u_d');
  const cookie = login('u_d');
  seedRow('g_acc', 'u_d', 'review');
  seedRow('g_rej', 'u_d', 'review');
  seedRow('g_can', 'u_d', 'running');
  seedRow('g_done', 'u_d', 'accepted');

  let res = await delegationsApi.request('/g_acc/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as any).item.status, 'accepted');
  assert.equal(row('g_acc').status, 'accepted');
  res = await delegationsApi.request('/g_acc/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 409);

  res = await delegationsApi.request('/g_rej/reject', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(row('g_rej').status, 'rejected');
  res = await delegationsApi.request('/g_rej/reject', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 409);

  handler = () => ({ output: '', exit_code: 0 });
  res = await delegationsApi.request('/g_can/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as any).item.status, 'failed');
  assert.equal(row('g_can').result, 'cancelled');
  assert.ok(calls.some((c) => c.command.includes('pkill -TERM -s')), 'cancel runs the kill');
  res = await delegationsApi.request('/g_can/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 409);
  res = await delegationsApi.request('/g_done/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 409);
});

test('a failed kill on cancel is 502 and leaves the row running', async () => {
  seedUser('u_d');
  const cookie = login('u_d');
  seedRow('g_kf', 'u_d', 'running');
  handler = () => {
    throw new Error('unreachable');
  };
  const res = await delegationsApi.request('/g_kf/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 502);
  assert.equal(row('g_kf').status, 'running');
});

test('foreign and unknown ids are 404', async () => {
  seedUser('u_d');
  seedUser('u_other');
  const cookie = login('u_other');
  seedRow('g_mine', 'u_d', 'running');
  let res = await delegationsApi.request('/g_mine/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not found' });
  res = await delegationsApi.request('/g_nope/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 404);
  res = await delegationsApi.request('/', { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as any).items, [], 'the list is scoped to the user');
});

test('the api requires a session', async () => {
  assert.equal((await delegationsApi.request('/')).status, 401);
  assert.equal((await delegationsApi.request('/g_x/cancel', { method: 'POST' })).status, 401);
});