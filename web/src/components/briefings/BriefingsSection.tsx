import { useCallback, useEffect, useState } from 'react';
import type { BriefingSettings } from './api';
import { briefingsApi } from './api';
import { Switch } from '../config/ui';
import { Section } from '../objectives/ObjectivesSection';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface BriefingForm {
  morningEnabled: boolean;
  morningTime: string;
  endOfDayEnabled: boolean;
  endOfDayTime: string;
  weeklyEnabled: boolean;
  weeklyWeekday: number;
  weeklyTime: string;
  prepEnabled: boolean;
  prepMinutes: string;
  watchConflicts: boolean;
  followUpAfterMeetings: boolean;
  timezone: string;
}

function fromSettings(s: BriefingSettings): BriefingForm {
  return {
    morningEnabled: s.morningBriefing.enabled,
    morningTime: s.morningBriefing.time,
    endOfDayEnabled: s.endOfDay.enabled,
    endOfDayTime: s.endOfDay.time,
    weeklyEnabled: s.weeklyReview.enabled,
    weeklyWeekday: s.weeklyReview.weekday,
    weeklyTime: s.weeklyReview.time,
    prepEnabled: s.meetingPrep.enabled,
    prepMinutes: String(s.meetingPrep.minutesBefore),
    watchConflicts: s.watchConflicts,
    followUpAfterMeetings: s.followUpAfterMeetings,
    timezone: s.timezone,
  };
}

function toSettings(f: BriefingForm): BriefingSettings {
  return {
    morningBriefing: { enabled: f.morningEnabled, time: f.morningTime },
    endOfDay: { enabled: f.endOfDayEnabled, time: f.endOfDayTime },
    weeklyReview: { enabled: f.weeklyEnabled, weekday: f.weeklyWeekday, time: f.weeklyTime },
    meetingPrep: { enabled: f.prepEnabled, minutesBefore: parseInt(f.prepMinutes, 10) },
    watchConflicts: f.watchConflicts,
    followUpAfterMeetings: f.followUpAfterMeetings,
    timezone: f.timezone.trim(),
  };
}

export function BriefingsSection() {
  const [form, setForm] = useState<BriefingForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(() => {
    briefingsApi.get()
      .then((r) => { setForm(fromSettings(r.settings)); setError(null); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);
  const set = <K extends keyof BriefingForm>(key: K, value: BriefingForm[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
    setSaved(false);
  };
  const minutes = form ? parseInt(form.prepMinutes, 10) : NaN;
  const minutesValid = Number.isInteger(minutes) && minutes >= 5 && minutes <= 240;
  const save = () => {
    if (!form || !minutesValid) return;
    briefingsApi.set(toSettings(form))
      .then(() => setSaved(true))
      .catch((e: Error) => setError(e.message));
  };
  const useMyTimezone = () => set('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  return (
    <Section title="Briefings" error={error} onRetry={load}>
      {form === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <div className="cfg-card obj-scan">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Morning briefing</div>
            </div>
            <Switch on={form.morningEnabled} onChange={(v) => set('morningEnabled', v)} label="Morning briefing" />
            <input className="text-input obj-scan__interval" type="time" value={form.morningTime} onChange={(e) => set('morningTime', e.target.value)} aria-label="Morning briefing time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">End-of-day summary</div>
            </div>
            <Switch on={form.endOfDayEnabled} onChange={(v) => set('endOfDayEnabled', v)} label="End-of-day summary" />
            <input className="text-input obj-scan__interval" type="time" value={form.endOfDayTime} onChange={(e) => set('endOfDayTime', e.target.value)} aria-label="End-of-day summary time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Weekly review</div>
            </div>
            <Switch on={form.weeklyEnabled} onChange={(v) => set('weeklyEnabled', v)} label="Weekly review" />
            <select className="text-input obj-scan__interval" value={form.weeklyWeekday} onChange={(e) => set('weeklyWeekday', Number(e.target.value))} aria-label="Weekly review weekday">
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
            <input className="text-input obj-scan__interval" type="time" value={form.weeklyTime} onChange={(e) => set('weeklyTime', e.target.value)} aria-label="Weekly review time" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Meeting prep</div>
              <div className="cfg-row__sub">Minutes before, 5 to 240.</div>
            </div>
            <Switch on={form.prepEnabled} onChange={(v) => set('prepEnabled', v)} label="Meeting prep" />
            <input className="text-input obj-scan__interval" type="number" min={5} max={240} step={1} value={form.prepMinutes} onChange={(e) => set('prepMinutes', e.target.value)} aria-label="Meeting prep minutes before" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Watch for calendar conflicts</div>
            </div>
            <Switch on={form.watchConflicts} onChange={(v) => set('watchConflicts', v)} label="Watch for calendar conflicts" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Follow up after recorded meetings</div>
            </div>
            <Switch on={form.followUpAfterMeetings} onChange={(v) => set('followUpAfterMeetings', v)} label="Follow up after recorded meetings" />
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Timezone</div>
            </div>
            <input className="text-input" value={form.timezone} onChange={(e) => set('timezone', e.target.value)} aria-label="Timezone" />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={useMyTimezone}>Use mine</button>
          </div>
        </div>
      )}
      {form !== null && (
        <div className="cfg-editor__actions">
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={save} disabled={!minutesValid}>{saved ? 'Saved' : 'Save'}</button>
        </div>
      )}
    </Section>
  );
}