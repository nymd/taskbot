import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, Task } from '@shared/types';
import { api } from '../../lib/api';
import { configApi } from '../../lib/configApi';
<<<<<<< HEAD
import { plainPreview } from '../../lib/plainPreview';
import { relativeShort } from '../../lib/time';
=======
>>>>>>> harness/ux-1
import { useConfigUI, useVersion } from '../../configStore';
import { Glyph } from './glyphs';
import { Menu } from '../Menu';
import { Icon } from '../Icon';
import { PENDING_TASK_KEY } from '../tasks/TasksScreen';
import './ui';

const STATE_LABEL: Record<Task['state'], string> = { todo: 'Not started', ready: 'Ready for review', working: 'Working on it', needs_input: 'Waiting for you', done: 'Done' };

/** "Updated just now", "Updated 12 minutes ago", "Updated yesterday" or an absolute date. */
export function updatedLabel(ts: number, now = Date.now()): string {
  const s = Math.floor((now - ts) / 1000);
  let rel: string;
  if (s < 90) rel = 'just now';
  else if (s < 3600) {
    const m = Math.max(1, Math.floor(s / 60));
    rel = `${m} minute${m === 1 ? '' : 's'} ago`;
  }
  else if (s < 86_400) {
    const h = Math.floor(s / 3600);
    rel = `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  else if (s < 172_800) rel = 'yesterday';
  else rel = new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: new Date(ts).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
  return `Updated ${rel}`;
}

/** "Due Friday", "Due today", "Due Nov 6". */
export function dueLabel(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const dayKey = (t: number) => new Date(t).toLocaleDateString('en-US');
  if (dayKey(ts) === dayKey(now)) return 'Due today';
  if (dayKey(ts) === dayKey(now + 86_400_000)) return 'Due tomorrow';
  if (ts < now && ts > now - 7 * 86_400_000) return 'Due yesterday';
  const opts: Intl.DateTimeFormatOptions = { weekday: 'long', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date(now).getFullYear()) opts.year = 'numeric';
  const label = d.toLocaleDateString('en-US', opts);
  return ts < now ? `Was due ${label.replace(/^Due\s*/, '')}` : `Due ${label}`;
}

function TaskRow({ t, bot }: { t: Task; bot?: Bot }) {
  const [menu, setMenu] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retry, setRetry] = useState<(() => Promise<void>) | null>(null);
  const [busy, setBusy] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);

  const openThread = () => {
    // The task thread may belong to a hidden bot, so the chat view would have no bot: open the
    // Tasks screen with this task selected instead, which loads the thread itself.
    try { localStorage.setItem(PENDING_TASK_KEY, t.id); } catch { /* ignore */ }
    useConfigUI.getState().setView('tasks');
  };

  const complete = async () => {
    setBusy(true);
    try {
      await api.completeTask(t.id);
      useConfigUI.getState().bump(`tasks:${bot?.id ?? ''}`);
      setErr(null); setRetry(null);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : 'Could not mark done.');
      setRetry(() => complete);
    } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!confirm('Delete this task? It is deleted for good and cannot come back.')) return;
    setBusy(true);
    try {
      await api.deleteTask(t.id);
      useConfigUI.getState().bump(`tasks:${bot?.id ?? ''}`);
      setErr(null); setRetry(null);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : 'Could not delete the task.');
      setRetry(() => remove);
    } finally { setBusy(false); }
  };

  const done = t.state === 'done';
  const meta: string[] = [];
  if (t.area === 'work' || t.area === 'personal') meta.push(t.area === 'work' ? 'Work' : 'Personal');
  if (t.dueAt) meta.push(dueLabel(t.dueAt));
  meta.push(STATE_LABEL[t.state]);

  return (
    <div className={`task-row is-${t.state}${t.area === 'work' || t.area === 'personal' ? ` is-${t.area}` : ''}`}>
      <div className="task-row__line1">
        {!done && t.state !== 'working' && (
          <button
            type="button"
            role="checkbox"
            aria-checked={false}
            className="task-row__complete"
            onClick={complete}
            disabled={busy}
            aria-label={`Mark ${t.title} done`}
            title="Mark done — it stays in the list under Done"          >
            <span className="task-row__complete-ring" aria-hidden />
          </button>
        )}
        <button type="button" className="task-row__titlebtn" onClick={openThread} title="Open this task">
          <span className="task-row__title">{t.title}</span>
<<<<<<< HEAD
          {t.note && <span className="task-row__note">{plainPreview(t.note)}</span>}
          <span className="task-row__meta">
            {showBot && bot && <><BotAvatarFor bot={bot} size={14} /><span>{bot.name}</span><span aria-hidden>·</span></>}
            <span>{when(t)}</span>
          </span>
=======
        </button>
        <span className="task-row__menu-anchor" ref={anchor}>
          <button type="button" className="task-row__menu icon-btn icon-btn--plain" onClick={() => setMenu((m) => !m)} aria-label={`More actions for ${t.title}`} aria-expanded={menu} disabled={busy}>
            <Icon name="more" size={16} opacity={0.6} />
          </button>
          {menu && (
            <Menu align="right" onClose={() => setMenu(false)} items={[
              ...(done ? [] : [{ label: 'Mark done', hint: 'Not reversible — it stays in the list under Done', onSelect: complete }]),
              { label: 'Delete', hint: 'Permanent — it cannot come back', danger: true, onSelect: remove },
            ]} />
          )}
>>>>>>> harness/ux-1
        </span>
      </div>
      <div className="task-row__line2">
        <span className="task-row__meta">{meta.join(' · ')}</span>
        {done && (
          <span className="task-row__complete is-done" role="img" aria-label="Done" title="Done">
            <Glyph name="check_circle" size={18} />
          </span>
        )}
      </div>
      {err && (
        <div className="task-row__error" role="alert">
          <span>{err}</span>
          {retry && <button type="button" className="link-btn link-btn--small" onClick={retry}>Retry</button>}
        </div>
      )}
    </div>
  );
}

function useTasks(botId?: string): Task[] | null {
  const v = useVersion(botId ? `tasks:${botId}` : 'tasks');
  const [tasks, setTasks] = useState<Task[] | null>(null);
  useEffect(() => {
    let alive = true;
    (botId ? configApi.botTasks(botId) : configApi.tasks()).then((r) => { if (alive) setTasks(r.tasks); }).catch(() => { if (alive) setTasks([]); });
    return () => { alive = false; };
  }, [botId, v]);
  return tasks;
}

function sortTasks(list: Task[]) {
  const rank = { todo: 0, ready: 1, needs_input: 2, working: 3, done: 4 } as const;
  return [...list].sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt - a.updatedAt);
}

/** Sidebar entry for the Tasks view, with a count of tasks waiting on the user. */
export function TasksIsland() {
  const view = useConfigUI((s) => s.view);
  const tasks = useTasks();
  const waiting = tasks?.filter((t) => t.state === 'needs_input' || t.state === 'todo').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'tasks' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'tasks' ? 'chat' : 'tasks')} title="Tasks" aria-pressed={view === 'tasks'}>
      <span className="sidebar-island__icon"><Glyph name="tasks" size={18} /></span>
      <span className="sidebar-island__label">Tasks</span>
      {waiting > 0 && <span className="sidebar-island__count" aria-label={`${waiting} for you`}>{waiting}</span>}
    </button>
  );
}

/** Tasks for one bot (details panel → Tasks tab). */
export function BotTasks({ bot }: { bot: Bot }) {
  const tasks = useTasks(bot.id);
  const sorted = useMemo(() => sortTasks(tasks ?? []), [tasks]);
  return (
    <div className="details__sections">
      <section>
        <div className="section-label section-label--row">
          <span>Tasks</span>
          <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().setView('tasks')}>See all</button>
        </div>
        {tasks === null ? <div className="panel-card"><div className="panel-empty">Loading…</div></div> : sorted.length === 0 ? (
          <div className="panel-card">
            <div className="panel-empty">
              {`No tasks yet. Ask ${bot.name} for a few things at once and they’ll be tracked here.`}
            </div>
          </div>
        ) : (
          <div className="panel-card task-list task-list--compact task-list--panel">
            {sorted.map((t) => (
              <div key={t.id} className="task-list__row-anchor">
                <TaskRow t={t} bot={bot} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}