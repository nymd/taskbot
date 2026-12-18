import { ComputerError, DESKTOP_AGENT_PORT, type AgentEndpoint, type ComputerScreen, type BashResult, type ScreenshotResult, type CdpFetchRequest, type CdpFetchResponse } from '../computer-types.js';

let agentFetch: typeof fetch | null = null;

/** Override the fetch used to call the desktop agent (tests); null restores the default. */
export function setAgentFetch(f: typeof fetch | null): void {
  agentFetch = f;
}

const base = (ep: AgentEndpoint) => `http://${ep.host}:${DESKTOP_AGENT_PORT}`;

const screenQuery = (screen: string | undefined) =>
  screen && screen !== 'default' ? `?screen=${encodeURIComponent(screen)}` : '';

function withAuth(ep: AgentEndpoint): Record<string, string> {
  return { Authorization: `Bearer ${ep.token}` };
}

type JsonBody = Record<string, unknown>;

async function call(
  ep: AgentEndpoint,
  method: string,
  path: string,
  opts: { body?: JsonBody; timeoutMs?: number } = {},
): Promise<any> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const headers: Record<string, string> = { ...withAuth(ep) };
  let payload: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await (agentFetch ?? globalThis.fetch)(`${base(ep)}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    throw new ComputerError(502, 'unreachable', `Desktop ${method} ${path}: ${err.message}`);
  }
  if (res.status === 204) return undefined;
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    throw new ComputerError(res.status, undefined, `Desktop ${method} ${path}: ${body?.error ?? res.statusText}`, body);
  }
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const post =
  (path: string) =>
  (ep: AgentEndpoint, screen: string | undefined, body: JsonBody, timeoutMs = 60_000): Promise<void> =>
    call(ep, 'POST', `${path}${screenQuery(screen)}`, { body, timeoutMs });

export const agent = {
  health: async (ep: AgentEndpoint): Promise<boolean> => {
    try {
      const res = await (agentFetch ?? globalThis.fetch)(`${base(ep)}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(3_000),
      });
      if (res.status !== 200) return false;
      const body = (await res.json().catch(() => undefined)) as { ok?: unknown } | undefined;
      return body?.ok === true;
    } catch {
      return false;
    }
  },
  listScreens: async (ep: AgentEndpoint): Promise<ComputerScreen[]> => {
    const body = await call(ep, 'GET', '/screens');
    return body?.screens ?? [];
  },
  createScreen: async (ep: AgentEndpoint): Promise<ComputerScreen> => {
    return call(ep, 'POST', '/screens', { body: {} });
  },
  getScreen: (ep: AgentEndpoint, screen: string): Promise<ComputerScreen> =>
    call(ep, 'GET', `/screens/${encodeURIComponent(screen)}`),
  deleteScreen: (ep: AgentEndpoint, screen: string): Promise<void> =>
    call(ep, 'DELETE', `/screens/${encodeURIComponent(screen)}`),
  screenshot: (ep: AgentEndpoint, screen?: string): Promise<ScreenshotResult> =>
    call(ep, 'GET', `/screenshot${screenQuery(screen)}`, { timeoutMs: 30_000 }),
  click: post('/click'),
  move: post('/mouse-move'),
  drag: post('/drag'),
  type: (ep: AgentEndpoint, screen: string | undefined, text: string): Promise<void> =>
    call(ep, 'POST', `/type${screenQuery(screen)}`, { body: { text } }),
  key: (ep: AgentEndpoint, screen: string | undefined, key: string): Promise<void> =>
    call(ep, 'POST', `/key${screenQuery(screen)}`, { body: { key } }),
  scroll: (
    ep: AgentEndpoint,
    screen: string | undefined,
    b: { x: number; y: number; direction: 'up' | 'down'; amount: number },
  ): Promise<void> => call(ep, 'POST', `/scroll${screenQuery(screen)}`, { body: b }),
  bash: (ep: AgentEndpoint, screen: string | undefined, command: string, timeout = 120): Promise<BashResult> =>
    call(ep, 'POST', `/bash${screenQuery(screen)}`, { body: { command, timeout }, timeoutMs: (timeout + 30) * 1000 }),
  cdpFetch: (ep: AgentEndpoint, screen: string | undefined, body: CdpFetchRequest): Promise<CdpFetchResponse> =>
    call(ep, 'POST', `/cdp-fetch${screenQuery(screen)}`, { body: body as unknown as JsonBody, timeoutMs: 45_000 }),
  fileStream: async (ep: AgentEndpoint, path: string): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    try {
      return await (agentFetch ?? globalThis.fetch)(`${base(ep)}/files?path=${encodeURIComponent(path)}`, {
        method: 'GET',
        headers: withAuth(ep),
        signal: ctrl.signal,
      });
    } catch (err: any) {
      throw new ComputerError(502, 'unreachable', `Desktop GET /files: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  },
};
