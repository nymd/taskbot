import { useConfigUI } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { Glyph } from '../config/glyphs';
import '../config/ui';

/** Full objectives view in the main column (sidebar → Objectives). */
export function ObjectivesView() {
  const formFactor = useFormFactor();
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
        <div className="tasks-view__title">Objectives</div>
      </header>
    </main>
  );
}

/** Sidebar entry for the objectives view. */
export function ObjectivesIsland() {
  const view = useConfigUI((s) => s.view);
  return (
    <button type="button" className={`sidebar-island${view === 'objectives' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'objectives' ? 'chat' : 'objectives')} title="Objectives" aria-pressed={view === 'objectives'}>
      <span className="sidebar-island__icon"><Glyph name="tasks" size={18} /></span>
      <span className="sidebar-island__label">Objectives</span>
    </button>
  );
}
