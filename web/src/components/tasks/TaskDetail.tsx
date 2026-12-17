import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { Row } from '@shared/types';
import { ApiError, api } from '../../lib/api';
import { plainPreview } from '../../lib/plainPreview';
import { useConfigUI, useVersion } from '../../configStore';
import { sortedRows, useStore } from '../../store';
import { AreaTag, areaOf, type RowWithArea } from '../AreaTag';
import { Menu } from '../Menu';
import { Icon } from '../Icon';
import { TranscriptBody } from '../Transcript';
import { tasksApi, type WorkspaceTask, type TaskDraft } from './tasksApi';
import { DraftCard } from './DraftCard';
import { updatedLabel } from '../config/TasksView';

/** Turns rows into grouped items for TranscriptBody. Copied from Transcript.tsx buildItems. */
type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: any; rows: Row[] }
  | { kind: 'steps'; key: string; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || row.createdAt - prevTs > 60 * 60 * 1000) {
      items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    }
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') {
      if (last?.kind === 'steps') last.rows.push(row);
      else items.push({ kind: 'steps', key: `s${row.seq}`, rows: [row] });
      continue;
    }
    if (b.type === 'message') {
      if (!b.text && !b.streaming) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as any;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < 5 * 60 * 1000) {
        last.rows.push(row);
      } else {
        items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      }
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

/** The first message of a task thread is the machine-written brief (the server's taskBrief):
 *  it opens with "Work on this task." and carries a fenced "Task details" block. The title and
 *  description above already show it, so the thread does not render that message. */
function isTaskBrief(row: Row): boolean {
  const b = row.body;
  if (b.type !== 'message') return false;
  return b.text.startsWith('Work on this task.') && /^Task details[^\n]*\n```/m.test(b.text);
}

function errorMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

export function TaskDetail({ task, index, count, onPrev, onNext, onBack }: {
  task: WorkspaceTask;
  index: number;
  count: number;
  onPrev: () => void;
  onNext: () => void;
  onBack?: () => void;
}) {
  const v = useVersion('tasks');
  const sseConnected = useStore((s) => s.sseConnected);
  const loadRows = useStore((s) => s.loadRows);
  // "Open chat" only makes sense while the owning bot still exists in the sidebar's list.
  const ownsBot = useStore((s) => !!task.botId && s.bots.some((b) => b.id === task.botId));
  const [reply, setReply] = useState('');
  const [replyErr, setReplyErr] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState(false);
  const [failed, setFailed] = useState<{ label: string; message: string; retry: () => void } | null>(null);
  const [drafts, setDrafts] = useState<TaskDraft[] | null>(null);
  const [draftsErr, setDraftsErr] = useState<string | null>(null);
  const [draftsRev, setDraftsRev] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Reload rows on mount, when the task changes, and when SSE reconnects.
  useEffect(() => {
    if (task.threadBotId) loadRows(task.threadBotId).catch(() => {});
  }, [task.id, task.threadBotId, sseConnected, loadRows]);

  // Fetch drafts when the version bumps.
  useEffect(() => {
    let alive = true;
    setDraftsErr(null);
    tasksApi.drafts(task.id)
      .then((r) => { if (alive) setDrafts(r.drafts); })
      .catch((e) => { if (alive) { setDrafts(null); setDraftsErr(errorMessage(e, 'Could not load drafts.')); } });
    return () => { alive = false; };
  }, [task.id, v, draftsRev]);

  const transcript = useStore((s) => (task.threadBotId ? s.transcripts[task.threadBotId] : undefined));
  const live = useStore((s) => (task.threadBotId ? s.live[task.threadBotId] : undefined));
  const rows = useMemo(() => {
    const all = sortedRows(transcript);
    return all.length > 0 && isTaskBrief(all[0]) ? all.slice(1) : all;
  }, [transcript]);
  const items = useMemo(() => buildItems(rows), [rows]);

  const running = !!live?.isRunning || task.state === 'working';

  const send = async () => {
    const t = reply.trim();
    if (!t || sending) return;
    setSending(true);
    setReplyErr(null);
    try {
      await tasksApi.reply(task.id, t);
      setReply('');
    } catch (e) {
      setReplyErr(errorMessage(e, 'Reply failed to send.'));
    } finally {
      setSending(false);
      composerRef.current?.focus();
    }
  };

  // "Mark done" only moves the task to the Resolved group; the server has no undo for it, so the
  // UI says it stays in the list. "Delete" removes it for good, after confirmation.
  const complete = () => {
    setFailed(null);
    api.completeTask(task.id).then(() => {
      // The list refetches via the tasks version; the task moves to Resolved.
    }).catch((e) => {
      setFailed({ label: 'Mark done', message: errorMessage(e, 'Could not mark the task resolved.'), retry: complete });
    });
  };

  const remove = () => {
    if (!confirm('Delete this task? It is removed for good and cannot be recovered.')) return;
    setFailed(null);
    api.deleteTask(task.id).catch((e) => {
      setFailed({ label: 'Delete task', message: errorMessage(e, 'Could not delete the task.'), retry: remove });
    });
  };
  const start = async () => {
    try {
      await tasksApi.start(task.id);
    } catch (e) {
      setReplyErr(errorMessage(e, 'Could not start the task.'));
    }
  };

  const openChat = () => {
    if (!task.botId) return;
    useStore.getState().selectBot(task.botId);
    useConfigUI.getState().setView('chat');
  };

  const area = areaOf(task as RowWithArea);
  const desc = task.description || task.note || '';

  const activeDrafts = (drafts ?? []).filter((d) => d.status !== 'discarded' && d.status !== 'sent');
  const hasReadyDraft = task.state === 'todo' && activeDrafts.some((d) => d.status === 'draft' || d.status === 'failed' || d.status === 'unknown');

  const statusLine = useMemo(() => {
    if (task.state === 'ready') return { text: 'Ready for review', cls: 'is-ready' };
    if (task.state === 'needs_input') return { text: 'Waiting on you', cls: 'is-needs' };
    if (task.state === 'working') return { text: 'Working', cls: 'is-working' };
    if (task.state === 'todo') return hasReadyDraft ? { text: 'Draft ready to review', cls: 'is-ready' } : { text: 'Not started', cls: '' };
    if (task.state === 'done') return { text: 'Resolved', cls: '' };
    return { text: task.state, cls: '' };
  }, [task.state, hasReadyDraft]);

  const meta = useMemo(() => {
    const parts: string[] = [];
    if (task.dueAt) parts.push(`Due ${new Date(task.dueAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`);
    parts.push(updatedLabel(task.updatedAt));
    return parts;
  }, [task.dueAt, task.updatedAt]);

  return (
    <div className="task-detail" key={task.id}>
      <header className="task-detail__head">
        {onBack && (
          <button type="button" className="task-detail__back link-btn" onClick={onBack} aria-label="Back to the list">
            <Icon name="arrow_down" size={18} opacity={0.8} style={{ transform: 'rotate(90deg)' }} />
          </button>
        )}
        <div className="task-detail__head-spacer" />
        {ownsBot && (
          <button type="button" className="task-detail__open-chat icon-btn icon-btn--plain" onClick={openChat} aria-label="Open chat" title="Open chat">
            <Icon name="chat_filled" size={18} opacity={0.66} />
          </button>
        )}
        <span className="task-detail__menu-anchor">
          <button type="button" className="task-detail__menu-btn icon-btn icon-btn--plain" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
            <Icon name="more" size={18} opacity={0.66} />
          </button>
          {menu && <Menu align="right" onClose={() => setMenu(false)} items={
            task.state === 'done'
              ? [{ label: 'Delete', hint: 'Permanent — it cannot come back', danger: true, onSelect: remove }]
              : [
                  { label: 'Mark done', hint: 'Not reversible — it stays in the list under Resolved', onSelect: complete },
                  { label: 'Delete', hint: 'Permanent — it cannot come back', danger: true, onSelect: remove },
                ]
          } />}
        </span>
        <div className="task-detail__nav">
          {count > 0 && <span className="task-detail__pos">{index >= 0 ? index + 1 : 1} of {count}</span>}
          <button type="button" className="task-detail__navbtn" onClick={onPrev} disabled={index <= 0} aria-label="Previous task">‹</button>
          <button type="button" className="task-detail__navbtn" onClick={onNext} disabled={index < 0 || index >= count - 1} aria-label="Next task">›</button>
        </div>
        {task.state !== 'done' && (
          <button type="button" className="task-detail__check icon-btn icon-btn--plain" onClick={complete} aria-label="Mark done" title="Mark done — it stays in the list under Resolved">
            <Icon name="check" size={18} opacity={0.66} />
          </button>
        )}
      </header>

      <div className="task-detail__body">
        {failed && (
          <div className="task-detail__error task-detail__failed" role="alert">
            <span>{failed.label} failed — {failed.message}</span>
            <span className="task-detail__failed-actions">
              <button type="button" className="link-btn link-btn--small" onClick={failed.retry}>Retry</button>
              <button type="button" className="link-btn link-btn--small" onClick={() => setFailed(null)}>Dismiss</button>
            </span>
          </div>
        )}
        <h1 className="task-detail__title">{task.title}</h1>
        {desc && <p className="task-detail__desc">{plainPreview(desc)}</p>}
        <div className="task-detail__meta">
          <span className={`task-detail__status${statusLine.cls ? ` ${statusLine.cls}` : ''}`}>{statusLine.text}</span>
          {meta.map((p) => (
            <Fragment key={p}>
              <span className="task-detail__meta-sep">·</span>
              <span>{p}</span>
            </Fragment>
          ))}
          <AreaTag row={task as RowWithArea} target={{ kind: 'task', id: task.id }} value={area} size="sm" />
          {ownsBot && (
            <Fragment key="open-chat">
              <span className="task-detail__meta-sep">·</span>
              <button type="button" className="link-btn link-btn--small task-detail__open-chat-link" onClick={openChat}>Open chat</button>
            </Fragment>
          )}
        </div>

        {hasReadyDraft && (
          <div className="task-detail__lead task-detail__lead--draft">
            <span className="task-detail__lead-title">Review draft</span>
            <p className="task-detail__lead-text">The email below is written and ready. Review it below, then send it from the draft card. Starting this task now would hand it to the bot for more work while the draft waits.</p>
          </div>
        )}

        {task.state === 'todo' && !task.threadBotId && (
          <div className="task-detail__lead">
            <button type="button" className="btn btn--primary task-detail__start" onClick={start}>
              Start
            </button>
            <p className="task-detail__lead-text">Starting hands this to the bot and it begins working right away.{hasReadyDraft ? ' The draft below stays untouched until you send it.' : ''}</p>
          </div>
        )}

        {task.threadBotId && (
          <div className="task-detail__thread">
            <TranscriptBody items={items} running={running} live={live} rows={rows} collapseBeforeLastAssistant />
          </div>
        )}

        {draftsErr && <div className="task-detail__error" role="alert">{draftsErr}</div>}
        {drafts && drafts.filter((d) => d.status !== 'discarded').map((d) => (
          <DraftCard key={d.id} draft={d} onChanged={() => setDraftsRev((n) => n + 1)} />
        ))}
      </div>

      <div className="task-detail__composer">
        {replyErr && <div className="task-detail__composer-err" role="alert">{replyErr}</div>}
        <div className="task-detail__composer-box">
          <textarea
            ref={composerRef}
            className="task-detail__composer-input"
            placeholder="Reply to task"
            aria-label="Reply to task"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            disabled={sending}
          />
          <button
            type="button"
            className="task-detail__composer-send"
            onClick={send}
            disabled={!reply.trim() || sending}
            aria-label="Send reply"
            title="Send (Enter)"
          >
            <Icon name="arrow_up" size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}