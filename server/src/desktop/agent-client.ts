import { OrgoError, type AgentEndpoint, type OrgoScreen, type BashResult, type ScreenshotResult } from '../provider-types.js';

const notImplemented = () => new OrgoError(501, 'not_implemented', 'local desktop: not implemented');

let agentFetch: typeof fetch | null = null;

/** Override the fetch used to call the desktop agent (tests); null restores the default. */
export function setAgentFetch(f: typeof fetch | null): void {
  agentFetch = f;
}

export const agent = {
  health: async (_ep: AgentEndpoint): Promise<boolean> => false,
  listScreens: async (_ep: AgentEndpoint): Promise<OrgoScreen[]> => {
    throw notImplemented();
  },
  createScreen: async (_ep: AgentEndpoint): Promise<OrgoScreen> => {
    throw notImplemented();
  },
  getScreen: async (_ep: AgentEndpoint, _screen: string): Promise<OrgoScreen> => {
    throw notImplemented();
  },
  deleteScreen: async (_ep: AgentEndpoint, _screen: string): Promise<void> => {
    throw notImplemented();
  },
  screenshot: async (_ep: AgentEndpoint, _screen?: string): Promise<ScreenshotResult> => {
    throw notImplemented();
  },
  click: async (_ep: AgentEndpoint, _screen: string | undefined, _b: { x: number; y: number; button?: string; double?: boolean }): Promise<void> => {
    throw notImplemented();
  },
  move: async (_ep: AgentEndpoint, _screen: string | undefined, _b: { x: number; y: number }): Promise<void> => {
    throw notImplemented();
  },
  drag: async (_ep: AgentEndpoint, _screen: string | undefined, _b: { start_x: number; start_y: number; end_x: number; end_y: number }): Promise<void> => {
    throw notImplemented();
  },
  type: async (_ep: AgentEndpoint, _screen: string | undefined, _text: string): Promise<void> => {
    throw notImplemented();
  },
  key: async (_ep: AgentEndpoint, _screen: string | undefined, _key: string): Promise<void> => {
    throw notImplemented();
  },
  scroll: async (_ep: AgentEndpoint, _screen: string | undefined, _b: { x: number; y: number; direction: 'up' | 'down'; amount: number }): Promise<void> => {
    throw notImplemented();
  },
  bash: async (_ep: AgentEndpoint, _screen: string | undefined, _command: string, _timeout = 120): Promise<BashResult> => {
    throw notImplemented();
  },
  fileStream: async (_ep: AgentEndpoint, _path: string): Promise<ReadableStream<Uint8Array>> => {
    throw notImplemented();
  },
};
