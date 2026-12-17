import { useCallback, useEffect, useState } from 'react';
import type { PermissionRule } from '@shared/types';
import { permissionsApi } from './api';
import { ConfirmButton, Field } from '../config/ui';
import { Section } from './ObjectivesSection';
import { humanizeTool } from './toolText';

type Mode = PermissionRule['mode'];

/** Account, then recipient, then action, then the technical identifier last — a person should recognise the rule before seeing a slug. */
function ruleTitle(r: { slug: string; account: string; recipient: string }): string {
  const h = humanizeTool(r.slug);
  const account = r.account && r.account !== '*' ? ` · ${r.account}` : h.account ? ` · ${h.account}` : '';
  const recipient = r.recipient && r.recipient !== '*' ? ` → ${r.recipient}` : '';
  const action = h.action ? ` · ${h.action}` : '';
  return `${h.app}${account}${action}${recipient}`;
}

function ruleModeLabel(r: PermissionRule): string {
  const base = r.mode === 'always_allow' ? 'Always allowed' : r.mode === 'needs_approval' ? 'Asks first' : 'Never allowed';
  return r.unattended ? `${base} · also applies when taskbot works on its own` : base;
}

export function StandingPermissions({ title = 'Standing permissions', error: errorProp = null, onRetry, embedded = false }: { title?: string; error?: string | null; onRetry: () => void; embedded?: boolean }) {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(errorProp);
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
  return embedded ? (
    <>
      {error && <div className="cfg-error cfg-error--small obj-section__error">{error}<button type="button" className="link-btn link-btn--small" onClick={onRetry}>Retry</button></div>}
      {rules === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : rules.length === 0 ? (
        <div className="cfg-empty cfg-empty--flat">No standing permissions yet.</div>
      ) : (
        <div className="cfg-card">
          {rules.map((r) => (
            <div className="cfg-row" key={r.id}>
              <div className="cfg-row__text">
                <div className="cfg-row__title">{ruleTitle(r)}</div>
                <div className="cfg-row__sub">
                  {ruleModeLabel(r)} · <code className="cfg-code">{r.slug}</code>
                </div>
              </div>
              <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Delete rule" title="Delete this rule" onConfirm={() => remove(r.id)}>Delete</ConfirmButton>
            </div>
          ))}
        </div>
      )}
      <AddRuleForm slug={slug} setSlug={setSlug} account={account} setAccount={setAccount} recipient={recipient} setRecipient={setRecipient} mode={mode} setMode={setMode} unattended={unattended} setUnattended={setUnattended} add={add} alwaysAllowInvalid={alwaysAllowInvalid} formError={formError} />
    </>
  ) : (
    <Section title={title} error={error} onRetry={onRetry}>
      {rules === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : rules.length === 0 ? (
        <div className="cfg-empty cfg-empty--flat">No standing permissions yet.</div>
      ) : (
        <div className="cfg-card">
          {rules.map((r) => (
            <div className="cfg-row" key={r.id}>
              <div className="cfg-row__text">
                <div className="cfg-row__title">{ruleTitle(r)}</div>
                <div className="cfg-row__sub">
                  {ruleModeLabel(r)} · <code className="cfg-code">{r.slug}</code>
                </div>
              </div>
              <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Delete rule" title="Delete this rule" onConfirm={() => remove(r.id)}>Delete</ConfirmButton>
            </div>
          ))}
        </div>
      )}
      <AddRuleForm slug={slug} setSlug={setSlug} account={account} setAccount={setAccount} recipient={recipient} setRecipient={setRecipient} mode={mode} setMode={setMode} unattended={unattended} setUnattended={setUnattended} add={add} alwaysAllowInvalid={alwaysAllowInvalid} formError={formError} />
    </Section>
  );
}

function AddRuleForm(props: {
  slug: string; setSlug: (v: string) => void;
  account: string; setAccount: (v: string) => void;
  recipient: string; setRecipient: (v: string) => void;
  mode: Mode; setMode: (v: Mode) => void;
  unattended: boolean; setUnattended: (v: boolean) => void;
  add: () => void; alwaysAllowInvalid: boolean; formError: string | null;
}) {
  const { slug, setSlug, account, setAccount, recipient, setRecipient, mode, setMode, unattended, setUnattended, add, alwaysAllowInvalid, formError } = props;
  return (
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
          <span>Also allow when taskbot works on its own</span>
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
  );
}
