import { useCallback, useEffect, useState } from 'react';
import { scannerApi } from './api';
import { Section } from './ObjectivesSection';

export function ScannerSection({ embedded = false, reloadKey = 0 }: { embedded?: boolean; reloadKey?: number }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [intervalMin, setIntervalMin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    scannerApi.get()
      .then((r) => { setEnabled(r.enabled); setIntervalMin(String(r.intervalMin)); setError(null); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load, reloadKey]);
  const num = parseInt(intervalMin, 10);
  const valid = Number.isInteger(num) && num >= 15 && num <= 1440;
  const save = () => {
    if (!valid || enabled === null) return;
    scannerApi.set({ enabled, intervalMin: num })
      .then(() => { setSaved(true); setScanMsg(null); })
      .catch((e: Error) => setError(e.message));
  };
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);
  const setScannerEnabled = (v: boolean) => {
    setEnabled(v);
    scannerApi.set({ enabled: v, intervalMin: valid ? num : 60 })
      .then((r) => { setIntervalMin(String(r.intervalMin)); setError(null); })
      .catch((e: Error) => { setEnabled(!v); setError(e.message); });
  };
  const scanNow = () => {
    scannerApi.now()
      .then((r) => setScanMsg(r.started ? 'Started' : 'Nothing started (paused, busy, or no connected apps)'))
      .catch((e: Error) => setScanMsg(e.message));
  };
  if (embedded) return (
    <section className="cfg-section">
      <div className="cfg-section__label">Scans</div>
      {enabled === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <div className="cfg-card obj-scan">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Scan on a schedule</div>
              <div className="cfg-row__sub">Taskbot looks across connected apps and files on its own for what it finds under "Needs you".</div>
            </div>
            <button type="button" role="switch" aria-checked={enabled} aria-label="Scan on a schedule" className={`toggle${enabled ? ' is-on' : ''}`} onClick={() => setScannerEnabled(!enabled)}>
              <span className="toggle__knob" />
            </button>
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Interval (minutes)</div>
              <div className="cfg-row__sub">Between 15 and 1440.</div>
            </div>
            <input className="text-input obj-scan__interval" type="number" min={15} max={1440} step={1} value={intervalMin} onChange={(e) => { setIntervalMin(e.target.value); setSaved(false); }} aria-label="Scan interval in minutes" />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={save} disabled={!valid}>{saved ? 'Saved' : 'Save'}</button>
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Scan now</div>
              {scanMsg && <div className="cfg-row__sub">{scanMsg}</div>}
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={scanNow}>Scan now</button>
          </div>
        </div>
      )}
      {error && <div className="cfg-error cfg-error--small">{error}</div>}
    </section>
  );
  return (
    <Section title="Proactive scan" error={error} onRetry={load}>
      {enabled === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <div className="cfg-card obj-scan">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Scan on a schedule</div>
              <div className="cfg-row__sub">Taskbot looks across connected apps and files on its own for what it finds under "Needs you".</div>
            </div>
            <button type="button" role="switch" aria-checked={enabled} aria-label="Scan on a schedule" className={`toggle${enabled ? ' is-on' : ''}`} onClick={() => setScannerEnabled(!enabled)}>
              <span className="toggle__knob" />
            </button>
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Interval (minutes)</div>
              <div className="cfg-row__sub">Between 15 and 1440.</div>
            </div>
            <input className="text-input obj-scan__interval" type="number" min={15} max={1440} step={1} value={intervalMin} onChange={(e) => { setIntervalMin(e.target.value); setSaved(false); }} aria-label="Scan interval in minutes" />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={save} disabled={!valid}>{saved ? 'Saved' : 'Save'}</button>
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Scan now</div>
              {scanMsg && <div className="cfg-row__sub">{scanMsg}</div>}
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={scanNow}>Scan now</button>
          </div>
        </div>
      )}
    </Section>
  );
}
