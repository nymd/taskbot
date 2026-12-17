import { useCallback, useEffect, useState } from 'react';
import type { AutonomyActivity } from '@shared/types';
import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';
import { autonomyApi, budgetApi } from './api';
import { humanizeTool } from './toolText';
import { clock, relativeShort } from '../../lib/time';
import { Switch } from '../config/ui';
import { Section } from './ObjectivesSection';

function openRoutines() {
  const id = useStore.getState().selectedBotId;
  if (id) useConfigUI.getState().openBotSettings(id, 'routines');
}

/** A human outcome for a check: "Checked Gmail and Calendar · No changes". Repeated tool checks are grouped, technical identifiers stay expandable. */
export function groupActivity(activity: AutonomyActivity[]): { key: string; title: string; decision: AutonomyActivity['decision']; count: number; latestAt: number; tools: { tool: string; decision: AutonomyActivity['decision'] }[] }[] {
  const groups: { key: string; title: string; decision: AutonomyActivity['decision']; count: number; latestAt: number; tools: { tool: string; decision: AutonomyActivity['decision'] }[] }[] = [];
  const byKey = new Map<string, number>();
  for (const a of activity) {
    const h = humanizeTool(a.tool);
    const outcome = h.action ? `${h.app} ${h.action.toLowerCase()}` : `${h.app} check`;
    const key = `${outcome}`;
    let i = byKey.get(key);
    if (i === undefined) {
      i = groups.length;
      byKey.set(key, i);
      groups.push({ key, title: outcome, decision: a.decision, count: 1, latestAt: a.at, tools: [{ tool: a.tool, decision: a.decision }] });
    } else {
      const g = groups[i];
      g.count += 1;
      if (a.at > g.latestAt) g.latestAt = a.at;
      if (!g.tools.some((t) => t.tool === a.tool)) g.tools.push({ tool: a.tool, decision: a.decision });
    }
  }
  return groups;
}

function outcomeLabel(title: string, count: number): string {
  return count > 1 ? `Checked ${title} · ${count} times` : `Checked ${title}`;
}

export function useAutonomyActivity() {
  const [activity, setActivity] = useState<AutonomyActivity[] | null>(null);
  useEffect(() => {
    let alive = true;
    autonomyApi.activity().then((r) => { if (alive) setActivity(r.activity); }).catch(() => { if (alive) setActivity([]); });
    return () => { alive = false; };
  }, []);
  return activity;
}

export function ActivityFeed({ activity, limit }: { activity: AutonomyActivity[] | null; limit?: number }) {
  if (activity === null) return <div className="cfg-empty cfg-empty--flat">Loading…</div>;
  if (activity.length === 0) return <div className="cfg-empty cfg-empty--flat">No self-initiated activity yet.</div>;
  const groups = groupActivity(activity);
  const shown = limit ? groups.slice(0, limit) : groups;
  const hidden = limit ? groups.length - shown.length : 0;
  return (
    <>
      <div className="cfg-card obj-activity__list">
        {shown.map((g) => (
          <details className="obj-activity__group" key={g.key}>
            <summary className="obj-activity__summary">
              <span className="obj-activity__outcome">{outcomeLabel(g.title, g.count)}</span>
              <span className="obj-activity__verdict">{g.decision === 'allow' ? 'No changes' : g.decision === 'ask' ? 'Asked first' : 'Blocked'}</span>
              <span className="obj-activity__time" title={new Date(g.latestAt).toLocaleString()}>{relativeShort(g.latestAt) === 'now' ? clock(g.latestAt) : `${relativeShort(g.latestAt)} ago`}</span>
            </summary>
            <div className="obj-activity__details">
              {g.tools.map((t) => (
                <div key={t.tool} className="obj-activity__detail-row">
                  <code className="cfg-code">{t.tool}</code>
                  <span>{t.decision === 'allow' ? 'Allowed' : t.decision === 'ask' ? 'Asked first' : 'Blocked'}</span>
                </div>
              ))}
            </div>
          </details>
        ))}
      </div>
      {hidden > 0 && <div className="cfg-row__sub">{hidden} more group{hidden === 1 ? '' : 's'} in Recent activity.</div>}
    </>
  );
}

export function AutonomySection({ withActivity = true }: { withActivity?: boolean }) {
  const [paused, setPaused] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activity = useAutonomyActivity();
  const load = useCallback(() => {
    autonomyApi.get().then((r) => { setPaused(r.paused); setError(null); }).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const toggle = (v: boolean) => {
    setPaused(v);
    autonomyApi.set(v).catch((e: Error) => { setPaused(!v); setError(e.message); });
  };
  return (
    <Section title="Autonomy" error={error} onRetry={load}>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Pause proactive work</div>
            <div className="cfg-row__sub">{paused ? 'Check-ins, scans and objective work are paused.' : 'Taskbot may check in, scan and work on objectives by itself, and asks before changing anything.'}</div>
            <div className="cfg-row__sub">
              Scheduled and event routines will keep running.{' '}
              <button type="button" className="link-btn link-btn--small" onClick={openRoutines}>View routines</button>
            </div>
          </div>
          <Switch on={paused === true} onChange={toggle} label="Pause proactive work" disabled={paused === null} />
        </div>
      </div>
      {withActivity && (
        <div className="obj-activity">
          <div className="obj-section__sublabel">Recent activity</div>
          <ActivityFeed activity={activity} limit={4} />
        </div>
      )}
    </Section>
  );
}

export function BackgroundLimits({ embedded = false }: { embedded?: boolean }) {
  const [budget, setBudget] = useState<{ perDay: number; usedToday: number } | null>(null);
  const [perDay, setPerDay] = useState('');
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => {
    budgetApi.get().then((r) => { setBudget(r); setPerDay(String(r.perDay)); setBudgetError(null); }).catch((e: Error) => setBudgetError(e.message));
  }, []);
  useEffect(load, [load]);
  const num = Number(perDay);
  const valid = perDay.trim() !== '' && Number.isInteger(num) && num >= 0 && num <= 10000;
  const saveBudget = () => {
    if (!valid || budget === null) return;
    budgetApi.set(num)
      .then((r) => { setBudget(r); setPerDay(String(r.perDay)); setSaved(true); setBudgetError(null); })
      .catch((e: Error) => setBudgetError(e.message));
  };
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);
  const row = (
    <div className="cfg-row">
      <div className="cfg-row__text">
        <div className="cfg-row__title">Background turns per day</div>
        <div className="cfg-row__sub">
          {budget === null
            ? budgetError ?? 'Loading…'
            : `${budget.usedToday} used in the last 24 hours. Between 0 and 10000; 0 stops background turns entirely.`}
        </div>
      </div>
      <input
        className="text-input obj-scan__interval"
        type="number"
        min={0}
        max={10000}
        step={1}
        value={perDay}
        onChange={(e) => { setPerDay(e.target.value); setSaved(false); }}
        aria-label="Background turns per day"
        disabled={budget === null}
      />
      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={saveBudget} disabled={!valid || budget === null}>{saved ? 'Saved' : 'Save'}</button>
    </div>
  );
  return embedded ? (
    <div className="cfg-card">
      {row}
      {budgetError !== null && budget !== null && <div className="cfg-row__sub">{budgetError}</div>}
    </div>
  ) : (
    <Section title="Background limits" error={budgetError} onRetry={load}>
      <div className="cfg-card">{row}</div>
    </Section>
  );
}

export function RecentActivityView() {
  const activity = useAutonomyActivity();
  return (
    <div className="obj-activity">
      <div className="obj-section__sublabel">Recent activity</div>
      <ActivityFeed activity={activity} />
    </div>
  );
}
