import { createHmac } from 'node:crypto';
import { env } from '../env.js';
import { ComputerError, type AgentEndpoint } from '../computer-types.js';
import { inspectContainer } from './docker.js';

/** Shared secrets per desktop computer id: agent token and VNC password. */
export function desktopSecrets(id: string): { token: string; vncPassword: string } {
  const hmac = (msg: string) => createHmac('sha256', env.sessionSecret).update(msg).digest();
  return {
    token: hmac('taskbot-desktop-token:' + id).toString('hex'),
    vncPassword: hmac('taskbot-desktop-vnc:' + id).toString('base64url').slice(0, 8),
  };
}

interface CachedEndpoint { ep: AgentEndpoint; at: number }
const endpointCache = new Map<string, CachedEndpoint>();
const ENDPOINT_TTL_MS = 15_000;

/** Resolve how to reach a computer's agent API; 404 when the container is gone, 409 when it has no address yet. */
export async function desktopEndpoint(id: string): Promise<AgentEndpoint> {
  const now = Date.now();
  const hit = endpointCache.get(id);
  if (hit && now - hit.at < ENDPOINT_TTL_MS) return hit.ep;
  const info = await inspectContainer(id);
  if (!info) throw new ComputerError(404, 'not_found', `Desktop ${id} not found`);
  if (!info.ip) throw new ComputerError(409, 'not_running', `Desktop ${id} has no address (status ${info.status})`);
  const ep: AgentEndpoint = { host: info.ip, token: desktopSecrets(id).token };
  endpointCache.set(id, { ep, at: now });
  return ep;
}

/** Drop any cached endpoint for a computer. */
export function forgetEndpoint(id: string): void {
  endpointCache.delete(id);
}

/** Clear the endpoint cache (tests). */
export function resetEndpointCacheForTests(): void {
  endpointCache.clear();
}
