import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi, type ComputerDetails } from '../../lib/configApi';
import { dropPushSubscription } from '../../lib/pushLogout';
import { relativeShort } from '../../lib/time';
import { useConfigUI, type AppSection, type Theme } from '../../configStore';
import { useStore } from '../../store';
import { computerStatusText } from '../DetailsPanel';
import { AccountLine } from '../modals/ConnectAppsModal';
import { StandingPermissions } from '../objectives/PermissionsSection';
import { humanizeTool } from '../objectives/toolText';
import { AutonomySection, BackgroundLimits } from '../objectives/AutonomySection';
import { BriefingsSection } from '../briefings/BriefingsSection';
import { ScannerSection } from '../objectives/ScannerSection';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { Glyph } from './glyphs';
import { ConfirmButton } from './ui';
import { IPhoneSection } from './IPhoneSection';

const SECTIONS: { id: AppSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'computer', label: 'Computer' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'apps', label: 'Connected apps' },
  { id: 'proactive', label: 'Proactive work' },
  { id: 'iphone', label: 'iPhone' },
  { id: 'account', label: 'Account' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-root')) { e.preventDefault(); close(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!section) return null;
  return createPortal(
    <div className="app-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="app-settings__nav">
        <button type="button" className="app-settings__back" onClick={close}><Glyph name="arrow_left" size={14} /> Back to Bots</button>
        <div className="app-settings__heading">Settings</div>
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" className={`cfg-nav__item${section === s.id ? ' is-active' : ''}`} onClick={() => open(s.id)} aria-current={section === s.id || undefined}>
            {s.label}
          </button>
        ))}
      </aside>
      <div className="app-settings__main">
        <button type="button" className="app-settings__close icon-btn" onClick={close} aria-label="Close settings" title="Close (Esc)"><Icon name="close" opacity={0.8} /></button>
        <div className="app-settings__page">
          {section === 'general' && <GeneralSection />}
          {section === 'computer' && <ComputerSection />}
          {section === 'permissions' && <PermissionsSection />}
          {section === 'apps' && <AppsSection />}
          {section === 'iphone' && <IPhoneSection />}
          {section === 'proactive' && <ProactiveSection />}
          {section === 'account' && <AccountSection />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function PageHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="app-settings__head">
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ThemeTile({ value, label, current, onPick }: { value: Theme; label: string; current: Theme; onPick: (t: Theme) => void }) {
  return (
    <button type="button" role="radio" aria-checked={current === value} className={`theme-tile${current === value ? ' is-active' : ''}`} onClick={() => onPick(value)}>
      <span className={`theme-tile__art is-${value}`} aria-hidden>
        <span className="theme-tile__side" />
        <span className="theme-tile__pane"><i /><i /><b /></span>
      </span>
      <span className="theme-tile__label">{label}</span>
    </button>
  );
}

function GeneralSection() {
  const theme = useConfigUI((s) => s.theme);
  const setTheme = useConfigUI((s) => s.setTheme);
  return (
    <>
      <PageHead title="General" />
      <section className="cfg-section">
        <div className="cfg-section__label">Theme</div>
        <div className="theme-tiles" role="radiogroup" aria-label="Theme">
          <ThemeTile value="system" label="System" current={theme} onPick={setTheme} />
          <ThemeTile value="light" label="Light" current={theme} onPick={setTheme} />
          <ThemeTile value="dark" label="Dark" current={theme} onPick={setTheme} />
        </div>
        <div className="cfg-field__hint">System follows your device’s light or dark setting.</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

function ComputerSection() {
  const computer = useStore((s) => s.computer);
  const bots = useStore((s) => s.bots);
  const [details, setDetails] = useState<ComputerDetails | null>(null);
  const [busy, setBusy] = useState<'wake' | 'sleep' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => { configApi.computerDetails().then(setDetails).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, computer?.status, computer?.screens.length]);

  const status = computer?.status ?? details?.computer.status;
  const running = status === 'running';
  const transitioning = status === 'starting' || status === 'resuming' || status === 'creating' || status === 'suspending';
  const act = async (kind: 'wake' | 'sleep') => {
    setBusy(kind); setNote(null);
    try { kind === 'wake' ? await configApi.wake() : await configApi.sleep(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(null); }
  };
  const byId = new Map(bots.map((b) => [b.id, b]));

  return (
    <>
      <PageHead
        title="Computer"
        sub={computer ? 'Your Bots share the computer they were given, and each Bot works on its own screen.' : 'Your Bots have not been given a computer yet — one is set up for the first Bot that needs one.'}
      />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${running ? 'on' : transitioning ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Bots’ computer · {computerStatusText(computer ?? null)}</div>
              <div className="cfg-row__sub">
                {details ? `Goes to sleep after ${details.hibernation.idleMinutes} idle minutes when nobody is watching. Starts again on its own once a Bot has work.` : 'Checking…'}
              </div>
            </div>
            {running || status === 'suspending' ? (
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!running || !!busy} onClick={() => act('sleep')}>{busy === 'sleep' || status === 'suspending' ? 'Going to sleep…' : 'Sleep'}</button>
            ) : (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={transitioning || !!busy} onClick={() => act('wake')}>{busy === 'wake' || transitioning ? 'Waking…' : 'Wake'}</button>
            )}
          </div>
          {computer?.error && status === 'error' && <div className="cfg-error cfg-error--inset">{computer.error}</div>}
          {note && <div className="cfg-error cfg-error--inset">{note}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Screens in use</div>
        <div className="cfg-card">
          {!details ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : details.screens.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No Bot has used the computer yet.</div>
          ) : details.screens.map((s) => {
            const bot = byId.get(s.botId);
            return (
              <div key={s.botId} className="cfg-row">
                {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{bot?.name ?? 'Removed Bot'}</div>
                  <div className="cfg-row__sub">{screenLabel(s.screenId)} · used {relativeShort(s.lastUsedAt) === 'now' ? 'just now' : `${relativeShort(s.lastUsedAt)}${/^\d/.test(relativeShort(s.lastUsedAt)) ? ' ago' : ''}`}</div>
                </div>
                <ConfirmButton
                  className="cfg-btn cfg-btn--secondary"
                  confirmLabel="Reset screen"
                  disabled={!running}
                  title={running ? 'Closes everything open on this screen' : 'Wake the computer first'}
                  onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                >
                  Reset
                </ConfirmButton>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">Reset closes every window on that Bot’s screen, so it starts clean next time. Up to 4 Bots can have a screen at once.</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function PermissionsSection() {
  const [policies, setPolicies] = useState<{ tool: string; mode: string }[] | null>(null);
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const load = useCallback(() => {
    configApi.policies()
      .then((r) => { setPolicies(r.policies); setPoliciesError(null); })
      .catch((e: Error) => { setPolicies([]); setPoliciesError(e.message); });
  }, []);
  useEffect(() => { load(); }, [load, retry]);
  return (
    <>
      <PageHead title="Permissions" sub="What your Bots may do without asking, in this conversation and when they work on their own." />
      <section className="cfg-section">
        <div className="cfg-section__label">Approved actions</div>
        {policiesError && <div className="cfg-error cfg-error--small">{policiesError}<button type="button" className="link-btn link-btn--small" onClick={() => setRetry((n) => n + 1)}>Retry</button></div>}
        <div className="cfg-card">
          {policies === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : policies.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing here yet. When you choose “Always allow” on an approval, it shows up here.</div>
          ) : policies.map((p) => {
            const h = humanizeTool(p.tool);
            return (
              <div key={p.tool} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{h.app}{h.action ? ` · ${h.action}` : ''}{h.account ? ` · ${h.account} account` : ''}</div>
                  <div className="cfg-row__sub">
                    {p.mode === 'always_allow' ? 'Always allowed for all your Bots' : p.mode === 'blocked' ? 'Never allowed' : 'Asks first'}
                    {p.mode === 'always_allow' && ' · in conversations and routine runs · task threads, delegation and coding shell calls still ask'} · <code className="cfg-code">{p.tool}</code>
                  </div>
                </div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.deletePolicy(p.tool).then(load).catch((e: Error) => setPoliciesError(e.message))}>Ask again</button>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">These rules apply to all your Bots, in conversations and in routine runs. Standing permissions below apply to all your Bots too; a rule set to “also allow when taskbot works on its own” extends approval to runs done with nobody watching.</div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Standing permissions</div>
        <StandingPermissions key={retry} embedded onRetry={() => setRetry((n) => n + 1)} />
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  const load = useCallback(() => { configApi.connectedApps().then((r) => setApps(r.connectedApps ?? [])).catch(() => setApps([])); }, []);
  useEffect(() => { load(); }, [version, load]);
  const openApps = () => { useConfigUI.getState().closeAppSettings(); useStore.getState().setModal('apps'); };
  const connected = (apps ?? []).filter((a) => (a.accounts ?? []).length > 0 || a.connected);
  const accountCount = connected.reduce((n, a) => n + (a.accounts ?? []).filter((acc) => acc.status !== 'EXPIRED').length, 0);
  const expiredCount = connected.reduce((n, a) => n + (a.accounts ?? []).filter((acc) => acc.status === 'EXPIRED').length, 0);
  return (
    <>
      <PageHead title="Connected apps" sub="Apps your Bots can use for you, like email, calendar and docs." />
      <section className="cfg-section">
        <div className="cfg-section__label">Connected accounts</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{apps === null ? 'Checking…' : connected.length === 0 ? 'No apps connected yet' : `${accountCount} account${accountCount === 1 ? '' : 's'} connected across ${connected.length} app${connected.length === 1 ? '' : 's'}`}</div>
              <div className="cfg-row__sub">
                {expiredCount > 0 ? `${expiredCount} account${expiredCount === 1 ? ' needs' : 's need'} reconnecting. ` : ''}
                Bots ask before doing anything that changes data in an app.
              </div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={openApps}>Manage apps</button>
          </div>
          {connected.map((a) => {
            const accounts = a.accounts ?? [];
            return (
              <div key={a.slug} className="cfg-row">
                <ToolkitLogo name={a.name} logo={a.logo} size={28} radius={7} />
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{a.name}</div>
                  {accounts.length > 0 ? (
                    <div className="cfg-accounts">
                      {accounts.map((acc) => (
                        <AccountLine key={acc.id} account={acc} slug={a.slug} onChanged={load} variant="settings" appName={a.name} />
                      ))}
                    </div>
                  ) : (
                    <div className="cfg-row__sub"><span className="cfg-chip">Connected</span>{a.description ? ` · ${a.description}` : ''}</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
      <section className="cfg-section">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={openApps}>Browse apps</button>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function ProactiveSection() {
  const [reload, setReload] = useState(0);
  const retry = useCallback(() => setReload((n) => n + 1), []);
  return (
    <>
      <PageHead title="Proactive work" sub="Scans, briefings and background limits for the work your Bots do on their own." />
      <ScannerSection embedded reloadKey={reload} />
      <BriefingsSection embedded reloadKey={reload} />
      <BackgroundLimits embedded reloadKey={reload} />
      <AutonomySection withActivity={false} reloadKey={reload} />
      <div className="cfg-editor__actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={retry}>Retry</button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------

function AccountSection() {
  const user = useStore((s) => s.user);
  const [busy, setBusy] = useState(false);
  const initials = (user?.name ?? user?.email ?? '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return (
    <>
      <PageHead title="Account" />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className="account__initials">{initials}</span>
            <div className="cfg-row__text">
              <div className="cfg-row__title">{user?.name}</div>
              <div className="cfg-row__sub">{user?.email}</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={async () => { setBusy(true); await dropPushSubscription(); await configApi.logout().catch(() => {}); location.reload(); }}>
              {busy ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
