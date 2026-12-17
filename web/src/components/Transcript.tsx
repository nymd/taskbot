import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Bot, LiveState, MessageBody, Row, ToolCallBody } from '@shared/types';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { clock, dividerLabel } from '../lib/time';
import { useStore } from '../store';
import { ActivityLine } from './ActivityLine';
import { CardRow, CardSeries } from './cards/Cards';
import { Icon } from './Icon';
import { Markdown } from './Markdown';

type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[] }
  | { kind: 'steps'; key: string; rows: Row[] }
  | { kind: 'checks'; key: string; rows: Row[] }
  | { kind: 'cards'; key: string; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

/** Same calendar day in the viewer's time zone. */
const sameDay = (a: number, b: number) => {
  const da = new Date(a); const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};
/** A long stretch of unattended checks is one line, not a wall of steps and notices. */
const CHECK_GROUP_GAP = 60 * 60 * 1000;
const GROUP_GAP = 5 * 60 * 1000;

/** Self-origin tools that do work, not checks: they stay visible, never folded. */
const WRITING_TOOLS = new Set(['create_task', 'update_task', 'send_to_bot', 'complete_objective', 'save_deliverable', 'file_finding']);
/** Built-ins a check-in may run that only read: recall, search, list. */
const READ_ONLY_CHECK_TOOLS = new Set([
  'recall', 'recall_shared', 'search_history', 'read_history', 'search_meetings', 'read_meeting',
  'search_web', 'read_webpage', 'read_pages', 'list_routines', 'list_subagents', 'list_event_triggers',
  'list_objectives', 'list_commitments', 'list_deliverables', 'read_deliverable',
]);
/** The server's read-only pattern for app tool slugs (GMAIL_LIST_EMAILS and the like). */
const READ_ONLY_SLUG_RE = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|CHECK|DESCRIBE|VIEW|COUNT)(_|$)/;

/** True only for a finished self-origin check that only reads: stay_silent or a read-only check.
 *  Denied, errored, running, awaiting-approval and writing tools are not quiet. Info notices are
 *  never folded either: they render as their own row. */
function isQuietCheck(row: Row): boolean {
  const b = row.body;
  if (b.type !== 'tool-call') return false;
  if (b.origin !== 'self' || b.status !== 'done') return false;
  if (WRITING_TOOLS.has(b.name)) return false;
  return b.name === 'stay_silent' || READ_ONLY_CHECK_TOOLS.has(b.name) || READ_ONLY_SLUG_RE.test(b.name.toUpperCase());
}

/** Turns rows into render items: one date divider per day, grouped bubbles, collapsed tool-call
 *  steps, quiet-check runs, cards, events. */
function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || !sameDay(prevTs, row.createdAt)) {
      items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    }
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') {
      const isQuiet = isQuietCheck(row);
      if (isQuiet && last?.kind === 'checks' && row.createdAt - last.rows[last.rows.length - 1].createdAt < CHECK_GROUP_GAP) {
        last.rows.push(row);
      } else if (last?.kind === 'steps') {
        last.rows.push(row);
      } else {
        items.push(isQuiet ? { kind: 'checks', key: `c${row.seq}`, rows: [row] } : { kind: 'steps', key: `s${row.seq}`, rows: [row] });
      }
      continue;
    }
    if (b.type === 'message') {
      if (!b.text && !b.streaming && !(b.attachments && b.attachments.length > 0)) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      continue;
    }
    if (b.type === 'card') {
      // A run of cards without a message between them is one series: it gets a short heading.
      if (last?.kind === 'cards') last.rows.push(row);
      else items.push({ kind: 'cards', key: `k${row.seq}`, rows: [row] });
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

const Bubble = memo(function Bubble({ row, side }: { row: Row; side: 'left' | 'right' }) {
  const b = row.body as MessageBody;
  const attachments = b.attachments ?? [];
  return (
    <div className={`bubble-wrap is-${side}`}>
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${b.streaming ? ' is-streaming' : ''}`}>
        {b.text && (side === 'right' ? <div className="bubble__plain">{b.text}</div> : <Markdown text={b.text} />)}
        {attachments.length > 0 && (
          <div className="bubble__attachments">
            {attachments.map((a) => (
              <a
                key={a.id}
                className="bubble__attachment"
                href={`/api/files/${a.id}/content`}
                target="_blank"
                rel="noreferrer noopener"
                title={[a.name, a.summary].filter(Boolean).join(' — ')}
              >
                <Icon name="file" size={12} opacity={0.66} />
                <span className="bubble__attachment-name">{a.name}</span>
                {a.summary && <span className="bubble__attachment-summary">{a.summary}</span>}
              </a>
            ))}
          </div>
        )}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={c.title ?? c.url}>{host}</a>;
            })}
          </div>
        )}
      </div>
      <span className="bubble__time">{clock(row.createdAt)}</span>
    </div>
  );
});

function SenderLabel({ from }: { from: NonNullable<MessageBody['from']> }) {
  const bot = useStore((s) => (from.kind === 'bot' ? s.bots.find((b) => b.id === from.id) : undefined));
  return (
    <div className="sender-label">
      {bot ? <BotAvatarFor bot={bot} size={16} /> : from.kind === 'routine' ? <Icon name="clock" size={12} opacity={0.56} /> : from.kind === 'voice' ? <Icon name="voice_a" size={12} opacity={0.56} /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span>{from.kind === 'routine' ? `Routine · ${from.name}` : from.kind === 'voice' ? 'Asked on a voice call' : `From ${from.name}`}</span>
    </div>
  );
}

function Steps({ rows, hideRunning }: { rows: Row[]; hideRunning: boolean }) {
  const [open, setOpen] = useState(false);
  const calls = rows.map((r) => r.body as ToolCallBody);
  const visible = hideRunning ? calls.filter((c) => c.status !== 'running') : calls;
  if (!visible.length) return null;
  const n = visible.length;
  return (
    <div className={`steps${open ? ' is-open' : ''}`}>
      <button type="button" className="steps__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {n} {n === 1 ? 'step' : 'steps'}
        <Icon name="chev_down" size={10} opacity={0.66} className="steps__chev" />
      </button>
      {open && (
        <ul className="steps__list">
          {visible.map((c) => (
            <li key={c.callId} className={`step is-${c.status}`}>
              <span className="step__dot" />
              <span className="step__label">{c.label}</span>
              {c.summary && <span className="step__summary">{c.summary}</span>}
              {c.status === 'error' && <span className="step__summary">Failed</span>}
              {c.status === 'denied' && <span className="step__summary">Not allowed</span>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Consecutive unattended checks folded into one expandable line: "6 checks since 9 am ·
 *  Nothing needs attention". Only finished, read-only self checks reach here; decisions, failures
 *  and completed work are never folded. The count is runs of checks, one per tool-call row. */
function CheckRun({ rows }: { rows: Row[] }) {
  const [open, setOpen] = useState(false);
  const calls = rows.filter((r) => r.body.type === 'tool-call').map((r) => r.body as ToolCallBody);
  const n = calls.length;
  const since = clock(rows[0].createdAt);
  const label = `${n} ${n === 1 ? 'check' : 'checks'} since ${since} · Nothing needs attention`;
  return (
    <div className={`check-run${open ? ' is-open' : ''}`}>
      <button type="button" className="check-run__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="check-run__dot" />
        {label}
        <Icon name="chev_down" size={10} opacity={0.66} className="check-run__chev" />
      </button>
      {open && (
        <ul className="check-run__list">
          {calls.map((c) => (
            <li key={c.callId} className={`step is-${c.status}`}>
              <span className="step__dot" />
              <span className="step__label">{c.label}</span>
              {c.summary && <span className="step__summary">{c.summary}</span>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SystemRow({ row, noComposer }: { row: Row; noComposer?: boolean }) {
  const b = row.body;
  if (b.type === 'event') return <div className="system-event">{b.text}</div>;
  if (b.type === 'notice') return <div className={`notice is-${b.tone ?? 'info'}`}>{b.text}</div>;
  if (b.type === 'card') return <CardRow row={row} noComposer={noComposer} />;
  return null;
}

interface Props { bot: Bot; rows: Row[]; live: LiveState | undefined; loaded: boolean; footer?: ReactNode }

/** Renders the grouped items of a rows list. No scroller of its own.
 *  With `collapseBeforeLastAssistant`, tool-call and activity rows before the last assistant
 *  message fold behind one "N earlier steps" line (used by the task detail thread). */
export function TranscriptBody({ bot, items, running, live, rows, collapseBeforeLastAssistant }: {
  bot?: Bot;
  items: Item[];
  running: boolean;
  live?: LiveState;
  rows: Row[];
  collapseBeforeLastAssistant?: boolean;
}) {
  const collapse = useMemo(() => {
    if (!collapseBeforeLastAssistant) return -1;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'group' && it.rows.some((r) => r.body.type === 'message' && (r.body as MessageBody).role === 'assistant' && !r.body.streaming)) return i;
    }
    return -1;
  }, [items, collapseBeforeLastAssistant]);

  // The task detail thread (collapseBeforeLastAssistant) has its own reply box, not the shared
  // Composer: a card's "fill the composer" button has nothing to fill there, so it is hidden.
  const noComposer = !!collapseBeforeLastAssistant;

  // Only tool-call steps and activity (event/notice) rows may fold; message groups and cards
  // (including pending question/approval cards) always render.
  const foldable = (it: Item): boolean =>
    it.kind === 'steps' || it.kind === 'checks' || (it.kind === 'row' && (it.row.body.type === 'event' || it.row.body.type === 'notice'));
  const pre = collapse >= 0 ? items.slice(0, collapse) : [];
  const foldCount = pre.filter(foldable).reduce((n, it) => n + ((it.kind === 'steps' || it.kind === 'checks') ? it.rows.length : 1), 0);
  const [foldOpen, setFoldOpen] = useState(false);

  const renderItem = (it: Item) => {
    switch (it.kind) {
      case 'divider':
        return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
      case 'steps':
        return <Steps key={it.key} rows={it.rows} hideRunning={running} />;
      case 'checks':
        return <CheckRun key={it.key} rows={it.rows} />;
      case 'cards':
        // Always through CardSeries (heading only when there are two or more): the component type
        // stays the same when a second card joins, so a card's own state survives the series.
        return <CardSeries key={it.key} rows={it.rows} bot={bot} noComposer={noComposer} />;
      case 'row':
        return <SystemRow key={it.key} row={it.row} noComposer={noComposer} />;
      case 'group':
        return (
          <div key={it.key} className={`group is-${it.side}${it.from && it.side === 'left' ? ' is-from' : ''}`}>
            {it.from && <SenderLabel from={it.from} />}
            {it.rows.map((r) => (
              <Fragment key={r.seq}><Bubble row={r} side={it.side} /></Fragment>
            ))}
          </div>
        );
    }
  };

  const streamingNow = (() => {
    const last = rows[rows.length - 1];
    return last?.body.type === 'message' && last.body.role === 'assistant' && !!last.body.streaming;
  })();
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you');
  const showActivity = !!live && ((running && !streamingNow) || waiting);

  return (
    <>
      {foldCount > 0 && !foldOpen && (
        <button type="button" className="earlier-steps" onClick={() => setFoldOpen(true)}>{foldCount} earlier {foldCount === 1 ? 'step' : 'steps'}</button>
      )}
      {pre.map((it) => (foldable(it) && !foldOpen ? null : renderItem(it)))}
      {items.slice(collapse >= 0 ? collapse : 0).map(renderItem)}
      {showActivity && <ActivityLine bot={bot} live={live} rows={rows} />}
    </>
  );
}

export function Transcript({ bot, rows, live, loaded, footer }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const items = useMemo(() => buildItems(rows), [rows]);

  const running = !!live?.isRunning;

  // Keep pinned to the bottom while new content arrives, unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  // Jump to bottom when switching bots.
  useLayoutEffect(() => {
    stick.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id]);

  const onScroll = () => {
    const el = scrollRef.current!;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < 40;
    setShowJump(dist > 200);
  };

  const jump = () => {
    const el = scrollRef.current!;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className={`transcript-wrap${footer ? ' has-footer' : ''}`}>
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      <div className="transcript__col">
        {loaded && rows.length === 0 && <EmptyChat bot={bot} />}
        <TranscriptBody bot={bot} items={items} running={running} live={live} rows={rows} />
      </div>
    </div>
      {footer && <div className="transcript__footer">{footer}</div>}
      {showJump && (
        <button type="button" className="jump-btn" onClick={jump} aria-label="Scroll to bottom">
          <Icon name="arrow_down" size={16} />
        </button>
      )}
    </div>
  );
}

function EmptyChat({ bot }: { bot: Bot }) {
  return (
    <div className="empty-chat">
      <BotAvatarFor bot={bot} size={72} />
      <div className="empty-chat__title">{bot.name}</div>
      <div className="empty-chat__sub">{bot.description || 'Give it a task.'}</div>
    </div>
  );
}
