import { OrgoError, type AgentEndpoint } from '../provider-types.js';

/** Shared secrets per desktop computer id: agent token and VNC password. */
export function desktopSecrets(_id: string): { token: string; vncPassword: string } {
  return { token: '', vncPassword: '' };
}

/** Resolve how to reach a computer's agent API, or null if it isn't reachable yet. */
export function desktopEndpoint(_id: string): Promise<AgentEndpoint> {
  return Promise.reject(new OrgoError(501, 'not_implemented', 'local desktop: not implemented'));
}

/** Drop any cached endpoint/secret for a computer. */
export function forgetEndpoint(_id: string): void {}
