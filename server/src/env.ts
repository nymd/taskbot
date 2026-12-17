function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

const str = (name: string, d: string) => (process.env[name] ?? '').trim() || d;
const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const url = (name: string, d = '') => (process.env[name] ?? '').trim().replace(/\/+$/, '') || d;

/** Comma-separated emails allowed to sign in; empty or whitespace-only means everyone is allowed.
 *  A non-blank value without a single address throws. Called at load so a bad value stops the
 *  server before it listens, and on every read so tests can change the env var at runtime. */
function parseAllowedEmails(): string[] {
  const raw = process.env.ALLOWED_EMAILS ?? '';
  if (!raw.trim()) return [];
  const list = raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[^@,\s]+@[^@,\s]+$/.test(s));
  if (list.length === 0) throw new Error('ALLOWED_EMAILS is set but contains no email addresses');
  return list;
}

parseAllowedEmails();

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

const readerConcurrency = Math.max(1, Math.trunc(num(process.env.READER_CONCURRENCY, 8)));

// num() accepts "0" and negatives; the upload limit must be positive, so anything not > 0 falls back to 25.
const rawFileMaxMb = num(process.env.FILE_MAX_MB, 25);
const fileMaxMb = rawFileMaxMb > 0 ? rawFileMaxMb : 25;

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
  desktopImage: str('DESKTOP_IMAGE', 'taskbot-desktop:latest'),
  desktopNetwork: str('DESKTOP_NETWORK', 'taskbot-desktops'),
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
  /** Serper.dev API key (Google results); when set, search_web asks Serper first and falls back to SearXNG. */
  serperKey: (process.env.SERPER_API_KEY ?? '').trim(),
  /** Two-letter country for search results (e.g. ca); empty = the search provider's default. */
  searchCountry: /^[a-z]{2}$/.test((process.env.SEARCH_COUNTRY ?? '').trim().toLowerCase()) ? (process.env.SEARCH_COUNTRY ?? '').trim().toLowerCase() : '',
  /** OpenAI-compatible base URL of the page reader model (empty = read_pages off). */
  readerBaseUrl: url('READER_LLM_BASE_URL'),
  readerKey: (process.env.READER_LLM_API_KEY ?? '').trim(),
  readerModel: str('READER_LLM_MODEL', 'reader'),
  /** Pages read at once by one read_pages call. */
  readerConcurrency,
  /** Most URLs one read_pages call accepts (default twice the concurrency). */
  readerMaxPages: Math.max(1, Math.trunc(num(process.env.READER_MAX_PAGES, 2 * readerConcurrency))),
  /** Characters of page text sent to the reader per page. */
  readerPageChars: Math.max(1000, Math.trunc(num(process.env.READER_PAGE_CHARS, 12000))),
  /** Seconds one reader request may take. */
  readerTimeoutSec: num(process.env.READER_TIMEOUT_SEC, 90),
  /** Seconds one read_pages call may take in all. */
  readerTotalSec: num(process.env.READER_TOTAL_SEC, 240),
  /** The reader accepts images (screenshots of pages that cannot be read as text). */
  readerVision: (process.env.READER_VISION ?? '1').trim() !== '0',
  /** Top search results pre-read on the reader per search_web call (0 = off). */
  readerPreread: Math.max(0, Math.trunc(num(process.env.READER_PREREAD, 5))),
  /** Most seconds search_web waits for its pre-reads before returning (0 = do not wait). */
  readerPrereadWaitSec: Math.min(30, Math.max(0, num(process.env.READER_PREREAD_WAIT_SEC, 8))),
  /** Routine guardrails: minutes between runs, routines per bot / per user, runs per user per day,
   *  and the seconds of app events folded into one run. 0 turns a limit off. */
  routineMinIntervalMin: num(process.env.ROUTINE_MIN_INTERVAL_MIN, 5),
  routineMaxPerBot: num(process.env.ROUTINE_MAX_PER_BOT, 10),
  routineMaxPerUser: num(process.env.ROUTINE_MAX_PER_USER, 30),
  routineMaxRunsPerDay: num(process.env.ROUTINE_MAX_RUNS_PER_DAY, 200),
  routineEventWindowSec: num(process.env.ROUTINE_EVENT_WINDOW_SEC, 60),
  /** Local meeting notes: ingest token, the user's email, audio dir, transcriber, notes account/folder, voiceprint match threshold. */
  meetingsToken: (process.env.MEETINGS_TOKEN ?? '').trim(),
  meetingsUserEmail: (process.env.MEETINGS_USER_EMAIL ?? '').trim().toLowerCase(),
  meetingsDir: str('MEETINGS_DIR', new URL('../../data/meetings', import.meta.url).pathname),
  /** Where uploaded files are kept. */
  filesDir: str('FILES_DIR', new URL('../../data/files', import.meta.url).pathname),
  /** Largest upload in megabytes; "", non-numbers, "0" and negatives all mean 25. */
  fileMaxMb: fileMaxMb,
  transcriberUrl: url('TRANSCRIBER_URL', 'http://127.0.0.1:8772'),
  meetingsNotesAccount: str('MEETINGS_NOTES_ACCOUNT', ''),
  meetingsNotesFolder: str('MEETINGS_NOTES_FOLDER', 'Meeting notes'),
  meetingsVoiceMatch: num(process.env.MEETINGS_VOICE_MATCH, 0.6),
  /** Search the web for the official link of a tool named in a call (off with 0/false). */
  meetingsLinkLookup: (process.env.MEETINGS_LINK_LOOKUP ?? '').trim() !== '0' && (process.env.MEETINGS_LINK_LOOKUP ?? '').trim() !== 'false',
  /** Lend the meeting model through a host lease service; all three of URL, token and profile enable it. */
  modelLeaseUrl: url('MODEL_LEASE_URL'),
  modelLeaseToken: str('MODEL_LEASE_TOKEN', ''),
  modelLeaseProfile: str('MODEL_LEASE_PROFILE', ''),
  modelLeaseHolder: str('MODEL_LEASE_HOLDER', 'taskbot'),
  sessionSecret: req('SESSION_SECRET'),
  devLogin: process.env.DEV_LOGIN === '1',
  get allowedEmails(): string[] {
    return parseAllowedEmails();
  },
  dbPath: process.env.DB_PATH ?? new URL('../../data/taskbot.db', import.meta.url).pathname,
};

if (env.llmIsXai && !env.llmKey) {
  throw new Error('Missing env XAI_API_KEY (or LLM_API_KEY; set LLM_BASE_URL to use another server)');
}
