import { useCallback, useEffect, useState } from 'react';
import type { AutonomyActivity } from '@shared/types';
import { autonomyApi } from './api';
import { clock, relativeShort } from '../../lib/time';
import { Switch } from '../config/ui';
import { Section } from './ObjectivesSection';

export function AutonomySection() {
  const [paused, setPaused] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<AutonomyActivity[] | null>(null);
  const load = useCallback(() => {
    autonomyApi.get().then((r) => { setPaused(r.paused); setError(null); }).catch((e: Error) => setError(e.message));
    autonomyApi.activity().then((r) => setActivity(r.activity)).catch(() => setActivity([]));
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
            <div className="cfg-row__title">Pause everything grokbot does on its own</div>
            <div className="cfg-row__sub">{paused ? 'Check-ins, scans and objective work are paused. Your routines keep running.' : 'Grokbot may check in, scan and work on objectives by itself, and asks before changing anything.'}</div>
          </div>
          <Switch on={paused === true} onChange={toggle} label="Pause everything grokbot does on its own" disabled={paused === null} />
        </div>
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
