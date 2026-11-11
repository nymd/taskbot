import type { AgentEndpoint } from '../provider-types.js';

/** Shared secret per desktop computer id, used to authenticate the agent API. */
export const desktopSecrets = new Map<string, string>();

/** Resolve how to reach a computer's agent API, or null if it isn't reachable yet. */
export function desktopEndpoint(_computerId: string): AgentEndpoint | null {
  return null;
}

/** Drop any cached endpoint/secret for a computer. */
export function forgetEndpoint(_computerId: string): void {}
