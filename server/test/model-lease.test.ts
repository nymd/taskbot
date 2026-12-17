import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/env.js';
import {
  requireLlmModel,
  releaseLlmModel,
  noteModelUnavailable,
  modelLeaseEnabled,
  checkLeaseConfig,
  setLeaseHeldListener,
  setReasonListener,
  setParkedCount,
  setModelLeaseForTests,
  modelLeasePhaseForTests,
  ModelWaitError,
  ModelSwitchFailedError,
} from '../src/meetings/model-lease.js';
import { isModelGoneError, isMissingModelError } from '../src/meetings/llm.js';

const ORIG = {
  modelLeaseUrl: env.modelLeaseUrl,
  modelLeaseToken: env.modelLeaseToken,
  modelLeaseProfile: env.modelLeaseProfile,
  modelLeaseHolder: env.modelLeaseHolder,
  llmModel: env.llmModel,
  llmIsXai: env.llmIsXai,
};

const MODEL = 'shop-inkling2-mini';

function setLeaseEnv(extra: Record<string, string> = {}): void {
  env.modelLeaseUrl = 'http://127.0.0.1:8091';
  env.modelLeaseToken = 'tok';
  env.modelLeaseProfile = 'shop-inkling';
  env.modelLeaseHolder = 'taskbot';
  env.llmModel = MODEL;
  env.llmIsXai = false;
  Object.assign(env, extra);
}

function restore(): void {
  setModelLeaseForTests(null);
  setLeaseHeldListener(null);
  setReasonListener(null);
  Object.assign(env, ORIG);
}

interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

interface Fake {
  fetch: typeof fetch;
  calls: Call[];
  on: (method: string, pred: (url: string) => boolean, fn: (url: string) => unknown) => void;
}

function makeFetch(): Fake {
  const calls: Call[] = [];
  const routes: { method: string; pred: (url: string) => boolean; fn: (url: string) => unknown }[] = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url, body, headers });
    for (const r of routes) {
      if (r.method === method && r.pred(url)) return r.fn(url) ?? resp(200, {});
    }
    return resp(200, {});
  };
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    calls,
    on: (method, pred, fn) => {
      routes.push({ method, pred, fn });
    },
  };
}

function resp(status: number, body: unknown): unknown {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function capture(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

const isModels = (url: string) => url.endsWith('/models');
const isLease = (url: string) => url.endsWith('/lease');
const isHeartbeat = (url: string) => url.includes('/lease/heartbeat');
const isDelete = (url: string) => url.includes('/lease?');

function postsLease(calls: Call[]): Call[] {
  return calls.filter((c) => c.method === 'POST' && isLease(c.url));
}
function deletes(calls: Call[]): Call[] {
  return calls.filter((c) => c.method === 'DELETE');
}

test('disabled: requireLlmModel resolves with no fetch', async (t) => {
  t.after(restore);
  const f = makeFetch();
  setModelLeaseForTests({ fetch: f.fetch });
  const e = await capture(() => requireLlmModel());
  assert.equal(e, undefined);
  assert.equal(f.calls.length, 0);
});

test('model served: resolves without POSTing a lease', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: MODEL }] }));
  setModelLeaseForTests({ fetch: f.fetch });
  const e = await capture(() => requireLlmModel());
  assert.equal(e, undefined);
  assert.equal(postsLease(f.calls).length, 0);
});

test('not served: first call POSTs the lease and waits on the busy reason; held transition then served', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let modelsBody = { data: [{ id: 'other' }] };
  let leaseView: Record<string, unknown> = { state: 'waiting', model: MODEL, idle_seconds: 200, idle_needed: 600, busy_reason: 'local runs: a,b' };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, modelsBody));
  f.on('GET', isLease, () => resp(200, leaseView));
  f.on('POST', isLease, () => resp(200, leaseView));
  f.on('POST', isHeartbeat, () => resp(200, {}));
  f.on('DELETE', isDelete, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });

  const e1 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e1 instanceof ModelWaitError);
  assert.match(e1.reason, /local runs: a,b/);

  const p1 = postsLease(f.calls);
  assert.equal(p1.length, 1);
  assert.equal(p1[0].headers.authorization, 'Bearer tok');
  assert.deepEqual(p1[0].body, { holder: 'taskbot', profile: 'shop-inkling', ttl: 300 });

  const e2 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e2 instanceof ModelWaitError);
  assert.equal(postsLease(f.calls).length, 1);

  let heldFires = 0;
  setLeaseHeldListener(() => {
    heldFires += 1;
  });
  leaseView = { state: 'held', holders: ['taskbot'], model: MODEL, idle_seconds: 10, idle_needed: 10 };
  await sleep(30);
  assert.equal(heldFires, 1);
  assert.equal(modelLeasePhaseForTests(), 'held');

  modelsBody = { data: [{ id: MODEL }] };
  const e3 = await capture(() => requireLlmModel());
  assert.equal(e3, undefined);

  await releaseLlmModel();
  assert.equal(deletes(f.calls).length, 1);
  assert.equal(deletes(f.calls)[0].url, 'http://127.0.0.1:8091/lease?holder=taskbot');
  await releaseLlmModel();
  assert.equal(deletes(f.calls).length, 1);
});

test('heartbeats while requested; a heartbeat 404 re-POSTs the lease', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let hbStatus = 200;
  const leaseView = { state: 'waiting', model: MODEL, idle_seconds: 10, idle_needed: 60 };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, leaseView));
  f.on('POST', isLease, () => resp(200, leaseView));
  f.on('POST', isHeartbeat, () => resp(hbStatus, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 1000, heartbeatMs: 5, modelsTtlMs: 0 });

  await capture(() => requireLlmModel());
  await sleep(40);
  const hb = f.calls.filter((c) => isHeartbeat(c.url));
  assert.ok(hb.length >= 1, 'expected heartbeats while requested');

  const before = postsLease(f.calls).length;
  hbStatus = 404;
  await sleep(40);
  assert.ok(postsLease(f.calls).length > before, 'expected a new POST /lease after a heartbeat 404');
});

test('lease ends three times: failures accumulate; the fourth call fails without POST, the fifth retries', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const postView = { state: 'waiting', model: MODEL, idle_seconds: 5, idle_needed: 60 };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none', last_error: 'switch failed: exit 2' }));
  f.on('POST', isLease, () => resp(200, postView));
  f.on('POST', isHeartbeat, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 50, modelsTtlMs: 0 });

  for (let i = 0; i < 3; i++) {
    const e = (await capture(() => requireLlmModel())) as ModelWaitError;
    assert.ok(e instanceof ModelWaitError, `call ${i + 1}`);
    await sleep(25);
    assert.equal(postsLease(f.calls).length, i + 1, `POST count after call ${i + 1}`);
  }

  const beforeFourth = postsLease(f.calls).length;
  const e4 = (await capture(() => requireLlmModel())) as ModelSwitchFailedError;
  assert.ok(e4 instanceof ModelSwitchFailedError);
  assert.match(e4.message, /switch failed: exit 2/);
  assert.equal(postsLease(f.calls).length, beforeFourth, 'the fourth call must not POST');

  const e5 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e5 instanceof ModelWaitError);
  assert.equal(postsLease(f.calls).length, beforeFourth + 1, 'the fifth call POSTs again');
});

test('idle phase with a parked meeting and the lease absent never counts failures', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(200, { state: 'waiting', model: MODEL, idle_seconds: 5, idle_needed: 60 }));
  f.on('POST', isHeartbeat, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  setParkedCount(1);
  await sleep(80);

  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError, 'idle parked polls must not fail the lease');
  assert.ok(postsLease(f.calls).length >= 1);
});

test('idle poll sees the model served: the held listener fires once', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let modelsBody = { data: [{ id: 'other' }] };
  let heldFires = 0;
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, modelsBody));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  setLeaseHeldListener(() => {
    heldFires += 1;
  });
  setParkedCount(1);
  await sleep(20);
  assert.equal(heldFires, 0, 'no fire while the model is not served');
  modelsBody = { data: [{ id: MODEL }] };
  await sleep(20);
  assert.equal(heldFires, 1);
  await sleep(20);
  assert.equal(heldFires, 1, 'no repeat fire on further served polls');
});

test('held listener fires once on transition into held; a held view without our holder does not adopt', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let leaseView: Record<string, unknown> = { state: 'waiting', model: MODEL, idle_seconds: 10, idle_needed: 60 };
  let heldFires = 0;
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, leaseView));
  f.on('POST', isLease, () => resp(200, leaseView));
  f.on('POST', isHeartbeat, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  await capture(() => requireLlmModel());
  setLeaseHeldListener(() => {
    heldFires += 1;
  });

  leaseView = { state: 'held', holders: ['someone-else'], model: MODEL, idle_seconds: 5, idle_needed: 5 };
  await sleep(25);
  assert.equal(modelLeasePhaseForTests(), 'requested', 'a held view without our holder must not adopt');
  assert.equal(heldFires, 0);

  leaseView = { state: 'held', holders: ['taskbot'], model: MODEL, idle_seconds: 5, idle_needed: 5 };
  await sleep(25);
  assert.equal(modelLeasePhaseForTests(), 'held');
  assert.equal(heldFires, 1);
  await sleep(25);
  assert.equal(heldFires, 1, 'no repeat fire while still held');
});

test('POST failures (409 other, 401, 404) count; the third fails with the answer error; 409 restoring counts none', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let postStatus = 409;
  let postBody = { error: 'lease held for another profile' };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(postStatus, postBody));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });

  let e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError, 'first failure');
  postStatus = 401;
  postBody = { error: 'bad token' };
  e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError, 'second failure');
  postStatus = 404;
  postBody = { error: 'no such profile' };
  e = (await capture(() => requireLlmModel())) as ModelSwitchFailedError;
  assert.ok(e instanceof ModelSwitchFailedError, 'third failure is terminal');
  assert.match((e as Error).message, /no such profile/);

  const beforeRestoring = postsLease(f.calls).length;
  postStatus = 409;
  postBody = { error: 'restoring' };
  const er = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(er instanceof ModelWaitError);
  assert.match(er.reason, /restoring the previous model/);
  await capture(() => requireLlmModel());
  assert.equal(postsLease(f.calls).length, beforeRestoring + 2, 'restoring is not a failure, the next call POSTs again');
});

test('a failed /models still asks for the lease; the reason falls back to "model server not answering"', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(500, {}));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(200, { state: 'none' }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(e.reason, 'model server not answering');
  assert.equal(postsLease(f.calls).length, 1, 'the switcher is asked even when the model server is down');
});

test('env unset with a parked meeting makes no fetch', async (t) => {
  t.after(restore);
  const f = makeFetch();
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  setParkedCount(1);
  await sleep(40);
  assert.equal(f.calls.length, 0, 'the lease client must stay off without lease env');
});

test('MODEL_LEASE_HOLDER override is used in the POST body and the DELETE query', async (t) => {
  t.after(restore);
  setLeaseEnv({ modelLeaseHolder: 'my-holder' });
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(200, { state: 'waiting', model: MODEL, idle_seconds: 5, idle_needed: 60 }));
  f.on('DELETE', isDelete, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  await capture(() => requireLlmModel());
  assert.deepEqual((postsLease(f.calls)[0].body as Record<string, unknown>).holder, 'my-holder');
  await releaseLlmModel();
  assert.equal(deletes(f.calls)[0].url, 'http://127.0.0.1:8091/lease?holder=my-holder');
});

test('modelLeaseEnabled is false for an xAI base URL', async (t) => {
  t.after(restore);
  setLeaseEnv();
  assert.equal(modelLeaseEnabled(), true);
  env.llmIsXai = true;
  assert.equal(modelLeaseEnabled(), false);
  const f = makeFetch();
  setModelLeaseForTests({ fetch: f.fetch });
  const e = await capture(() => requireLlmModel());
  assert.equal(e, undefined);
  assert.equal(f.calls.length, 0);
});

test('noteModelUnavailable forces a fresh /models fetch', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: MODEL }] }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 60000 });
  await requireLlmModel();
  await requireLlmModel();
  assert.equal(f.calls.filter((c) => isModels(c.url)).length, 1, 'the cache is reused within its TTL');
  noteModelUnavailable();
  await requireLlmModel();
  assert.equal(f.calls.filter((c) => isModels(c.url)).length, 2);
});

test('an unreachable switcher yields "model switcher not reachable" without crashing', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => {
    throw new Error('ECONNREFUSED');
  });
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(e.reason, 'model switcher not reachable');
});

test('checkLeaseConfig: a profile serving another model is logged and blocks requireLlmModel without a POST', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isLease, () => resp(200, { state: 'none', lease_models: { 'shop-inkling': 'other-model' } }));
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('POST', isLease, () => resp(200, { state: 'waiting', model: MODEL }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });

  let logged = '';
  const origError = console.error;
  console.error = (...a: unknown[]) => {
    logged += a.join(' ');
  };
  try {
    await checkLeaseConfig();
  } finally {
    console.error = origError;
  }
  assert.match(logged, /MODEL_LEASE_PROFILE shop-inkling/);
  assert.match(logged, /other-model/);
  assert.equal(modelLeaseEnabled(), false);

  const e = (await capture(() => requireLlmModel())) as ModelSwitchFailedError;
  assert.ok(e instanceof ModelSwitchFailedError);
  assert.match(e.message, /other-model/);
  assert.equal(postsLease(f.calls).length, 0);
});

test('checkLeaseConfig: a matching profile map leaves the lease enabled', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isLease, () => resp(200, { state: 'none', lease_models: { 'shop-inkling': MODEL } }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const origError = console.error;
  console.error = () => {};
  try {
    await checkLeaseConfig();
  } finally {
    console.error = origError;
  }
  assert.equal(modelLeaseEnabled(), true);
});

test('a granted view that serves another model triggers one DELETE and an error', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'held', holders: ['taskbot'], model: 'wrong-model' }));
  f.on('DELETE', isDelete, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelSwitchFailedError;
  assert.ok(e instanceof ModelSwitchFailedError);
  assert.equal(deletes(f.calls).length, 1);
  assert.equal(modelLeaseEnabled(), false);
});

test('adoption: an existing lease held under our holder is adopted without a POST', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let modelsBody = { data: [{ id: 'other' }] };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, modelsBody));
  f.on('GET', isLease, () => resp(200, { state: 'held', holders: ['taskbot'], model: MODEL, idle_seconds: 5, idle_needed: 5 }));
  f.on('POST', isLease, () => resp(200, { state: 'waiting', model: MODEL }));
  f.on('DELETE', isDelete, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(modelLeasePhaseForTests(), 'held');
  assert.equal(postsLease(f.calls).length, 0);
  modelsBody = { data: [{ id: MODEL }] };
  const e2 = await capture(() => requireLlmModel());
  assert.equal(e2, undefined);
  await releaseLlmModel();
  assert.equal(deletes(f.calls).length, 1);
});

test('the idle poll while parked: a served answer fires the listener, setParkedCount(0) stops polling, the reason listener runs each tick', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const modelsBody = { data: [{ id: MODEL }] };
  let leaseView: Record<string, unknown> = { state: 'none' };
  let heldFires = 0;
  const reasons: string[] = [];
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, modelsBody));
  f.on('GET', isLease, () => resp(200, leaseView));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  setLeaseHeldListener(() => {
    heldFires += 1;
  });
  setReasonListener((r) => reasons.push(r));
  setParkedCount(1);
  await sleep(20);
  assert.ok(reasons.length >= 1, 'the reason listener runs each poll tick');
  assert.equal(heldFires, 1, 'a served model fires the held listener once');
  leaseView = { state: 'held', holders: ['taskbot'], model: MODEL };
  await sleep(20);
  const mid = reasons.length;
  assert.ok(mid > 0);
  setParkedCount(0);
  await sleep(30);
  assert.equal(reasons.length, mid, 'setParkedCount(0) stops the poll');
  assert.equal(modelLeasePhaseForTests(), 'idle');
});

test('a poll answering restoring or failing keeps polling and does not change phase', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let failNext = false;
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => {
    if (failNext) throw new Error('down');
    return resp(200, { state: 'restoring', model: MODEL });
  });
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 5, heartbeatMs: 5, modelsTtlMs: 0 });
  const reasons: string[] = [];
  setReasonListener((r) => reasons.push(r));
  setParkedCount(1);
  await sleep(20);
  failNext = true;
  await sleep(20);
  failNext = false;
  await sleep(20);
  assert.equal(modelLeasePhaseForTests(), 'idle', 'idle polls never change phase');
  assert.ok(reasons.length >= 3, 'the poll keeps ticking through restoring and failures');
});

test('POST 409 restoring: waits, phase stays idle, the next call POSTs again', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(409, { error: 'restoring' }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e1 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e1 instanceof ModelWaitError);
  assert.match(e1.reason, /restoring the previous model \(will retry\)/);
  assert.equal(modelLeasePhaseForTests(), 'idle');
  const e2 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e2 instanceof ModelWaitError);
  assert.equal(postsLease(f.calls).length, 2);
});

test('a release during an in-flight heartbeat suppresses the re-POST', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  const waiting = { state: 'waiting', model: MODEL, idle_seconds: 5, idle_needed: 60 };
  f.on('GET', isLease, () => resp(200, waiting));
  f.on('POST', isLease, () => resp(200, waiting));
  f.on('DELETE', isDelete, () => resp(200, {}));
  f.on('POST', isHeartbeat, async () => {
    await releaseLlmModel();
    return resp(404, {});
  });
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 5, modelsTtlMs: 0 });
  await capture(() => requireLlmModel());
  await sleep(40);
  assert.equal(modelLeasePhaseForTests(), 'idle');
  assert.equal(postsLease(f.calls).length, 1, 'no re-POST after a release during the heartbeat');
});

test('a non-2xx lease GET is treated as a network error', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(500, { error: 'boom' }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(e.reason, 'model switcher not reachable');
});

test('a POST error with an empty body falls back to the HTTP status', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(400, undefined));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(e.reason, 'HTTP 400');
});

test('a granted view not held by us is not a mismatch', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'held', holders: ['someone-else'], model: 'wrong-model' }));
  f.on('POST', isLease, () => resp(200, { state: 'waiting', model: MODEL, idle_seconds: 5, idle_needed: 60 }));
  f.on('DELETE', isDelete, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(deletes(f.calls).length, 0, "another holder's lease is not our mismatch");
  assert.equal(modelLeaseEnabled(), true);
  assert.equal(postsLease(f.calls).length, 1);
});

test('isModelGoneError: connection errors and 502/503 are gone, other statuses are not', () => {
  assert.equal(isModelGoneError(Object.assign(new Error('fetch failed'), { name: 'APIConnectionError' })), true);
  assert.equal(isModelGoneError({ status: 502 }), true);
  assert.equal(isModelGoneError({ status: 503 }), true);
  assert.equal(isModelGoneError({ code: 'ECONNREFUSED' }), true);
  assert.equal(isModelGoneError({ status: 400 }), false);
  assert.equal(isModelGoneError({ status: 401 }), false);
  assert.equal(isModelGoneError({ status: 500 }), false);
});

test('isMissingModelError: only a model-mentioning 404', () => {
  assert.equal(isMissingModelError(Object.assign(new Error("404 The model 'shop-inkling2-mini' does not exist"), { status: 404 })), true);
  assert.equal(isMissingModelError(Object.assign(new Error('404 Not Found'), { status: 404 })), false);
  assert.equal(isMissingModelError(Object.assign(new Error("The model 'x' does not exist"), { status: 400 })), false);
});

test('a restoring last view keeps requireLlmModel waiting even while /models lists the model', async (t) => {
  t.after(restore);
  setLeaseEnv();
  let modelsBody = { data: [{ id: 'other' }] };
  let leaseView: Record<string, unknown> = { state: 'restoring', model: MODEL };
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, modelsBody));
  f.on('GET', isLease, () => resp(200, leaseView));
  f.on('POST', isLease, () => resp(200, leaseView));
  f.on('POST', isHeartbeat, () => resp(200, {}));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e1 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e1 instanceof ModelWaitError);
  assert.equal(modelLeasePhaseForTests(), 'requested', 'the restoring lease view is tracked');
  // The model is back on the server, but this client last saw the lease restoring:
  // it must wait, not return.
  modelsBody = { data: [{ id: MODEL }] };
  const e2 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e2 instanceof ModelWaitError, 'served but restoring must not return');
  assert.match(e2.reason, /restoring the previous model/);
});

test('a 409 body {error, lease} stores the lease view so the wait reason follows its state', async (t) => {
  t.after(restore);
  setLeaseEnv();
  const f = makeFetch();
  f.on('GET', isModels, () => resp(200, { data: [{ id: 'other' }] }));
  f.on('GET', isLease, () => resp(200, { state: 'none' }));
  f.on('POST', isLease, () => resp(409, { error: 'restoring', lease: { state: 'restoring', model: MODEL } }));
  setModelLeaseForTests({ fetch: f.fetch, pollMs: 100000, heartbeatMs: 100000, modelsTtlMs: 0 });
  const e = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e instanceof ModelWaitError);
  assert.equal(e.reason, 'restoring the previous model (will retry)');
  assert.equal(modelLeasePhaseForTests(), 'idle');
  const before = postsLease(f.calls).length;
  const e2 = (await capture(() => requireLlmModel())) as ModelWaitError;
  assert.ok(e2 instanceof ModelWaitError);
  assert.equal(e2.reason, 'restoring the previous model (will retry)');
  assert.equal(postsLease(f.calls).length, before + 1, 'a restoring 409 is not a failure');
});
