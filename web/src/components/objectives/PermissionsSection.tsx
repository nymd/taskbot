import { useCallback, useEffect, useState } from 'react';
import type { PermissionRule } from '@shared/types';
import { permissionsApi } from './api';
import { ConfirmButton, Field } from '../config/ui';
import { Section } from './ObjectivesSection';

type Mode = PermissionRule['mode'];

export function PermissionsSection() {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [slug, setSlug] = useState('');
  const [account, setAccount] = useState('*');
  const [recipient, setRecipient] = useState('*');
  const [mode, setMode] = useState<Mode>('needs_approval');
  const [unattended, setUnattended] = useState(false);
  const load = useCallback(() => {
    permissionsApi.list()
      .then((r) => { setRules(r.rules); setError(null); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const add = () => {
    setFormError(null);
    permissionsApi.add({ slug: slug.trim(), account: account.trim() || '*', recipient: recipient.trim() || '*', mode, unattended: mode === 'always_allow' && unattended })
      .then(() => { setSlug(''); setAccount('*'); setRecipient('*'); setMode('needs_approval'); setUnattended(false); load(); })
      .catch((e: Error) => setFormError(e.message));
  };
  const remove = (id: string) => {
    setFormError(null);
    return permissionsApi.remove(id).then(load).catch((e: Error) => setFormError(e.message));
  };
  const alwaysAllowInvalid = mode === 'always_allow' && (
    (() => {
      const r = recipient.trim();
      if (r === '' || r === '*') return true;
      if (slug.includes('*')) return true;
      if (slug.trim().toUpperCase().startsWith('COMPOSIO')) return true;
      return false;
    })()
  );
  return (
    <Section title="Standing permissions" error={error} onRetry={load}>
      {rules === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : rules.length === 0 ? (
        <div className="cfg-empty cfg-empty--flat">No standing permissions yet.</div>
      ) : (
        <div className="cfg-card">
          {rules.map((r) => (
            <div className="cfg-row" key={r.id}>
              <div className="cfg-row__text">
                <div className="cfg-row__title">{r.slug}</div>
                <div className="cfg-row__sub">
                  {r.account} → {r.recipient} · {r.mode === 'always_allow' ? 'Always allow' : r.mode === 'needs_approval' ? 'Ask first' : 'Blocked'}{r.unattended ? ' · also when working on its own' : ''}
                </div>
              </div>
              <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Delete rule" title="Delete this rule" onConfirm={() => remove(r.id)}>Delete</ConfirmButton>
            </div>
          ))}
        </div>
      )}
      <div className="cfg-editor obj-add">
        <div className="obj-add__title">Add a rule</div>
        <div className="obj-add__grid">
          <Field label="Tool slug" htmlFor="obj-perm-slug" hint="Email sending is off; agents draft instead.">
            <input id="obj-perm-slug" className="text-input" placeholder="GOOGLECALENDAR_CREATE_EVENT" value={slug} onChange={(e) => setSlug(e.target.value)} />
          </Field>
          <Field label="Account" htmlFor="obj-perm-account">
            <input id="obj-perm-account" className="text-input" value={account} onChange={(e) => setAccount(e.target.value)} />
          </Field>
          <Field label="Recipient" htmlFor="obj-perm-recipient">
            <input id="obj-perm-recipient" className="text-input" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
          </Field>
          <Field label="Mode" htmlFor="obj-perm-mode">
            <select id="obj-perm-mode" className="text-input" value={mode} onChange={(e) => { setMode(e.target.value as Mode); if (e.target.value !== 'always_allow') setUnattended(false); }}>
              <option value="needs_approval">Ask first</option>
              <option value="always_allow">Always allow</option>
              <option value="blocked">Block</option>
            </select>
          </Field>
        </div>
        {mode === 'always_allow' && (
          <label className="obj-add__check">
            <input type="checkbox" checked={unattended} onChange={(e) => setUnattended(e.target.checked)} />
            <span>Also allow when grokbot works on its own</span>
          </label>
        )}
        {mode === 'always_allow' && (
          <div className="cfg-empty cfg-empty--flat">Always allow needs a full tool name (no *) and one specific recipient, e.g. alice@example.com.</div>
        )}
        {formError && <div className="cfg-error cfg-error--small">{formError}</div>}
        <div className="cfg-editor__actions">
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={add} disabled={!slug.trim() || alwaysAllowInvalid}>Add rule</button>
        </div>
      </div>
    </Section>
  );
}
