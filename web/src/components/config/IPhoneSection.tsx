import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import { ApiError, req } from '../../lib/api';
import { ConfirmButton, shortDate } from './ui';
import { PageHead } from './AppSettings';

interface PairCode { url: string; code: string; expiresAt: number }
interface PairedDevice { id: string; name: string; createdAt: number }

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ }
  };
  return <button type="button" className="cfg-btn cfg-btn--secondary" onClick={copy} aria-label={`Copy ${label}`} title={copied ? 'Copied' : 'Copy'}>{copied ? 'Copied' : 'Copy'}</button>;
}

function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const QUIET_ZONE = 4;

function PairingQR({ pair }: { pair: PairCode }) {
  const qr = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(JSON.stringify({ url: pair.url, code: pair.code }));
    q.make();
    return q;
  }, [pair.url, pair.code]);
  const count = qr.getModuleCount();
  const size = count + QUIET_ZONE * 2;
  const cells = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) cells.push(<rect key={`${row}-${col}`} x={col + QUIET_ZONE} y={row + QUIET_ZONE} width={1} height={1} fill="#000000" />);
    }
  }
  return (
    <svg className="cfg-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Pairing QR code" shapeRendering="crispEdges">
      <rect x={0} y={0} width={size} height={size} fill="#FFFFFF" />
      {cells}
    </svg>
  );
}

export function IPhoneSection() {
  const [pair, setPair] = useState<PairCode | null>(null);
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [devices, setDevices] = useState<PairedDevice[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  /** Device ids that existed when the current pairing code was issued: a device beyond these is the new one.
   *  Kept in a ref so the poll effect reads the current baseline, not a stale closure value. */
  const knownIds = useRef<Set<string>>(new Set());
  /** True once the device list was loaded while the current pairing code was up: the next poll can compare. */
  const baselineSet = useRef(false);

  const loadDevices = useCallback(() => {
    setLoadFailed(false);
    req<{ devices: PairedDevice[] }>('GET', '/devices')
      .then((r) => setDevices(r.devices))
      .catch(() => setLoadFailed(true));
  }, []);
  useEffect(() => { loadDevices(); }, [loadDevices]);

  useEffect(() => {
    if (!pair) return;
    // The phone pairs on its own: watch for a device that was not here when the code appeared.
    const t = setInterval(() => {
      req<{ devices: PairedDevice[] }>('GET', '/devices')
        .then((r) => {
          setDevices(r.devices);
          setLoadFailed(false);
          // The list was not loaded when the code was issued: the first poll only records the baseline.
          if (!baselineSet.current) {
            knownIds.current = new Set(r.devices.map((d) => d.id));
            baselineSet.current = true;
            return;
          }
          if (r.devices.some((d) => !knownIds.current.has(d.id))) setPair(null);
        })
        .catch(() => { /* the countdown below still expires the code */ });
    }, 3000);
    return () => clearInterval(t);
  }, [pair]);

  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (pair.expiresAt <= n) setPair(null);
    }, 1000);
    return () => clearInterval(t);
  }, [pair]);

  const connect = async () => {
    setPairing(true); setPairError(null);
    try {
      if (devices) {
        knownIds.current = new Set(devices.map((d) => d.id));
        baselineSet.current = true;
      } else {
        // The list is not loaded (or failed): take the baseline from the first successful poll instead.
        knownIds.current = new Set();
        baselineSet.current = false;
      }
      setPair(await req<PairCode>('POST', '/devices/codes'));
    }
    catch (e) { setPairError(e instanceof ApiError ? e.message : 'Could not start pairing. Try again.'); }
    finally { setPairing(false); }
  };

  const revoke = async (id: string) => {
    setRevokeError(null);
    try { await req<unknown>('DELETE', `/devices/${encodeURIComponent(id)}`); }
    catch (e) { setRevokeError(e instanceof ApiError ? e.message : 'Could not revoke the device. Try again.'); }
    finally { loadDevices(); }
  };

  return (
    <>
      <PageHead title="iPhone" sub="Pair your iPhone to use taskbot on it." />
      <section className="cfg-section">
        <div className="cfg-card">
          {!pair ? (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">Connect iPhone</div>
                <div className="cfg-row__sub">Scan a QR code with the taskbot iPhone app to link it.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={pairing} onClick={connect}>{pairing ? 'Working…' : 'Connect iPhone'}</button>
            </div>
          ) : (
            <>
              <PairingQR pair={pair} />
              <div className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__sub">Server URL</div>
                  <div className="cfg-row__title cfg-row__title--wrap">{pair.url}</div>
                </div>
                <CopyButton text={pair.url} label="server URL" />
              </div>
              <div className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__sub">Pairing code</div>
                  <div className="cfg-row__title cfg-row__title--wrap">{pair.code}</div>
                </div>
                <CopyButton text={pair.code} label="pairing code" />
              </div>
              <div className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__sub">Expires in {countdown(pair.expiresAt - now)}</div>
                </div>
              </div>
            </>
          )}
          {pairError && <div className="cfg-error cfg-error--inset">{pairError}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Paired devices</div>
        {revokeError && <div className="cfg-error cfg-error--inset">{revokeError}</div>}
        <div className="cfg-card">
          {loadFailed ? (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__sub">Couldn’t load paired devices.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={loadDevices}>Retry</button>
            </div>
          ) : devices === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : devices.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No devices yet.</div>
          ) : devices.map((d) => (
            <div key={d.id} className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{d.name}</div>
                <div className="cfg-row__sub">Added {shortDate(d.createdAt)}</div>
              </div>
              <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Revoke" onConfirm={() => revoke(d.id)}>Revoke</ConfirmButton>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}