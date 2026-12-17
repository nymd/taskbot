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

/** A run of unattended-check activity: self-origin tool steps plus quiet info notices, with no
 *  message, card, decision or failure between them. Returns null when the row does not belong. */
function checkRunKind(row: Row): 'step' | 'notice' | null {
  const b = row.body;
  if (b.type === 'tool-call') return b.origin === 'self' ? 'step' : null;
  if (b.type === 'event') return null;
  if (b.type === 'notice') return (b.tone ?? 'info') === 'info' ? 'notice' : null;
  return null;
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
      const isQuiet = checkRunKind(row) === 'step';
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
      if (!b.text && !b.streaming) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      continue;
    }
    if (b.type === 'notice' && checkRunKind(row) === 'notice' && last?.kind === 'checks' && row.createdAt - last.rows[last.rows.length - 1].createdAt < CHECK_GROUP_GAP) {
      last.rows.push(row);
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
  return (
    <div className={`bubble-wrap is-${side}`}>
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${b.streaming ? ' is-streaming' : ''}`}>
        {side === 'right' ? <div className="bubble__plain">{b.text}</div> : <Markdown text={b.text || ' '} />}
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
 *  Nothing needs attention". Decisions, failures and completed work are never folded. */
function CheckRun({ rows }: { rows: Row[] }) {
  const [open, setOpen] = useState(false);
  const calls = rows.map((r) => (r.body.type === 'tool-call' ? (r.body as ToolCallBody) : null)).filter((c): c is ToolCallBody => !!c);
  const notices = rows.filter((r) => r.body.type === 'notice');
  const failed = calls.some((c) => c.status === 'error');
  const n = rows.length;
  const since = clock(rows[0].createdAt);
  const label = failed ? `${n} ${n === 1 ? 'check' : 'checks'} since ${since} · Something went wrong` : `${n} ${n === 1 ? 'check' : 'checks'} since ${since} · Nothing needs attention`;
  return (
    <div className={`check-run${open ? ' is-open' : ''}`}>
      <button type="button" className="check-run__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={`check-run__dot${failed ? ' is-failed' : ''}`} />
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
              {c.status === 'error' && <span className="step__summary">Failed</span>}
              {c.status === 'denied' && <span className="step__summary">Not allowed</span>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
            </li>
          ))}
          {notices.map((r) => (
            <li key={r.seq} className="check-run__notice">{(r.body as { text: string }).text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SystemRow({ row }: { row: Row }) {
  const b = row.body;
  if (b.type === 'event') return <div className="system-event">{b.text}</div>;
  if (b.type === 'notice') return <div className={`notice is-${b.tone ?? 'info'}`}>{b.text}</div>;
  if (b.type === 'card') return <CardRow row={row} />;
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
        return it.rows.length >= 2 ? <CardSeries key={it.key} rows={it.rows} bot={bot} /> : <CardRow key={it.key} row={it.rows[0]} />;
      case 'row':
        return <SystemRow key={it.key} row={it.row} />;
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
