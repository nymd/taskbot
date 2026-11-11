import { execFile } from 'node:child_process';
import { env } from '../env.js';

export class DockerError extends Error {
  constructor(message: string, public code: number | null, public stderr: string) {
    super(message);
  }
}

export type Exec = (args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultExec: Exec = (args, opts) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      args,
      { env: { ...process.env, ...opts.env }, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = typeof (err as any)?.code === 'number' ? (err as any).code : err ? 1 : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });

/** Injectable docker CLI runner: tests mock this instance's `fn` property. */
export const runDocker: { fn: Exec } = { fn: defaultExec };

/** Override the docker CLI runner (tests); null restores the default. */
export function setDockerExec(fn: Exec | null): void {
  runDocker.fn = fn ?? defaultExec;
}

export async function docker(args: string[], opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string> {
  const { code, stdout, stderr } = await runDocker.fn(args, { env: opts?.env, timeoutMs: opts?.timeoutMs ?? 60_000 });
  if (code !== 0) {
    throw new DockerError(`docker ${args[0]} failed: ${stderr.trim() || 'exit ' + code}`, code, stderr);
  }
  return stdout.trim();
}

export interface ContainerInfo { name: string; status: string; ip: string | null }

export async function inspectContainer(name: string): Promise<ContainerInfo | null> {
  let out: string;
  try {
    out = await docker(['inspect', '--type', 'container', '--format', '{{json .}}', name]);
  } catch (e) {
    if (e instanceof DockerError && /No such (container|object)/.test(e.stderr)) return null;
    throw e;
  }
  const j = JSON.parse(out);
  let ip: string | null = null;
  const net = j?.NetworkSettings?.Networks?.[env.desktopNetwork];
  if (net?.IPAddress) ip = net.IPAddress;
  return { name, status: j?.State?.Status ?? '', ip };
}

let networkPromise: Promise<void> | null = null;

export async function ensureNetwork(): Promise<void> {
  if (networkPromise) return networkPromise;
  networkPromise = (async () => {
    try {
      await docker(['network', 'inspect', env.desktopNetwork]);
    } catch (e) {
      if (!(e instanceof DockerError && /No such (network|object)|network .* not found/.test(e.stderr))) throw e;
      try {
        await docker(['network', 'create', '--driver', 'bridge',
          '--opt', 'com.docker.network.bridge.name=gb-desktops',
          '--opt', 'com.docker.network.bridge.enable_icc=false',
          env.desktopNetwork]);
      } catch (e2) {
        if (e2 instanceof DockerError && /already exists/.test(e2.stderr)) return;
        throw e2;
      }
    }
  })();
  try {
    await networkPromise;
  } catch (e) {
    networkPromise = null;
    throw e;
  }
}

/** Clear the cached network promise (tests). */
export function resetDesktopCachesForTests(): void {
  networkPromise = null;
}
