import type { ToolDef } from './tools.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { parseWhen } from './history-search.js';
import { channelRootOf } from '../channels.js';
import { getBriefingSettings } from '../briefings.js';
import { saveDayPlan, type NewItem } from '../day-plan.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHEN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** The user's timezone for wall-clock plan times: their briefing timezone, else the desktop's. */
const userTimezone = (userId: string) =>
  (db.prepare('SELECT 1 AS has FROM briefing_settings WHERE user_id=?').get(userId) ? getBriefingSettings(userId).timezone : env.desktopTimezone);

const KINDS = ['appointment', 'promise', 'deadline', 'task', 'focus'];
const BUCKETS = ['today', 'focus', 'later', 'delegate', 'move'];

const saveDayPlanTool: ToolDef = {
  name: 'save_day_plan',
  description:
    'Save the day plan: every appointment, promise, deadline, task and focus block for one date, each sorted into a bucket. ' +
    'mode "replace" (default) replaces the whole plan for that date; mode "merge" updates and adds items and leaves the rest. ' +
    "Each ref identifies the item's source and must be one of: event:<calendar event id>, commitment:<id>, task:<id>, focus:<start> (the local start time, e.g. focus:2026-11-03T14:00). " +
    "start and end are local times as YYYY-MM-DDTHH:MM in the user's timezone.",
  parameters: {
    type: 'object',
    properties: {
      date: { type: 'string', description: "The plan date as YYYY-MM-DD, in the user's timezone." },
      mode: { type: 'string', enum: ['replace', 'merge'], description: 'Default replace.' },
      items: {
        type: 'array',
        maxItems: 40,
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: KINDS },
            title: { type: 'string', description: 'A short title, one line, 1-200 characters.' },
            bucket: { type: 'string', enum: BUCKETS },
            ref: { type: 'string', description: 'event:<calendar event id>, commitment:<id>, task:<id> or focus:<start>.' },
            start: { type: 'string', description: 'Local start as YYYY-MM-DDTHH:MM.' },
            end: { type: 'string', description: 'Local end as YYYY-MM-DDTHH:MM.' },
            effortMin: { type: 'integer', description: 'Estimated minutes, 0-1440.' },
            reason: { type: 'string', description: 'Why it is in this bucket, up to 300 characters.' },
          },
          required: ['kind', 'title', 'bucket', 'ref'],
          additionalProperties: false,
        },
      },
    },
    required: ['date', 'items'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Saving the day plan',
  impl: async (a, ctx) => {
    if (channelRootOf(ctx.botId)) {
      return { output: 'save_day_plan cannot be used from a channel thread.', summary: 'Nothing saved' };
    }
    if (typeof a.date !== 'string' || !DATE_RE.test(a.date)) {
      return { output: 'date must be a real YYYY-MM-DD.', summary: 'Nothing saved' };
    }
    const mode = a.mode ?? 'replace';
    if (mode !== 'replace' && mode !== 'merge') return { output: "mode must be 'replace' or 'merge'.", summary: 'Nothing saved' };
    if (!Array.isArray(a.items)) return { output: 'items must be a list.', summary: 'Nothing saved' };
    const tz = userTimezone(ctx.userId);
    const items: NewItem[] = [];
    for (let i = 0; i < a.items.length; i++) {
      const it = a.items[i];
      if (!it || typeof it !== 'object') return { output: `item ${i}: must be an object.`, summary: 'Nothing saved' };
      if (!KINDS.includes(it.kind)) return { output: `item ${i}: kind must be one of ${KINDS.join(', ')}.`, summary: 'Nothing saved' };
      if (!BUCKETS.includes(it.bucket)) return { output: `item ${i}: bucket must be one of ${BUCKETS.join(', ')}.`, summary: 'Nothing saved' };
      let startAt: number | null = null;
      let endAt: number | null = null;
      try {
        if (it.start !== undefined && it.start !== null) {
          if (typeof it.start !== 'string' || !WHEN_RE.test(it.start.trim())) throw new Error('start must be a local YYYY-MM-DDTHH:MM');
          startAt = parseWhen(it.start.trim(), tz) ?? null;
        }
        if (it.end !== undefined && it.end !== null) {
          if (typeof it.end !== 'string' || !WHEN_RE.test(it.end.trim())) throw new Error('end must be a local YYYY-MM-DDTHH:MM');
          endAt = parseWhen(it.end.trim(), tz) ?? null;
        }
      } catch (e: any) {
        return { output: `item ${i}: ${e?.message ?? e}`, summary: 'Nothing saved' };
      }
      items.push({
        kind: it.kind,
        title: typeof it.title === 'string' ? it.title : '',
        startAt,
        endAt,
        effortMin: it.effortMin ?? null,
        bucket: it.bucket,
        ref: typeof it.ref === 'string' ? it.ref : '',
        reason: typeof it.reason === 'string' ? it.reason : '',
      });
    }
    let plan;
    try {
      plan = saveDayPlan(ctx.userId, a.date, items, mode);
    } catch (e: any) {
      return { output: String(e?.message ?? e), summary: 'Nothing saved' };
    }
    return { output: `Saved the day plan for ${plan.date}: ${plan.items.length} item(s), rev ${plan.rev}.`, summary: `Saved the day plan for ${plan.date}` };
  },
};

/** The day-plan tools appended to the agent's tool list. */
export const DAY_PLAN_TOOLS: ToolDef[] = [saveDayPlanTool];