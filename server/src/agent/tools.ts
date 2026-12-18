import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import type { Origin } from './origin.js';
import { computers } from '../desktop/provider.js';
import { screenFor } from '../computer.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron } from '../store.js';
import { composioEnabled, executeComposio, isReadOnlySlug, toolkitInfo, listAccounts } from '../composio.js';
import { innerToolCalls, normalizeComposioArgs, ITEM_LIST_KEYS, LIVE_STATUSES, accountLabel, validAlias, DISCOVERY_META_TOOLS } from '../app-accounts.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { routineLimitError } from '../routine-limits.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { setCheckins } from '../proactive.js';
import { createSubagent, deleteSubagent, listSubagents, MAX_SUBAGENTS } from './subagents.js';
import { createRoom, postToRoom } from './rooms.js';
import { WEB_TOOLS } from './websearch.js';
import { readPagesTool, readPagesEnabled } from './readpages.js';
import { INBOX_TOOLS } from './tools-inbox.js';
import { OBJECTIVE_TOOLS } from './tools-objectives.js';
import { P1_TOOLS } from './tools-p1.js';
import { DELIVERABLE_TOOLS } from './tools-deliverables.js';
import { DELEGATION_TOOLS } from './tools-delegations.js';
import { LOGIN_TOOLS } from './tools-login.js';
import { TASK_DRAFT_TOOLS } from './tools-task-drafts.js';
import { FILE_TOOLS } from './tools-files.js';
import { DAY_PLAN_TOOLS } from './tools-dayplan.js';
import { TASK_PLAN_TOOLS } from './tools-taskplan.js';
import '../p2-schema.js';
import { checkAfterAction, handOff } from './captcha.js';
import { ruleDecision, callItems } from '../permissions.js';
import { emailBlock, emailSendBlocked } from '../email-policy.js';
import { env } from '../env.js';
import { isRestrictedBot, isTaskThreadRow, taskBotFor, taskOfThread, threadRootOf } from '../task-threads.js';
import { notifyDevices } from '../apns.js';
import { inWorkingHours } from '../inbox.js';
import { channelRootOf, channelScopeOrBroken, isChannelThreadRow } from '../channels.js';
import { parseWhen, searchHistory, readHistory, readHistoryEntry, type HistoryHit } from './history-search.js';
import { getBriefingSettings } from '../briefings.js';
import { searchMeetings, readMeeting } from '../meetings/search.js';
import type { ActivityKind, FilePart } from '../types.js';
import { createFile, deleteFile, replaceParts } from '../files/store.js';
import { Cron } from 'croner';

/** Validate a cron schedule and reject anything that would run more often than once a minute.
 *  croner accepts a 6-field (per-second) pattern, which would run a model turn up to 86,400 times a day. */
const MIN_ROUTINE_INTERVAL_MS = 60_000;
export function assertCronInterval(schedule: string, timezone: string): void {
  const c = new Cron(schedule, { paused: true, timezone }); // throws on a syntactically invalid pattern
  const a = c.nextRun();
  const b = a ? c.nextRun(a) : null;
  if (a && b && b.getTime() - a.getTime() < MIN_ROUTINE_INTERVAL_MS) throw new Error('schedule may run at most once per minute');
}

/** A date the user typed means their own wall clock, not the server's; fall back to the server zone when they set no briefing timezone. */
const userTimezone = (userId: string) =>
  (db.prepare('SELECT 1 AS has FROM briefing_settings WHERE user_id=?').get(userId) ? getBriefingSettings(userId).timezone : env.desktopTimezone);

export interface ToolCtx {
  userId: string;
  botId: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number, reply?: boolean) => boolean;
  depth: number;
  origin: Origin;
  /** When the current tool call started (set by the agent loop), so a login wait opened mid-call is noticed. */
  callStartedAt?: number;
}

export interface ToolResult {
  /** Responses API function_call_output.output: string or content array (text + images). */
  output: string | any[];
  summary?: string;
  /** End the turn after this tool (e.g. a question was asked). */
  endTurn?: boolean;
}

type Impl = (args: any, ctx: ToolCtx) => Promise<ToolResult>;

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: Impl;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

function historyAt(at: number | null): string | null {
  if (at === null) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(at)).replace(', ', ' ');
}

async function shot(ctx: ToolCtx, caption: string): Promise<ToolResult> {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
  await new Promise((r) => setTimeout(r, 700));
  const s = await computers.screenshot(computerId, screenId);
  const mime = s.mime_type ?? 'image/png';
  const url = s.image.startsWith('data:') ? s.image : `data:${mime};base64,${s.image}`;
  return {
    output: [
      { type: 'input_text', text: `${caption} Screen is ${s.width}x${s.height}px.` },
      { type: 'input_image', image_url: url, detail: 'high' },
    ],
    summary: caption,
  };
}

async function onScreen<T>(ctx: ToolCtx, fn: (computerId: string, screenId: string) => Promise<T>) {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
  return fn(computerId, screenId);
}

/** Characters of text one part of a saved file's server copy holds. */
const SAVED_TEXT_PAGE = 12_000;
/** Characters of text a saved file's server copy holds in full; the rest stays only in the file. */
const SAVED_TEXT_MAX = 200_000;

/** Split saved text into parts for the server copy: at most SAVED_TEXT_PAGE characters each, never
 *  cutting a surrogate pair. Empty text is one part with empty text. Past SAVED_TEXT_MAX one
 *  skipped part says the rest is only in the file. */
function savedTextParts(text: string): FilePart[] {
  let end = Math.min(text.length, SAVED_TEXT_MAX);
  if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  const stored = text.slice(0, end);
  const parts: FilePart[] = [];
  let start = 0;
  do {
    let stop = Math.min(stored.length, start + SAVED_TEXT_PAGE);
    if (stop < stored.length && stop - 1 > start && stored.charCodeAt(stop - 1) >= 0xd800 && stored.charCodeAt(stop - 1) <= 0xdbff) stop--;
    parts.push({ ord: parts.length, label: `text ${parts.length + 1}`, kind: 'text', text: stored.slice(start, stop), status: 'ok', note: '' });
    start = stop;
  } while (start < stored.length);
  if (text.length > end) {
    parts.push({ ord: parts.length, label: `text ${parts.length + 1}`, kind: 'text', text: '', status: 'skipped', note: `${text.length - end} more characters are only in the file on the computer.` });
  }
  return parts;
}

const mimeOfSaved = (name: string): string =>
  /\.csv$/i.test(name) ? 'text/csv' : /\.md$/i.test(name) ? 'text/markdown' : 'text/plain';

function botByName(userId: string, name: string, callerBotId: string) {
  // A channel thread is not a team member: a name never resolves to one, even when it is named
  // like the user's primary Bot.
  const rows = db.prepare("SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND NOT (COALESCE(hidden,0)=1 AND COALESCE(label,'')='Channel')").all(userId, name.trim()) as any[];
  // A Bot at or below a channel thread belongs to that channel: outside it the name does not resolve,
  // so the main chat cannot reach into a channel and one channel cannot reach into another. A Bot in
  // the main scope stays resolvable from a channel, where the send checks refuse it. Several Bots can
  // share a name: the first row is not the answer — return the one that resolves in the caller's
  // scope (the main scope for a main caller), and only then report the name as not found.
  const callerRoot = channelRootOf(callerBotId);
  let mainScope: any;
  for (const row of rows) {
    const root = channelRootOf(row.id);
    if (root === callerRoot) return row;
    if (!root && mainScope === undefined) mainScope = row;
  }
  return mainScope;
}

// A task records the thread that created it (create_task run from a task thread or a helper below
// one): update_task scopes such a caller to its own task and the tasks created in its thread.
// Idempotent, like the lineage columns in db.ts; every database needs it.
{
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'created_in_bot_id')) db.exec('ALTER TABLE tasks ADD COLUMN created_in_bot_id TEXT');
}

export const TOOLS: ToolDef[] = [
  {
    name: 'computer_screenshot',
    description: "Take a screenshot of your own computer screen (a Linux desktop that only you use). Use this before acting on the screen.",
    parameters: obj({}),
    activity: 'on_its_computer',
    label: 'Looking at the screen',
    impl: async (_a, ctx) => shot(ctx, 'Current screen.'),
  },
  {
    name: 'computer_click',
    description: 'Click at pixel coordinates on your screen. Returns a fresh screenshot.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } }, ['x', 'y']),
    activity: 'on_its_computer',
    label: 'Clicking on screen',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => computers.click(c, s, { x: a.x, y: a.y, button: a.button ?? 'left', double: !!a.double }));
      return checkAfterAction(ctx, await shot(ctx, `Clicked (${a.x}, ${a.y}).`), () => shot(ctx, `Clicked (${a.x}, ${a.y}).`));
    },
  },
  {
    name: 'computer_type',
    description: 'Type text into the focused element on your screen. Returns a fresh screenshot.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'on_its_computer',
    label: 'Typing',
    impl: async (a, ctx) => {
      const text = String(a.text);
      for (let i = 0; i < text.length; i += 1500) await onScreen(ctx, (c, s) => computers.type(c, s, text.slice(i, i + 1500)));
      const cap = `Typed ${text.length} characters.`;
      return checkAfterAction(ctx, await shot(ctx, cap), () => shot(ctx, cap));
    },
  },
  {
    name: 'computer_key',
    description: 'Press a key or key combination using X11 keysym names joined by "+", e.g. "Return", "ctrl+l", "ctrl+shift+t", "BackSpace", "Escape", "Page_Down".',
    parameters: obj({ keys: { type: 'string' } }, ['keys']),
    activity: 'on_its_computer',
    label: 'Pressing keys',
    impl: async (a, ctx) => {
      const keys = String(a.keys).split('+').map((k) => (k.length === 1 ? k.toLowerCase() : k)).join('+');
      await onScreen(ctx, (c, s) => computers.key(c, s, keys));
      return checkAfterAction(ctx, await shot(ctx, `Pressed ${keys}.`), () => shot(ctx, `Pressed ${keys}.`));
    },
  },
  {
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a position on your screen.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'integer' } }, ['x', 'y', 'direction']),
    activity: 'on_its_computer',
    label: 'Scrolling',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => computers.scroll(c, s, { x: a.x, y: a.y, direction: a.direction, amount: a.amount ?? 3 }));
      return shot(ctx, `Scrolled ${a.direction}.`);
    },
  },
  {
    name: 'computer_drag',
    description: 'Drag with the left mouse button from one point to another on your screen.',
    parameters: obj({ start_x: { type: 'integer' }, start_y: { type: 'integer' }, end_x: { type: 'integer' }, end_y: { type: 'integer' } }, ['start_x', 'start_y', 'end_x', 'end_y']),
    activity: 'on_its_computer',
    label: 'Dragging',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => computers.drag(c, s, a));
      return shot(ctx, 'Dragged.');
    },
  },
  {
    name: 'open_browser',
    description: 'Open a URL in a Chrome window on your screen (your own logged-in browser profile persists between uses). Returns a screenshot.',
    parameters: obj({ url: { type: 'string' } }, ['url']),
    activity: 'browsing_web',
    label: 'Browsing a site',
    impl: async (a, ctx) => {
      const url = String(a.url).replace(/'/g, '%27');
      await onScreen(ctx, (c, s) => {
        const display = s === 'default' ? ':99' : `:${s.replace('screen-', '')}`;
        const profile = `/root/taskbot/profiles/${ctx.botId}`;
        // Reuse the bot's running Chrome if present (opens a new tab); otherwise start one detached on a
        // blank page, wait for its DevToolsActivePort so the stealth daemon can attach, then open the URL.
        const flags = `--no-sandbox --test-type --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic --lang=en-US --remote-debugging-port=0 --user-data-dir=${profile} --start-maximized`;
        return computers.bash(
          c,
          s,
          `export DISPLAY=${display}; mkdir -p ${profile}; ` +
            `if ! pgrep -f "user-data-dir=${profile}" >/dev/null; then rm -f ${profile}/Singleton* ${profile}/DevToolsActivePort; ` +
            `setsid nohup google-chrome ${flags} 'about:blank' >/tmp/chrome-${ctx.botId}.log 2>&1 < /dev/null & ` +
            `for i in $(seq 1 20); do [ -f ${profile}/DevToolsActivePort ] && break; sleep 0.1; done; fi; ` +
            `setsid nohup google-chrome ${flags} '${url}' >/tmp/chrome-${ctx.botId}.log 2>&1 < /dev/null & sleep 4; echo ok`,
          40,
        );
      });
      return checkAfterAction(ctx, await shot(ctx, `Opened ${a.url}.`), () => shot(ctx, `Opened ${a.url}.`));
    },
  },
  {
    name: 'request_captcha_help',
    description: 'Ask the user to solve a CAPTCHA or "verify you are human" check you can see on your screen. Never try to solve or get around one yourself.',
    parameters: obj({ what: { type: 'string', description: 'What you see, e.g. "an image CAPTCHA on example.com"' } }, ['what']),
    activity: 'on_its_computer',
    label: 'Asking for help with a check',
    impl: async (a, ctx) => {
      await handOff(ctx, String(a.what));
      return { output: 'The user was asked to solve it on your screen. Stop here; continue when they reply.', endTurn: true };
    },
  },
  {
    name: 'save_file',
    description: "Save a file to your Library so the user can open and download it. Use it for files on your computer: data files, exports, images, code. For reports, notes or other written documents the user reads or reviews, use save_deliverable instead. Saved under /root/taskbot/files/<your id>/ on your computer.",
    parameters: obj({ filename: { type: 'string', description: 'e.g. briefing-2026-11-09.md' }, content: { type: 'string' } }, ['filename', 'content']),
    activity: 'drafting_file',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      const content = String(a.content);
      const name = String(a.filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file.txt';
      const dir = `/root/taskbot/files/${ctx.botId}`;
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      // Chunk the base64 so very large files don't exceed a single command's size.
      const failure = await onScreen(ctx, async (c, s) => {
        const run = async (command: string): Promise<number | null> => {
          const r = await computers.bash(c, s, command, 30);
          return r.exit_code === 0 ? null : r.exit_code;
        };
        let bad = await run(`mkdir -p ${dir} && : > ${dir}/${name}.b64`);
        for (let i = 0; i < b64.length && bad === null; i += 60000) {
          bad = await run(`printf '%s' '${b64.slice(i, i + 60000)}' >> ${dir}/${name}.b64`);
        }
        if (bad !== null) return bad;
        return run(`base64 -d ${dir}/${name}.b64 > ${dir}/${name} && rm ${dir}/${name}.b64 && wc -c ${dir}/${name}`);
      });
      if (failure !== null) {
        return { output: JSON.stringify({ ok: false, message: `The file was not saved: the command on your computer exited with ${failure}.` }), summary: 'Save failed' };
      }
      const out: Record<string, unknown> = { ok: true, path: `${dir}/${name}` };
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > env.fileMaxMb * 1024 * 1024) {
        out.note = `The server copy was skipped: the file is over the ${env.fileMaxMb} MB limit and stays on your computer only.`;
        return { output: JSON.stringify(out), summary: `Saved ${name}` };
      }
      // The server copy keeps the file downloadable while the computer sleeps. Its failure never
      // fails the tool: the file on the computer is the primary copy.
      try {
        const root = threadRootOf(ctx.botId);
        const taskId = root ? taskOfThread(root)?.id ?? null : null;
        const scope = channelScopeOrBroken(ctx.botId);
        if (scope === undefined) return { output: JSON.stringify({ ok: false, message: 'The file was not saved: your place in the channel is gone.' }), summary: 'Save failed' };
        const file = createFile({
          userId: ctx.userId,
          name,
          mime: mimeOfSaved(name),
          bytes: Buffer.from(content, 'utf8'),
          kind: 'result',
          assign: { botId: ctx.botId, channelBotId: scope, taskId },
        });
        const parts = savedTextParts(content);
        let stored: boolean;
        try {
          stored = replaceParts(file.id, content.length > SAVED_TEXT_MAX ? 'partial' : 'ready', parts);
        } catch {
          stored = false;
        }
        if (!stored) {
          deleteFile(ctx.userId, file.id);
          throw new Error('the server copy failed');
        }
        out.file_id = file.id;
      } catch {
        out.copy_error = 'The server copy failed; the file is saved on your computer only.';
      }
      return { output: JSON.stringify(out), summary: `Saved ${name}` };
    },
  },
  {
    name: 'shell',
    description: 'Run a bash command on your own Linux computer (as root). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.',
    parameters: obj({ command: { type: 'string' }, timeout_seconds: { type: 'integer' } }, ['command']),
    activity: 'running_commands',
    label: 'Running commands',
    impl: async (a, ctx) => {
      const r = await onScreen(ctx, (c, s) => computers.bash(c, s, String(a.command), Math.min(Math.max(a.timeout_seconds ?? 120, 1), 290)));
      const out = (r.output ?? '').slice(-20000);
      return { output: JSON.stringify({ exit_code: r.exit_code, output: out }), summary: `exit ${r.exit_code}` };
    },
  },
  {
    name: 'remember',
    description: 'Save a durable memory about the user, their preferences, or your job, so you remember it in future conversations.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'remembering',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run(newId('mem'), ctx.botId, String(a.text), now());
      return { output: 'Saved to memory.', summary: 'Saved a memory' };
    },
  },
  {
    name: 'recall',
    description: 'Search your saved memories.',
    parameters: obj({ query: { type: 'string' } }, ['query']),
    activity: 'remembering',
    label: 'Searching memory',
    impl: async (a, ctx) => {
      const words = String(a.query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const all = db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(ctx.botId) as any[];
      const hits = all.filter((m) => !words.length || words.some((w) => m.text.toLowerCase().includes(w))).slice(0, 20);
      return { output: JSON.stringify(hits.map((h) => h.text)) };
    },
  },
  {
    name: 'search_history',
    description: 'Search your whole past, including earlier conversations and tool results that were compacted out of your context. Give words to search for, a time range (after/before), or both.',
    parameters: obj({ query: { type: 'string' }, after: { type: 'string', description: 'ISO date or date-time, e.g. 2026-11-03 or 2026-11-03T14:00' }, before: { type: 'string', description: 'ISO date or date-time; a date-only value includes that whole day' }, limit: { type: 'integer', minimum: 1, maximum: 30 } }),
    activity: 'remembering',
    label: 'Searching past conversations',
    impl: async (a, ctx) => {
      try {
        const afterStr = a.after === undefined || a.after === null ? undefined : String(a.after);
        const beforeStr = a.before === undefined || a.before === null ? undefined : String(a.before);
        const after = parseWhen(afterStr, env.desktopTimezone);
        const before = parseWhen(beforeStr, env.desktopTimezone, { end: true });
        const limitNum = a.limit === undefined || a.limit === null ? undefined : Number(a.limit);
        const hits: HistoryHit[] = searchHistory(ctx.botId, {
          query: a.query === undefined ? undefined : String(a.query),
          after,
          before,
          limit: limitNum !== undefined && Number.isFinite(limitNum) ? limitNum : undefined,
        });
        const out = hits.map((h) => ({
          ref: h.ref,
          at: historyAt(h.at),
          conversation: h.current ? 'current' : 'earlier',
          who: h.who,
          snippet: h.snippet,
        }));
        return { output: out.length ? JSON.stringify({ hits: out }) : JSON.stringify({ hits: [], note: 'Nothing found. Try other words or a wider time range.' }) };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'read_history',
    description: 'Read around a search_history hit (pass its ref). With around 0, read that one entry in full, page by page from offset.',
    parameters: obj({ ref: { type: 'string' }, around: { type: 'integer', minimum: 0, maximum: 20 }, offset: { type: 'integer' } }, ['ref']),
    activity: 'remembering',
    label: 'Reading past conversation',
    impl: async (a, ctx) => {
      const ref = String(a.ref);
      try {
        const aroundNum = a.around === undefined || a.around === null ? undefined : Number(a.around);
        const around = aroundNum !== undefined && Number.isFinite(aroundNum) ? aroundNum : 5;
        if (around > 0) {
          const entries = readHistory(ctx.botId, ref, around);
          if (!entries) return { output: 'Unknown ref.' };
          return { output: JSON.stringify({ entries: entries.map((e) => ({ ref: e.ref, at: historyAt(e.at), who: e.who, text: e.text, hit: e.hit })) }) };
        }
        const offsetNum = a.offset === undefined || a.offset === null ? undefined : Number(a.offset);
        const page = readHistoryEntry(ctx.botId, ref, offsetNum !== undefined && Number.isFinite(offsetNum) ? offsetNum : undefined);
        if (!page) return { output: 'Unknown ref.' };
        return { output: JSON.stringify({ ref: page.ref, at: historyAt(page.at), who: page.who, text: page.text, offset: page.offset, next_offset: page.nextOffset, total: page.total }) };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'search_meetings',
    description: "Search the transcripts and notes of the user's recorded calls and meetings: who said what, what was decided, action items, tools mentioned. Give words to search for, a speaker, a time range (after/before), or both. Each hit has a ref to pass to read_meeting.",
    parameters: obj({ query: { type: 'string' }, speaker: { type: 'string', description: 'Only lines by a speaker whose name contains this' }, after: { type: 'string', description: 'ISO date or date-time, e.g. 2026-11-03 or 2026-11-03T14:00' }, before: { type: 'string', description: 'ISO date or date-time; a date-only value includes that whole day' }, limit: { type: 'integer', minimum: 1, maximum: 30 } }),
    activity: 'remembering',
    label: 'Searching meetings',
    impl: async (a, ctx) => {
      try {
        const afterStr = a.after === undefined || a.after === null ? undefined : String(a.after);
        const beforeStr = a.before === undefined || a.before === null ? undefined : String(a.before);
        const after = parseWhen(afterStr, env.desktopTimezone);
        const before = parseWhen(beforeStr, env.desktopTimezone, { end: true });
        const limitNum = a.limit === undefined || a.limit === null ? undefined : Number(a.limit);
        const hits = searchMeetings(ctx.userId, {
          query: a.query === undefined || a.query === null ? undefined : String(a.query),
          speaker: a.speaker === undefined || a.speaker === null ? undefined : String(a.speaker),
          after,
          before,
          limit: limitNum !== undefined && Number.isFinite(limitNum) ? limitNum : undefined,
        });
        const out = hits.map((h) => ({ ref: h.ref, meetingId: h.meetingId, meeting: h.meeting, date: h.date, who: h.who, snippet: h.snippet }));
        return { output: out.length ? JSON.stringify({ hits: out }) : JSON.stringify({ hits: [], note: 'Nothing found. Try other words, another speaker, or a wider time range.' }) };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'read_meeting',
    description: 'Read a meeting found by search_meetings. Pass the hit ref (ml:<meeting>:<n> is one transcript line, mn:<meeting>:<n> one notes item) to read the lines around it, or meeting with a meeting id to read its notes and the start of its transcript. When the result has a next ref, pass it back to read further: mp:<meeting>:<n> reads the next 60 transcript lines, ml:<meeting>:<n> reads around that line.',
    parameters: obj({ ref: { type: 'string' }, meeting: { type: 'string', description: 'A meeting id from search_meetings' }, around: { type: 'integer', minimum: 1, maximum: 30 } }),
    activity: 'remembering',
    label: 'Reading a meeting',
    impl: async (a, ctx) => {
      try {
        const aroundNum = a.around === undefined || a.around === null ? undefined : Number(a.around);
        const page = readMeeting(ctx.userId, {
          ref: a.ref === undefined || a.ref === null ? undefined : String(a.ref),
          meetingId: a.meeting === undefined || a.meeting === null ? undefined : String(a.meeting),
          around: aroundNum !== undefined && Number.isFinite(aroundNum) ? aroundNum : undefined,
        });
        if (!page) return { output: 'Unknown ref.' };
        return { output: JSON.stringify(page) };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'create_routine',
    description: 'Create a recurring routine you will run on a schedule. `schedule` is a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 8 * * 1-5" for weekdays at 8:00. `prompt` is the instruction you will follow each time it runs.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string', description: 'IANA timezone, e.g. America/New_York' } }, ['name', 'prompt', 'schedule']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      try { assertCronInterval(a.schedule, a.timezone || 'UTC'); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      const limit = routineLimitError(ctx.userId, ctx.botId, a.schedule, a.timezone || 'UTC', { checkCounts: true });
      if (limit) return { output: limit };
      const id = newId('rt');
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, ctx.botId, a.name, a.prompt, a.schedule, a.timezone || 'UTC', now());
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      scheduleRoutine(r);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeCron(a.schedule)}`, ref: id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }), summary: `Created routine ${a.name}` };
    },
  },
  {
    name: 'list_event_triggers',
    description: 'List the event triggers a connected app offers (e.g. new email, new Slack message, new GitHub PR), with each trigger\'s config fields. Use before create_event_routine.',
    parameters: obj({ toolkit: { type: 'string', description: 'Composio toolkit slug, e.g. gmail, slack, github, googlecalendar' } }, ['toolkit']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a) => ({ output: JSON.stringify(await listTriggerTypes(String(a.toolkit).toLowerCase())) }),
  },
  {
    name: 'create_event_routine',
    description: 'Create a routine that runs whenever an event happens in a connected app (instead of on a schedule). `trigger_slug` comes from list_event_triggers; `config_json` is a JSON object string with that trigger\'s config fields (use "{}" if none). `prompt` is what you will do each time, given the event payload.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, trigger_slug: { type: 'string' }, config_json: { type: 'string' }, account: { type: 'string', description: 'Which account to watch when the app has several (its label)' } }, ['name', 'prompt', 'trigger_slug']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      let config: Record<string, unknown> = {};
      try { config = a.config_json ? JSON.parse(a.config_json) : {}; } catch { return { output: 'config_json must be a JSON object string.' }; }
      const limit = routineLimitError(ctx.userId, ctx.botId, 'event:x', 'UTC', { checkCounts: true });
      if (limit) return { output: limit };
      try {
        const r = await createEventRoutine(ctx.userId, ctx.botId, { name: a.name, prompt: a.prompt, trigger_slug: a.trigger_slug, config, account: a.account });
        appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
        hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
        return { output: JSON.stringify({ ok: true, routine_id: r.id }), summary: `Created event routine ${a.name}` };
      } catch (e: any) {
        return { output: `Could not create the trigger: ${e?.message ?? e}.${composioEnabled() ? " If the app isn't connected, call request_app_connection first." : ''}` };
      }
    },
  },
  {
    name: 'stay_silent',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user.',
    parameters: obj({ reason: { type: 'string' } }),
    activity: 'working',
    label: 'Finishing up',
    impl: async () => ({ output: 'OK, staying silent. End your turn now without writing a reply.', endTurn: true, summary: 'Stayed silent' }),
  },
  {
    name: 'set_checkins',
    description: "Turn proactive check-ins on or off and set when they happen (only the primary Bot does check-ins). times are local 24h 'HH:MM' strings; timezone is IANA (e.g. America/Los_Angeles). Ask the user for their timezone if you don't know it.",
    parameters: obj({ enabled: { type: 'boolean' }, times: { type: 'array', items: { type: 'string' } }, timezone: { type: 'string' } }, ['enabled']),
    activity: 'working',
    label: 'Updating check-ins',
    impl: async (a, ctx) => {
      try {
        const r = setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
        return { output: JSON.stringify({ ok: true, ...r }), summary: r.enabled ? `Check-ins at ${r.times.join(', ')} ${r.timezone}` : 'Check-ins off' };
      } catch (e: any) {
        return { output: `Could not update check-ins: ${e?.message ?? e}` };
      }
    },
  },
  {
    name: 'list_routines',
    description: 'List your routines.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking routines',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone: a.timezone ?? cur.timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      try { assertCronInterval(next.schedule, next.timezone); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      const enabling = !cur.enabled && !!next.enabled;
      if (next.schedule !== cur.schedule || next.timezone !== cur.timezone || enabling) {
        const limit = routineLimitError(ctx.userId, ctx.botId, next.schedule, next.timezone, { excludeRoutineId: cur.id, checkCounts: enabling });
        if (limit) return { output: limit };
      }
      db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      r.enabled ? scheduleRoutine(r) : unscheduleRoutine(r.id);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }) };
    },
  },
  {
    name: 'delete_routine',
    description: 'Delete one of your routines.',
    parameters: obj({ routine_id: { type: 'string' } }, ['routine_id']),
    activity: 'working',
    label: 'Removing a routine',
    impl: async (a, ctx) => {
      // Only the caller's own routines are touched: checking ownership first keeps another Bot's
      // routine from being unscheduled (and its trigger deleted) by a routine id it does not own.
      const cur = db.prepare('SELECT id FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      unscheduleRoutine(a.routine_id);
      await deleteEventTrigger(a.routine_id);
      db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(a.routine_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: 'Deleted.' };
    },
  },
  {
    name: 'create_task',
    description: 'Track a piece of work the user asked for, or a to-do you found for them (an email asking for a reply or decision, a comment on one of their documents): always pass state "todo", the area, and source_key when the task comes from an email or a document comment ("gmail:<thread id>" or "gmail:<thread id>:<message id>" for the message that asks, "gdrive:<file id>:<comment id>" or "gdrive:<file id>:<comment id>:<reply id>" for a later reply).',
    parameters: obj({ title: { type: 'string' }, area: { type: 'string', enum: ['work', 'personal'] }, state: { type: 'string', enum: ['working', 'todo'] }, description: { type: 'string', description: 'One or two sentences: who asked, for what, and what you would do about it' }, due: { type: 'string', description: 'Due date when the message names one, ISO 8601 like 2026-12-20 or 2026-12-20T14:00' }, important: { type: 'boolean', description: 'True when someone is waiting on the user or there is a deadline within 7 days' }, source_key: { type: 'string', description: 'Stable id of what the task came from: "gmail:<thread id>", "gmail:<thread id>:<message id>", "gdrive:<file id>:<comment id>" or "gdrive:<file id>:<comment id>:<reply id>"' } }, ['title']),
    activity: 'working',
    label: 'Making a task',
    impl: async (a, ctx) => {
      const area = a.area === 'work' || a.area === 'personal' ? a.area : null;
      // The source is derived from the key, never taken as an argument.
      const sourceFor = (key: string): string | null => key.startsWith('gmail:') ? 'gmail' : key.startsWith('gdrive:') ? 'gdrive' : null;
      // Titles and notes come from text other people wrote and open titles and notes later go into the
      // voice agent's instructions: a sourced or self-origin task title is forced to one clean line, capped.
      const singleLine = (s: string): string =>
        String(s).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      const rawKey = typeof a.source_key === 'string' ? a.source_key.trim() : '';
      if (rawKey.length > 300) return { output: 'source_key must be at most 300 characters; pass a shorter stable id (gmail:<thread id> or gdrive:<file id>:<comment id>).' };
      const sourceKey = rawKey;
      const source = sourceFor(sourceKey);
      const sourceParts = sourceKey.split(':');
      const sourceBaseKey = sourceKey !== '' && ((sourceKey.startsWith('gmail:') && sourceParts.length === 3) || (sourceKey.startsWith('gdrive:') && sourceParts.length === 4))
        ? sourceParts.slice(0, -1).join(':')
        : null;
      // A task from a source is a to-do; without one the state is as passed (default working).
      const state = sourceKey !== '' ? 'todo' : a.state === 'todo' ? 'todo' : 'working';
      const clean = sourceKey !== '' || ctx.origin === 'self';
      const title = clean ? singleLine(a.title) : a.title;
      // The description goes on screen next to the task: one clean line, capped at 600 characters.
      const description = typeof a.description === 'string'
        ? String(a.description).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)
        : '';
      // A date or datetime is read on the user's wall clock; anything unparseable is ignored.
      let dueAt: number | null = null;
      if (a.due !== undefined && a.due !== null && String(a.due).trim() !== '') {
        try {
          dueAt = parseWhen(String(a.due), userTimezone(ctx.userId)) ?? null;
        } catch {
          dueAt = null;
        }
      }
      const important = a.important === true ? 1 : 0;
      const claim = (key: string, taskId: string): boolean =>
        db.prepare('INSERT OR IGNORE INTO task_sources(user_id,source_key,task_id,created_at) VALUES (?,?,?,?)').run(ctx.userId, key, taskId, now()).changes > 0;
      const claimOf = (key: string) =>
        db.prepare('SELECT task_id, legacy FROM task_sources WHERE user_id=? AND source_key=?').get(ctx.userId, key) as { task_id: string; legacy: number } | undefined;
      if (sourceKey !== '') {
        // A three-part Gmail key "gmail:<thread id>:<message id>" (or a four-part Drive key
        // "gdrive:<file id>:<comment id>:<reply id>") names one request in a thread. The thread or
        // comment key is claimed alongside it, so a later request in the same thread (with a
        // different message or reply id) can find the open task here; when that base key is owned
        // by a task that still exists and is not done, the new request belongs to it.
        const claimed = claimOf(sourceKey);
        if (claimed) {
          const t = db.prepare('SELECT state FROM tasks WHERE id=?').get(claimed.task_id) as { state: string } | undefined;
          return { output: JSON.stringify({ already: true, id: claimed.task_id, state: t?.state ?? 'done' }) };
        }
        if (sourceBaseKey !== null) {
          const base = claimOf(sourceBaseKey);
          if (base) {
            const bt = db.prepare('SELECT state FROM tasks WHERE id=?').get(base.task_id) as { state: string } | undefined;
            // A legacy base claim (from before message ids joined the keys) came with a rescan: the
            // thread's first ask was already turned into a task. Record the more specific key
            // against that task, retire the legacy marker and report the old task, whatever its
            // state, so the rescan never recreates work the user already handled.
            if (base.legacy) {
              db.prepare('INSERT OR IGNORE INTO task_sources(user_id,source_key,task_id,created_at) VALUES (?,?,?,?)').run(ctx.userId, sourceKey, base.task_id, now());
              db.prepare('UPDATE task_sources SET legacy=0 WHERE user_id=? AND source_key=?').run(ctx.userId, sourceBaseKey);
              return { output: JSON.stringify({ already: true, id: base.task_id, state: bt?.state ?? 'done' }) };
            }
            if (bt && bt.state !== 'done') {
              claim(sourceKey, base.task_id);
              return { output: JSON.stringify({ already: true, id: base.task_id, state: bt.state }) };
            }
          }
        }
      }
      // A task made from a thread (or its helper) belongs to the thread's task: the owner's Bot.
      const homeBot = taskBotFor(ctx.botId);
      // The thread that created the task, so update_task can scope the thread to its own work.
      const createdIn = threadRootOf(ctx.botId);
      if (state === 'todo') {
        // SQLite lower()/trim() are ASCII/space-only, so normalise in JS to catch accents and newlines.
        const want = title.trim().toLowerCase();
        // Without a source key the title dedupe is per Bot, as before; with one it spans the user's
        // tasks, so the same thread never becomes a second task on another Bot. Per-bot queries use
        // the thread's home Bot.
        const candidates = sourceKey === ''
          ? (db.prepare("SELECT id, title FROM tasks WHERE bot_id=? AND state<>'done' ORDER BY created_at DESC").all(homeBot) as { id: string; title: string }[])
          : (db.prepare("SELECT t.id, t.title FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? AND t.state<>'done' ORDER BY t.created_at DESC").all(ctx.userId) as { id: string; title: string }[]);
        const existing = candidates.find((t) => t.title.trim().toLowerCase() === want);
        if (existing) {
          if (sourceKey === '') return { output: JSON.stringify({ task_id: existing.id }) };
          // With a source key: a not-done task of the same title that owns no key of its own gets this
          // key claimed against it and no new task. A task that already has a different key keeps it:
          // two threads can both be "Reply to Sam".
          const hasOwnKey = !!db.prepare('SELECT 1 FROM task_sources WHERE user_id=? AND task_id=?').get(ctx.userId, existing.id);
          if (!hasOwnKey) {
            if (claim(sourceKey, existing.id)) {
              const st = db.prepare('SELECT state FROM tasks WHERE id=?').get(existing.id) as { state: string } | undefined;
              return { output: JSON.stringify({ already: true, id: existing.id, state: st?.state ?? 'todo' }) };
            }
          }
        }
      }
      const id = newId('task');
      db.transaction(() => {
        db.prepare('INSERT INTO tasks(id,bot_id,title,state,area,description,due_at,source,important,created_in_bot_id,origin_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, homeBot, title, state, area, description, dueAt, source, important, createdIn, ctx.origin === 'user' ? (createdIn ?? ctx.botId) : null, now(), now());
        if (sourceKey !== '') {
          claim(sourceKey, id);
          // The base claim points at the new task even when it was claimed before (a legacy base
          // claim of a thread whose ask became this task).
          if (sourceBaseKey !== null) {
            db.prepare(
              `INSERT INTO task_sources(user_id,source_key,task_id,created_at) VALUES (?,?,?,?)
               ON CONFLICT(user_id,source_key) DO UPDATE SET task_id=excluded.task_id`,
            ).run(ctx.userId, sourceBaseKey, id, now());
          }
        }
      })();
      hub.emit(ctx.userId, { type: 'tasks', botId: homeBot });
      return { output: JSON.stringify({ task_id: id }) };
    },
  },
  {
    name: 'update_task',
    description: 'Update a task: state is working, needs_input, or done.',
    parameters: obj({ task_id: { type: 'string' }, state: { type: 'string', enum: ['working', 'needs_input', 'done'] }, note: { type: 'string' } }, ['task_id', 'state']),
    activity: 'working',
    label: 'Updating a task',
    impl: async (a, ctx) => {
      // Notes reach the voice agent's instructions like titles do: a self-origin note is one clean line.
      const note = typeof a.note === 'string' && ctx.origin === 'self'
        ? a.note.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
        : a.note ?? null;
      // A task from a thread lives on the thread's home Bot: the update is scoped to it. A caller that
      // is a task thread or a helper below one may only touch its own task and the tasks created in
      // this thread; a main-chat Bot keeps today's whole-Bot scope.
      const root = threadRootOf(ctx.botId);
      if (root) {
        const own = taskOfThread(root);
        const made = db.prepare('SELECT id FROM tasks WHERE created_in_bot_id=?').all(root) as { id: string }[];
        const allowed = new Set<string>(made.map((t) => t.id));
        if (own) allowed.add(own.id);
        if (!allowed.has(String(a.task_id))) return { output: 'No task with that id.' };
      }
      const res = db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, note, now(), a.task_id, taskBotFor(ctx.botId));
      if (!res.changes) return { output: 'No task with that id.' };
      hub.emit(ctx.userId, { type: 'tasks', botId: taskBotFor(ctx.botId) });
      return { output: 'Updated.' };
    },
  },
  {
    name: 'send_to_bot',
    description: "Send a message to another Bot on the user's team (by name) to delegate work or ask a question. Their reply will arrive later as a new message to you.",
    parameters: obj({ bot_name: { type: 'string' }, message: { type: 'string' } }, ['bot_name', 'message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => {
      const names = (db.prepare('SELECT name FROM bots WHERE user_id=? AND id<>? AND COALESCE(hidden,0)=0').all(ctx.userId, ctx.botId) as any[]).map((b) => b.name).join(', ');
      if (typeof a.bot_name !== 'string' || !a.bot_name.trim()) return { output: `bot_name is required. Team: ${names}` };
      // A helper reporting back to the Bot that started it resolves through parent_bot_id first: a
      // channel thread named like the user's primary Bot must not steal the report.
      const senderParent = (db.prepare('SELECT parent_bot_id FROM bots WHERE id=?').get(ctx.botId) as any)?.parent_bot_id ?? null;
      let target: any = null;
      if (senderParent) {
        const parent = db.prepare('SELECT * FROM bots WHERE id=?').get(senderParent) as any;
        if (parent && String(parent.name).toLowerCase() === a.bot_name.trim().toLowerCase()) target = parent;
      }
      if (!target) target = botByName(ctx.userId, a.bot_name, ctx.botId);
      if (!target) {
        // The name can still be a real Bot, just one this Bot cannot reach: say so plainly instead of
        // "no such Bot", so the model does not hunt for a typo that is not there.
        const exists = db.prepare("SELECT 1 FROM bots WHERE user_id=? AND lower(name)=lower(?) AND NOT (COALESCE(hidden,0)=1 AND COALESCE(label,'')='Channel')").get(ctx.userId, a.bot_name.trim());
        if (exists) return { output: `"${a.bot_name}" is not an active Bot you can message.`, summary: 'Not allowed' };
        return { output: `No bot named "${a.bot_name}". Team: ${names}` };
      }
      // A Bot in a channel and a Bot in the main chat are not on the same team: a name only resolves to
      // a Bot in the sender's own scope, so channel content never crosses between them.
      if ((channelRootOf(target.id) ?? null) !== (channelRootOf(ctx.botId) ?? null) && target.id !== senderParent)
        return {
          output: `"${a.bot_name}" is not an active Bot you can message${channelRootOf(ctx.botId) ? ' from a channel' : ''}.`,
          summary: 'Not allowed',
        };
      if (target.id === ctx.botId) return { output: 'That is you.' };
      if (target.kind === 'room') return { output: `"${target.name}" is a group chat; use post_to_group instead.` };
      // A task thread is not a team member: only a helper reporting back to the thread that started it may target one.
      if (isTaskThreadRow(target) && target.id !== senderParent) return { output: `"${a.bot_name}" is not an active Bot you can message.`, summary: 'Not allowed' };
      // A channel thread is not a team member either: the user talks to it from the channel, it does
      // not message between Bots itself. Anywhere under a channel — the thread itself, a subagent, or
      // a task thread made from the channel with every helper below it — the only allowed target is
      // the sender's own parent, so channel content cannot leak into the main chat.
      if (channelRootOf(ctx.botId) && target.id !== senderParent) return { output: `"${a.bot_name}" is not an active Bot you can message from a channel.`, summary: 'Not allowed' };
      // A hidden bot cannot see a message nobody can read, so a self turn must not route work through one
      // (it would sidestep the message_subagent block). The Bot's own parent is the exception: a helper
      // reports back to the thread that started it.
      if (ctx.origin === 'self' && target.hidden && target.id !== senderParent) return { output: `"${a.bot_name}" is not an active Bot you can message.`, summary: 'Not allowed' };
      if (ctx.depth >= 3) return { output: 'Too many hops between bots; answer the user directly instead.' };
      const queued = ctx.enqueueBotMessage(ctx.botId, target.id, String(a.message), ctx.depth + 1);
      if (!queued) return { output: `Not sent: ${target.name} cannot take a message right now (it is waiting on the user, background work is paused, or today's background limit is used up). No reply will come. Carry on without it, or tell the user.`, summary: 'Not sent' };
      return { output: `Sent to ${target.name}. Their reply will come back to you as a message.`, summary: `Messaged ${target.name}` };
    },
  },
  {
    name: 'spawn_subagent',
    description: `Start a subagent: a helper copy of you with its own context and its own computer screen, to work on one goal in parallel (e.g. research one company each). It reports back to you as a message when done. Up to ${MAX_SUBAGENTS} at a time; the oldest finished one is removed to make room.`,
    parameters: obj({ goal: { type: 'string', description: 'Self-contained task with everything the subagent needs to know' }, label: { type: 'string', description: 'Short name, e.g. "Acme research"' } }, ['goal']),
    activity: 'messaging_named',
    label: 'Starting a helper',
    impl: async (a, ctx) => {
      if (ctx.depth >= 2) return { output: 'Subagents cannot start more subagents. Do the work yourself.' };
      try {
        const sub = createSubagent(ctx.botId, String(a.goal), a.label);
        const queued = ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.goal), ctx.depth + 1);
        if (!queued) return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'The helper was created, but its goal could not be delivered. Send it a goal again once it can take messages.' }), summary: `Started ${sub.name}` };
        return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'It will report back to you as a message. Continue with other work or end your turn.' }), summary: `Started ${sub.name}` };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'list_subagents',
    description: 'List your subagents with their status and latest message.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking on helpers',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listSubagents(ctx.botId)) }),
  },
  {
    name: 'message_subagent',
    description: 'Send a follow-up instruction to one of your subagents.',
    parameters: obj({ subagent_id: { type: 'string' }, message: { type: 'string' } }, ['subagent_id', 'message']),
    activity: 'messaging_named',
    label: 'Checking with a helper',
    impl: async (a, ctx) => {
      const sub = db.prepare('SELECT id, name FROM bots WHERE id=? AND parent_bot_id=?').get(a.subagent_id, ctx.botId) as any;
      if (!sub) return { output: 'No such subagent.' };
      // A helper belongs to the scope that started it; the parent check above already keeps one out of
      // another channel, this keeps the rule visible if that lookup ever widens.
      if ((channelRootOf(sub.id) ?? null) !== (channelRootOf(ctx.botId) ?? null)) return { output: 'No such subagent.', summary: 'Not allowed' };
      const queued = ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.message), ctx.depth + 1);
      if (!queued) return { output: `Not sent: ${sub.name} cannot take a message right now (it is waiting on the user, background work is paused, or today's background limit is used up). No reply will come. Carry on without it, or tell the user.`, summary: 'Not sent' };
      return { output: 'Sent.' };
    },
  },
  {
    name: 'stop_subagent',
    description: 'Stop and remove one of your subagents (do this once you have its result).',
    parameters: obj({ subagent_id: { type: 'string' } }, ['subagent_id']),
    activity: 'working',
    label: 'Wrapping up a helper',
    impl: async (a, ctx) => {
      // Only the Bot that started a helper may stop it: checking ownership first keeps another Bot
      // from interrupting (or reporting on) a turn it does not own.
      const owned = db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=?').get(String(a.subagent_id), ctx.botId);
      if (!owned) return { output: 'No such subagent.' };
      const { interrupt } = await import('./loop.js');
      interrupt(String(a.subagent_id));
      const removed = deleteSubagent(ctx.botId, String(a.subagent_id));
      return { output: removed.ok ? 'Stopped and removed.' : removed.error ?? 'No such subagent.' };
    },
  },
  {
    name: 'create_group',
    description: "Create a group chat between the user and several Bots on the team (by name). It appears in the user's sidebar; when the user posts there, the relevant Bots answer.",
    parameters: obj({ name: { type: 'string' }, bot_names: { type: 'array', items: { type: 'string' } } }, ['name', 'bot_names']),
    activity: 'working',
    label: 'Setting up a group',
    impl: async (a, ctx) => {
      // A group is a place the user visits from the main chat, so a Bot living in a channel cannot make
      // one: its members and its own posts would belong to two places at once.
      if (channelRootOf(ctx.botId)) return { output: "Groups can't be created from a channel.", summary: 'Not allowed' };
      const ids: string[] = [];
      const missing: string[] = [];
      for (const n of (a.bot_names ?? []) as string[]) {
        const b = botByName(ctx.userId, n, ctx.botId);
        // Task threads and channel threads are not team members: a group cannot include one.
        if (b && b.kind !== 'room' && !isTaskThreadRow(b) && !isChannelThreadRow(b)) ids.push(b.id); else missing.push(n);
      }
      if (ids.length < 2) return { output: `A group needs at least 2 Bots. Not found: ${missing.join(', ') || 'none'}.` };
      const id = createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${(a.bot_names as string[]).filter((n) => !missing.includes(n)).join(', ')}` });
      return { output: JSON.stringify({ ok: true, group_id: id, missing }), summary: `Created group ${a.name}` };
    },
  },
  {
    name: 'post_to_group',
    description: 'Post a message into a group chat you are a member of.',
    parameters: obj({ group_name: { type: 'string' }, text: { type: 'string' } }, ['group_name', 'text']),
    activity: 'messaging_named',
    label: 'Posting to the group',
    impl: async (a, ctx) => {
      const out = postToRoom(ctx.botId, String(a.group_name), String(a.text), ctx.origin);
      return { output: out, summary: `Posted to ${a.group_name}`, endTurn: out === 'Posted to the group.' };
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a multiple-choice question when you need a decision before continuing. Ends your turn; their answer arrives as their next message.',
    parameters: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, ['question', 'options']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      appendRow(ctx.botId, 'card', { type: 'card', card: 'question', question: a.question, options: (a.options ?? []).slice(0, 6), status: 'pending', origin: ctx.origin });
      // A user-origin question is pushed always; a self or routine one only inside working hours.
      if (ctx.origin === 'user' || inWorkingHours(ctx.userId, now())) notifyDevices(ctx.userId, { kind: 'question', id: ctx.botId });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },
  {
    name: 'request_app_connection',
    description: 'Ask the user to connect an app (e.g. gmail, googlecalendar, slack, github, notion, linear) so you can use it. Use the Composio toolkit slug.',
    parameters: obj({ toolkit: { type: 'string' }, reason: { type: 'string' }, account: { type: 'string', description: 'Label for an additional account of an app that is already connected, e.g. work' } }, ['toolkit', 'reason']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a, ctx) => {
      const info = await toolkitInfo(String(a.toolkit).toLowerCase());
      if (!info) return { output: `Unknown toolkit "${a.toolkit}". Use COMPOSIO_SEARCH_TOOLS to find the right toolkit slug.` };
      let accounts: Awaited<ReturnType<typeof listAccounts>> = [];
      try { accounts = (await listAccounts(ctx.userId)).filter((x) => x.toolkit === info.slug && (LIVE_STATUSES as readonly string[]).includes(x.status)); } catch { accounts = []; }
      const labels = accounts.map(accountLabel).join(', ');
      if (!a.account && accounts.some((x) => x.status === 'ACTIVE')) {
        return { output: `${info.name} is already connected (accounts: ${labels}). To add another account, call request_app_connection again with account set to a new label.` };
      }
      if (!a.account && accounts.length > 0) {
        return { output: `${info.name} is connected but its account (${labels}) has expired. Ask the user to reconnect it in Settings > Connected apps, or call request_app_connection again with account set to a new label to add another account.` };
      }
      if (a.account) {
        const alias = String(a.account).trim().toLowerCase();
        if (!validAlias(alias)) return { output: 'Labels use a-z, 0-9, - and _ (max 32 characters).' };
        if (accounts.some((x) => x.alias === alias)) return { output: `${info.name} already has an account labelled "${alias}".` };
        appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, alias, reason: a.reason, status: 'pending', origin: ctx.origin });
        return { output: `Asked the user to connect ${info.name} (account "${alias}"). Stop here; you'll be told when it's connected.`, endTurn: true };
      }
      appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: a.reason, status: 'pending', origin: ctx.origin });
      return { output: `Asked the user to connect ${info.name}. Stop here; you'll be told when it's connected.`, endTurn: true };
    },
  },
  ...INBOX_TOOLS,
  ...OBJECTIVE_TOOLS,
  ...P1_TOOLS,
  ...DELIVERABLE_TOOLS,
  ...DELEGATION_TOOLS,
  ...LOGIN_TOOLS,
  ...TASK_DRAFT_TOOLS,
  ...FILE_TOOLS,
  ...DAY_PLAN_TOOLS,
  ...TASK_PLAN_TOOLS,
  ...WEB_TOOLS,
  ...(readPagesEnabled() ? [readPagesTool] : []),
];

export const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

export function functionSchemas() {
  return TOOLS.filter((t) => composioEnabled() || t.name !== 'request_app_connection')
    .map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
}

// ---------- approvals policy ----------

export type Decision = 'allow' | 'ask' | 'block';

/** Built-ins a self-initiated turn may run without asking: read, research and drafting only. */
const SELF_ALLOWED_TOOLS = new Set([
  'recall', 'search_history', 'read_history', 'search_meetings', 'read_meeting', 'search_web', 'read_webpage', 'read_pages',
  'list_routines', 'list_subagents', 'list_event_triggers', 'stay_silent', 'create_task', 'update_task', 'send_to_bot', 'ask_user', 'request_login',
  'file_finding', 'list_objectives', 'update_objective', 'complete_objective', 'confirm_objective',
  'remember_shared', 'recall_shared', 'track_commitment', 'list_commitments',
  'save_deliverable', 'read_deliverable', 'list_deliverables',
  'read_file', 'save_day_plan', 'set_task_plan', 'task_question',
]);

const SELF_BLOCKED_TOOLS = new Set(['spawn_subagent', 'message_subagent', 'stop_subagent']);

/** The built-in that starts a coding agent on the user's computer: it always waits for the user's approval. */
export const DELEGATE_CODING_TASK = 'delegate_coding_task';

/**
 * True when a shell command names the `claude` or `codex` CLI as a whole word, case-insensitive: after a path
 * (`/usr/local/bin/claude`), behind `nohup`, `sudo`, `env X=1` or `npx`, inside `bash -c '...'`, and as the npm
 * package names `@anthropic-ai/claude-code` or `@openai/codex`. Words that merely contain the name
 * (`claude_notes.txt`, `codexdata`, `declaude`) do not match, and neither does a bare `.claude` or
 * `.codex` directory component (`cat ~/.claude/settings.json`) — though anything after such a
 * directory is still checked (`~/.claude/local/claude -p x` matches). Splitting the name with quotes
 * or backslashes (`cl'a'ude`, `c\laude`, `co""dex`) does not hide it. This remains a plain text
 * check, not a sandbox: it cannot catch a CLI invoked in some other way.
 */
const CODING_AGENT_CLI_RE = /(^|[^A-Za-z0-9_])(?:claude|codex)(?![A-Za-z0-9_])|(?:@anthropic-ai\/claude-code|@openai\/codex)(?![A-Za-z0-9_])/i;
/** A `.claude` or `.codex` dot-directory path component: preceded by `/`, `~/`, whitespace or the start. */
const DOT_AGENT_DIR_RE = /(^|\/|~\/|\s)\.(?:claude|codex)(?![A-Za-z0-9_])/gi;

function neutraliseDotAgentDirs(s: string): string {
  return s.replace(DOT_AGENT_DIR_RE, (_m, prefix) => `${prefix}__neutralised__`);
}

export function mentionsCodingAgentCli(command: string): boolean {
  const raw = String(command ?? '');
  if (CODING_AGENT_CLI_RE.test(neutraliseDotAgentDirs(raw))) return true;
  const joined = neutraliseDotAgentDirs(raw.replace(/\\\n/g, '').replace(/['"\\]/g, ''));
  return CODING_AGENT_CLI_RE.test(joined);
}

/** The approval title of a delegation: the executor when the args name exactly one we know, else a coding agent. */
function delegatePolicyTitle(args: any): string {
  const ex = (args as any)?.executor;
  return ex === 'claude-code' || ex === 'codex' ? `Run ${ex} on your computer` : 'Run a coding agent on your computer';
}

/** Action verbs (right after the toolkit) that mean the slug reads; a slug must start with one. */
const READ_VERBS = new Set(['GET', 'LIST', 'SEARCH', 'FETCH', 'FIND', 'READ', 'RETRIEVE']);

/** Any token that means the slug writes or moves state; none of these may appear anywhere in the slug. */
const WRITE_TOKENS = new Set([
  'AND', 'OR', 'CREATE', 'SEND', 'UPDATE', 'DELETE', 'REMOVE', 'ADD', 'POST', 'PUT', 'PATCH', 'RUN', 'EXECUTE', 'MUTATION', 'SQL', 'QUERY',
  'MOVE', 'ARCHIVE', 'REPLY', 'FORWARD', 'SET', 'INSERT', 'UPSERT', 'MODIFY', 'WRITE', 'INVITE', 'SHARE', 'TRASH', 'MARK', 'CANCEL', 'ACCEPT',
  'DECLINE', 'SUBSCRIBE', 'UNSUBSCRIBE', 'DRAFT', 'MERGE', 'CLOSE', 'EDIT', 'FOLLOW', 'UNFOLLOW', 'COPY', 'CLEAR', 'PUBLISH', 'SAVE', 'RENAME',
  'REPLACE',
]);

/** Noun-first read-only Composio slugs that the second-token verb check would miss; exact names only. */
const KNOWN_READ_SLUGS = new Set([
  'GOOGLECALENDAR_EVENTS_LIST',
  'GOOGLECALENDAR_EVENTS_GET',
  'GOOGLECALENDAR_EVENTS_INSTANCES',
  'GOOGLECALENDAR_CALENDAR_LIST_GET',
  'GOOGLECALENDAR_SETTINGS_LIST',
]);

/** Strict read-only check on a Composio slug: the second token must be a read verb and no token may be a write verb. */
export function strictReadOnly(slug: string): boolean {
  const upper = String(slug ?? '').toUpperCase();
  if (KNOWN_READ_SLUGS.has(upper)) return true;
  const tokens = upper.split('_');
  if (tokens.length < 2 || !READ_VERBS.has(tokens[1])) return false;
  return !tokens.some((t) => WRITE_TOKENS.has(t));
}

/**
 * The gate for self-initiated turns: `allow` for reads and drafting, `block` for subagent control and
 * anything the user blocked outright, `ask` for everything else. `always_allow` policies never lift an ask.
 */
function itemSlug(t: any): string {
  return String(t?.tool_slug ?? t?.slug ?? t?.name ?? t?.tool ?? '').trim();
}

/** Inner calls for the self gate: an item without a slug fails closed (innerToolCalls would skip it). */
function strictInnerToolCalls(name: string, args: any): { slug: string; account?: string }[] {
  if (name !== 'COMPOSIO_MULTI_EXECUTE_TOOL') return innerToolCalls(name, args);
  const norm = normalizeComposioArgs(name, args);
  const present = ITEM_LIST_KEYS.filter((k) => norm?.[k] !== undefined);
  if (present.length !== 1) return [];
  const list = norm[present[0]];
  if (!Array.isArray(list) || !list.length) return [];
  const calls: { slug: string; account?: string }[] = [];
  for (const t of list) {
    const slug = itemSlug(t);
    if (!slug) return [];
    const account = typeof t?.account === 'string' ? t.account.trim() : '';
    calls.push(account ? { slug, account } : { slug });
  }
  return calls;
}

/** Parseable inner calls of a multi-execute call, gathered from EVERY list key (shape errors aside), for the blocked check. */
function allInnerSlugs(name: string, args: any): { slug: string; account?: string }[] {
  if (name !== 'COMPOSIO_MULTI_EXECUTE_TOOL') return innerToolCalls(name, args);
  let norm: any = args;
  try { norm = normalizeComposioArgs(name, args); } catch { norm = args; }
  if (!norm || typeof norm !== 'object') return [];
  const calls: { slug: string; account?: string }[] = [];
  for (const k of ITEM_LIST_KEYS) {
    const list = norm[k];
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      const slug = itemSlug(t);
      if (!slug) continue;
      const account = typeof t?.account === 'string' ? t.account.trim() : '';
      calls.push(account ? { slug, account } : { slug });
    }
  }
  return calls;
}

/** Every slug of a call for a rule ask title: batch elements over all list keys (in order, first of the four slug
 *  keys, slugless items skipped), or the single direct slug. Approving runs every item, so the card names all of them. */
function ruleAskNames(toolName: string, args: any): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (slug: string) => {
    const k = slug.toUpperCase();
    if (!k || seen.has(k)) return;
    seen.add(k);
    names.push(k);
  };
  if (toolName === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    let norm: any = args;
    try { norm = normalizeComposioArgs(toolName, args); } catch { norm = args; }
    if (norm && typeof norm === 'object') {
      for (const k of ITEM_LIST_KEYS) {
        const list = norm[k];
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          const slug = itemSlug(t);
          if (slug) push(slug);
        }
      }
    }
  } else if (toolName) push(toolName);
  return names;
}

/** Same lookup policyFor uses: `slug@account` first, then the bare slug. */
function policyMode(userId: string, c: { slug: string; account?: string }): string | undefined {
  if (c.account) {
    const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, `${c.slug}@${c.account}`) as any;
    if (p) return p.mode;
  }
  const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, c.slug) as any;
  return p?.mode;
}

export function selfDecision(botId: string, toolName: string, args: any): Decision {
  const userId = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any)?.user_id;
  if (!userId) return 'ask'; // a self call for a bot nobody owns asks the safest way
  if (SELF_BLOCKED_TOOLS.has(toolName)) return 'block';
  if (toolMap.has(toolName)) return SELF_ALLOWED_TOOLS.has(toolName) ? 'allow' : 'ask';
  // A blocked slug blocks, checked over every parseable slug of a multi-execute call under all list keys
  // (a shape error must never make a blocked slug approvable). Only a strictly read-only batch that fits
  // the single-list shape of COMPOSIO_MULTI_EXECUTE_TOOL runs without asking.
  for (const c of allInnerSlugs(toolName, args)) {
    if (policyMode(userId, c) === 'blocked') return 'block';
  }
  if (toolName === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const calls = strictInnerToolCalls(toolName, args);
    if (!calls.length) return 'ask';
    if (calls.every((c) => strictReadOnly(c.slug))) return 'allow';
    return 'ask';
  }
  if (!innerToolCalls(toolName, args).length) return 'allow'; // discovery meta-tools run no connected tool
  return 'ask';
}

/** Built-in tools a task thread (or any bot under one) must ask about, with the card title each uses.
 *  The coding-delegation gate and the shell-coding-CLI check in policyFor ask for their own calls first. */
const RESTRICTED_ASK_TOOLS = new Map<string, string>([
  ['shell', 'Run a command on your computer'],
  ['open_browser', 'Open the browser'],
  ['remember', 'Save a memory'],
  ['remember_shared', 'Save a shared memory'],
  ['save_file', 'Save a file'],
  ['create_routine', 'Create a routine'],
  ['update_routine', 'Update a routine'],
  ['delete_routine', 'Delete a routine'],
  ['create_event_routine', 'Create an event routine'],
  ['send_to_bot', 'Message a Bot'],
  ['spawn_subagent', 'Start a helper'],
  ['message_subagent', 'Message a helper'],
  // A thread that read mail could otherwise put mail text into a URL: the web asks too.
  ['read_webpage', 'Read a web page'],
  ['read_pages', 'Read web pages'],
  ['search_web', 'Search the web'],
  ['keep_file', 'Keep a file from your computer'],
]);

/**
 * The restricted gate: an ask (a block for unattended self work) for every tool a task thread or its
 * helpers must not run unwatched; null when the call stays allowed. Policy rows and permission rules
 * never lift it, and resolveApproval makes "Always allow" a one-off there.
 */
function restrictedGate(userId: string, botId: string, toolName: string, args: any, origin: Origin, base: { key: string; keys: string[]; toolkit?: string; title: string }): { decision: Decision; key: string; keys: string[]; toolkit?: string; title: string } | null {
  const decision: Decision = origin === 'self' ? 'block' : 'ask';
  const ask = (key: string, title: string) => ({ decision, key, keys: base.keys, toolkit: base.toolkit, title });
  // A helper reporting back to the Bot that started it never asks; every other target does.
  if (toolName === 'send_to_bot') {
    const parent = (db.prepare('SELECT parent_bot_id FROM bots WHERE id=?').get(botId) as any)?.parent_bot_id;
    const name = String(args?.bot_name ?? '');
    const target = parent ? botByName(userId, name, botId) : null;
    if (target && target.id === parent) return null;
    // Under a channel the tool itself refuses every target but the sender's own parent, and a name that
    // does not resolve in the sender's scope is refused too: a card would only park a call that cannot
    // be sent anyway.
    if (channelRootOf(botId)) return null;
    if (!botByName(userId, name, botId)) return null;
    return ask('send_to_bot', RESTRICTED_ASK_TOOLS.get('send_to_bot') ?? 'Message a Bot');
  }
  const builtIn = RESTRICTED_ASK_TOOLS.get(toolName);
  if (builtIn || toolName.startsWith('computer_')) return ask(toolName, builtIn ?? 'Use the computer');
  if (toolName.startsWith('COMPOSIO_')) {
    if (DISCOVERY_META_TOOLS.has(toolName)) return null;
    // A batch a restricted bot cannot read asks (fail closed); a purely read-only batch stays allowed.
    const strict = strictInnerToolCalls(toolName, args);
    if (!strict.length) return ask(toolName, toolName);
    if (strict.every((c) => strictReadOnly(c.slug))) return null;
    const failing = allInnerSlugs(toolName, args).filter((c) => !strictReadOnly(c.slug));
    const accounts = new Set(failing.map((c) => c.account?.toLowerCase()).filter(Boolean) as string[]);
    const key = failing.length ? (failing[0].account ? `${failing[0].slug}@${failing[0].account.toLowerCase()}` : failing[0].slug) : toolName;
    const named = failing.map((c) => c.slug).join(', ') || toolName;
    const title = accounts.size ? `${named} (${[...accounts].join(', ')} account${accounts.size > 1 ? 's' : ''})` : named;
    return { decision, key, keys: [], toolkit: key.split('@')[0].split('_')[0].toLowerCase(), title };
  }
  if (!toolMap.has(toolName)) {
    // A connected tool used by its own slug: allowed only when it strictly reads.
    if (strictReadOnly(toolName)) return null;
    return ask(base.key || toolName, base.title || toolName);
  }
  return null;
}

export function policyFor(userId: string, toolName: string, args: any, opts?: { origin: Origin; botId: string }): { decision: Decision; key: string; keys: string[]; toolkit?: string; title: string } {
  // The email rule comes first: no policy row, permission rule or Always-allow can lift it, on any origin.
  if (emailSendBlocked(toolName, args)) return { decision: 'block', key: '', keys: [], title: toolName };
  const base = basePolicyFor(userId, toolName, args, opts);
  const origin: Origin = opts?.origin ?? 'user';
  const hidden = origin === 'self' && !!(opts?.botId && (db.prepare('SELECT hidden FROM bots WHERE id=?').get(opts.botId) as any)?.hidden);
  // (a) A hard block or a blocked policy row can never be lifted by a rule, on any origin, on any bot.
  if (base.decision === 'block') return base;
  // The coding-delegation gate: the call starts an agent that can change anything, so it always asks,
  // decided before any policy row, permission rule or Always-allow can turn it into an allow. Only the
  // hard block above, a blocked policy row for the name and a hidden bot in self origin stay a block.
  if (toolName === DELEGATE_CODING_TASK) {
    if (policyMode(userId, { slug: DELEGATE_CODING_TASK }) === 'blocked') return { decision: 'block', key: '', keys: [], title: toolName };
    if (hidden) return { decision: 'block', key: '', keys: [], title: toolName };
    return { decision: 'ask', key: DELEGATE_CODING_TASK, keys: [], title: delegatePolicyTitle(args) };
  }
  // A shell command naming `claude` or `codex` also asks first, before any policy row, permission rule or
  // Always-allow can turn it into an allow; a hard block stays a block. This is a check on the command
  // TEXT to stop a routine from casually launching a signed-in CLI nobody is watching; it is not a sandbox.
  if (toolName === 'shell' && (origin === 'user' || origin === 'routine') && mentionsCodingAgentCli(args?.command)) {
    if (policyMode(userId, { slug: 'shell' }) === 'blocked') return { decision: 'block', key: '', keys: [], title: toolName };
    return { decision: 'ask', key: 'shell', keys: [], title: 'Run a command on your computer' };
  }
  const rd = ruleDecision(userId, origin, toolName, args, (n) => toolMap.has(n));
  // Every block is decided before the restricted gate can ask: a blocked policy row, a blocked permission
  // rule or a blocked row the wider lookup finds stays a block on a task thread too.
  if (rd && (base.keys.some((k) => isBlockedKey(userId, k)) || rd.decision === 'block')) return { decision: 'block', key: '', keys: [], title: toolName };
  if (rd && widerBlock(userId, toolName, args)) return { decision: 'block', key: '', keys: [], title: toolName };
  // A blocked row for the tool is a block whatever the gate below would ask for.
  if (isBlockedKey(userId, toolName)) return { decision: 'block', key: '', keys: [], title: toolName };
  // The restricted gate for task threads (and any bot under one): every call a thread must not run
  // unwatched asks, decided before any policy row, permission rule or Always-allow can lift it.
  if (isRestrictedBot(opts?.botId)) {
    const gated = restrictedGate(userId, opts?.botId ?? '', toolName, args, origin, base);
    if (gated) return gated;
  }
  // A blocked row hidden behind an ask is still a block: the rule may not make any item approvable.
  // The base decision already covers rows its own lookup found; only when a rule matched is the wider
  // per-key re-check worth running, and it must return exactly what the base lookup returned.
  if (!rd) return base;
  if (base.keys.some((k) => isBlockedKey(userId, k)) || rd?.decision === 'block') return { decision: 'block', key: '', keys: [], title: toolName };
  // The wider blocked-row check guards a rule allow AND a rule ask: a blocked row the base lookup missed
  // (lowercase slug, a different account spelling) still means block, never an allow or an approval card.
  if (widerBlock(userId, toolName, args)) return { decision: 'block', key: '', keys: [], title: toolName };
  if (rd.decision === 'allow') {
    if (hidden) return { decision: 'block', key: '', keys: [], title: toolName };
    return { decision: 'allow', key: '', keys: [], title: toolName };
  }
  // (d) The rule ask names EVERY item of the call: approving runs every item, so the card names every item.
  // The keys stay exactly the base policy's keys in their original casing: approving runs what the
  // approvals table would run, so the rule may only widen the title, never the stored keys.
  const names = ruleAskNames(toolName, args);
  if (hidden) return { decision: 'block', key: '', keys: [], title: toolName };
  const title = names.map((s) => humanizeSlug(s.split('@')[0])).join(', ').replace(/:/g, ' ') || base.title;
  return { decision: 'ask', key: base.key, keys: base.keys, toolkit: base.toolkit, title };
}

/** A blocked row is looked up again over every item and account the call can reach, so a rule cannot sneak past it. */
function widerBlock(userId: string, toolName: string, args: any): boolean {
  for (const it of callItems(toolName, args)) {
    if (!it.slug) continue;
    const slug = it.slug.toUpperCase();
    const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as any;
    if (p?.mode === 'blocked') return true;
    const a = it.account;
    // LIKE metacharacters in the slug must match literally; underscores in every slug would
    // otherwise act as single-character wildcards and match other slugs' rows.
    const pattern = `${slug.replace(/[\\%_]/g, (c) => `\\${c}`)}@%`;
    if (a === undefined) {
      const rows = db.prepare(`SELECT tool, mode FROM policies WHERE user_id=? AND tool LIKE ? ESCAPE '\\'`).all(userId, pattern) as any[];
      if (rows.some((r) => r.mode === 'blocked')) return true;
      continue;
    }
    if (a.trim().toLowerCase().startsWith('ca_')) {
      // An item addressed by connected-account id cannot be matched to an alias here, so any
      // blocked SLUG@<account> row for this slug blocks the call (fails closed).
      const rows = db.prepare(`SELECT tool, mode FROM policies WHERE user_id=? AND tool LIKE ? ESCAPE '\\'`).all(userId, pattern) as any[];
      if (rows.some((r) => r.mode === 'blocked')) return true;
      continue;
    }
    const rows = db.prepare(`SELECT tool, mode FROM policies WHERE user_id=? AND tool LIKE ? ESCAPE '\\'`).all(userId, pattern) as any[];
    if (rows.some((r) => r.mode === 'blocked' && r.tool.split('@')[1]?.toLowerCase() === a.trim().toLowerCase())) return true;
  }
  return false;
}

function isBlockedKey(userId: string, key: string): boolean {
  const at = key.lastIndexOf('@');
  const slug = at > 0 ? key.slice(0, at) : key;
  const exact = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as any;
  if (exact) return exact.mode === 'blocked';
  // A policy row is stored in the slug's own casing, so the name is also read case-insensitively: a
  // blocked row can never be missed by a lookup that used another spelling of the same slug.
  const any = db.prepare("SELECT mode FROM policies WHERE user_id=? AND upper(tool)=upper(?)").all(userId, slug) as any[];
  return any.some((r) => r.mode === 'blocked');
}

function basePolicyFor(userId: string, toolName: string, args: any, opts?: { origin: Origin; botId: string }): { decision: Decision; key: string; keys: string[]; toolkit?: string; title: string } {
  if (opts?.origin === 'self') {
    const hidden = !!(db.prepare('SELECT hidden FROM bots WHERE id=?').get(opts.botId) as any)?.hidden;
    const self = selfDecision(opts.botId, toolName, args);
    if (self === 'ask' && hidden) return { decision: 'block', key: '', keys: [], title: toolName };
    if (self !== 'ask') return { decision: self, key: '', keys: [], title: toolName };
    // Every self approval names the items that are not strictly read-only, over all list keys of a
    // multi-execute call (a policy row never turns it into an allow).
    const failing = allInnerSlugs(toolName, args).filter((c) => !strictReadOnly(c.slug));
    if (!failing.length) return { decision: 'ask', key: toolName, keys: [], title: toolName };
    const accounts = new Set(failing.map((c) => c.account?.toLowerCase()).filter(Boolean) as string[]);
    const key = failing[0].account ? `${failing[0].slug}@${failing[0].account.toLowerCase()}` : failing[0].slug;
    const slugOfKey = key.split('@')[0];
    const named = failing.map((c) => c.slug).join(', ');
    const title = accounts.size ? `${named} (${[...accounts].join(', ')} account${accounts.size > 1 ? 's' : ''})` : named;
    return { decision: 'ask', key, keys: [], toolkit: slugOfKey.split('_')[0].toLowerCase(), title };
  }
  if (toolMap.has(toolName)) return { decision: 'allow', key: toolName, keys: [], title: toolName };
  const calls = innerToolCalls(toolName, args);
  if (!calls.length) return { decision: 'allow', key: toolName, keys: [], title: toolName };
  let decision: Decision = 'allow';
  let key = calls[0].slug;
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  const accounts = new Set<string>();
  for (const c of calls) {
    const slug = c.slug;
    const account = c.account?.toLowerCase();
    let mode: string | undefined;
    let matchedKey = '';
    if (account) {
      const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, `${slug}@${account}`) as any;
      if (p) { mode = p.mode; matchedKey = `${slug}@${account}`; }
    }
    if (!mode) {
      const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as any;
      if (p) { mode = p.mode; matchedKey = slug; }
    }
    if (!mode) mode = isReadOnlySlug(slug) ? 'always_allow' : 'needs_approval';
    if (mode === 'blocked') return { decision: 'block', key: matchedKey || slug, keys, title: humanizeSlug(slug) };
    if (mode === 'needs_approval') {
      decision = 'ask';
      key = account ? `${slug}@${account}` : slug;
      if (!seenKeys.has(key)) { seenKeys.add(key); keys.push(key); }
      if (account) accounts.add(account);
    }
  }
  const slugOfKey = key.split('@')[0];
  const title = accounts.size ? `${humanizeSlug(slugOfKey)} (${[...accounts].join(', ')} account${accounts.size > 1 ? 's' : ''})` : humanizeSlug(slugOfKey);
  return { decision, key, keys, toolkit: slugOfKey.split('_')[0].toLowerCase(), title };
}

/**
 * The display names known apps carry in front of their slugs: "googlecalendar" must read "Google Calendar",
 * never "Googlecalendar". Mirrors the web card's KNOWN map; the first slug token maps as a whole.
 */
const APP_NAMES = new Map<string, string>([
  ['github', 'GitHub'],
  ['gitlab', 'GitLab'],
  ['hubspot', 'HubSpot'],
  ['linkedin', 'LinkedIn'],
  ['youtube', 'YouTube'],
  ['clickup', 'ClickUp'],
  ['googledocs', 'Google Docs'],
  ['googledrive', 'Google Drive'],
  ['googlesheets', 'Google Sheets'],
  ['googlecalendar', 'Google Calendar'],
  ['googletasks', 'Google Tasks'],
  ['googlemeet', 'Google Meet'],
]);

export function humanizeSlug(slug: string) {
  const parts = slug.split('_');
  const app = (parts.shift() ?? '').toLowerCase();
  const name = APP_NAMES.get(app) ?? (app ? app.charAt(0).toUpperCase() + app.slice(1) : '');
  const action = parts.join(' ').toLowerCase();
  return action ? `${name}: ${action}` : name;
}

/**
 * The label "Always allow" offers for one key: the tool's name as the user knows it, and the account
 * the grant would be made on. "SLACK_SEND_MESSAGE@work" reads "Slack send message on the work account".
 * The card sends this ready, so every client names the grant exactly as the card names its tool.
 */
export function grantLabel(key: string) {
  const at = key.lastIndexOf('@');
  const slug = at > 0 ? key.slice(0, at) : key;
  const account = at > 0 ? key.slice(at + 1) : '';
  const name = humanizeSlug(slug).replace(': ', ' ');
  return account ? `${name} on the ${account} account` : name;
}

/** What the model sees when a Composio call fails: the summary plus each failed item's own error (the useful part). */
export function composioFailure(r: { data?: unknown; error?: unknown; logId?: string }) {
  const results = (r.data as any)?.results;
  const errs = Array.isArray(results)
    ? results.filter((x: any) => x?.error).map((x: any) => ({ tool_slug: x.tool_slug, index: x.index, error: x.error }))
    : [];
  return errs.length ? { error: r.error, logId: r.logId, results: errs } : { error: r.error, logId: r.logId };
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any): Promise<ToolResult> {
  // Second line of defence: the gate blocks a send, but nothing else may execute one either.
  const eb = emailBlock(name, args);
  if (eb) return { output: eb.output, summary: eb.summary };
  const norm = normalizeComposioArgs(name, args);
  // With Composio's workbench tools blocked, a large result offloaded to the workbench cannot be read:
  // force the full response back inline, overriding a caller-supplied `true` (as meetings/google.ts does).
  const wire = name === 'COMPOSIO_MULTI_EXECUTE_TOOL' ? { ...norm, sync_response_to_workbench: false } : norm;
  const r = await executeComposio(ctx.userId, name, wire);
  const ok = r.resultType ? r.resultType === 'completed' : !r.error;
  const payload = ok ? r.data : composioFailure(r);
  let out = JSON.stringify(payload ?? null);
  if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
  return { output: out, summary: ok ? 'done' : 'failed' };
}

export function activityFor(name: string): { kind: ActivityKind; label: string } {
  const t = toolMap.get(name);
  if (t) return { kind: t.activity, label: t.label };
  if (name === 'COMPOSIO_SEARCH_TOOLS' || name === 'COMPOSIO_GET_TOOL_SCHEMAS') return { kind: 'connecting_service', label: 'Using a connected app' };
  return { kind: 'connecting_service', label: 'Using a connected app' };
}

export function getBotName(botId: string) {
  return getBotRow(botId)?.name ?? 'Bot';
}
