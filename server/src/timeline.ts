import { db } from './db.js';
import './p2-schema.js';
import './files/store.js';
import './task-drafts.js';
import type { TimelineEntry } from './types.js';

/**
 * What happened on one task, oldest first, for display only: the request, the plan, the work handed
 * to Bots, the decisions the user took, the files, drafts and documents, and the outcome. It is never
 * fed back into a prompt, a message or a tool output.
 *
 * Every query is filtered by the asking user: the task through its owning Bot, the thread and its
 * helpers through bots.user_id, and files, drafts and documents through their own user_id — ids that
 * merely match are not enough.
 */

const MAX_ENTRIES = 200;
const TITLE_MAX = 120;
const DETAIL_MAX = 300;

/** Tool calls that hand work to another Bot or helper. */
const DELEGATED = new Set(['send_to_bot', 'spawn_subagent', 'message_subagent', 'delegate_coding_task']);

/** One line for display: control characters and newlines collapsed to spaces, then cut. */
function line(value: unknown, max: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** A string field, or null when it is not one: only strings are ever read out of a row body. */
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** The task's thread and every Bot descended from it, all of them this user's Bots. */
function threadBotsOf(threadBotId: string, userId: string): { id: string; generation: number }[] {
  return db
    .prepare(
      `WITH RECURSIVE helper(id, generation) AS (
         SELECT id, generation FROM bots WHERE id=? AND user_id=?
         UNION ALL
         SELECT b.id, b.generation FROM bots b JOIN helper h ON b.parent_bot_id=h.id WHERE b.user_id=?
       )
       SELECT id, generation FROM helper`,
    )
    .all(threadBotId, userId, userId) as { id: string; generation: number }[];
}

/**
 * The first non-brief user message of a thread: a thread created by a reply carries the user's own
 * words there, and the request entry does not. Read across every generation, so a cleared conversation
 * does not make the next message look like the first one. Null when the thread holds no such message.
 */
function firstUserMessage(threadBotId: string, userId: string): string | null {
  const rows = db
    .prepare(
      `SELECT r.seq, r.created_at, r.body
         FROM rows r JOIN bots b ON b.id=r.bot_id AND b.user_id=?
        WHERE r.bot_id=? AND r.kind='message'
        ORDER BY r.created_at, r.seq`,
    )
    .all(userId, threadBotId) as {
    seq: number;
    created_at: number;
    body: string;
  }[];
  for (const r of rows) {
    let body: any;
    try {
      body = JSON.parse(r.body);
    } catch {
      continue;
    }
    if (body && typeof body === 'object' && body.role === 'user' && !body.from && !isBrief(body)) return `${num(r.created_at)}:${num(r.seq)}`;
  }
  return null;
}

/**
 * Whether a message body is a generated task brief rather than the user's own words: the brief a
 * started task posts on its thread, which starts "Work on this task."
 */
function isBrief(body: any): boolean {
  return typeof body.text === 'string' && body.text.startsWith('Work on this task.');
}

/**
 * The timeline of a task: [] unless the task belongs to this user. Rows of the thread carry the
 * request, the plan and the decisions; rows of its helpers carry the delegated work.
 */
export function buildTimeline(userId: string, taskId: string): TimelineEntry[] {
  const task = db
    .prepare(
      `SELECT t.id, t.title, t.description, t.summary, t.state, t.thread_bot_id, t.created_at, t.updated_at
         FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?`,
    )
    .get(taskId, userId) as any;
  if (!task) return [];

  const out: TimelineEntry[] = [];
  out.push({
    at: num(task.created_at),
    kind: 'request',
    title: line(task.title, TITLE_MAX),
    detail: line(task.description, DETAIL_MAX),
    ref: {},
  });

  const threadId = str(task.thread_bot_id);
  if (threadId) {
    const firstUser = firstUserMessage(threadId, userId);
    const bots = threadBotsOf(threadId, userId);
    // Does the thread ever hold a generated brief? If not, its first user message is the reply that
    // created it, and the request entry already carries it.
    let threadHasBrief = false;
    for (const r of db
      .prepare(
        `SELECT r.body FROM rows r JOIN bots b ON b.id=r.bot_id AND b.user_id=?
          WHERE r.bot_id=? AND r.kind='message'`,
      )
      .all(userId, threadId) as { body: string }[]) {
      try {
        const body = JSON.parse(r.body);
        if (body && typeof body === 'object' && body.role === 'user' && !body.from && isBrief(body)) {
          threadHasBrief = true;
          break;
        }
      } catch {
        /* a corrupt row is not a brief */
      }
    }
    for (const bot of bots) {
      const isThread = bot.id === threadId;
      const rows = db
        .prepare('SELECT seq, kind, body, created_at FROM rows WHERE bot_id=? AND generation=? ORDER BY seq')
        .all(bot.id, bot.generation) as { seq: number; kind: string; body: string; created_at: number }[];
      for (const r of rows) {
        let body: any;
        try {
          body = JSON.parse(r.body);
        } catch {
          continue;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
        if (body.origin === 'self') continue;
        const at = num(r.created_at);
        const ref = { botId: String(bot.id), seq: num(r.seq) };

        if (r.kind === 'message') {
          // Only the user's own words on the thread, and never a generated brief, however often it is
          // posted. The one exception: when the thread was created by a reply with no brief, its first
          // user message is the request itself, already carried by the request entry.
          if (!isThread || body.role !== 'user' || body.from) continue;
          if (!threadHasBrief && `${at}:${num(r.seq)}` === firstUser) continue;
          if (isBrief(body)) continue;
          out.push({ at, kind: 'request', title: line(str(body.text) ?? '', TITLE_MAX), detail: '', ref });
          continue;
        }

        if (r.kind === 'card') {
          const status = str(body.status);
          if (body.card === 'approval' && status && status !== 'pending') {
            // The card's decided state is the entry's detail, so allowed, always and denied can be told apart.
            out.push({ at, kind: 'decision', title: line(str(body.title) ?? '', TITLE_MAX), detail: line(status, DETAIL_MAX), ref });
          } else if (body.card === 'question' && status === 'answered') {
            out.push({
              at,
              kind: 'decision',
              title: line(str(body.question) ?? '', TITLE_MAX),
              detail: line(str(body.answer) ?? '', DETAIL_MAX),
              ref,
            });
          }
          continue;
        }

        if (r.kind !== 'tool-call') continue;
        const status = str(body.status);
        if (status === 'denied' || status === 'awaiting-approval') continue;
        const name = str(body.name);
        const args = body.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {};

        if (name === 'set_task_plan' && isThread) {
          // One entry per step of the plan, each step's own text as its title.
          const steps = Array.isArray(args.steps) ? args.steps : [];
          for (const step of steps) {
            const title = step && typeof step === 'object' ? str((step as Record<string, unknown>).title) : str(step);
            if (!title) continue;
            out.push({ at, kind: 'plan', title: line(title, TITLE_MAX), detail: '', ref });
          }
          continue;
        }

        if (!DELEGATED.has(name ?? '')) continue;
        const to =
          name === 'send_to_bot'
            ? str(args.bot_name)
            : name === 'spawn_subagent'
              ? str(args.label) ?? str(args.goal)
              : name === 'message_subagent'
                ? str(args.subagent_id)
                : str(args.executor);
        const brief =
          name === 'send_to_bot' || name === 'message_subagent'
            ? str(args.message)
            : name === 'spawn_subagent'
              ? str(args.goal)
              : str(args.brief);
        out.push({
          at,
          kind: 'delegated',
          title: line((to && to.trim() ? to : brief) ?? '', TITLE_MAX),
          detail: line(brief ?? '', DETAIL_MAX),
          ref,
        });
      }
    }
  }

  for (const f of db
    .prepare('SELECT id, name, status, created_at FROM files WHERE task_id=? AND user_id=? ORDER BY created_at, rowid')
    .all(taskId, userId) as any[]) {
    out.push({ at: num(f.created_at), kind: 'file', title: line(f.name, TITLE_MAX), detail: line(f.status, DETAIL_MAX), ref: { fileId: String(f.id) } });
  }

  for (const d of db
    .prepare('SELECT id, subject, status, created_at FROM task_drafts WHERE task_id=? AND user_id=? ORDER BY created_at, rowid')
    .all(taskId, userId) as any[]) {
    out.push({ at: num(d.created_at), kind: 'draft', title: line(d.subject, TITLE_MAX), detail: line(d.status, DETAIL_MAX), ref: { draftId: String(d.id) } });
  }

  for (const c of db
    .prepare('SELECT text, replaced_at, created_at FROM task_constraints WHERE task_id=? ORDER BY created_at, rowid')
    .all(taskId) as any[]) {
    out.push({
      at: num(c.created_at),
      kind: 'constraint',
      title: line(c.text, TITLE_MAX),
      detail: c.replaced_at == null ? '' : 'Replaced',
      ref: {},
    });
  }

  for (const v of db
    .prepare(
      `SELECT v.title, v.origin, v.status, v.created_at, d.id AS document_id
         FROM deliverable_versions v JOIN deliverables d ON d.id=v.deliverable_id
        WHERE d.task_id=? AND d.user_id=?
        ORDER BY v.created_at, d.id, v.version`,
    )
    .all(taskId, userId) as any[]) {
    // A version taskbot proposed on its own is not a decision yet: it shows as a proposal, not as a title.
    const proposed = v.origin === 'self' && v.status !== 'accepted';
    out.push({
      at: num(v.created_at),
      kind: 'outcome',
      title: proposed ? 'Proposed version' : line(v.title, TITLE_MAX),
      detail: proposed ? '' : line(v.status, DETAIL_MAX),
      ref: { documentId: String(v.document_id) },
    });
  }

  if ((task.state === 'ready' || task.state === 'done') && str(task.summary)?.trim()) {
    out.push({ at: num(task.updated_at), kind: 'outcome', title: line(task.summary, TITLE_MAX), detail: '', ref: {} });
  }

  out.sort((a, b) => a.at - b.at);
  return out.slice(-MAX_ENTRIES);
}