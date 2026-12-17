import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore, useFormFactor } from '../../store';
import { useAreaFilter } from '../../components/areaFilter';
import { TaskDetail } from './TaskDetail';
import { TaskList, buildSections, type TasksTab } from './TaskList';
import type { WorkspaceTask } from './tasksApi';
import './tasks.css';

const LS_LAST_TASK = 'taskbot.lastSelectedTask';
/** Set before jumping to the Tasks screen with a task already chosen; TasksScreen consumes it. */
export const PENDING_TASK_KEY = 'taskbot.pendingSelectedTask';

/** Two-pane tasks workspace: the list on the left, the selected task on the right.
 *  On a phone the list is full screen and selecting a task shows the detail with a back button. */
export function TasksScreen() {
  const v = useVersion('tasks');
  const formFactor = useFormFactor();
  const [tasks, setTasks] = useState<WorkspaceTask[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<TasksTab>('all');
  const [area, setArea] = useAreaFilter('tasks');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try {
      const pending = localStorage.getItem(PENDING_TASK_KEY);
      if (pending) { localStorage.removeItem(PENDING_TASK_KEY); return pending; }
    } catch { /* ignore */ }
    try { return localStorage.getItem(LS_LAST_TASK); } catch { return null; }
  });
  const [reload, setReload] = useState(0);
  const addRef = useRef<HTMLFormElement>(null);

  // Restore the last selection when it still exists; drop it once it does not. A list that never
  // loaded (null) keeps the selection so a refetch can still resolve it.
  useEffect(() => {
    if (tasks === null) return;
    if (selectedId && !tasks.some((t) => t.id === selectedId)) setSelectedId(null);
  }, [tasks, selectedId]);

  useEffect(() => {
    try { if (selectedId) localStorage.setItem(LS_LAST_TASK, selectedId); else localStorage.removeItem(LS_LAST_TASK); } catch { /* ignore */ }
  }, [selectedId]);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    configApi.tasks()
      .then((r) => { if (alive) { setTasks(r.tasks as WorkspaceTask[]); setLoadError(null); } })
      .catch((e) => {
        if (!alive) return;
        setLoadError(e instanceof ApiError && e.message ? e.message : 'Could not load tasks.');
      });
    return () => { alive = false; };
  }, [v, reload]);

  const sections = useMemo(() => buildSections(tasks ?? [], tab, area, search), [tasks, tab, area, search]);
  // Rows matching the current tab, area filter and search, flattened in section order,
  // including rows hidden by a collapsed section or the 3-row cap.
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const selected = selectedId ? (tasks ?? []).find((t) => t.id === selectedId) ?? null : null;
  const index = selected ? flat.findIndex((t) => t.id === selected.id) : -1;
  const searching = search.trim() !== '';
  const filtered = area !== 'all' || searching;
  // Which empty state the detail pane shows. A failed first load shows the error with Retry;
  // "No tasks match" needs matching rows to be missing, so it tests the filtered rows, not the
  // raw task list, and the Suggested tab only says "no tasks" when tasks are missing everywhere.
  const emptyKind: 'loading' | 'error' | 'scheduled' | 'no-match' | 'empty' | 'select' =
    tasks === null ? (loadError ? 'error' : 'loading')
    : tab === 'scheduled' ? 'scheduled'
    : filtered && flat.length === 0 ? 'no-match'
    : flat.length === 0 ? ((tasks ?? []).length === 0 ? 'empty' : 'select')
    : 'select';

  const move = (dir: 1 | -1) => {
    if (flat.length === 0) return;
    const from = index < 0 ? 0 : index;
    setSelectedId(flat[(from + dir + flat.length) % flat.length].id);
  };

  const addTask = (t: WorkspaceTask) => {
    setTasks((list) => [t, ...(list ?? []).filter((x) => x.id !== t.id)]);
    setSelectedId(t.id);
  };

  const patchTask = (t: WorkspaceTask) => {
    setTasks((list) => (list ?? []).map((x) => (x.id === t.id ? t : x)));
  };

  const list = (
    <TaskList
      tasks={tasks}
      loadError={loadError}
      sections={sections}
      tab={tab}
      onTab={setTab}
      area={area}
      onArea={setArea}
      search={search}
      onSearch={setSearch}
      selectedId={selectedId}
      onSelect={setSelectedId}
      onAdded={addTask}
      onPatched={patchTask}
      addRef={addRef}
      onRetry={() => setReload((n) => n + 1)}
    />
  );

  if (formFactor === 'phone' && selected) {
    return (
      <main className="chat tasks-screen">
        <div className="tasks-screen__detail">
          <TaskDetail key={selected.id} task={selected} index={index} count={flat.length} onPrev={() => move(-1)} onNext={() => move(1)} onBack={() => setSelectedId(null)} />
        </div>
      </main>
    );
  }

  // Phone with nothing selected: the list alone, no detail pane at all.
  if (formFactor === 'phone') {
    return (
      <main className="chat tasks-screen">
        <div className="tasks-screen__list">{list}</div>
      </main>
    );
  }

  return (
    <main className="chat tasks-screen">
      <div className="tasks-screen__list">{list}</div>
      <div className="tasks-screen__detail">
        {selected ? (
          <TaskDetail key={selected.id} task={selected} index={index} count={flat.length} onPrev={() => move(-1)} onNext={() => move(1)} />
        ) : emptyKind === 'error' ? (
          <div className="tasks-screen__empty">
            <div className="tasks-screen__empty-title">Could not load tasks</div>
            <p className="tasks-screen__empty-sub">{loadError}</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setReload((n) => n + 1)}>Retry</button>
          </div>
        ) : emptyKind === 'loading' ? (
          <div className="tasks-screen__empty">Loading…</div>
        ) : emptyKind === 'scheduled' ? (
          <div className="tasks-screen__empty">
            <div className="tasks-screen__empty-title">Scheduled tasks</div>
            <p className="tasks-screen__empty-sub">Recurring runs like these show on the left. Ask for a new routine or manage the existing ones.</p>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => useConfigUI.getState().openBotSettings(useStore.getState().selectedBotId ?? '', 'routines')}>Create a routine</button>
          </div>
        ) : emptyKind === 'no-match' ? (
          <div className="tasks-screen__empty">
            <div className="tasks-screen__empty-title">No tasks match</div>
            <p className="tasks-screen__empty-sub">Nothing in {area !== 'all' ? `the ${area} area` : 'your search'} matches right now.</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => { setArea('all'); setSearch(''); }}>Clear filters</button>
          </div>
        ) : emptyKind === 'empty' ? (
          <div className="tasks-screen__empty">
            <div className="tasks-screen__empty-title">No tasks yet</div>
            <p className="tasks-screen__empty-sub">Add one here, or ask a bot for a few things at once and they’ll show up in this list.</p>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => addRef.current?.querySelector<HTMLInputElement>('input')?.focus()}>Add a task</button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => useConfigUI.getState().openBotSettings(useStore.getState().selectedBotId ?? '', 'routines')}>Create a routine</button>
          </div>
        ) : (
          <div className="tasks-screen__empty">
            <div className="tasks-screen__empty-title">{tab === 'suggested' ? 'Nothing suggested right now' : 'Select a task'}</div>
            <p className="tasks-screen__empty-sub">{tab === 'suggested' ? 'Suggested tasks appear here when a bot has ideas for you. Everything else is in the All tab.' : 'Pick one on the left to see its details.'}</p>
          </div>
        )}
      </div>
    </main>
  );
}
