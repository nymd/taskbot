import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { newId } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { fileItem, resolveByKey, resolveByPrefix } from './inbox.js';
import { enqueueSelf } from './agent/origin.js';
import type { Objective, ObjectiveStatus, ObjectiveStep } from './types.js';
import type { ToolCtx, ToolDef } from './agent/tools.js';

/**
 * Persistent objectives: multi-day goals owned by a bot. The bot plans steps, wakes up to make
 * progress, records blockers, and completion is verified in a separate turn before it counts.
 * Owns its own tables; every tool query is scoped by bot_id, dependency lookups by user_id.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS objectives(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  steps TEXT NOT NULL DEFAULT '[]',
  blocker TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  depends_on TEXT NOT NULL DEFAULT '[]',
  cadence_min INTEGER,
  next_check_at INTEGER,
  verify_ready INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS objectives_user_updated ON objectives(user_id, updated_at);
CREATE INDEX IF NOT EXISTS objectives_due ON objectives(status, next_check_at);
CREATE TABLE IF NOT EXISTS objective_wakes(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS objective_wakes_user_at ON objective_wakes(user_id, at);
`);

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
/** Cap on wake attempts per user per rolling 24 h; env OBJECTIVE_MAX_WAKES_PER_DAY, default 24. */
export const OBJECTIVE_MAX_WAKES_PER_DAY = 24;
/** At most 20 non-finished (not done / canceled) objectives per user. */
export const OBJECTIVE_MAX_PER_USER = 20;
/** Steps text is capped so a wake prompt stays bounded. */
const STEP_MAX_CHARS = 500;
const DETAIL_MAX_CHARS = 8000;

let clock: () => number = () => now();

/** Replace the clock (tests); null restores the real one. Every time read in this module goes through it. */
export function setObjectivesClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => now());
}

function maxWakesPerDay(): number {
  const raw = Number((process.env.OBJECTIVE_MAX_WAKES_PER_DAY ?? '').trim());
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : OBJECTIVE_MAX_WAKES_PER_DAY;
}

// ---------- row <-> Objective ----------

interface ObjectiveRow {
  id: string; bot_id: string; user_id: string; title: string; detail: string; status: string;
  steps: string; blocker: string; evidence: string; depends_on: string;
  cadence_min: number | null; next_check_at: number | null; verify_ready: number;
  created_at: number; updated_at: number;
}

function parseJsonArray<T>(v: unknown): T[] {
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

export function toObjective(r: ObjectiveRow): Objective {
  return {
    id: r.id,
    botId: r.bot_id,
    title: r.title,
    detail: r.detail,
    status: r.status as ObjectiveStatus,
    steps: parseJsonArray<ObjectiveStep>(r.steps),
    blocker: r.blocker,
    evidence: r.evidence,
    dependsOn: parseJsonArray<string>(r.depends_on),
    cadenceMin: r.cadence_min ?? null,
    nextCheckAt: r.next_check_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Read one objective row; null when it does not exist. */
export function getObjectiveRow(id: string): ObjectiveRow | null {
  return (db.prepare('SELECT * FROM objectives WHERE id=?').get(id) as ObjectiveRow | undefined) ?? null;
}

export function listUserObjectives(userId: string): Objective[] {
  return (db.prepare('SELECT * FROM objectives WHERE user_id=? ORDER BY updated_at DESC, id DESC').all(userId) as ObjectiveRow[]).map(toObjective);
}

function insertObjective(o: {
  id: string; botId: string; userId: string; title: string; detail: string; status: ObjectiveStatus;
  steps: ObjectiveStep[]; dependsOn: string[]; cadenceMin: number | null; nextCheckAt: number | null;
}): void {
  db.prepare(
    'INSERT INTO objectives(id,bot_id,user_id,title,detail,status,steps,blocker,evidence,depends_on,cadence_min,next_check_at,verify_ready,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    o.id, o.botId, o.userId, o.title, o.detail, o.status, JSON.stringify(o.steps), '', '',
    JSON.stringify(o.dependsOn), o.cadenceMin, o.nextCheckAt, 0, clock(), clock(),
  );
}

function updateObjective(id: string, sets: Record<string, unknown>): void {
  const keys = Object.keys(sets);
  if (!keys.length) return;
  db.prepare(`UPDATE objectives SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map((k) => sets[k]), clock(), id);
}

function emitObjectives(userId: string): void {
  hub.emit(userId, { type: 'objectives' });
}

/** A numeric setting that is present but not a valid number is refused, never NaN or 0. */
function validMinutes(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 15) return null;
  return v;
}

function stepsText(steps: ObjectiveStep[]): string {
  if (!steps.length) return '(none)';
  return steps.map((s, i) => `${i + 1}. [${s.done ? 'x' : ' '}] ${s.text}`).join('\n');
}

// ---------- create_objective ----------

export function createObjective(
  userId: string,
  botId: string,
  a: { title?: unknown; detail?: unknown; steps?: unknown; cadence_min?: unknown; depends_on?: unknown },
): { error?: string; objective?: Objective } {
  const title = typeof a.title === 'string' ? a.title.trim() : '';
  if (!title) return { error: 'title is required.' };
  if (typeof a.cadence_min !== 'undefined' && validMinutes(a.cadence_min) === null) {
    return { error: 'cadence_min must be a finite integer >= 15 minutes.' };
  }
  const openCount = (db.prepare("SELECT COUNT(*) n FROM objectives WHERE user_id=? AND status NOT IN ('done','canceled')").get(userId) as any).n;
  if (openCount >= OBJECTIVE_MAX_PER_USER) return { error: `You already have ${OBJECTIVE_MAX_PER_USER} open objectives (the limit).` };

  let dependsOn: string[] = [];
  if (Array.isArray(a.depends_on)) {
    dependsOn = a.depends_on.map((d) => String(d));
    for (const dep of dependsOn) {
      const row = getObjectiveRow(dep);
      if (!row || row.user_id !== userId) return { error: `depends_on: objective ${dep} does not exist.` };
      if (row.status === 'canceled') return { error: `depends_on: objective ${dep} is canceled.` };
      if (row.cadence_min !== null && row.cadence_min !== undefined) return { error: `depends_on: objective ${dep} is recurring.` };
    }
  }

  const steps: ObjectiveStep[] = Array.isArray(a.steps)
    ? a.steps.filter((s) => typeof s === 'string' && s.trim()).map((s) => ({ text: String(s).trim().slice(0, STEP_MAX_CHARS), done: false }))
    : [];
  const id = newId('obj');
  insertObjective({
    id, botId, userId, title: title.slice(0, 300), detail: typeof a.detail === 'string' ? a.detail.slice(0, DETAIL_MAX_CHARS) : '',
    status: 'active', steps, dependsOn,
    cadenceMin: typeof a.cadence_min === 'number' ? (a.cadence_min as number) : null,
    nextCheckAt: clock(),
  });
  emitObjectives(userId);
  return { objective: toObjective(getObjectiveRow(id)!) };
}

// ---------- update_objective ----------

export function updateObjectiveById(
  userId: string,
  botId: string,
  a: { id?: unknown; status?: unknown; steps?: unknown; blocker?: unknown; detail?: unknown; check_in_min?: unknown },
): { error?: string; objective?: Objective } {
  const id = typeof a.id === 'string' ? a.id : '';
  const row = id ? getObjectiveRow(id) : null;
  if (!row || row.bot_id !== botId) return { error: `Objective ${id} not found.` };
  const nextStatus = typeof a.status === 'string' ? a.status : null;
  const checkInMin = typeof a.check_in_min !== 'undefined' ? validMinutes(a.check_in_min) : null;
  if (typeof a.check_in_min !== 'undefined' && checkInMin === null) {
    return { error: 'check_in_min must be a finite integer >= 15 minutes.' };
  }

  if (row.status === 'paused' || row.status === 'canceled' || row.status === 'done') {
    return { error: `Objective is ${row.status}; it cannot be updated.` };
  }
  if (nextStatus !== null && !['active', 'waiting', 'blocked'].includes(nextStatus)) {
    return { error: "status must be one of active, waiting, blocked." };
  }

  const sets: Record<string, unknown> = {};

  if (Array.isArray(a.steps)) {
    const steps = a.steps.map((s) => ({ text: String((s as any)?.text ?? '').trim().slice(0, STEP_MAX_CHARS), done: !!(s as any)?.done })).filter((s) => s.text);
    sets.steps = JSON.stringify(steps);
  }
  if (typeof a.detail === 'string') sets.detail = a.detail.slice(0, DETAIL_MAX_CHARS);

  const leavingBlocked = row.status === 'blocked' && nextStatus !== null && nextStatus !== 'blocked';
  const enteringBlocked = nextStatus === 'blocked' && row.status !== 'blocked';
  if (nextStatus !== null) sets.status = nextStatus;

  if (nextStatus === 'blocked') {
    const blocker = typeof a.blocker === 'string' ? a.blocker.trim() : '';
    if (!blocker) return { error: 'blocker is required when the objective is blocked.' };
    if (typeof a.check_in_min !== 'undefined') return { error: 'check_in_min cannot be combined with status: blocked.' };
    sets.blocker = blocker;
    sets.next_check_at = null;
    // The key carries a hash of the blocker, so a dismissal of an earlier incident does not hide this one.
    const blockerHash = createHash('sha256').update(blocker).digest('hex').slice(0, 12);
    fileItem(userId, {
      kind: 'problem', source: 'objective', dedupeKey: `objective:${id}:${blockerHash}`,
      title: `Blocked: ${row.title}`, body: blocker, botId: row.bot_id,
    });
  } else if (leavingBlocked) {
    sets.blocker = '';
    sets.next_check_at = checkInMin !== null ? clock() + checkInMin * MIN : clock();
    resolveByPrefix(userId, `objective:${id}:`);
  } else if (checkInMin !== null) {
    sets.next_check_at = clock() + checkInMin * MIN;
  }

  updateObjective(id, sets);
  emitObjectives(userId);
  return { objective: toObjective(getObjectiveRow(id)!) };
}

// ---------- complete_objective / confirm_objective ----------

export function completeObjective(
  userId: string,
  botId: string,
  a: { id?: unknown; evidence?: unknown },
): { error?: string; objective?: Objective } {
  const id = typeof a.id === 'string' ? a.id : '';
  const row = id ? getObjectiveRow(id) : null;
  if (!row || row.bot_id !== botId) return { error: `Objective ${id} not found.` };
  const evidence = typeof a.evidence === 'string' ? a.evidence.trim() : '';
  if (!evidence) return { error: 'evidence is required: describe what was done and how it can be checked.' };
  if (!['active', 'waiting', 'blocked'].includes(row.status)) {
    return { error: `Objective is ${row.status}; completion is only allowed from active, waiting or blocked.` };
  }
  updateObjective(id, { status: 'verifying', evidence, next_check_at: clock(), verify_ready: 0 });
  emitObjectives(userId);
  return { objective: toObjective(getObjectiveRow(id)!) };
}

/** Ids of the user's objectives that depend on `depId` and are not done/canceled. */
function dependentsOf(userId: string, depId: string): ObjectiveRow[] {
  return db.prepare('SELECT * FROM objectives WHERE user_id=? AND status NOT IN (\'done\',\'canceled\')').all(userId) as ObjectiveRow[];
}

function unfinishedDependencyExists(userId: string, dependsOn: string[]): boolean {
  if (!dependsOn.length) return false;
  const placeholders = dependsOn.map(() => '?').join(',');
  const n = (db.prepare(`SELECT COUNT(*) n FROM objectives WHERE user_id=? AND id IN (${placeholders}) AND status NOT IN ('done','canceled')`).get(userId, ...dependsOn) as any).n;
  return n > 0;
}

export function confirmObjective(
  userId: string,
  botId: string,
  a: { id?: unknown; verified?: unknown; note?: unknown },
): { error?: string; objective?: Objective } {
  const id = typeof a.id === 'string' ? a.id : '';
  const row = id ? getObjectiveRow(id) : null;
  if (!row || row.bot_id !== botId) return { error: `Objective ${id} not found.` };
  if (row.status !== 'verifying' || row.verify_ready !== 1) {
    return { error: 'Verification runs in a later turn: the completion claim must sit queued until the scheduler wakes a fresh turn to check it.' };
  }
  if (a.verified === true) {
    const recurring = row.cadence_min !== null && row.cadence_min !== undefined;
    updateObjective(id, {
      status: recurring ? 'active' : 'done',
      steps: recurring ? JSON.stringify(parseJsonArray<ObjectiveStep>(row.steps).map((s) => ({ ...s, done: false }))) : row.steps,
      next_check_at: recurring ? clock() + (row.cadence_min as number) * MIN : null,
    });
    fileItem(userId, { kind: 'finding', source: 'objective', dedupeKey: `objective-done:${id}`, title: `Done: ${row.title}`, body: row.evidence, botId: row.bot_id });
    resolveByPrefix(userId, `objective:${id}:`);
    // Wake dependents whose last unfinished dependency just finished.
    for (const dep of dependentsOf(userId, id)) {
      const deps = parseJsonArray<string>(dep.depends_on);
      if (!deps.includes(id)) continue;
      if (!unfinishedDependencyExists(userId, deps)) updateObjective(dep.id, { next_check_at: clock() });
    }
  } else {
    const note = typeof a.note === 'string' ? a.note.trim() : '';
    const detail = note ? `${row.detail}${row.detail ? '\n' : ''}${note}`.slice(0, DETAIL_MAX_CHARS) : row.detail;
    updateObjective(id, { status: 'active', detail, next_check_at: clock() + 15 * MIN });
  }
  emitObjectives(userId);
  return { objective: toObjective(getObjectiveRow(id)!) };
}

// ---------- scheduler ----------

function wakesInWindow(userId: string): number {
  return (db.prepare('SELECT COUNT(*) n FROM objective_wakes WHERE user_id=? AND at>?').get(userId, clock() - DAY_MS) as any).n;
}

function recordWake(userId: string): void {
  db.prepare('INSERT INTO objective_wakes(user_id,at) VALUES (?,?)').run(userId, clock());
  db.prepare('DELETE FROM objective_wakes WHERE user_id=? AND at<=?').run(userId, clock() - 2 * DAY_MS);
}

function dependenciesSatisfied(dependsOn: string[]): boolean {
  if (!dependsOn.length) return true;
  const placeholders = dependsOn.map(() => '?').join(',');
  const n = (db.prepare(`SELECT COUNT(*) n FROM objectives WHERE id IN (${placeholders}) AND status NOT IN ('done','canceled')`).get(...dependsOn) as any).n;
  return n === 0;
}

function wakeText(o: Objective): string {
  if (o.status === 'verifying') {
    return [
      `Objective "${o.title}" (${o.id}) claims to be done. Evidence claimed by the bot that owns it:`,
      o.evidence || '(none given)',
      '',
      'Verify independently with read-only tools whether it is really done. Do not trust the claim; check the actual state.',
      'Then call confirm_objective with verified=true and a note, or verified=false and a note saying what is still missing.',
      o.detail ? `Detail: ${o.detail}` : '',
    ].filter(Boolean).join('\n');
  }
  return [
    `Objective "${o.title}" (${o.id}). Make the next bit of progress on it.`,
    o.detail ? `Detail: ${o.detail}` : '',
    `Steps:\n${stepsText(o.steps)}`,
    o.status === 'blocked' && o.blocker ? `Blocked on: ${o.blocker}` : '',
    o.cadenceMin !== null
      ? `This is a recurring responsibility, checked every ${o.cadenceMin} minutes. Pass check_in_min to update_objective only if it needs attention sooner.`
      : '',
    '',
    'Work, then record progress with update_objective (update the steps; pass check_in_min for when to check back next).',
    'If you need something from the user, ask through ask_user, or mark the objective blocked with update_objective status=blocked and a blocker.',
    'Only call complete_objective with concrete evidence when the objective is actually finished.',
  ].filter(Boolean).join('\n');
}

function tickOnce(): boolean {
  const rows = db.prepare("SELECT * FROM objectives WHERE status IN ('active','waiting','verifying') AND next_check_at IS NOT NULL AND next_check_at<=? ORDER BY next_check_at, id").all(clock()) as ObjectiveRow[];
  const wokenUsers = new Set<string>();
  for (const r of rows) {
    const userId = r.user_id;
    if (wokenUsers.has(userId)) continue;
    const o = toObjective(r);
    if (!dependenciesSatisfied(o.dependsOn)) continue;
    const cap = maxWakesPerDay();
    if (wakesInWindow(userId) >= cap) continue;
    wokenUsers.add(userId);
    // Set verify_ready before enqueueing so a wake that fails soft cannot let the claiming turn confirm itself.
    if (o.status === 'verifying') db.prepare('UPDATE objectives SET verify_ready=1 WHERE id=?').run(o.id);
    if (!enqueueSelf(o.botId, wakeText(o))) {
      // Nothing was started (paused, busy, approval pending): move next_check_at so a failed wake cannot
      // re-fire every tick, retry soon, and do not count a wake.
      if (o.status === 'verifying') db.prepare('UPDATE objectives SET verify_ready=0, next_check_at=?, updated_at=? WHERE id=?').run(clock() + 5 * MIN, clock(), o.id);
      else updateObjective(o.id, { next_check_at: clock() + 5 * MIN });
      continue;
    }
    // Move next_check_at only after a successful enqueue, so a wake that does nothing cannot re-fire every tick.
    // A recurring objective comes back on its own cadence (never sooner than an hour); everything else waits an hour.
    const next = o.status !== 'verifying' && o.cadenceMin !== null ? Math.max(o.cadenceMin, 60) : 60;
    updateObjective(o.id, { next_check_at: clock() + next * MIN });
    recordWake(userId);
  }
  // At most one wake per user per tick; other users keep getting their turn.
  return true;
}

/** One scheduler tick: at most one wake per user, oldest due first. Exported for tests. */
export function objectivesTick(): void {
  tickOnce();
}

export function initObjectives(): void {
  setInterval(objectivesTick, 60_000).unref();
}

// ---------- tools ----------

const toolOut = (r: { error?: string; objective?: Objective }) =>
  r.error ? { output: r.error } : { output: JSON.stringify(r.objective), summary: r.objective ? `Objective: ${r.objective.title}` : undefined };

const objTool = (name: string, description: string, parameters: Record<string, unknown>, label: string, impl: (a: any, ctx: ToolCtx) => { error?: string; objective?: Objective }): ToolDef => ({
  name, description, parameters, activity: 'working', label,
  impl: async (a, ctx) => toolOut(impl(a, ctx)),
});

export const OBJECTIVE_TOOLS: ToolDef[] = [
  objTool(
    'create_objective',
    'Create a persistent objective you will work on over multiple days. You will be woken up to make progress on it.',
    {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the objective' },
        detail: { type: 'string', description: 'Full description and success criteria' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Planned steps' },
        cadence_min: { type: 'integer', description: 'Minutes between checks for a recurring responsibility (>= 15)' },
        depends_on: { type: 'array', items: { type: 'string' }, description: 'Objective ids that must finish first' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    'Setting an objective',
    (a, ctx) => createObjective(ctx.userId, ctx.botId, a),
  ),
  objTool(
    'update_objective',
    'Update an objective: its status (active, waiting, blocked), its steps, its detail, or when to check back (check_in_min, >= 15 minutes). Blocked requires a blocker and files an inbox item for the user.',
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['active', 'waiting', 'blocked'] },
        steps: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, done: { type: 'boolean' } }, required: ['text', 'done'], additionalProperties: false } },
        blocker: { type: 'string', description: 'What you are blocked on (required with status=blocked)' },
        detail: { type: 'string' },
        check_in_min: { type: 'integer', description: 'Check back in this many minutes (>= 15)' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    'Updating an objective',
    (a, ctx) => updateObjectiveById(ctx.userId, ctx.botId, a),
  ),
  {
    name: 'list_objectives',
    description: 'List your open objectives (not done or canceled).',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    activity: 'working',
    label: 'Checking objectives',
    impl: async (_a, ctx) => {
      const rows = db.prepare("SELECT * FROM objectives WHERE bot_id=? AND status NOT IN ('done','canceled') ORDER BY updated_at DESC").all(ctx.botId) as ObjectiveRow[];
      return { output: JSON.stringify(rows.map(toObjective)) };
    },
  },
  objTool(
    'complete_objective',
    'Claim an objective is finished, with concrete evidence that can be checked. Verification runs in a separate later turn before it counts.',
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        evidence: { type: 'string', description: 'Concrete evidence: what was done and how it can be verified' },
      },
      required: ['id', 'evidence'],
      additionalProperties: false,
    },
    'Finishing an objective',
    (a, ctx) => completeObjective(ctx.userId, ctx.botId, a),
  ),
  objTool(
    'confirm_objective',
    'Confirm or reject a completed objective after checking the evidence independently. Only works on an objective that is queued for verification (status verifying and ready).',
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        verified: { type: 'boolean' },
        note: { type: 'string', description: 'What you checked and found (required when rejecting)' },
      },
      required: ['id', 'verified'],
      additionalProperties: false,
    },
    'Verifying an objective',
    (a, ctx) => confirmObjective(ctx.userId, ctx.botId, a),
  ),
];

// ---------- routes ----------

/** /api/objectives: persistent objectives, scoped to the signed-in user. */
export const objectivesApi = new Hono<AuthVars>();
objectivesApi.use('*', requireUser);

objectivesApi.get('/', (c) => c.json({ objectives: listUserObjectives(c.get('user').id) }));

objectivesApi.patch('/:id', async (c) => {
  const user = c.get('user').id;
  const id = c.req.param('id');
  const row = getObjectiveRow(id);
  if (!row || row.user_id !== user) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({})) as { status?: unknown };
  const status = typeof body.status === 'string' ? body.status : '';
  if (status === 'active') {
    if (row.status === 'done' || row.status === 'canceled') return c.json({ error: `an objective that is ${row.status} cannot be reactivated` }, 400);
    updateObjective(id, { status, next_check_at: clock() });
  } else if (status === 'paused' || status === 'canceled') {
    updateObjective(id, { status });
  } else {
    return c.json({ error: 'status must be active, paused or canceled' }, 400);
  }
  resolveByPrefix(user, `objective:${id}:`);
  resolveByKey(user, `objective:${id}`);
  if (status === 'canceled') {
    for (const dep of dependentsOf(user, id)) {
      const deps = parseJsonArray<string>(dep.depends_on);
      if (!deps.includes(id)) continue;
      updateObjective(dep.id, { depends_on: JSON.stringify(deps.filter((d) => d !== id)) });
    }
  }
  emitObjectives(user);
  return c.json({ objective: toObjective(getObjectiveRow(id)!) });
});

objectivesApi.delete('/:id', (c) => {
  const user = c.get('user').id;
  const id = c.req.param('id');
  const row = getObjectiveRow(id);
  if (!row || row.user_id !== user) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM objectives WHERE id=?').run(id);
  resolveByPrefix(user, `objective:${id}:`);
  resolveByKey(user, `objective:${id}`);
  for (const dep of dependentsOf(user, id)) {
    const deps = parseJsonArray<string>(dep.depends_on);
    if (!deps.includes(id)) continue;
    updateObjective(dep.id, { depends_on: JSON.stringify(deps.filter((d) => d !== id)) });
  }
  emitObjectives(user);
  return c.json({ ok: true });
});
