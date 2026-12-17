import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AppAccount, AppGroup, Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { api, openPopup, type AppsResponse } from '../../lib/api';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { ToolkitLogo } from '../ToolkitLogo';
import { Modal } from './Modal';

const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bAi\b/g, 'AI').replace(/\bCrm\b/g, 'CRM').replace(/\bSeo\b/g, 'SEO').replace(/\bIt\b/g, 'IT').replace(/\bHr\b/g, 'HR').replace(/\bSms\b/g, 'SMS').replace(/\bUrl\b/g, 'URL').replace(/\bOcr\b/g, 'OCR');
const pillLabel = (cat: string, groups: AppGroup[]) => groups.find((g) => g.id === cat)?.label ?? titleCase(cat);

type View = { kind: 'all' } | { kind: 'category'; category: string } | { kind: 'connected' };

const normalizeAlias = (s: string) => s.trim().toLowerCase();

export function AccountLine({ account, slug, onChanged, variant = 'modal', appName = 'this app' }: { account: AppAccount; slug: string; onChanged: () => void; variant?: 'modal' | 'settings'; appName?: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [busy, setBusy] = useState<'rename' | 'reconnect' | 'disconnect' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const p = variant === 'settings' ? 'cfg-accounts' : 'app-accounts';
  const label = account.alias ?? account.displayName ?? 'Unnamed account';

  const startRename = () => { setDraft(account.alias ?? ''); setEditing(true); setError(null); };
  const saveRename = async () => {
    const alias = normalizeAlias(draft);
    setEditing(false);
    if (alias === (account.alias ?? '')) return;
    setBusy('rename'); setError(null);
    try { await api.renameAccount(slug, account.id, alias); onChanged(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };
  const cancelRename = () => { if (busy === 'rename') return; setEditing(false); setError(null); };
  const reconnect = async () => {
    setBusy('reconnect'); setError(null);
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.reconnectAccount(slug, account.id);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      onChanged();
      setBusy(null);
    } catch (e) {
      popup?.close();
      setError((e as Error).message || 'Couldn’t start the reconnect');
      setBusy(null);
    }
  };
  const disconnect = async () => {
    if (!confirming) { setConfirming(true); return; }
    setBusy('disconnect'); setError(null);
    try { await api.disconnectAccount(slug, account.id); setConfirming(false); onChanged(); }
    catch (e) { setError((e as Error).message); setBusy(null); setConfirming(false); }
  };
  const expired = account.status === 'EXPIRED';

  return (
    <div className={`${p}__line`}>
      <span className={`${p}__label`}>{label}</span>
      {account.alias && account.displayName && <span className={`${p}__display`}>{account.displayName}</span>}
      {expired && <span className={`${p}__badge`}>Expired</span>}
      {error && <span className={`${p}__error`}>{error}</span>}
      <span className={`${p}__actions`}>
        {expired && (
          <button type="button" className={`${p}__act`} title={`Reconnect ${label} on ${appName}`} disabled={busy !== null} onClick={reconnect}>{busy === 'reconnect' ? 'Opening…' : 'Reconnect'}</button>
        )}
        <button type="button" className={`${p}__act`} aria-expanded={controlsOpen} aria-label={`Account options for ${label} on ${appName}`} onClick={() => setControlsOpen((o) => !o)}>
          {controlsOpen ? 'Hide account options' : 'Account options'}
        </button>
        {controlsOpen && (
          <>
            {editing ? (
              <input
                className={`${p}__input`}
                value={draft}
                autoFocus
                placeholder="work"
                maxLength={32}
                disabled={busy !== null}
                onChange={(e) => setDraft(normalizeAlias(e.target.value))}
                onKeyDown={(e) => { if (e.key === 'Enter') saveRename(); if (e.key === 'Escape') cancelRename(); }}
                onBlur={cancelRename}
              />
            ) : (
              <button type="button" className={`${p}__act`} disabled={busy !== null} onClick={startRename}>Rename</button>
            )}
            <button type="button" className={`${p}__act ${p}__act--danger${confirming ? ' is-confirm' : ''}`} disabled={busy !== null} onClick={disconnect} onMouseLeave={() => setConfirming(false)} aria-label={confirming ? `Confirm disconnecting ${label} from ${appName}` : `Disconnect ${label} from ${appName}`}>
              {busy === 'disconnect' ? 'Working…' : confirming ? `Disconnect ${label}?` : 'Disconnect'}
            </button>
          </>
        )}
      </span>
    </div>
  );
}

function AppRow({ app, onChanged }: { app: Toolkit; onChanged: () => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'waiting'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  useEffect(() => { setState('idle'); }, [app.connected]);

  const connect = async () => {
    setState('busy'); setError(null);
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(app.slug);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setState('waiting');
    } catch (e) {
      popup?.close();
      setError((e as Error).message || 'Couldn’t start the connection');
      setState('idle');
    }
  };
  const addAccount = async () => {
    const label = normalizeAlias(newLabel);
    setState('busy'); setError(null);
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(app.slug, undefined, undefined, label);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setAddOpen(false); setNewLabel('');
      setState('waiting');
    } catch (e) {
      popup?.close();
      setError((e as Error).message || 'Couldn’t start the connection');
      setState('idle');
    }
  };

  const accounts = app.accounts ?? [];
  return (
    <div className={`app-row${accounts.length ? ' has-accounts' : ''}`} title={app.description}>
      <ToolkitLogo name={app.name} logo={app.logo} />
      <span className="app-row__text">
        <span className="app-row__name">{app.name}</span>
        {error ? <span className="app-row__error">{error}</span> : app.description && <span className="app-row__desc">{app.description}</span>}
        {accounts.length > 0 && (
          <span className="app-accounts">
            {accounts.map((acc) => (
              <AccountLine key={acc.id} account={acc} slug={app.slug} onChanged={onChanged} appName={app.name} />
            ))}
            <span className="app-accounts__add">
              <button type="button" className="app-accounts__add-label" disabled={state === 'busy'} onClick={() => setAddOpen((o) => !o)}>Add another account</button>
              {addOpen && (
                <span className="app-accounts__add-row">
                  <input
                    className="app-accounts__input"
                    value={newLabel}
                    autoFocus
                    placeholder="work"
                    maxLength={32}
                    disabled={state === 'busy'}
                    onChange={(e) => setNewLabel(normalizeAlias(e.target.value))}
                    onKeyDown={(e) => { if (e.key === 'Enter') addAccount(); if (e.key === 'Escape') setAddOpen(false); }}
                  />
                  <button type="button" className="app-accounts__add-btn" disabled={state === 'busy'} onClick={addAccount}>Connect</button>
                </span>
              )}
            </span>
          </span>
        )}
      </span>
      {accounts.length > 0 ? null : app.connected ? (
        <span className="app-row__connected is-static"><Icon name="check" size={12} opacity={0.56} />Connected</span>
      ) : app.noAuth ? (
        <span className="app-row__connected is-static"><Icon name="check" size={12} opacity={0.56} />Built in</span>
      ) : (
        <button type="button" className="app-row__connect" onClick={connect} disabled={state === 'busy'}>
          {state === 'busy' ? 'Opening…' : state === 'waiting' ? 'Waiting…' : 'Connect'}
        </button>
      )}
    </div>
  );
}

function Grid({ apps, onChanged }: { apps: Toolkit[]; onChanged: () => void }) {
  return (
    <div className="app-grid">
      {apps.map((a) => <AppRow key={a.slug} app={a} onChanged={onChanged} />)}
    </div>
  );
}

function Section({ title, apps, onViewAll, onChanged }: { title: string; apps: Toolkit[]; onViewAll?: () => void; onChanged: () => void }) {
  if (!apps.length) return null;
  return (
    <section className="apps-section">
      <div className="apps-section__head">
        <span className="apps-section__title">{title}</span>
        {onViewAll && <button type="button" className="link-btn link-btn--small" onClick={onViewAll}>View all</button>}
      </div>
      <Grid apps={apps} onChanged={onChanged} />
    </section>
  );
}

export function ConnectAppsModal() {
  const setModal = useStore((s) => s.setModal);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const primary = useStore((s) => s.bots.find((b) => b.isPrimary));
  const close = useCallback(() => setModal(null), [setModal]);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [data, setData] = useState<AppsResponse | null>(null);
  const [connectedApps, setConnectedApps] = useState<Toolkit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [bump, setBump] = useState(0);
  const refresh = useCallback(() => setBump((n) => n + 1), []);

  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 200); return () => clearTimeout(t); }, [search]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    const category = view.kind === 'category' ? view.category : '';
    api.apps(debounced, category)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [debounced, view, connectionsVersion, bump]);

  // Connected list (for the header chip and the Connected view): resolve the connected slugs to full entries.
  useEffect(() => {
    if (!data) return;
    if (data.connectedApps) { setConnectedApps(data.connectedApps); return; }
    const missing = data.connected.filter((s) => !data.apps.some((a) => a.slug === s));
    if (!missing.length) { setConnectedApps(data.apps.filter((a) => a.connected)); return; }
    let alive = true;
    Promise.all(data.connected.map((s) => api.apps(s).then((r) => r.apps.find((a) => a.slug === s)).catch(() => undefined)))
      .then((list) => { if (alive) setConnectedApps(list.filter((a): a is Toolkit => !!a)); });
    return () => { alive = false; };
  }, [data]);

  // Refresh after the OAuth popup reports back.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => { if ((e.data as { type?: string })?.type === 'taskbot-connected') refresh(); };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [refresh]);

  const apps = data?.apps ?? [];
  const searching = debounced.length > 0;
  const groups = data?.groups ?? [];
  const pills = useMemo(() => groups.map((g) => ({ label: g.label, category: g.id })), [groups]);
  const moreCategories = useMemo(() => (data?.categories ?? []).filter((c) => !groups.some((g) => g.id === c)), [data?.categories, groups]);
  const activeCategory = view.kind === 'category' ? view.category : null;
  const moreActive = activeCategory !== null && !groups.some((g) => g.id === activeCategory);

  let body: React.ReactNode;
  if (error) body = <div className="apps-empty">Couldn’t load apps. {error}</div>;
  else if (!data && loading) body = <div className="apps-empty">Loading apps…</div>;
  else if (view.kind === 'connected') body = connectedApps.length ? <Section title="Connected" apps={connectedApps} onChanged={refresh} /> : <div className="apps-empty">No apps connected yet.</div>;
  else if (searching || view.kind === 'category') {
    body = apps.length ? (
      <Section title={searching ? `Results${activeCategory ? ` in ${pillLabel(activeCategory, groups)}` : ''}` : pillLabel(activeCategory!, groups)} apps={apps} onChanged={refresh} />
    ) : <div className="apps-empty">No apps match “{debounced}”.</div>;
  } else {
    body = groups.length ? (
      <>
        {groups.map((g) => {
          const list = g.slugs.map((s) => apps.find((a) => a.slug === s)).filter((a): a is Toolkit => !!a);
          return <Section key={g.id} title={g.label} apps={list.slice(0, 4)} onViewAll={list.length > 4 ? () => setView({ kind: 'category', category: g.id }) : undefined} onChanged={refresh} />;
        })}
      </>
    ) : (
      <Section title="Popular" apps={apps.slice(0, 12)} onChanged={refresh} />
    );
  }

  const connectedCount = data?.connected.length ?? 0;

  return (
    <Modal onClose={close} className="apps-modal" label="Connect Apps">
      <button type="button" className="modal__close apps-modal__close" onClick={close} aria-label="Close"><Icon name="close" size={16} opacity={0.68} /></button>
      <div className="apps-modal__head">
        <div className="apps-modal__titlerow">
          <span className="apps-modal__title">Connect Apps</span>
          <button type="button" className={`apps-modal__connected${view.kind === 'connected' ? ' is-active' : ''}`} onClick={() => setView(view.kind === 'connected' ? { kind: 'all' } : { kind: 'connected' })}>
            {connectedApps.length > 0 && (
              <span className="apps-modal__connected-logos">
                {connectedApps.slice(0, 4).map((a) => a.logo ? <img key={a.slug} src={a.logo} alt="" /> : null)}
              </span>
            )}
            <span>{connectedCount} connected</span>
            <Icon name="chev_right" size={12} opacity={0.56} />
          </button>
        </div>
        <div className="apps-modal__controls">
          <div className="apps-modal__searchrow">
            <label className="pill-input">
              <Icon name="search" size={14} opacity={0.56} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search apps and skills" aria-label="Search apps" />
            </label>
            <button type="button" className="pill-chip" title="Bot templates are coming soon" disabled>
              {primary && <BotAvatarFor bot={primary} size={22} />}
              <span>Bot templates</span>
              <Icon name="share" size={12} opacity={0.56} />
            </button>
          </div>
          <div className="cat-pills">
            <button type="button" className={`cat-pill${view.kind === 'all' ? ' is-active' : ''}`} onClick={() => setView({ kind: 'all' })}>All</button>
            {pills.map((p) => (
              <button key={p.category} type="button" className={`cat-pill${activeCategory === p.category ? ' is-active' : ''}`} onClick={() => setView({ kind: 'category', category: p.category })}>{p.label}</button>
            ))}
            <span className="cat-pill-anchor">
              <button type="button" className={`cat-pill${moreActive ? ' is-active' : ''}`} onClick={() => setMore(!more)} aria-expanded={more}>
                {moreActive ? pillLabel(activeCategory!, groups) : 'More'}
                <Icon name="chev_down" size={10} opacity={0.66} />
              </button>
              {more && (
                <Menu onClose={() => setMore(false)} items={moreCategories.map((c) => ({ label: titleCase(c), onSelect: () => setView({ kind: 'category', category: c }) }))} />
              )}
            </span>
          </div>
        </div>
      </div>
      <div className={`apps-modal__body${loading ? ' is-loading' : ''}`}>{body}</div>
    </Modal>
  );
}
