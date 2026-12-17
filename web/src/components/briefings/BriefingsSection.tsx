import { useCallback, useEffect, useState } from 'react';
import type { BriefingSettings } from './api';
import { briefingsApi } from './api';
import { Switch } from '../config/ui';
import { Section } from '../objectives/ObjectivesSection';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface BriefingForm {
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  weeklyEnabled: boolean;
  weeklyDay: number;
  weeklyTime: string;
  prepEnabled: boolean;
  prepLeadMin: string;
  conflictsEnabled: boolean;
  followupEnabled: boolean;
  timezone: string;
}

function fromSettings(s: BriefingSettings): BriefingForm {
  return {
    morningEnabled: s.morningEnabled,
    morningTime: s.morningTime,
    eveningEnabled: s.eveningEnabled,
    eveningTime: s.eveningTime,
    weeklyEnabled: s.weeklyEnabled,
    weeklyDay: s.weeklyDay,
    weeklyTime: s.weeklyTime,
    prepEnabled: s.prepEnabled,
    prepLeadMin: String(s.prepLeadMin),
    conflictsEnabled: s.conflictsEnabled,
    followupEnabled: s.followupEnabled,
    timezone: s.timezone,
  };
}

function toSettings(f: BriefingForm): BriefingSettings {
  return {
    morningEnabled: f.morningEnabled,
    morningTime: f.morningTime,
    eveningEnabled: f.eveningEnabled,
    eveningTime: f.eveningTime,
    weeklyEnabled: f.weeklyEnabled,
    weeklyDay: f.weeklyDay,
    weeklyTime: f.weeklyTime,
    prepEnabled: f.prepEnabled,
    prepLeadMin: parseInt(f.prepLeadMin, 10),
    conflictsEnabled: f.conflictsEnabled,
    followupEnabled: f.followupEnabled,
    timezone: f.timezone.trim(),
  };
}

export function BriefingsSection({ embedded = false, reloadKey = 0 }: { embedded?: boolean; reloadKey?: number }) {
  const [form, setForm] = useState<BriefingForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => {
    briefingsApi.get()
      .then((r) => { setForm(fromSettings(r.settings)); setError(null); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load, reloadKey]);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);
  const set = <K extends keyof BriefingForm>(key: K, value: BriefingForm[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
    setSaved(false);
  };
  const minutes = form ? parseInt(form.prepLeadMin, 10) : NaN;
  const minutesValid = Number.isInteger(minutes) && minutes >= 5 && minutes <= 240;
  const save = () => {
    if (!form || !minutesValid) return;
    briefingsApi.set(toSettings(form))
      .then(() => setSaved(true))
      .catch((e: Error) => setError(e.message));
  };
  const useMyTimezone = () => set('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  const body = (
    <>
      {form === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <div className="cfg-card obj-scan">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Morning briefing</div>
            </div>
            <Switch on={form.morningEnabled} onChange={(v) => set('morningEnabled', v)} label="Morning briefing" />
            <input className="text-input obj-scan__time" type="time" value={form.morningTime} onChange={(e) => set('morningTime', e.target.value)} aria-label="Morning briefing time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">End-of-day summary</div>
            </div>
            <Switch on={form.eveningEnabled} onChange={(v) => set('eveningEnabled', v)} label="End-of-day summary" />
            <input className="text-input obj-scan__time" type="time" value={form.eveningTime} onChange={(e) => set('eveningTime', e.target.value)} aria-label="End-of-day summary time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Weekly review</div>
            </div>
            <Switch on={form.weeklyEnabled} onChange={(v) => set('weeklyEnabled', v)} label="Weekly review" />
            <select className="text-input obj-scan__interval" value={form.weeklyDay} onChange={(e) => set('weeklyDay', Number(e.target.value))} aria-label="Weekly review weekday">
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
            <input className="text-input obj-scan__time" type="time" value={form.weeklyTime} onChange={(e) => set('weeklyTime', e.target.value)} aria-label="Weekly review time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Meeting prep</div>
              <div className="cfg-row__sub">Minutes before, 5 to 240.</div>
            </div>
            <Switch on={form.prepEnabled} onChange={(v) => set('prepEnabled', v)} label="Meeting prep" />
            <input className="text-input obj-scan__interval" type="number" min={5} max={240} step={1} value={form.prepLeadMin} onChange={(e) => set('prepLeadMin', e.target.value)} aria-label="Meeting prep minutes before" />
            {!minutesValid && <div className="cfg-error cfg-error--small">Enter a number of minutes from 5 to 240.</div>}
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Watch for calendar conflicts</div>
            </div>
            <Switch on={form.conflictsEnabled} onChange={(v) => set('conflictsEnabled', v)} label="Watch for calendar conflicts" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Follow up after recorded meetings</div>
            </div>
            <Switch on={form.followupEnabled} onChange={(v) => set('followupEnabled', v)} label="Follow up after recorded meetings" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Timezone</div>
            </div>
            <input className="text-input obj-scan__interval obj-scan__timezone" value={form.timezone} onChange={(e) => set('timezone', e.target.value)} aria-label="Timezone" />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={useMyTimezone}>Use mine</button>
          </div>
        </div>
      )}
      {form !== null && (
        <div className="cfg-editor__actions">
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={save} disabled={!minutesValid}>{saved ? 'Saved' : 'Save'}</button>
        </div>
      )}
      {error && <div className="cfg-error cfg-error--small">{error}</div>}
    </>
  );
  if (embedded) return (
    <section className="cfg-section">
      <div className="cfg-section__label">Briefings</div>
      {body}
    </section>
  );
  return <Section title="Briefings" error={error} onRetry={load}>{body}</Section>;
}