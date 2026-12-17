import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Bot, Routine } from '@shared/types';
import { ApiError, api } from '../../lib/api';
import { plainPreview } from '../../lib/plainPreview';
import { relativeShort } from '../../lib/time';
import { useConfigUI } from '../../configStore';
import { useStore, useFormFactor } from '../../store';
import { AreaTag, areaOf, type RowWithArea } from '../AreaTag';
import { AreaFilterBar, matchesAreaFilter, type AreaFilter } from '../areaFilter';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import { tasksApi, type WorkspaceTask } from './tasksApi';

export type TasksTab = 'all' | 'suggested' | 'scheduled';

export const TASKS_TABS: { key: TasksTab; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'suggested', label: 'Suggested' },
  { key: 'scheduled', label: 'Scheduled' },
];

export type SectionKey = 'important' | 'suggested' | 'resolved';

export interface TaskSection { key: SectionKey; label: string; items: WorkspaceTask[] }

export function sectionOf(t: WorkspaceTask): SectionKey {
  if (t.state === 'done') return 'resolved';
  if (t.state === 'todo' && !t.important) return 'suggested';
  return 'important';
}

/** Search matches title, summary and note; an empty query matches everything. */
export function matchesSearch(t: WorkspaceTask, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [t.title, t.summary ?? '', t.note ?? ''].some((v) => v.toLowerCase().includes(q));
}

/** Sections in display order (Important, Suggested, Resolved), filtered by area and search.
 *  The Suggested tab keeps only the Suggested section; the Scheduled tab has no task sections. */
export function buildSections(tasks: WorkspaceTask[], tab: TasksTab, area: AreaFilter, search: string): TaskSection[] {
  const sections: TaskSection[] = [
    { key: 'important', label: 'Important', items: [] },
    { key: 'suggested', label: 'Suggested', items: [] },
    { key: 'resolved', label: 'Resolved', items: [] },
  ];
  if (tab === 'scheduled') return [];
  for (const t of tasks) {
    if (!matchesAreaFilter(areaOf(t as RowWithArea), area)) continue;
    if (!matchesSearch(t, search)) continue;
    sections.find((s) => s.key === sectionOf(t))?.items.push(t);
  }
  return tab === 'suggested' ? sections.filter((s) => s.key === 'suggested') : sections;
}

const P_ENVELOPE = 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm.9 2L12 12.7 19.1 7H4.9ZM20 8.9l-7.4 5.9a1 1 0 0 1-1.2 0L4 8.9V17h16V8.9Z';
const P_DRIVE = 'M10.6 3.5a1.6 1.6 0 0 1 2.8 0l8.2 14.2a1.6 1.6 0 0 1-1.4 2.4H3.8a1.6 1.6 0 0 1-1.4-2.4L10.6 3.5Zm1.4 2.4L6.2 17h11.6L12 5.9Z';
const P_SEND = 'M4 12a1 1 0 0 1 1-1h11.6l-4.3-4.3a1 1 0 1 1 1.4-1.4l6 6a1 1 0 0 1 0 1.4l-6 6a1 1 0 1 1-1.4-1.4l4.3-4.3H5a1 1 0 0 1-1-1Z';

function Svg({ d }: { d: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden focusable="false">
      <path d={d} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

function StatusIcon({ t }: { t: WorkspaceTask }) {
  if (t.state === 'done') return <Glyph name="check_circle" size={18} className="ws-status__done" />;
  if (t.state === 'ready') return <span className="ws-status__ring is-ready" />;
  if (t.state === 'working') return <span className="ws-status__ring is-working" />;
  if (t.state === 'needs_input') return <span className="ws-status__ring is-needs" />;
  if (t.source === 'gmail') return <span className="ws-status__icon"><Svg d={P_ENVELOPE} /></span>;
  if (t.source === 'gdrive') return <span className="ws-status__icon"><Svg d={P_DRIVE} /></span>;
  if (t.source === 'meeting') return <span className="ws-status__icon"><Icon name="mic" size={15} /></span>;
  return <span className="ws-status__ring" />;
}

/** The second line: the status part carries its own color, the summary stays muted. */
function subLine(t: WorkspaceTask): { status: string; statusCls: string; summary: string } | null {
  const summary = plainPreview(t.summary ?? '');
  if (t.state === 'ready') return { status: 'Ready for review', statusCls: 'is-ready', summary };
  if (t.state === 'needs_input') return { status: 'Waiting on you', statusCls: 'is-needs', summary };
  if (t.state === 'working') return { status: 'Working', statusCls: 'is-working', summary };
  const text = summary || plainPreview(t.note || '');
  if (text) return { status: text, statusCls: '', summary: '' };
  return t.state === 'done' ? { status: 'Resolved', statusCls: '', summary: '' } : null;
}

function errorMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function TaskRow({ t, selected, onSelect, onStart, hasReadyDraft }: {
  t: WorkspaceTask;
  selected: boolean;
  onSelect: (id: string) => void;
  onStart: (t: WorkspaceTask) => void;
  /** The task has an email draft waiting to be sent or reviewed. */
  hasReadyDraft: boolean;
}) {
  const area = areaOf(t as RowWithArea);
  const sub = subLine(t);
  return (
    <div className={`ws-row area-stripe is-${area ?? 'none'}${selected ? ' is-selected' : ''}`}>
      <button type="button" className="ws-row__main" onClick={() => onSelect(t.id)} aria-current={selected || undefined}>
        <span className={`ws-status is-${t.state}`} aria-hidden><StatusIcon t={t} /></span>
        <span className="ws-row__text">
          <span className="ws-row__titlerow">
            <span className="ws-row__title">{t.title}</span>
            {t.state !== 'todo' && <span className="ws-row__age">{relativeShort(t.updatedAt)}</span>}
          </span>
          {sub && (
            <span className="ws-row__sub">
              <span className={sub.statusCls || undefined}>{sub.status}</span>
              {sub.summary && <span className="ws-row__sub-sum"> · {sub.summary}</span>}
            </span>
          )}
        </span>
      </button>
      {t.state === 'todo' && !hasReadyDraft && (
        <button type="button" className="ws-row__start" onClick={() => onStart(t)} title="Start this task">Start</button>
      )}
      {t.state === 'todo' && hasReadyDraft && (
        <button type="button" className="ws-row__review" onClick={() => onSelect(t.id)} title="Open the task to review the draft">Review draft</button>
      )}
      {area !== null && <AreaTag row={t as RowWithArea} target={{ kind: 'task', id: t.id }} value={area} size="sm" />}
    </div>
  );
}

function RoutineRow({ r, bot }: { r: Routine; bot: Bot }) {
  return (
    <div className="ws-routine">
      <span className={`ws-routine__dot${r.enabled ? ' is-on' : ''}`} aria-hidden />
      <span className="ws-routine__text">
        <span className="ws-routine__name">{r.name}</span>
        <span className="ws-routine__meta">{r.schedule} · {bot.name}</span>
      </span>
    </div>
  );
}

export function TaskList({ tasks, loadError, sections, tab, onTab, area, onArea, search, onSearch, selectedId, onSelect,   onAdded, onPatched, addRef, onRetry }: {
  tasks: WorkspaceTask[] | null;
  loadError: string | null;
  sections: TaskSection[];
  tab: TasksTab;
  onTab: (t: TasksTab) => void;
  area: AreaFilter;
  onArea: (a: AreaFilter) => void;
  search: string;
  onSearch: (q: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAdded: (t: WorkspaceTask) => void;
  onPatched: (t: WorkspaceTask) => void;
  /** Ref to the add-a-task form; the empty detail pane focuses it via "Add a task". */
  addRef?: React.MutableRefObject<HTMLFormElement | null>;
  onRetry?: () => void;
}) {
  const formFactor = useFormFactor();
  const bots = useStore((s) => s.bots);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Partial<Record<SectionKey, boolean>>>({});
  const [suggestedExpanded, setSuggestedExpanded] = useState(false);
  const [startErr, setStartErr] = useState<{ id: string; message: string } | null>(null);
  const [routines, setRoutines] = useState<{ bot: Bot; routines: Routine[] }[] | null>(null);
  const [routineErr, setRoutineErr] = useState<string | null>(null);

  const searching = search.trim() !== '';

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (tab !== 'scheduled') return;
    let alive = true;
    setRoutineErr(null);
    Promise.all(bots.map(async (bot) => ({ bot, routines: (await api.routines(bot.id)).routines })))
      .then((r) => { if (alive) setRoutines(r); })
      .catch((e) => { if (alive) { setRoutines(null); setRoutineErr(errorMessage(e, 'Could not load routines.')); } });
    return () => { alive = false; };
  }, [tab, bots]);

  const toggleSearch = () => {
    if (searchOpen) { setSearchOpen(false); onSearch(''); } else setSearchOpen(true);
  };

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault();
    const title = adding.trim();
    if (!title) return;
    setAddErr(null);
    try {
      const { task } = await tasksApi.create(title);
      setAdding('');
      onAdded(task);
    } catch {
      setAddErr("Couldn't add the task.");
    }
  };

  const start = async (t: WorkspaceTask) => {
    setStartErr(null);
    try {
      const { task } = await tasksApi.start(t.id);
      onPatched(task);
      onSelect(t.id);
    } catch {
      setStartErr({ id: t.id, message: "Couldn't start the task." });
    }
  };

  // Which to-dos have an email draft waiting. Fetched for the visible to-do rows; the row that has
  // one leads with "Review draft" instead of "Start". Refetches when the tasks array itself is
  // reloaded, because a draft change does not bump the task's updated_at.
  const [draftIds, setDraftIds] = useState<Set<string>>(new Set());
  const todoTasks = useMemo(() => (tasks ?? []).filter((t) => t.state === 'todo'), [tasks]);
  useEffect(() => {
    if (todoTasks.length === 0) { setDraftIds(new Set()); return; }
    let alive = true;
    Promise.all(todoTasks.map(async (t) => {
      try {
        const { drafts } = await tasksApi.drafts(t.id);
        return drafts.some((d) => d.status === 'draft' || d.status === 'failed' || d.status === 'unknown') ? t.id : null;
      } catch { return null; }
    }))
      .then((res) => { if (alive) setDraftIds(new Set(res.filter((x): x is string => x !== null))); });
    return () => { alive = false; };
  }, [todoTasks]);

  // An active search overrides a user-collapsed section and expands everything.
  const isCollapsed = (s: TaskSection): boolean => searching ? false : collapsed[s.key] ?? (s.key === 'resolved' && s.items.length > 4);
  const empty = tasks !== null && sections.every((s) => s.items.length === 0);

  return (
    <div className="ws-list">
      <header className="ws-head">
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
        <div className="ws-head__title">Tasks</div>
        <button
          type="button"
          className={`ws-search-toggle${searchOpen ? ' is-active' : ''}`}
          onClick={toggleSearch}
          aria-label="Search tasks"
          aria-pressed={searchOpen}
          title="Search tasks"
        >
          <Icon name="search" size={16} />
        </button>
      </header>
      <div className="ws-tabs">
        <div className="segmented" role="tablist" aria-label="Task views">
          {TASKS_TABS.map(({ key, label }) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'is-active' : ''} onClick={() => onTab(key)}>{label}</button>
          ))}
        </div>
      </div>
      {tab !== 'scheduled' && (
        <div className="ws-area-bar">
          <AreaFilterBar value={area} onChange={onArea} label="Filter tasks by area" />
        </div>
      )}
      {searchOpen && (
        <input
          ref={searchRef}
          type="search"
          className="text-input ws-search"
          placeholder="Search tasks"
          aria-label="Search tasks"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
      )}
      <form className="ws-add" onSubmit={submitAdd} ref={addRef}>
        <span className="ws-add__plus" aria-hidden>+</span>
        <input
          type="text"
          className="ws-add__input"
          placeholder="Add a task"
          aria-label="Add a task"
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
        />
        <button type="submit" className="ws-add__submit" aria-label="Add task" title="Add task" disabled={!adding.trim()}>
          <Svg d={P_SEND} />
        </button>
      </form>
      {addErr && <div className="ws-error" role="alert">{addErr}</div>}
      {loadError && (
        <div className="ws-error" role="alert">
          <span>{loadError}</span>
          {onRetry && <button type="button" className="link-btn link-btn--small" onClick={onRetry}>Retry</button>}
        </div>
      )}
      <div className="ws-scroll">
        {tasks === null ? (
          loadError ? null : <div className="cfg-empty cfg-empty--flat">Loading…</div>
        ) : tab === 'scheduled' ? (
          routineErr ? (
            <div className="ws-error" role="alert">{routineErr}</div>
          ) : routines === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : routines.every((g) => g.routines.length === 0) ? (
            <div className="cfg-empty cfg-empty--flat">No routines yet.</div>
          ) : (
            <div className="ws-routines">
              {routines.flatMap(({ bot, routines: rs }) => rs.map((r) => <RoutineRow key={r.id} r={r} bot={bot} />))}
            </div>
          )
        ) : empty ? (
          <div className="cfg-empty cfg-empty--flat">{searching ? 'No tasks match your search.' : 'No tasks yet.'}</div>
        ) : (
          sections.map((s) => {
            const open = !isCollapsed(s);
            const cap = s.key === 'suggested' && !searching && !suggestedExpanded ? 3 : s.items.length;
            const shown = s.items.slice(0, cap);
            const hidden = s.items.length - shown.length;
            return (
              <section key={s.key} className="ws-section">
                <button
                  type="button"
                  className="ws-section__head"
                  onClick={() => setCollapsed((c) => ({ ...c, [s.key]: open }))}
                  aria-expanded={open}
                >
                  <span className="ws-section__label">{s.label}</span>
                  <span className="ws-section__count">· {s.items.length}</span>
                  <Icon name={open ? 'chev_down' : 'chev_right'} size={14} />
                </button>
                {open && (
                  <div className="ws-section__rows">
                    {shown.map((t) => (
                      <div key={t.id} className="ws-section__item">
                        <TaskRow t={t} selected={selectedId === t.id} onSelect={onSelect} onStart={start} hasReadyDraft={draftIds.has(t.id)} />
                        {startErr && startErr.id === t.id && <div className="ws-error ws-error--row" role="alert">{startErr.message}</div>}
                      </div>
                    ))}
                    {hidden > 0 && (
                      <button type="button" className="ws-more" onClick={() => setSuggestedExpanded(true)}>
                        Show {hidden} more
                      </button>
                    )}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}