import { env } from '../env.js';

type Json = Record<string, unknown> | null;

interface LeaseView {
  state?: string;
  model?: string;
  holders?: string[];
  idle_seconds?: number;
  idle_needed?: number;
  busy_reason?: string;
  error?: string;
  last_error?: string;
  lease_models?: Record<string, string>;
}

/** Thrown when the model cannot be obtained and the step should fail. */
export class ModelSwitchFailedError extends Error {}

/** Thrown when the model is on its way but not ready yet; the step should wait and retry. */
export class ModelWaitError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`model not available: ${reason}`);
    this.reason = reason;
  }
}

/** Reserved for callers that need a dedicated "no model" signal. */
export class ModelUnavailableError extends Error {}

type Fetch = typeof fetch;

let httpFetch: Fetch = globalThis.fetch;
let heartbeatMs = 60_000;
let pollMs = 10_000;
let modelsTtlMs = 10_000;

let phase: 'idle' | 'requested' | 'held' = 'idle';
let failures = 0;
let lastReason = '';
let misconfigured = false;
let misconfiguredModel = '';
let parkedCount = 0;
let lastView: LeaseView | null = null;
let lastServed = false;
let modelsCache: { ids: string[]; at: number } | null = null;

let heartbeatTimer: NodeJS.Timeout | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let generation = 0;

let heldListener: (() => void) | null = null;
let reasonListener: ((reason: string) => void) | null = null;

/** True when the lease is configured (URL, token and profile set, not an xAI endpoint). */
function envEnabled(): boolean {
  return !!env.modelLeaseUrl && !!env.modelLeaseToken && !!env.modelLeaseProfile && !env.llmIsXai;
}

/** True when the lease is configured, usable and not known to be misconfigured. */
export function modelLeaseEnabled(): boolean {
  return envEnabled() && !misconfigured;
}

/** Read-only view of the lease phase (tests). */
export function modelLeasePhaseForTests(): 'idle' | 'requested' | 'held' {
  return phase;
}

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${env.modelLeaseToken}`, 'content-type': 'application/json' };
}

async function httpJson(url: string, init: RequestInit): Promise<{ status: number; json: Json }> {
  const res = await httpFetch(url, init);
  const text = await res.text();
  let json: Json = null;
  try {
    json = text ? (JSON.parse(text) as Json) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function leaseGet(): Promise<LeaseView> {
  const r = await httpJson(`${env.modelLeaseUrl}/lease`, { method: 'GET', headers: authHeaders(), signal: AbortSignal.timeout(5000) });
  if (r.status < 200 || r.status >= 300 || r.json === null) {
    throw new Error(`lease GET failed: HTTP ${r.status}`);
  }
  return r.json as LeaseView;
}

async function leasePost(): Promise<{ status: number; view: LeaseView; error: string }> {
  const body = { holder: env.modelLeaseHolder, profile: env.modelLeaseProfile, ttl: 300 };
  const r = await httpJson(`${env.modelLeaseUrl}/lease`, { method: 'POST', headers: authHeaders(), body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const view = (r.json ?? {}) as LeaseView;
  const err = typeof view.error === 'string' && view.error !== '' ? view.error : r.status >= 200 && r.status < 300 ? '' : `HTTP ${r.status}`;
  return { status: r.status, view, error: err };
}

async function leaseHeartbeat(): Promise<number> {
  const r = await httpJson(`${env.modelLeaseUrl}/lease/heartbeat`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ holder: env.modelLeaseHolder }), signal: AbortSignal.timeout(5000) });
  return r.status;
}

async function leaseDelete(): Promise<void> {
  const q = encodeURIComponent(env.modelLeaseHolder);
  try {
    await httpFetch(`${env.modelLeaseUrl}/lease?holder=${q}`, { method: 'DELETE', headers: authHeaders(), signal: AbortSignal.timeout(5000) });
  } catch (e) {
    console.warn('[model-lease] lease delete failed:', (e as Error)?.message ?? e);
  }
}

/** Fetch the served model ids, refreshing the cache on success. A failure is not served. */
async function modelsGet(): Promise<{ ok: boolean; ids: string[] }> {
  try {
    const res = await httpFetch(`${env.llmBaseUrl}/models`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      lastReason = 'model server not answering';
      return { ok: false, ids: modelsCache?.ids ?? [] };
    }
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    const data = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
    const ids = data.map((d) => (typeof (d as { id?: unknown })?.id === 'string' ? (d as { id: string }).id : '')).filter((id) => id !== '');
    modelsCache = { ids, at: Date.now() };
    return { ok: true, ids };
  } catch {
    lastReason = 'model server not answering';
    return { ok: false, ids: modelsCache?.ids ?? [] };
  }
}

function isGranted(view: LeaseView | null): boolean {
  return !!view && !!view.state && view.state !== 'none';
}

function isHeldByUs(view: LeaseView | null): boolean {
  return !!view && view.state === 'held' && Array.isArray(view.holders) && view.holders.includes(env.modelLeaseHolder);
}

function markMisconfigured(model: string): void {
  misconfigured = true;
  misconfiguredModel = model;
}

function misconfigError(): ModelSwitchFailedError {
  return new ModelSwitchFailedError(`lease profile ${env.modelLeaseProfile} serves ${misconfiguredModel}, not ${env.llmModel}`);
}

/** A granted lease held by us that serves a model other than LLM_MODEL: drop it and stop. True when it fired. */
async function grantedMismatch(view: LeaseView | null): Promise<boolean> {
  if (!isGranted(view)) return false;
  if (!Array.isArray(view?.holders) || !view.holders.includes(env.modelLeaseHolder)) return false;
  const model = typeof view?.model === 'string' ? view.model : '';
  if (model === '' || model === env.llmModel) return false;
  await leaseDelete();
  markMisconfigured(model);
  phase = 'idle';
  lastView = null;
  syncTimers();
  return true;
}

function waitingReason(view: LeaseView): string {
  if (view.busy_reason) return `waiting for the GPU: ${view.busy_reason}`;
  const idle = Math.floor(view.idle_seconds ?? 0);
  const need = Math.floor(view.idle_needed ?? 0);
  if (need < 60) return `waiting: idle ${idle} of ${need} s`;
  return `waiting: idle ${Math.floor(idle / 60)} of ${Math.floor(need / 60)} min`;
}

function reasonFromView(view: LeaseView | null): string {
  if (!view || !view.state || view.state === 'none') return lastReason || 'waiting for the model';
  switch (view.state) {
    case 'switching':
      return 'switching the model';
    case 'restoring':
      return 'restoring the previous model (will retry)';
    case 'waiting':
      return waitingReason(view);
    case 'held':
      return 'switching the model';
    default:
      return lastReason || 'waiting for the model';
  }
}

function currentReason(): string {
  if (misconfigured) return `lease profile ${env.modelLeaseProfile} serves ${misconfiguredModel}, not ${env.llmModel}`;
  if (lastView) return reasonFromView(lastView);
  return lastReason || 'waiting for the model';
}

function syncTimers(): void {
  if (phase !== 'idle') {
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => void heartbeatTick(), heartbeatMs);
      heartbeatTimer.unref();
    }
  } else if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  const wantPoll = envEnabled() && (phase !== 'idle' || parkedCount > 0);
  if (wantPoll) {
    if (!pollTimer) {
      pollTimer = setInterval(() => void pollTick(), pollMs);
      pollTimer.unref();
    }
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function callReasonListener(): void {
  reasonListener?.(currentReason());
}

/** POST a lease request and apply the outcome to state; returns a discriminator, throws nothing. */
async function acquire(gen?: number): Promise<'held' | 'requested' | 'restoring' | 'failed' | 'neterr' | 'mismatch' | 'stale'> {
  let post: { status: number; view: LeaseView; error: string };
  try {
    post = await leasePost();
  } catch {
    lastReason = 'model switcher not reachable';
    return 'neterr';
  }
  if (gen !== undefined && generation !== gen) return 'stale';
  if (await grantedMismatch(post.view)) return 'mismatch';
  if (post.status === 200) {
    lastView = post.view;
    phase = isHeldByUs(post.view) || post.view.state === 'held' ? 'held' : 'requested';
    syncTimers();
    return phase === 'held' ? 'held' : 'requested';
  }
  if (post.status === 409 && post.error === 'restoring') {
    lastView = (post.view as any).lease ?? post.view;
    return 'restoring';
  }
  failures += 1;
  lastReason = post.error || lastReason;
  lastView = (post.view as any).lease ?? post.view;
  phase = 'idle';
  syncTimers();
  return 'failed';
}

function waitOrFailedFromAcquire(kind: 'held' | 'requested' | 'restoring' | 'failed' | 'neterr' | 'mismatch' | 'stale'): never {
  switch (kind) {
    case 'neterr':
      throw new ModelWaitError('model switcher not reachable');
    case 'mismatch':
      throw misconfigError();
    case 'restoring':
      throw new ModelWaitError('restoring the previous model (will retry)');
    case 'failed':
      if (failures >= 3) {
        const m = lastReason;
        failures = 0;
        throw new ModelSwitchFailedError(m);
      }
      throw new ModelWaitError(lastReason);
    default:
      throw new ModelWaitError(reasonFromView(lastView));
  }
}

/** Ensure the local model server is serving LLM_MODEL, lending it through the lease service when needed. */
export async function requireLlmModel(): Promise<void> {
  if (!envEnabled()) return;

  let served = false;
  if (modelsCache && Date.now() - modelsCache.at < modelsTtlMs) {
    served = modelsCache.ids.includes(env.llmModel);
  } else {
    const m = await modelsGet();
    if (m.ok) served = m.ids.includes(env.llmModel);
  }
  const viewState = lastView?.state;
  if (served && viewState !== 'restoring' && viewState !== 'switching') return;

  if (misconfigured) {
    throw misconfigError();
  }
  if (failures >= 3) {
    const m = lastReason;
    failures = 0;
    throw new ModelSwitchFailedError(m);
  }

  if (phase === 'idle') {
    let view: LeaseView;
    try {
      view = await leaseGet();
    } catch {
      throw new ModelWaitError('model switcher not reachable');
    }
    if (await grantedMismatch(view)) {
      throw misconfigError();
    }
    if (view && Array.isArray(view.holders) && view.holders.includes(env.modelLeaseHolder)) {
      lastView = view;
      phase = view.state === 'held' ? 'held' : 'requested';
      syncTimers();
    } else {
      waitOrFailedFromAcquire(await acquire());
    }
  }
  throw new ModelWaitError(reasonFromView(lastView));
}

async function heartbeatTick(): Promise<void> {
  if (phase === 'idle') return;
  const gen = generation;
  let status: number;
  try {
    status = await leaseHeartbeat();
  } catch {
    lastReason = 'model switcher not reachable';
    callReasonListener();
    return;
  }
  if (generation !== gen) return;
  if (status === 404) {
    await acquire(gen);
    if (generation !== gen) return;
  }
  callReasonListener();
}

async function pollTick(): Promise<void> {
  if (!envEnabled()) return;
  const gen = generation;
  const m = await modelsGet();
  if (generation !== gen) return;
  const served = m.ok && m.ids.includes(env.llmModel);
  let view: LeaseView;
  let netErr = false;
  try {
    view = await leaseGet();
  } catch {
    netErr = true;
    view = { state: 'none' };
  }
  if (generation !== gen) return;

  if (phase === 'idle') {
    if (netErr) {
      lastReason = 'model switcher not reachable';
    } else if (view.state === 'waiting' || view.state === 'switching' || view.state === 'restoring') {
      lastReason = reasonFromView(view);
    }
    if (served && !lastServed) heldListener?.();
    lastServed = served;
    callReasonListener();
    return;
  }

  if (netErr) {
    lastReason = 'model switcher not reachable';
    callReasonListener();
    return;
  }

  if (await grantedMismatch(view)) {
    lastServed = served;
    callReasonListener();
    return;
  }

  if (isHeldByUs(view)) {
    if (phase !== 'held') {
      phase = 'held';
      failures = 0;
      lastView = view;
      heldListener?.();
    } else {
      lastView = view;
    }
  } else if (view.state === 'none') {
    lastView = view;
    if (served) {
      phase = 'idle';
      failures = 0;
    } else {
      failures += 1;
      lastReason = view.last_error ?? 'lease ended';
      phase = 'idle';
    }
    heldListener?.();
  } else {
    lastView = view;
    lastReason = reasonFromView(view);
  }

  lastServed = served;
  syncTimers();
  callReasonListener();
}

/** Drop the lease and go quiet; parked meetings keep the poll alive. */
export async function releaseLlmModel(): Promise<void> {
  generation += 1;
  if (phase !== 'idle') {
    await leaseDelete();
  }
  phase = 'idle';
  failures = 0;
  lastView = null;
  modelsCache = null;
  syncTimers();
}

/** Forget the cached model list so the next check re-reads the server. */
export function noteModelUnavailable(): void {
  modelsCache = null;
}

/** Override the function notified when a lease becomes held or is lost. */
export function setLeaseHeldListener(fn: (() => void) | null): void {
  heldListener = fn;
}

/** Override the function notified with the current wait reason on every poll/heartbeat. */
export function setReasonListener(fn: ((reason: string) => void) | null): void {
  reasonListener = fn;
}

/** Tell the lease how many meetings are parked; a non-zero count keeps the poll running while idle. */
export function setParkedCount(n: number): void {
  parkedCount = Math.max(0, Math.trunc(n) || 0);
  syncTimers();
}

/** Validate the lease/profile at startup against the switcher's no-lease view. */
export async function checkLeaseConfig(): Promise<void> {
  if (!envEnabled()) return;
  let view: LeaseView;
  try {
    view = await leaseGet();
  } catch (e) {
    console.warn('[model-lease] lease config check failed:', (e as Error)?.message ?? e);
    return;
  }
  if (isGranted(view)) {
    if (await grantedMismatch(view)) {
      console.error(`[model-lease] MODEL_LEASE_PROFILE ${env.modelLeaseProfile} serves ${misconfiguredModel}, not LLM_MODEL ${env.llmModel}`);
    }
    return;
  }
  const served = (view.lease_models ?? {})[env.modelLeaseProfile];
  if (served !== env.llmModel) {
    console.error(`[model-lease] MODEL_LEASE_PROFILE ${env.modelLeaseProfile} serves ${served}, not LLM_MODEL ${env.llmModel}`);
    markMisconfigured(served ?? '');
  }
}

export interface ModelLeaseTestOptions {
  fetch?: Fetch;
  heartbeatMs?: number;
  pollMs?: number;
  modelsTtlMs?: number;
}

function resetState(): void {
  generation += 1;
  phase = 'idle';
  failures = 0;
  lastReason = '';
  misconfigured = false;
  misconfiguredModel = '';
  parkedCount = 0;
  lastView = null;
  lastServed = false;
  modelsCache = null;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** Swap the lease's transport and timings for tests; null restores defaults and clears the listeners. */
export function setModelLeaseForTests(t: ModelLeaseTestOptions | null): void {
  if (t === null) {
    httpFetch = globalThis.fetch;
    heartbeatMs = 60_000;
    pollMs = 10_000;
    modelsTtlMs = 10_000;
    heldListener = null;
    reasonListener = null;
    resetState();
    return;
  }
  if (t.fetch !== undefined) httpFetch = t.fetch;
  if (t.heartbeatMs !== undefined) heartbeatMs = t.heartbeatMs;
  if (t.pollMs !== undefined) pollMs = t.pollMs;
  if (t.modelsTtlMs !== undefined) modelsTtlMs = t.modelsTtlMs;
  resetState();
}
