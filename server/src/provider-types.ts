/** Port the in-desktop agent HTTP API listens on. */
export const DESKTOP_AGENT_PORT = 7400;

export class OrgoError extends Error {
  constructor(public status: number, public code: string | undefined, message: string, public body?: unknown) {
    super(message);
  }
}

export interface OrgoComputer {
  id: string;
  instance_id?: string;
  status: string;
  name: string;
  resolution?: string;
  vnc_password?: string | null;
  asleep?: { where: 'host' | 'storage'; waking?: { expected_seconds?: number } } | null;
}

export interface OrgoScreen { id: string; display: string; width: number; height: number; default: boolean }

export interface BashResult { success: boolean; output: string; exit_code: number }

export interface ScreenshotResult { image: string; mime_type?: string; width: number; height: number }

export interface ExportResult { url?: string; file?: { id: string; url?: string; filename?: string }; download_url?: string; [k: string]: unknown }

export interface CdpFetchRequest { mode: 'search' | 'read' | 'shot'; bot_id: string; query?: string; url?: string; max_results?: number; max_chars?: number; time_range?: 'day' | 'month' | 'year' }

export type CdpFetchResponse =
  | { ok: true; mode: 'search'; results: { title: string; url: string; snippet: string }[] }
  | { ok: true; mode: 'read'; title: string; url: string; text: string }
  // image is base64 JPEG without a data: prefix.
  | { ok: true; mode: 'shot'; title: string; url: string; image: string }
  | { ok: false; reason: 'no_chrome' | 'captcha' | 'timeout' | 'unsafe_url' | 'error'; detail?: string; url?: string };

export type VncTarget =
  | { kind: 'ws'; url: string; password: string }
  | { kind: 'tcp'; host: string; port: number; password: string };

/** Pick the implementation for a provider kind. */
export function selectProvider<T>(kind: 'local' | 'orgo', cloud: T, local: T): T {
  return kind === 'orgo' ? cloud : local;
}

/** How to reach a desktop's in-container agent API. */
export interface AgentEndpoint { host: string; token: string }

export interface ComputerProvider {
  workspaces(): Promise<any>;
  createComputer(name: string, idempotencyKey: string): Promise<OrgoComputer>;
  getComputer(id: string): Promise<OrgoComputer>;
  start(id: string): Promise<any>;
  resume(id: string): Promise<any>;
  suspend(id: string): Promise<any>;
  vncPassword(id: string): Promise<{ password: string; desktop_api_token: string }>;
  listScreens(id: string): Promise<OrgoScreen[]>;
  createScreen(id: string): Promise<OrgoScreen>;
  getScreen(id: string, screen: string): Promise<OrgoScreen>;
  deleteScreen(id: string, screen: string): Promise<void>;
  screenshot(id: string, screen?: string): Promise<ScreenshotResult>;
  click(id: string, screen: string | undefined, b: { x: number; y: number; button?: string; double?: boolean }): Promise<void>;
  move(id: string, screen: string | undefined, b: { x: number; y: number }): Promise<void>;
  drag(id: string, screen: string | undefined, b: { start_x: number; start_y: number; end_x: number; end_y: number }): Promise<void>;
  type(id: string, screen: string | undefined, text: string): Promise<void>;
  key(id: string, screen: string | undefined, key: string): Promise<void>;
  scroll(id: string, screen: string | undefined, b: { x: number; y: number; direction: 'up' | 'down'; amount: number }): Promise<void>;
  bash(id: string, screen: string | undefined, command: string, timeout?: number): Promise<BashResult>;
  cdpFetch?(id: string, screen: string | undefined, body: CdpFetchRequest): Promise<CdpFetchResponse>;
  exportFile(id: string, path: string): Promise<ExportResult>;
  vncTarget(id: string, screen?: string): Promise<VncTarget>;
}
