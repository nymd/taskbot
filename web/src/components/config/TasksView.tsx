import { useEffect, useMemo, useState } from 'react';
import type { Bot, Task } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { api } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { plainPreview } from '../../lib/plainPreview';
import { relativeShort } from '../../lib/time';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore } from '../../store';
import { AreaTag, areaOf } from '../AreaTag';
import { Glyph } from './glyphs';
import './ui';

const STATE_LABEL: Record<Task['state'], string> = { todo: 'Your to-do', ready: 'Ready for review', working: 'Working on it', needs_input: 'Waiting on you', done: 'Done' };

function when(t: Task): string {
  const r = relativeShort(t.updatedAt);
  const ago = r === 'now' ? 'just now' : r === 'Yesterday' ? 'yesterday' : `${r} ago`;
  return t.state === 'done' ? `Completed ${ago}` : t.state === 'needs_input' ? `Asked ${ago}` : t.state === 'todo' ? `Added ${ago}` : `Updated ${ago}`;
}

function TaskRow({ t, bot, showBot, compact = false }: { t: Task; bot?: Bot; showBot: boolean; compact?: boolean }) {
  const open = () => { if (bot) { useStore.getState().selectBot(bot.id); useConfigUI.getState().setView('chat'); } };
  const area = areaOf(t);
  return (
    <div className={`task-row is-${t.state} area-stripe is-${area ?? 'none'}`}>
      <button type="button" className="task-row__open" onClick={open} disabled={!bot} title={bot ? `Open ${bot.name}` : undefined}>
        <span className={`task-row__check is-${t.state}`} aria-hidden>{t.state === 'done' ? <Glyph name="check_circle" size={18} /> : <span className="task-row__ring" />}</span>
        <span className="task-row__text">
          <span className="task-row__title">{t.title}</span>
          {t.note && <span className="task-row__note">{plainPreview(t.note)}</span>}
          <span className="task-row__meta">
            {showBot && bot && <><BotAvatarFor bot={bot} size={14} /><span>{bot.name}</span><span aria-hidden>·</span></>}
            <span>{when(t)}</span>
          </span>
        </span>
      </button>
      <AreaTag row={t} target={{ kind: 'task', id: t.id }} value={area} size={compact ? 'sm' : 'md'} />
      <span className={`task-chip is-${t.state}`}>{STATE_LABEL[t.state]}</span>
      {t.state === 'todo' && (
        <button type="button" className="cfg-btn cfg-btn--secondary task-row__dismiss" onClick={() => { api.completeTask(t.id).catch(() => {}); }} title="Mark done">Done</button>
      )}
      {t.state !== 'done' && (
        <button type="button" className="cfg-btn cfg-btn--secondary task-row__dismiss" onClick={() => { api.deleteTask(t.id).catch(() => {}); }} title="Dismiss task">Dismiss</button>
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
          <div className="panel-card task-list task-list--compact">{sorted.map((t) => <TaskRow key={t.id} t={t} bot={bot} showBot={false} compact />)}</div>
        )}
      </section>
    </div>
  );
}
