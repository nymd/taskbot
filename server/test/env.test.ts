import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverDir = fileURLToPath(new URL('..', import.meta.url));

function loadEnv(extra: Record<string, string>) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...extra };
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import('./src/env.ts').then((m) => console.log(JSON.stringify(m.env)))"],
    { cwd: serverDir, env },
  );
}

/** Imports env.ts without touching any property, so only load-time work can fail it. */
function importEnv(extra: Record<string, string>) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...extra };
  return spawnSync(process.execPath, ['--import', 'tsx', '-e', "import('./src/env.ts')"], { cwd: serverDir, env });
}

function okEnv(extra: Record<string, string>) {
  const r = loadEnv(extra);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

const LOCAL = { LLM_BASE_URL: 'http://127.0.0.1:8000/v1' };

test('local endpoint, minimal env', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', LLM_BASE_URL: 'http://127.0.0.1:8000/v1/' });
  assert.equal(env.llmBaseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(env.llmIsXai, false);
  assert.equal(env.llmKey, '');
  assert.equal(env.llmModel, 'grok-4.7');
  assert.equal(env.computerProvider, 'local');
  assert.equal(env.orgoKey, '');
  assert.equal(env.port, 8770);
  assert.equal(env.appUrl, 'http://localhost:5180');
  assert.equal(env.serverUrl, 'http://localhost:8770');
  assert.equal(env.llmToolImages, 'output');
  assert.equal(env.searxngUrl, '');
  assert.equal(env.desktopImage, 'taskbot-desktop:latest');
  assert.equal(env.desktopMemoryGb, 8);
});

test('xAI default without a key fails', () => {
  const r = loadEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr.toString(), /Missing env XAI_API_KEY \(or LLM_API_KEY/);
});

test('xAI default with XAI_API_KEY and XAI_MODEL', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', XAI_API_KEY: 'k', XAI_MODEL: 'm' });
  assert.equal(env.llmIsXai, true);
  assert.equal(env.llmKey, 'k');
  assert.equal(env.llmModel, 'm');
  assert.equal(env.xaiModel, 'm');
  assert.equal(env.xaiKey, 'k');
  assert.equal(env.host, '127.0.0.1');
});

test('LLM_MODEL overrides xaiModel for the agent', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, LLM_MODEL: 'local', XAI_MODEL: 'grok-4.6' });
  assert.equal(env.llmModel, 'local');
  assert.equal(env.xaiModel, 'grok-4.6');
  const env2 = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, LLM_MODEL: 'local' });
  assert.equal(env2.xaiModel, 'grok-4.7');
});

test('LLM_API_KEY wins over XAI_API_KEY for llmKey', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, LLM_API_KEY: 'a', XAI_API_KEY: 'b' });
  assert.equal(env.llmKey, 'a');
});

test('non-xAI base URL never uses XAI_API_KEY for llmKey', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, XAI_API_KEY: 'b' });
  assert.equal(env.llmKey, '');
  assert.equal(env.xaiKey, 'b');
});

test('orgo provider without ORGO_API_KEY fails', () => {
  const r = loadEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, COMPUTER_PROVIDER: 'orgo' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr.toString(), /Missing env ORGO_API_KEY/);
});

test('orgo provider with ORGO_API_KEY', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, COMPUTER_PROVIDER: 'orgo', ORGO_API_KEY: 'o' });
  assert.equal(env.computerProvider, 'orgo');
  assert.equal(env.orgoKey, 'o');
});

test('unset provider with ORGO_API_KEY falls back to orgo', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, ORGO_API_KEY: 'o' });
  assert.equal(env.computerProvider, 'orgo');
  assert.equal(env.orgoKey, 'o');
});

test('explicit COMPUTER_PROVIDER=local wins over ORGO_API_KEY', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, COMPUTER_PROVIDER: 'local', ORGO_API_KEY: 'o' });
  assert.equal(env.computerProvider, 'local');
  assert.equal(env.orgoKey, '');
});

test('tool images, searxng, cpus, port', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, LLM_TOOL_IMAGES: 'message', SEARXNG_URL: ' http://h:1/ ', DESKTOP_CPUS: '4', PORT: '9000' });
  assert.equal(env.llmToolImages, 'message');
  assert.equal(env.searxngUrl, 'http://h:1');
  assert.equal(env.desktopCpus, 4);
  assert.equal(env.port, 9000);
  assert.equal(env.serverUrl, 'http://localhost:9000');
});

test('PORT without SERVER_URL sets serverUrl from the parsed port', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, PORT: '9001' });
  assert.equal(env.port, 9001);
  assert.equal(env.serverUrl, 'http://localhost:9001');
});

test('XAI_API_KEY is trimmed', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', XAI_API_KEY: ' k ' });
  assert.equal(env.xaiKey, 'k');
});

test('bad DESKTOP_MEMORY_GB falls back to 8', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, DESKTOP_MEMORY_GB: 'abc' });
  assert.equal(env.desktopMemoryGb, 8);
});

test('unparsable LLM_BASE_URL fails', () => {
  const r = loadEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', LLM_BASE_URL: '::nope' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr.toString(), /Invalid LLM_BASE_URL/);
});

test('empty LLM_BASE_URL falls back to xAI and needs a key', () => {
  const r = loadEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', LLM_BASE_URL: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr.toString(), /Missing env XAI_API_KEY/);
});

test('junk LLM_TOOL_IMAGES falls back to output', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, LLM_TOOL_IMAGES: 'junk' });
  assert.equal(env.llmToolImages, 'output');
});

test('HOST override', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, HOST: '0.0.0.0' });
  assert.equal(env.host, '0.0.0.0');
});

test('unknown COMPUTER_PROVIDER falls back to local', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, COMPUTER_PROVIDER: 'foo' });
  assert.equal(env.computerProvider, 'local');
});

test('SERVER_URL override', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, SERVER_URL: 'https://x.example' });
  assert.equal(env.serverUrl, 'https://x.example');
});

test('desktopNetwork default', () => {
  const env = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL });
  assert.equal(env.desktopNetwork, 'taskbot-desktops');
});

test('desktopTimezone default and override', () => {
  const d = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL });
  assert.equal(d.desktopTimezone, 'America/Vancouver');
  const o = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, DESKTOP_TIMEZONE: ' Europe/Paris ' });
  assert.equal(o.desktopTimezone, 'Europe/Paris');
});

test('ALLOWED_EMAILS parses to a normalised list', () => {
  const e = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, ALLOWED_EMAILS: ' A@B.test , c@d.test ' });
  assert.deepEqual(e.allowedEmails, ['a@b.test', 'c@d.test']);
});

test('whitespace-only ALLOWED_EMAILS counts as unset', () => {
  const e = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, ALLOWED_EMAILS: '   ' });
  assert.deepEqual(e.allowedEmails, []);
});

test('non-blank ALLOWED_EMAILS without any address fails at startup', () => {
  for (const bad of [',,,', ', , ']) {
    const r = importEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, ALLOWED_EMAILS: bad });
    assert.notEqual(r.status, 0, `expected failure for ${JSON.stringify(bad)}`);
    assert.match(r.stderr.toString(), /ALLOWED_EMAILS/);
  }
});

test('composio is optional', () => {
  const env = okEnv({ SESSION_SECRET: 'y', ...LOCAL });
  assert.equal(env.composioKey, '');
});

test('MEETINGS_LINK_LOOKUP defaults to true and 0 turns it off', () => {
  const d = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL });
  assert.equal(d.meetingsLinkLookup, true);
  const off = okEnv({ COMPOSIO_API_KEY: 'x', SESSION_SECRET: 'y', ...LOCAL, MEETINGS_LINK_LOOKUP: '0' });
  assert.equal(off.meetingsLinkLookup, false);
});
