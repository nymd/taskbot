import { useCallback, useEffect, useRef, useState } from 'react';
import type { AutonomyActivity } from '@shared/types';
import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';
import { autonomyApi, budgetApi } from './api';
import { activityBotName, activityGroupKey, humanizeToolLabel } from './toolText';
import { clock, relativeShort } from '../../lib/time';
import { Switch } from '../config/ui';
import { Section } from './ObjectivesSection';
import { MissedRuns } from '../system/MissedRuns';
import { PauseControls } from '../system/PauseControls';

function openRoutines() {
  const id = useStore.getState().selectedBotId;
  if (id) useConfigUI.getState().openBotSettings(id, 'routines');
}

type Decision = AutonomyActivity['decision'];

/** What happened, in words, without implying anything about the outcome. */
export function decisionLabel(d: Decision): string {
  return d === 'allow' ? 'Allowed' : d === 'ask' ? 'Asked first' : 'Blocked';
}

/** Groups by bot, tool, account and decision, so a blocked or asked-first entry never merges into a check that went through. */
export function groupActivity(activity: AutonomyActivity[]): { key: string; bot: string; tool: string; decision: Decision; times: number[]; count: number; latestAt: number }[] {
  const groups: { key: string; bot: string; tool: string; decision: Decision; times: number[]; count: number; latestAt: number }[] = [];
  const byKey = new Map<string, number>();
  for (const a of activity) {
    const key = activityGroupKey(a);
    let i = byKey.get(key);
    if (i === undefined) {
      i = groups.length;
      byKey.set(key, i);
      groups.push({ key, bot: activityBotName(a), tool: a.tool, decision: a.decision, times: [a.at], count: 1, latestAt: a.at });
    } else {
      const g = groups[i];
      g.count += 1;
      g.times.push(a.at);
      if (a.at > g.latestAt) g.latestAt = a.at;
    }
  }
  return groups;
}

/** A short, neutral headline: what happened and, when it repeated, how many times. */
function outcomeLabel(g: { tool: string; count: number }): string {
  const head = humanizeToolLabel(g.tool);
  return g.count > 1 ? `${head} · ${g.count} times` : head;
}

function atLabel(at: number): string {
  const r = relativeShort(at);
  return r === 'now' ? clock(at) : `${r} ago`;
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

export function ActivityFeed({ activity, limit, showBot = true }: { activity: AutonomyActivity[] | null; limit?: number; showBot?: boolean }) {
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
              <span className="obj-activity__outcome">{outcomeLabel(g)}</span>
              <span className="obj-activity__time" title={new Date(g.latestAt).toLocaleString()}>{atLabel(g.latestAt)}</span>
            </summary>
            <div className="obj-activity__details">
              {showBot && <div className="obj-activity__detail-row"><code className="cfg-code">{g.bot}</code></div>}
              <div className="obj-activity__detail-row">
                <code className="cfg-code">{g.tool}</code>
                <span>{decisionLabel(g.decision)}</span>
              </div>
              <div className="obj-activity__detail-row">
                <span>{[...g.times].sort((a, b) => b - a).map(atLabel).join(' · ')}</span>
              </div>
            </div>
          </details>
        ))}
      </div>
      {hidden > 0 && <div className="cfg-row__sub">{hidden} more group{hidden === 1 ? '' : 's'} in Recent activity.</div>}
    </>
  );
}

export function AutonomySection({ withActivity = true, reloadKey = 0 }: { withActivity?: boolean; reloadKey?: number }) {
  const [paused, setPaused] = useState<boolean | null>(null);
  const [fullyPaused, setFullyPaused] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);
  const activity = useAutonomyActivity();
  const load = useCallback(() => {
    // The request counter drops the reply of an older load, so a slow first answer cannot overwrite
    // a newer one.
    const id = ++reqId.current;
    autonomyApi.get().then((r) => {
      if (id !== reqId.current) return;
      setPaused(r.paused);
      setFullyPaused(r.fullyPaused);
      setError(null);
    }).catch((e: Error) => { if (id === reqId.current) setError(e.message); });
  }, []);
  useEffect(load, [load, reloadKey]);
  useEffect(() => {
    const onChange = () => load();
    window.addEventListener('taskbot:pause-changed', onChange);
    window.addEventListener('focus', onChange);
    return () => { window.removeEventListener('taskbot:pause-changed', onChange); window.removeEventListener('focus', onChange); };
  }, [load]);
  const toggle = (v: boolean) => {
    setPaused(v);
    autonomyApi.set(v).catch((e: Error) => { setPaused(!v); setError(e.message); });
  };
  return (
    <Section title="Autonomy" error={error} onRetry={load}>
      <PauseControls fullyPaused={fullyPaused} onRetry={load} reloadKey={reloadKey} />
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Pause proactive work</div>
            {fullyPaused !== true && (
              <div className="cfg-row__sub">{paused ? 'Check-ins, scans and objective work are paused.' : 'Taskbot may check in, scan and work on objectives by itself, and asks before changing anything.'}</div>
            )}
            <div className="cfg-row__sub">
              {fullyPaused === null ? 'Pause state unknown.' : fullyPaused === true ? 'Everything is paused.' : 'Scheduled and event routines will keep running.'}{' '}
              <button type="button" className="link-btn link-btn--small" onClick={openRoutines}>View routines</button>
            </div>
          </div>
          <Switch on={paused === true} onChange={toggle} label="Pause proactive work" disabled={paused === null} />
        </div>
      </div>
      <MissedRuns fullyPaused={fullyPaused} reloadKey={reloadKey} />
      {withActivity && (
        <div className="obj-activity">
          <div className="obj-section__sublabel">Recent activity</div>
          <ActivityFeed activity={activity} limit={4} />
        </div>
      )}
    </Section>
  );
}

export function BackgroundLimits({ embedded = false, reloadKey = 0 }: { embedded?: boolean; reloadKey?: number }) {
  const [budget, setBudget] = useState<{ perDay: number; usedToday: number } | null>(null);
  const [perDay, setPerDay] = useState('');
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => {
    budgetApi.get().then((r) => { setBudget(r); setPerDay(String(r.perDay)); setBudgetError(null); }).catch((e: Error) => setBudgetError(e.message));
  }, []);
  useEffect(load, [load, reloadKey]);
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
