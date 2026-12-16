import type { ToolDef } from './tools.js';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { startDelegatedRun, killRun, type Executor } from '../delegations.js';

const EXECUTORS: Executor[] = ['claude-code', 'codex'];
const MAX_RUNNING = 3;

const delegateCodingTask: ToolDef = {
  name: 'delegate_coding_task',
  description:
    'Delegate a coding task to a coding agent (claude-code or codex) that runs on the user\u2019s computer. The user approves first; the task runs on its own and its result is put in the user\u2019s Needs you inbox when it ends. You cannot check on it yourself, so do not promise to.',
  parameters: {
    type: 'object',
    properties: {
      executor: { type: 'string', enum: EXECUTORS, description: 'Which coding agent to run' },
      brief: { type: 'string', description: 'The complete task brief for the coding agent (1..9000 characters)' },
      project: { type: 'string', description: 'Optional project name (at most 120 characters)' },
    },
    required: ['executor', 'brief'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Delegating a task',
  impl: async (a, ctx) => {
    const fail = (output: string) => ({ output, summary: output });
    const executor = a.executor;
    if (!EXECUTORS.includes(executor)) return fail('invalid executor');
    const brief = a.brief;
    if (typeof brief !== 'string' || brief.length < 1 || brief.length > 9000) return fail('invalid brief');
    let project = '';
    if (a.project !== undefined && a.project !== null) {
      if (typeof a.project !== 'string' || a.project.length > 120) return fail('invalid project');
      project = a.project;
    }
    const running = db.prepare(`SELECT count(*) AS n FROM delegations WHERE user_id=? AND status='running'`).get(ctx.userId) as { n: number };
    if (running.n >= MAX_RUNNING) return fail('too many running delegations');
    const id = newId('dlg');
    const t = now();
    db.prepare(
      `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,started_at,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,'running',?,?,?)`,
    ).run(id, ctx.userId, ctx.botId, ctx.origin, executor, project, brief, t, t, t);
    let started: { output: string; exit_code: number };
    try {
      started = await startDelegatedRun(ctx.userId, id, executor, brief);
    } catch {
      started = { output: '', exit_code: 1 };
    }
    const current = db.prepare('SELECT status FROM delegations WHERE id=?').get(id) as { status: string } | undefined;
    if (current?.status !== 'running') {
      try {
        await killRun(ctx.userId, id);
      } catch (e: any) {
        console.warn('[delegations] late kill after cancel failed', e?.message ?? String(e));
      }
      return fail('could not start the coding agent');
    }
    if (started.exit_code !== 0) {
      try {
        await killRun(ctx.userId, id);
      } catch (e: any) {
        console.warn('[delegations] kill after failed start failed', e?.message ?? String(e));
      }
      db.prepare(`UPDATE delegations SET status='failed', updated_at=? WHERE id=? AND status='running'`).run(now(), id);
      return fail('could not start the coding agent');
    }
    return { output: JSON.stringify({ id, status: 'running' }), summary: `Delegated to ${executor}` };
  },
};

/** Phase 2 delegation tool slots; a later phase fills these in. */
export const DELEGATION_TOOLS: ToolDef[] = [delegateCodingTask];