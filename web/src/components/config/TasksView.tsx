import { useEffect, useMemo, useState } from 'react';
import type { Bot, Task } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { api } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useConfigUI, useVersion } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { AreaTag, areaOf } from '../AreaTag';
import { AREA_FILTER_LABEL, AreaFilterBar, matchesAreaFilter, useAreaFilter } from '../areaFilter';
import { Glyph } from './glyphs';
import './ui';

type Filter = 'all' | 'open' | 'done';

const STATE_LABEL: Record<Task['state'], string> = { todo: 'Your to-do', working: 'Working on it', needs_input: 'Waiting on you', done: 'Done' };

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
          {t.note && <span className="task-row__note">{t.note}</span>}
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
  const rank = { todo: 0, needs_input: 1, working: 2, done: 3 } as const;
  return [...list].sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt - a.updatedAt);
}

/** Full Tasks view in the main column (sidebar → Tasks). */
export function TasksView() {
  const bots = useStore((s) => s.bots);
  const tasks = useTasks();
  const formFactor = useFormFactor();
  const [filter, setFilter] = useState<Filter>('open');
  const [area, setAreaFilter] = useAreaFilter('tasks');
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const counts = useMemo(() => ({ open: tasks?.filter((t) => t.state !== 'done').length ?? 0, done: tasks?.filter((t) => t.state === 'done').length ?? 0 }), [tasks]);
  const shown = useMemo(() => sortTasks((tasks ?? []).filter((t) => (filter === 'all' || (filter === 'done' ? t.state === 'done' : t.state !== 'done')) && matchesAreaFilter(areaOf(t), area))), [tasks, filter, area]);
  const hiddenByArea = useMemo(() => (tasks ?? []).filter((t) => !matchesAreaFilter(areaOf(t), area)).length, [tasks, area]);

  return (
    <main className="chat tasks-view">
      <header className="tasks-view__header">
        {formFactor === 'phone' && (
          <button
            type="button"
            className="back-btn"
            onClick={() => { useStore.getState().set({ mobilePane: 'list' }); useConfigUI.getState().setView('chat'); }}
            aria-label="Back to bots"
            title="Back to bots"
          >
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <div className="tasks-view__title">Tasks</div>
        <div className="segmented" role="tablist" aria-label="Filter tasks">
          {([['open', `In progress${counts.open ? ` ${counts.open}` : ''}`], ['done', 'Done'], ['all', 'All']] as [Filter, string][]).map(([f, label]) => (
            <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'is-active' : ''} onClick={() => setFilter(f)}>{label}</button>
          ))}
        </div>
      </header>
      <div className="tasks-view__area-bar">
        <AreaFilterBar value={area} onChange={setAreaFilter} label="Filter tasks by area" />
      </div>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner">
          {tasks === null ? <div className="cfg-empty">Loading…</div> : shown.length === 0 ? (
            <div className="tasks-empty">
              <Glyph name="tasks" size={28} opacity={0.35} />
              {area !== 'all' && hiddenByArea > 0 ? (
                <>
                  <div className="tasks-empty__title">No {AREA_FILTER_LABEL[area].toLowerCase()} tasks</div>
                  <div className="tasks-empty__sub">The {AREA_FILTER_LABEL[area]} filter is hiding {hiddenByArea === 1 ? 'a task' : `${hiddenByArea} tasks`}. Show them all, or set a task’s area from its row.</div>
                </>
              ) : (
                <>
                  <div className="tasks-empty__title">{filter === 'done' ? 'Nothing finished yet' : 'Nothing in progress'}</div>
                  <div className="tasks-empty__sub">Give a Bot a multi-part request and every piece gets its own row here, so progress is easy to follow.</div>
                </>
              )}
            </div>
          ) : (
            <div className="task-list">{shown.map((t) => <TaskRow key={t.id} t={t} bot={byId.get(t.botId)} showBot />)}</div>
          )}
        </div>
      </div>
    </main>
  );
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
  const [area, setAreaFilter] = useAreaFilter(`tasks:${bot.id}`);
  const sorted = useMemo(() => sortTasks((tasks ?? []).filter((t) => matchesAreaFilter(areaOf(t), area))), [tasks, area]);
  const hidden = useMemo(() => (tasks ?? []).filter((t) => !matchesAreaFilter(areaOf(t), area)).length, [tasks, area]);
  return (
    <div className="details__sections">
      <section>
        <div className="section-label section-label--row">
          <span>Tasks</span>
          <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().setView('tasks')}>See all</button>
        </div>
        <AreaFilterBar value={area} onChange={setAreaFilter} label={`Filter ${bot.name}’s tasks by area`} />
        {tasks === null ? <div className="panel-card"><div className="panel-empty">Loading…</div></div> : sorted.length === 0 ? (
          <div className="panel-card">
            <div className="panel-empty">
              {area !== 'all' && hidden > 0
                ? `No ${AREA_FILTER_LABEL[area].toLowerCase()} tasks. The ${AREA_FILTER_LABEL[area]} filter is hiding ${hidden === 1 ? 'one' : `${hidden}`} of ${bot.name}’s tasks.`
                : `No tasks yet. Ask ${bot.name} for a few things at once and they’ll be tracked here.`}
            </div>
          </div>
        ) : (
          <div className="panel-card task-list task-list--compact">{sorted.map((t) => <TaskRow key={t.id} t={t} bot={bot} showBot={false} compact />)}</div>
        )}
      </section>
    </div>
  );
}
