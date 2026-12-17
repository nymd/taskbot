import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';
import { useCallback, useEffect, useState } from 'react';
import type { AutonomyActivity } from '@shared/types';
import { autonomyApi, budgetApi } from './api';
import { clock, relativeShort } from '../../lib/time';
import { Switch } from '../config/ui';
import { Section } from './ObjectivesSection';

export function AutonomySection() {
  const openRoutines = () => {
    const id = useStore.getState().selectedBotId;
    if (id) useConfigUI.getState().openBotSettings(id, 'routines');
  };
  const [paused, setPaused] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<AutonomyActivity[] | null>(null);
  const [budget, setBudget] = useState<{ perDay: number; usedToday: number } | null>(null);
  const [perDay, setPerDay] = useState('');
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => {
    autonomyApi.get().then((r) => { setPaused(r.paused); setError(null); }).catch((e: Error) => setError(e.message));
    autonomyApi.activity().then((r) => setActivity(r.activity)).catch(() => setActivity([]));
    budgetApi.get().then((r) => { setBudget(r); setPerDay(String(r.perDay)); setBudgetError(null); }).catch((e: Error) => setBudgetError(e.message));
  }, []);
  useEffect(load, [load]);
  const toggle = (v: boolean) => {
    setPaused(v);
    autonomyApi.set(v).catch((e: Error) => { setPaused(!v); setError(e.message); });
  };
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
        {budgetError !== null && budget !== null && <div className="cfg-row__sub">{budgetError}</div>}
      </div>
      <div className="obj-activity">
        <div className="obj-section__sublabel">Recent activity</div>
        {activity === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : activity.length === 0 ? (
          <div className="cfg-empty cfg-empty--flat">No self-initiated activity yet.</div>
        ) : (
          <div className="cfg-card obj-activity__list">
            {activity.map((a) => (
              <div className="cfg-row obj-activity__row" key={a.id}>
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{a.botName} · {a.tool}</div>
                  <div className="cfg-row__sub">{a.decision === 'allow' ? 'Allowed' : a.decision === 'ask' ? 'Asked first' : 'Blocked'}</div>
                </div>
                <span className="obj-activity__time" title={new Date(a.at).toLocaleString()}>{relativeShort(a.at) === 'now' ? clock(a.at) : `${relativeShort(a.at)} ago`}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}
