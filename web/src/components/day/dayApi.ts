import type { DayPlan, DayPlanItem } from '@shared/types';
import { ApiError, req } from '../../lib/api';

/** Refresh and move ask the Bot, and both answer only after its whole turn ends, which can take minutes.
 *  A 502/503/504 from a gateway says the same as a dropped connection: the Bot may still be working,
 *  so it is treated as a network failure and never retried on its own. */
const GATEWAY = new Set([502, 503, 504]);

/** The Bot may still be working; a gateway answer is not proof that nothing happened. */
const BOT_MAYBE_WORKING = 'Your Bot may still be working on this.';

function gatewayFailure(e: unknown): unknown {
  if (e instanceof ApiError && GATEWAY.has(e.status)) return new ApiError(e.status, BOT_MAYBE_WORKING);
  return e;
}

async function call<T>(p: () => Promise<T>): Promise<T> {
  try {
    return await p();
  } catch (e) {
    throw gatewayFailure(e);
  }
}

/** Refresh and move answer only after the Bot's turn ends. A dropped connection says nothing about what the
 *  Bot did, so a raw network failure ("Failed to fetch") is replaced; GET and PATCH keep their own errors. */
async function ask<T>(p: () => Promise<T>): Promise<T> {
  try {
    return await p();
  } catch (e) {
    if (e instanceof ApiError) throw gatewayFailure(e);
    throw new ApiError(0, BOT_MAYBE_WORKING);
  }
}

/** Where a plan item sits. Shown in the order they are read. */
export const BUCKETS: DayPlanItem['bucket'][] = ['today', 'focus', 'move', 'delegate', 'later'];

export const BUCKET_LABEL: Record<DayPlanItem['bucket'], string> = {
  today: 'Today',
  focus: 'Focus',
  move: 'Move',
  delegate: 'Delegate',
  later: 'Later',
};

export const KIND_LABEL: Record<DayPlanItem['kind'], string> = {
  appointment: 'Appointment',
  promise: 'Commitment',
  deadline: 'Deadline',
  task: 'Task',
  focus: 'Focus block',
};

/** The plan for a date, or null when the Bot has not built one. Never sends `date`: the server reads today in the user's timezone. */
export function getPlan(): Promise<{ plan: DayPlan | null }> {
  return call(() => req<{ plan: DayPlan | null }>('GET', '/day-plan'));
}

/** Ask the Bot to build the plan for a date. Answers only after the Bot's turn ends. */
export function refreshPlan(date?: string): Promise<{ ok: true }> {
  return ask(() => req<{ ok: true }>('POST', '/day-plan/refresh', date ? { date } : {}));
}

/** Move one item between buckets, or mark it done. Returns the whole plan. */
export function patchItem(id: string, change: { bucket?: DayPlanItem['bucket']; status?: DayPlanItem['status'] }): Promise<{ plan: DayPlan }> {
  return call(() => req<{ plan: DayPlan }>('PATCH', `/day-plan/items/${encodeURIComponent(id)}`, change));
}

/** Ask the Bot to move a calendar appointment. `when` is free text; the Bot proposes the change and the user approves it. */
export function moveItem(id: string, when: string): Promise<{ ok: true }> {
  return ask(() => req<{ ok: true }>('POST', `/day-plan/items/${encodeURIComponent(id)}/move`, { when }));
}
