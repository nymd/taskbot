import { useConfigUI } from '../../configStore';
import { useEffect, useState } from 'react';
import { useFormFactor, useStore } from '../../store';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import '../config/ui';
import './objectives.css';
import { AutonomySection, RecentActivityView } from './AutonomySection';
import { CommitmentsSection } from '../briefings/CommitmentsSection';
import { DelegationsSection } from '../delegations/DelegationsSection';
import { ObjectivesSection, useObjectives, restoreObjectivesScroll, stopWaitingForScroll } from './ObjectivesSection';

/** Full objectives view in the main column (sidebar → Objectives). */
export function ObjectivesView() {
  const formFactor = useFormFactor();
  const [activityOpen, setActivityOpen] = useState(false);
  useEffect(() => {
    restoreObjectivesScroll();
    return stopWaitingForScroll;
  }, []);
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
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner obj-view">
          {activityOpen ? (
            <section className="obj-section">
              <div className="obj-section__head">
                <div className="section-label">Recent activity</div>
                <button type="button" className="link-btn link-btn--small" onClick={() => setActivityOpen(false)}>Back to overview</button>
              </div>
              <RecentActivityView />
            </section>
          ) : (
            <>
              <ObjectivesSection />
              <CommitmentsSection />
              <DelegationsSection />
              <AutonomySection withActivity />
              <div className="obj-settings-links">
                <button type="button" className="link-btn link-btn--small" onClick={() => setActivityOpen(true)}>See all recent activity</button>
                <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().openAppSettings('proactive')}>Scan schedule, briefings and limits</button>
              </div>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

/** Sidebar entry for the objectives view, with a count of blocked objectives. */
export function ObjectivesIsland() {
  const view = useConfigUI((s) => s.view);
  const { objectives } = useObjectives();
  const blocked = objectives?.filter((o) => o.status === 'blocked').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'objectives' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'objectives' ? 'chat' : 'objectives')} title="Objectives" aria-pressed={view === 'objectives'}>
      <span className="sidebar-island__icon"><Icon name="clock" size={18} /></span>
      <span className="sidebar-island__label">Objectives</span>
      {blocked > 0 && <span className="sidebar-island__count" aria-label={`${blocked} blocked`}>{blocked}</span>}
    </button>
  );
}
