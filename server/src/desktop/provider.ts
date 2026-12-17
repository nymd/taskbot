import { createHash } from 'node:crypto';
import { env } from '../env.js';
import { OrgoError, type ComputerProvider, type OrgoComputer, type ExportResult, type VncTarget } from '../provider-types.js';
import { agent } from './agent-client.js';
import { desktopEndpoint, desktopSecrets, forgetEndpoint } from './endpoint.js';
import { DockerError, docker, ensureNetwork, inspectContainer } from './docker.js';
import { signFileToken } from './files.js';

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** Deterministic container name for an idempotency key. */
export function containerName(key: string): string {
  return 'taskbot-desktop-' + sha256hex(key).slice(0, 12);
}

function mapStatus(status: string): string {
  if (status === 'running') return 'running';
  if (status === 'paused') return 'suspended';
  if (status === 'created' || status === 'exited' || status === 'dead') return 'stopped';
  return 'starting';
}

function missingDesktop(id: string): OrgoError {
  return new OrgoError(404, 'not_found', `Desktop ${id} not found`);
}

/** Map a docker "No such container/object" error to a 404 so callers forget deleted desktops. */
function notFoundIfMissing(id: string, e: unknown): never {
  if (e instanceof DockerError && /No such (container|object)/.test(e.stderr)) throw missingDesktop(id);
  throw e;
}

const computerFrom = (id: string, info: { status: string }): OrgoComputer => ({
  id,
  name: id,
  status: mapStatus(info.status),
  resolution: env.desktopResolution,
  asleep: null,
});

async function getComputer(id: string): Promise<OrgoComputer> {
  const info = await inspectContainer(id);
  if (!info) throw missingDesktop(id);
  return computerFrom(id, info);
}

async function waitHealthy(id: string): Promise<void> {
  forgetEndpoint(id);
  const deadline = Date.now() + 90_000;
  for (;;) {
    let healthy = false;
    try {
      const ep = await desktopEndpoint(id);
      healthy = await agent.health(ep);
    } catch (e) {
      if (!(e instanceof OrgoError && e.status === 409)) throw e;
    }
    if (healthy) return;
    if (Date.now() + 500 > deadline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new OrgoError(504, 'timeout', `Desktop ${id} did not become ready`);
}

const runArgs = (id: string, name: string): string[] => [
  'run', '-d', '--name', id, '--hostname', 'taskbot', '--network', env.desktopNetwork,
  '--memory', `${env.desktopMemoryGb}g`, '--cpus', String(env.desktopCpus),
  '--shm-size', '2g', '--pids-limit', '4096',
  '--cap-drop', 'ALL',
  '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
  '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'KILL',
  '--security-opt', 'no-new-privileges', '--restart', 'unless-stopped',
  '-e', 'DESKTOP_TOKEN', '-e', 'VNC_PASSWORD', '-e', 'RESOLUTION', '-e', 'TZ', '-e', 'LANG',
  '-v', `${id}-root:/root`,
  '--label', 'taskbot.desktop=1', '--label', `taskbot.name=${name}`,
  env.desktopImage,
];

async function createFresh(id: string, name: string): Promise<OrgoComputer> {
  await ensureNetwork();
  try {
    await docker(runArgs(id, name), {
      env: { DESKTOP_TOKEN: desktopSecrets(id).token, VNC_PASSWORD: desktopSecrets(id).vncPassword, RESOLUTION: env.desktopResolution, TZ: env.desktopTimezone, LANG: 'en_US.UTF-8' },
      timeoutMs: 120_000,
    });
  } catch (e) {
    if (e instanceof DockerError && /Unable to find image|pull access denied/.test(e.stderr)) {
      throw new OrgoError(500, 'no_image', `Desktop image ${env.desktopImage} not found: run npm run desktop:build`);
    }
    if (e instanceof DockerError && /is already in use/.test(e.stderr)) {
      const info = await inspectContainer(id);
      if (info) return localDesktop.resume(id);
      throw e;
    }
    throw e;
  }
  await waitHealthy(id);
  return getComputer(id);
}

export const localDesktop: ComputerProvider = {
  workspaces: async () => [{ id: 'local', name: 'Local Docker' }],

  createComputer: async (name, key) => {
    const id = containerName(key);
    const existing = await inspectContainer(id);
    if (existing) {
      await localDesktop.resume(id);
      return getComputer(id);
    }
    return createFresh(id, name);
  },

  getComputer,

  start: async (id) => {
    forgetEndpoint(id);
    try {
      await docker(['start', id]);
    } catch (e) {
      notFoundIfMissing(id, e);
    }
    await waitHealthy(id);
    return getComputer(id);
  },

  resume: async (id) => {
    forgetEndpoint(id);
    const info = await inspectContainer(id);
    if (!info) throw missingDesktop(id);
    if (info.status === 'paused') {
      try {
        await docker(['unpause', id]);
      } catch (e) {
        notFoundIfMissing(id, e);
      }
    } else if (info.status === 'created' || info.status === 'exited' || info.status === 'dead') {
      try {
        await docker(['start', id]);
      } catch (e) {
        notFoundIfMissing(id, e);
      }
    }
    await waitHealthy(id);
    return getComputer(id);
  },

  suspend: async (id) => {
    forgetEndpoint(id);
    const info = await inspectContainer(id);
    if (!info) throw missingDesktop(id);
    if (info.status !== 'running') return {};
    try {
      await docker(['pause', id]);
    } catch (e) {
      notFoundIfMissing(id, e);
    }
    return {};
  },

  vncPassword: async (id) => {
    const s = desktopSecrets(id);
    return { password: s.vncPassword, desktop_api_token: s.token };
  },

  listScreens: (id) => desktopEndpoint(id).then((ep) => agent.listScreens(ep)),
  createScreen: (id) => desktopEndpoint(id).then((ep) => agent.createScreen(ep)),
  getScreen: (id, screen) => desktopEndpoint(id).then((ep) => agent.getScreen(ep, screen)),
  deleteScreen: (id, screen) => desktopEndpoint(id).then((ep) => agent.deleteScreen(ep, screen)),
  screenshot: (id, screen?) => desktopEndpoint(id).then((ep) => agent.screenshot(ep, screen)),
  click: (id, screen, b) => desktopEndpoint(id).then((ep) => agent.click(ep, screen, b)),
  move: (id, screen, b) => desktopEndpoint(id).then((ep) => agent.move(ep, screen, b)),
  drag: (id, screen, b) => desktopEndpoint(id).then((ep) => agent.drag(ep, screen, b)),
  type: (id, screen, text) => desktopEndpoint(id).then((ep) => agent.type(ep, screen, text)),
  key: (id, screen, key) => desktopEndpoint(id).then((ep) => agent.key(ep, screen, key)),
  scroll: (id, screen, b) => desktopEndpoint(id).then((ep) => agent.scroll(ep, screen, b)),
  bash: (id, screen, command, timeout?) => desktopEndpoint(id).then((ep) => agent.bash(ep, screen, command, timeout)),
  cdpFetch: (id, screen, body) => desktopEndpoint(id).then((ep) => agent.cdpFetch(ep, screen, body)),

  exportFile: async (id, path): Promise<ExportResult> => ({
    url: '/api/desktop-files/' + signFileToken(id, path),
  }),

  vncTarget: async (id, screen = 'default'): Promise<VncTarget> => {
    let port = 5900;
    if (screen !== 'default' && screen !== '') {
      const m = /^screen-([123])$/.exec(screen);
      if (!m) throw new OrgoError(404, 'unknown_screen', `Desktop ${id} has no screen ${screen}`);
      port = 5900 + Number(m[1]);
    }
    const ep = await desktopEndpoint(id);
    return { kind: 'tcp', host: ep.host, port, password: desktopSecrets(id).vncPassword };
  },
};
