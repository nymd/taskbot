import { useConfigUI } from '../../configStore';
import { useEffect } from 'react';
import { useFormFactor, useStore } from '../../store';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import '../config/ui';
import './objectives.css';
import { AutonomySection } from './AutonomySection';
import { BriefingsSection } from '../briefings/BriefingsSection';
import { CommitmentsSection } from '../briefings/CommitmentsSection';
import { DelegationsSection } from '../delegations/DelegationsSection';
import { ObjectivesSection, useObjectives, restoreObjectivesScroll } from './ObjectivesSection';
import { StandingPermissions } from './PermissionsSection';
import { ScannerSection } from './ScannerSection';

/** Full objectives view in the main column (sidebar → Objectives). */
export function ObjectivesView() {
  const formFactor = useFormFactor();
  useEffect(restoreObjectivesScroll, []);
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
          <ObjectivesSection />
          <DelegationsSection />
          <CommitmentsSection />
          <BriefingsSection />
          <AutonomySection />
          <ScannerSection />
          <StandingPermissions onRetry={() => {}} />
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
