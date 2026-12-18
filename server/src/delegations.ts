import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { ensureComputer, existingComputerId } from './computer.js';
import { computers } from './desktop/provider.js';
import { ComputerError } from './computer-types.js';
import { fileItem, resolveByKey } from './inbox.js';
import { isFullyPaused } from './agent/origin.js';
import './p2-schema.js';

/**
 * Delegated coding tasks: each `running` row owns a directory on the user's computer under
 * /root/taskbot/delegations/<id>. A detached script runs the coding agent there; this module
 * starts it, polls it and kills it. Every computer call goes through one injectable Runner.
 */

export type Executor = 'claude-code' | 'codex';

export type Runner = (userId: string, command: string, timeoutSec: number, allowProvision?: boolean) => Promise<{ output: string; exit_code: number }>;

const COMMANDS: Record<Executor, string> = {
  'claude-code': 'claude -p --permission-mode acceptEdits -- "$(cat ../brief.txt)"',
  codex: 'codex exec --skip-git-repo-check --sandbox workspace-write -- "$(cat ../brief.txt)"',
};

export let DELEGATIONS_DIR = '/root/taskbot/delegations';
const TWO_HOURS_MS = 2 * 3_600_000;
const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;

let runnerOverride: Runner | null = null;

/** Test seam: point the run directory elsewhere (used with real bash tests). */
export function setDelegationsDirForTests(dir: string | null): void {
  DELEGATIONS_DIR = dir ?? '/root/taskbot/delegations';
}

/** Test seam: replace the computer runner; null restores the default (desktop bash). */
export function setRunnerForTests(runner: Runner | null): void {
  runnerOverride = runner;
}

/** Thrown when a poll, kill or cancel finds no computer to run on; the caller fails the row instead of provisioning. */
class ComputerGoneError extends Error {}

const COMPUTER_GONE = 'the computer this ran on no longer exists';

function isComputerGone(e: unknown): boolean {
  return e instanceof ComputerGoneError || (e instanceof ComputerError && e.status === 404);
}

const defaultRunner: Runner = async (userId, command, timeoutSec, allowProvision = false) => {
  const computerId = allowProvision ? await ensureComputer(userId) : existingComputerId(userId);
  if (!computerId) throw new ComputerGoneError();
  return computers.bash(computerId, undefined, command, timeoutSec);
};

async function run(userId: string, command: string, timeoutSec: number, allowProvision = false): Promise<{ output: string; exit_code: number }> {
  return (runnerOverride ?? defaultRunner)(userId, command, timeoutSec, allowProvision);
}

/**
 * Kill command: mark the run cancelled, then — only for a plausible, live pid whose cmdline is
 * this run's directory — kill the whole SESSION (the launcher's setsid makes the script the
 * session leader; a group kill would miss the agent, which timeout moved into its own group).
 * A missing pid or a dead process counts as success.
 */
export function killCommand(id: string): string {
  const dir = `${DELEGATIONS_DIR}/${id}`;
  return (
    `mkdir -p ${dir} && touch ${dir}/cancel || exit 1; ` +
    `if [ -f ${dir}/pid ]; then p=$(cat ${dir}/pid 2>/dev/null); ` +
    `case "$p" in ''|*[!0-9]*) : ;; *) ` +
    `if [ "$p" -gt 1 ] && tr '\\000' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q ${dir}; then ` +
    `pkill -TERM -s "$p"; sleep 10; pkill -KILL -s "$p" || true; fi ;; esac; fi`
  );
}

/** Kill a run; resolves true when the kill call succeeded, false when it failed. A missing computer throws. */
export async function killRun(userId: string, id: string): Promise<boolean> {
  try {
    const r = await run(userId, killCommand(id), 60);
    return r.exit_code === 0;
  } catch (e) {
    if (isComputerGone(e)) throw e;
    return false;
  }
}

/** Start command: brief from base64 (never interpolated into shell text), then a detached run script. */
export async function startDelegatedRun(userId: string, id: string, executor: Executor, brief: string): Promise<{ output: string; exit_code: number }> {
  const dir = `${DELEGATIONS_DIR}/${id}`;
  const b64 = Buffer.from(brief, 'utf8').toString('base64');
  const script = [
    `cd ${dir} || exit 1`,
    'echo $$ > pid',
    'if [ -f cancel ]; then exit 0; fi',
    'cd work || exit 1',
    `timeout -k 30 7200 ${COMMANDS[executor]} </dev/null > ../out.txt 2>&1`,
    'echo $? > ../exit',
  ];
  const command =
    `set -e\n` +
    `mkdir -p ${dir}/work\n` +
    `printf '%s' '${b64}' | base64 -d > ${dir}/brief.txt\n` +
    `printf '%s\\n' ${script.map((line) => `'${line}'`).join(' ')} > ${dir}/run.sh\n` +
    `nohup setsid bash ${dir}/run.sh </dev/null >/dev/null 2>&1 &\n` +
    'echo started';
  return run(userId, command, 60, true);
}

export interface DelegationRow {
  id: string;
  user_id: string;
  bot_id: string | null;
  origin: string;
  executor: string;
  project: string;
  brief: string;
  depends_on: string;
  status: string;
  result: string;
  started_at: number | null;
  created_at: number;
  updated_at: number;
}

export function delegationItem(r: DelegationRow) {
  return {
    id: r.id,
    executor: r.executor,
    project: r.project,
    brief: r.brief,
    dependsOn: JSON.parse(r.depends_on || '[]'),
    status: r.status,
    result: r.result,
    startedAt: r.started_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function getRow(userId: string, id: string): DelegationRow | undefined {
  return db.prepare('SELECT * FROM delegations WHERE id=? AND user_id=?').get(id, userId) as DelegationRow | undefined;
}

/** Move a running row to a terminal status; returns true only when a row changed. */
function finish(id: string, status: 'review' | 'failed', result: string, at: number): boolean {
  const r = db.prepare(`UPDATE delegations SET status=?, result=?, updated_at=? WHERE id=? AND status='running'`).run(status, result, at, id);
  return r.changes > 0;
}

/** Fail a running row because its computer is gone, and file the user's Needs you item. */
function finishComputerGone(id: string, userId: string, at: number): void {
  if (finish(id, 'failed', COMPUTER_GONE, at)) {
    const fresh = getRow(userId, id);
    if (fresh) fileDelegationItem(fresh);
  }
}

/** One Needs you item per finished delegation; its title names only the executor. */
function fileDelegationItem(row: DelegationRow): void {
  fileItem(row.user_id, {
    botId: row.bot_id,
    kind: 'finding',
    priority: 'normal',
    title: row.status === 'failed' ? `${row.executor} run failed` : `Delegated coding task (${row.executor}) needs your review`,
    source: 'delegation',
    dedupeKey: `delegation:${row.id}`,
  });
}

let ticking = false;
let tickAgain = false;

/** One pass over the running rows; a fully paused user's unfinished run is killed. */
async function tickOnce(at: number): Promise<void> {
  const rows = db.prepare(`SELECT * FROM delegations WHERE status='running' ORDER BY created_at`).all() as DelegationRow[];
  for (const row of rows) {
    try {
      const dir = `${DELEGATIONS_DIR}/${row.id}`;
      const command = `if [ -f ${dir}/exit ]; then cat ${dir}/exit; else echo none; fi; echo ---; tail -c 20000 ${dir}/out.txt 2>/dev/null`;
      let poll: { output: string; exit_code: number } | null = null;
      try {
        poll = await run(row.user_id, command, 30);
      } catch (e) {
        if (isComputerGone(e)) {
          finishComputerGone(row.id, row.user_id, at);
          continue;
        }
        // A failed poll call leaves the row alone — unless it is older than 24 h.
      }
      if (poll) {
        const text = poll.output ?? '';
        const sep = text.indexOf('\n---\n');
        const exitPart = (sep >= 0 ? text.slice(0, sep) : text).trim();
        if (/^[0-9]+$/.test(exitPart)) {
          const status = exitPart === '0' ? 'review' : 'failed';
          const result = sep >= 0 ? text.slice(sep + 5) : '';
          if (finish(row.id, status, result, at)) {
            const fresh = getRow(row.user_id, row.id);
            if (fresh) fileDelegationItem(fresh);
          }
          continue;
        }
      }
      // Read the pause here: the poll above can take 30 s, and a resume in between must spare the run.
      if (isFullyPaused(row.user_id)) {
        // A run that already exited was recorded above; anything still going is killed, never left running.
        let killed: boolean;
        try {
          killed = await killRun(row.user_id, row.id);
        } catch (e) {
          if (!isComputerGone(e)) throw e;
          finishComputerGone(row.id, row.user_id, at);
          continue;
        }
        // A failed kill leaves the row running for the next tick.
        if (killed && finish(row.id, 'failed', 'cancelled by pause', at)) {
          const fresh = getRow(row.user_id, row.id);
          if (fresh) fileDelegationItem(fresh);
        }
        continue;
      }
      const age = at - (row.started_at ?? row.created_at);
      if (age > TWENTY_FOUR_HOURS_MS) {
        if (finish(row.id, 'failed', 'timed out after 24 hours', at)) {
          const fresh = getRow(row.user_id, row.id);
          if (fresh) fileDelegationItem(fresh);
        }
        continue;
      }
      if (age > TWO_HOURS_MS) {
        let killed: boolean;
        try {
          killed = await killRun(row.user_id, row.id);
        } catch (e) {
          if (!isComputerGone(e)) throw e;
          finishComputerGone(row.id, row.user_id, at);
          continue;
        }
        if (killed) {
          if (finish(row.id, 'failed', 'timed out after 2 hours', at)) {
            const fresh = getRow(row.user_id, row.id);
            if (fresh) fileDelegationItem(fresh);
          }
        }
      }
    } catch (e: any) {
      console.warn('[delegations] tick failed for', row.id, e?.message ?? String(e));
    }
  }
}

/** Poll every running row once. A call that arrives while a pass is running makes one more pass. */
export async function delegationsTick(at: number = now()): Promise<void> {
  if (ticking) {
    tickAgain = true;
    return;
  }
  ticking = true;
  try {
    do {
      tickAgain = false;
      await tickOnce(at);
    } while (tickAgain);
  } finally {
    ticking = false;
  }
}

/** Start the minute tick. */
export function initDelegations(): void {
  setInterval(() => void delegationsTick().catch((e) => console.warn('[delegations] tick', e?.message ?? String(e))), 60_000).unref();
}

/** /api/delegations: the user's delegated coding tasks. */
export const delegationsApi = new Hono<AuthVars>();
delegationsApi.use('*', requireUser);

delegationsApi.get('/', (c) => {
  const userId = c.get('user').id;
  const rows = db.prepare('SELECT * FROM delegations WHERE user_id=? ORDER BY created_at DESC, rowid DESC').all(userId) as DelegationRow[];
  return c.json({ items: rows.map(delegationItem) });
});

const reviewUpdate = db.prepare(`UPDATE delegations SET status=?, updated_at=? WHERE id=? AND user_id=? AND status='review'`);

for (const [path, status] of [['/accept', 'accepted'], ['/reject', 'rejected']] as const) {
  delegationsApi.post(`/:id${path}`, (c) => {
    const userId = c.get('user').id;
    const row = getRow(userId, c.req.param('id'));
    if (!row) return c.json({ error: 'not found' }, 404);
    if (row.status !== 'review') return c.json({ error: 'conflict' }, 409);
    reviewUpdate.run(status, now(), row.id, userId);
    resolveByKey(userId, `delegation:${row.id}`);
    return c.json({ item: delegationItem(getRow(userId, row.id)!) });
  });
}

delegationsApi.post('/:id/cancel', async (c) => {
  const userId = c.get('user').id;
  const row = getRow(userId, c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  if (row.status !== 'running') return c.json({ error: 'conflict' }, 409);
  let killed: boolean;
  try {
    killed = await killRun(userId, row.id);
  } catch (e) {
    if (!isComputerGone(e)) throw e;
    db.prepare(`UPDATE delegations SET status='failed', result=?, updated_at=? WHERE id=? AND status='running'`).run(COMPUTER_GONE, now(), row.id);
    return c.json({ item: delegationItem(getRow(userId, row.id)!) });
  }
  if (!killed) return c.json({ error: 'kill failed' }, 502);
  db.prepare(`UPDATE delegations SET status='failed', result='cancelled', updated_at=? WHERE id=? AND status='running'`).run(now(), row.id);
  resolveByKey(userId, `delegation:${row.id}`);
  return c.json({ item: delegationItem(getRow(userId, row.id)!) });
});