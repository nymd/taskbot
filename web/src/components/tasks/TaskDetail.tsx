import type { WorkspaceTask } from './tasksApi';

/** Placeholder detail pane; a later task fills in the real task body and draft-email card. */
export function TaskDetail({ task, index, count, onPrev, onNext, onBack }: {
  task: WorkspaceTask;
  index: number;
  count: number;
  onPrev: () => void;
  onNext: () => void;
  onBack?: () => void;
}) {
  return (
    <section className="task-detail">
      <header className="task-detail__head">
        {onBack && (
          <button type="button" className="task-detail__back link-btn" onClick={onBack} aria-label="Back to the list">
            Back
          </button>
        )}
        <h1 className="task-detail__title">{task.title}</h1>
        <div className="task-detail__nav">
          {count > 0 && <span className="task-detail__pos">{index >= 0 ? index + 1 : 1} / {count}</span>}
          <button type="button" className="task-detail__navbtn" onClick={onPrev} disabled={index <= 0} aria-label="Previous task">‹</button>
          <button type="button" className="task-detail__navbtn" onClick={onNext} disabled={index < 0 || index >= count - 1} aria-label="Next task">›</button>
        </div>
      </header>
      {task.note && <p className="task-detail__note">{task.note}</p>}
    </section>
  );
}