import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agent, setAgentFetch } from '../src/desktop/agent-client.js';
import { ComputerError, type AgentEndpoint } from '../src/computer-types.js';

const ep: AgentEndpoint = { host: '10.0.0.5', token: 't' };

function stub(res: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const i = (init ?? {}) as RequestInit;
    calls.push({ url, init: i });
    return res(url, i);
  }) as typeof fetch;
  setAgentFetch(f);
  return calls;
}

test('listScreens sends auth and returns screens', async () => {
  const screens = [{ id: 's1', display: ':0', width: 100, height: 100, default: true }];
  const calls = stub(() => new Response(JSON.stringify({ screens }), { status: 200 }));
  const got = await agent.listScreens(ep);
  assert.deepEqual(got, screens);
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/screens');
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer t');
  setAgentFetch(null);
});

test('click with screen posts to /click?screen= and serializes the body', async () => {
  const calls = stub(() => new Response('{"ok":true}', { status: 200 }));
  await agent.click(ep, 'screen-2', { x: 1, y: 2 });
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/click?screen=screen-2');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, JSON.stringify({ x: 1, y: 2 }));
  assert.equal(new Headers(calls[0].init.headers).get('content-type'), 'application/json');
  setAgentFetch(null);
});

test('click with default or no screen posts to /click without query', async () => {
  const calls = stub(() => new Response('{"ok":true}', { status: 200 }));
  await agent.click(ep, 'default', { x: 1, y: 2 });
  await agent.click(ep, undefined, { x: 1, y: 2 });
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/click');
  assert.equal(calls[1].url, 'http://10.0.0.5:7400/click');
  setAgentFetch(null);
});

test('bash sends command and default timeout and returns the result', async () => {
  const calls = stub(() => new Response('{"success":true,"output":"ok","exit_code":0}', { status: 200 }));
  const r = await agent.bash(ep, undefined, 'ls');
  assert.deepEqual(r, { success: true, output: 'ok', exit_code: 0 });
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/bash');
  assert.equal(calls[0].init.body, JSON.stringify({ command: 'ls', timeout: 120 }));
  setAgentFetch(null);
});

test('cdpFetch posts to /cdp-fetch with the screen query and the JSON body', async () => {
  const calls = stub(() => new Response('{"ok":true,"mode":"search","results":[]}', { status: 200 }));
  const body = { mode: 'search', bot_id: 'b', query: 'q' } as const;
  const got = await agent.cdpFetch(ep, 'screen-2', body);
  assert.deepEqual(got, { ok: true, mode: 'search', results: [] });
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/cdp-fetch?screen=screen-2');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, JSON.stringify(body));
  assert.equal(new Headers(calls[0].init.headers).get('content-type'), 'application/json');
  setAgentFetch(null);
});

test('cdpFetch with the default screen posts without a query', async () => {
  const calls = stub(() => new Response('{"ok":true,"mode":"search","results":[]}', { status: 200 }));
  await agent.cdpFetch(ep, 'default', { mode: 'search', bot_id: 'b', query: 'q' });
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/cdp-fetch');
  setAgentFetch(null);
});

test('cdpFetch returns an ok:false body without throwing', async () => {
  stub(() => new Response('{"ok":false,"reason":"captcha"}', { status: 200 }));
  const got = await agent.cdpFetch(ep, undefined, { mode: 'search', bot_id: 'b', query: 'q' });
  assert.deepEqual(got, { ok: false, reason: 'captcha' });
  setAgentFetch(null);
});

test('cdpFetch rejects with ComputerError 400 on a 400 response', async () => {
  stub(() => new Response('{"error":"bad request"}', { status: 400 }));
  await assert.rejects(
    () => agent.cdpFetch(ep, undefined, { mode: 'search', bot_id: 'b', query: 'q' }),
    (e: unknown) => e instanceof ComputerError && e.status === 400,
  );
  setAgentFetch(null);
});

test('non-2xx rejects with ComputerError carrying the upstream error', async () => {
  stub(() => new Response('{"error":"unknown screen"}', { status: 404 }));
  await assert.rejects(
    () => agent.getScreen(ep, 'screen-9'),
    (e: unknown) =>
      e instanceof ComputerError && e.status === 404 && e.message === 'Desktop GET /screens/screen-9: unknown screen',
  );
  setAgentFetch(null);
});

test('deleteScreen with 204 resolves undefined', async () => {
  const calls = stub(() => new Response(null, { status: 204 }));
  assert.equal(await agent.deleteScreen(ep, 's1'), undefined);
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/screens/s1');
  setAgentFetch(null);
});

test('fetch failure rejects with ComputerError 502', async () => {
  stub(() => {
    throw new Error('boom');
  });
  await assert.rejects(
    () => agent.listScreens(ep),
    (e: unknown) => e instanceof ComputerError && e.status === 502,
  );
  setAgentFetch(null);
});

test('health true only for 200 {"ok":true}, no auth header', async () => {
  const calls = stub(() => new Response('{"ok":true}', { status: 200 }));
  assert.equal(await agent.health(ep), true);
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/health');
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), null);
  setAgentFetch(null);
});

test('health false for 500', async () => {
  stub(() => new Response('nope', { status: 500 }));
  assert.equal(await agent.health(ep), false);
  setAgentFetch(null);
});

test('health false when fetch throws', async () => {
  stub(() => {
    throw new Error('boom');
  });
  assert.equal(await agent.health(ep), false);
  setAgentFetch(null);
});

test('fileStream resolves non-2xx without throwing', async () => {
  const calls = stub(() => new Response('nope', { status: 403 }));
  const res = await agent.fileStream(ep, '/root/taskbot/files/b/x.html');
  assert.equal(res.status, 403);
  assert.equal(calls[0].url, 'http://10.0.0.5:7400/files?path=' + encodeURIComponent('/root/taskbot/files/b/x.html'));
  setAgentFetch(null);
});

test('fileStream clears the header timer once fetch resolves', async () => {
  let aborted = false;
  const res = new Response('data', { status: 200 });
  const f = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const sig = init?.signal;
    if (sig) sig.addEventListener('abort', () => (aborted = true));
    return res;
  }) as typeof fetch;
  setAgentFetch(f);
  const got = await agent.fileStream(ep, '/x');
  assert.equal(got.status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(aborted, false);
  setAgentFetch(null);
});

test('setAgentFetch(null) restores globalThis.fetch', async () => {
  const calls: RequestInfo[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    calls.push(input);
    return new Response(JSON.stringify({ screens: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    setAgentFetch(null);
    await agent.listScreens(ep);
    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0], 'string');
  } finally {
    globalThis.fetch = real;
    setAgentFetch(null);
  }
});
