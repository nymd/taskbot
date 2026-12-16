import type { TaskDraft } from './tasksApi';

/** Placeholder draft card; a later task adds editing, send and discard. */
export function DraftCard({ draft, onChanged }: { draft: TaskDraft; onChanged: () => void }) {
  return (
    <div className="draft-card">
      <div className="draft-card__subject">{draft.subject || '(no subject)'}</div>
      <button type="button" className="link-btn link-btn--small draft-card__refresh" onClick={onChanged}>Refresh</button>
    </div>
  );
}