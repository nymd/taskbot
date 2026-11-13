function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

const str = (name: string, d: string) => (process.env[name] ?? '').trim() || d;
const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const url = (name: string, d = '') => (process.env[name] ?? '').trim().replace(/\/+$/, '') || d;

const rawLlmBaseUrl = (process.env.LLM_BASE_URL ?? '').trim();
let llmBaseUrl: string;
let llmIsXai: boolean;
if (!rawLlmBaseUrl) {
  llmBaseUrl = 'https://api.x.ai/v1';
  llmIsXai = true;
} else {
  let parsed: URL;
  try {
    parsed = new URL(rawLlmBaseUrl);
  } catch {
    throw new Error(`Invalid LLM_BASE_URL: ${rawLlmBaseUrl}`);
  }
  llmBaseUrl = rawLlmBaseUrl.replace(/\/+$/, '');
  llmIsXai = parsed.hostname === 'api.x.ai';
}

const port = num(process.env.PORT, 8770);
const rawProvider = (process.env.COMPUTER_PROVIDER ?? '').trim();
const orgoKey = (process.env.ORGO_API_KEY ?? '').trim();
const computerProvider = (rawProvider === 'orgo' ? 'orgo' : rawProvider === 'local' ? 'local' : orgoKey ? 'orgo' : 'local') as 'local' | 'orgo';

export const env = {
  port,
  appUrl: str('APP_URL', 'http://localhost:5180'),
  /** Public URL of this server, used for OAuth callbacks. */
  serverUrl: str('SERVER_URL', `http://localhost:${port}`),
  /** OpenAI-compatible base URL for the agent LLM (defaults to xAI). */
  llmBaseUrl,
  llmKey: (process.env.LLM_API_KEY ?? '').trim() || (llmIsXai ? (process.env.XAI_API_KEY ?? '').trim() : ''),
  llmModel: str('LLM_MODEL', str('XAI_MODEL', 'grok-4.7')),
  llmIsXai,
  llmToolImages: ((process.env.LLM_TOOL_IMAGES ?? '').trim() === 'message' ? 'message' : 'output') as 'output' | 'message',
  /** xAI key, used for voice only. */
  xaiKey: (process.env.XAI_API_KEY ?? '').trim(),
  xaiModel: str('XAI_MODEL', 'grok-4.7'),
  host: str('HOST', '127.0.0.1'),
  composioKey: (process.env.COMPOSIO_API_KEY ?? '').trim(),
  computerProvider,
  orgoKey: computerProvider === 'orgo' ? (orgoKey || req('ORGO_API_KEY')) : '',
  /** Orgo workspace that holds every user's box. */
  orgoWorkspaceId: process.env.ORGO_WORKSPACE_ID ?? '',
  /** Orgo box size for new users. */
  orgoRamGb: Number(process.env.ORGO_RAM_GB ?? 8),
  orgoCpu: Number(process.env.ORGO_CPU ?? 2),
  orgoResolution: process.env.ORGO_RESOLUTION ?? '1280x800x24',
  /** Local Docker desktop settings. */
  desktopImage: str('DESKTOP_IMAGE', 'grokbot-desktop:latest'),
  desktopNetwork: str('DESKTOP_NETWORK', 'grokbot-desktops'),
  desktopMemoryGb: num(process.env.DESKTOP_MEMORY_GB, 8),
  desktopCpus: num(process.env.DESKTOP_CPUS, 2),
  desktopResolution: str('DESKTOP_RESOLUTION', '1280x800x24'),
  /** Timezone for new desktops (the bot's Chrome reports it); an IANA name. */
  desktopTimezone: str('DESKTOP_TIMEZONE', 'America/Vancouver'),
  /** Page-level checks get this many seconds to clear by themselves before the user is asked. */
  captchaAutopassSec: num(process.env.CAPTCHA_AUTOPASS_SEC, 8),
  /** Minutes the bot waits for the user to solve a page-level check before giving up. */
  captchaWaitMin: num(process.env.CAPTCHA_WAIT_MIN, 10),
  /** SearXNG base URL for local web search (empty = web search off). */
  searxngUrl: url('SEARXNG_URL'),
  /** Routine guardrails: minutes between runs, routines per bot / per user, runs per user per day,
   *  and the seconds of app events folded into one run. 0 turns a limit off. */
  routineMinIntervalMin: num(process.env.ROUTINE_MIN_INTERVAL_MIN, 5),
  routineMaxPerBot: num(process.env.ROUTINE_MAX_PER_BOT, 10),
  routineMaxPerUser: num(process.env.ROUTINE_MAX_PER_USER, 30),
  routineMaxRunsPerDay: num(process.env.ROUTINE_MAX_RUNS_PER_DAY, 200),
  routineEventWindowSec: num(process.env.ROUTINE_EVENT_WINDOW_SEC, 60),
  sessionSecret: req('SESSION_SECRET'),
  devLogin: process.env.DEV_LOGIN === '1',
  dbPath: process.env.DB_PATH ?? new URL('../../data/grokbot.db', import.meta.url).pathname,
};

if (env.llmIsXai && !env.llmKey) {
  throw new Error('Missing env XAI_API_KEY (or LLM_API_KEY; set LLM_BASE_URL to use another server)');
}
