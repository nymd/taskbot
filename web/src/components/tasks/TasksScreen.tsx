import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { useVersion } from '../../configStore';
import { useFormFactor } from '../../store';
import { useAreaFilter } from '../../components/areaFilter';
import { TaskDetail } from './TaskDetail';
import { TaskList, buildSections, type TasksTab } from './TaskList';
import type { WorkspaceTask } from './tasksApi';
import './tasks.css';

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
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    configApi.tasks()
      .then((r) => { if (alive) { setTasks(r.tasks as WorkspaceTask[]); setLoadError(null); } })
      .catch((e) => {
        if (!alive) return;
        setTasks((list) => list ?? []);
        setLoadError(e instanceof ApiError && e.message ? e.message : 'Could not load tasks.');
      });
    return () => { alive = false; };
  }, [v]);

  const sections = useMemo(() => buildSections(tasks ?? [], tab, area, search), [tasks, tab, area, search]);
  // Rows matching the current tab, area filter and search, flattened in section order,
  // including rows hidden by a collapsed section or the 3-row cap.
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const selected = selectedId ? (tasks ?? []).find((t) => t.id === selectedId) ?? null : null;
  const index = selected ? flat.findIndex((t) => t.id === selected.id) : -1;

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
        ) : (
          <div className="tasks-screen__empty">Select a task</div>
        )}
      </div>
    </main>
  );
}