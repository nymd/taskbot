import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { containerName, localDesktop } from '../src/desktop/provider.js';
import { desktopEndpoint, desktopSecrets, resetEndpointCacheForTests as resetEndpoint } from '../src/desktop/endpoint.js';
import { inspectContainer, setDockerExec, resetDockerCachesForTests as resetDocker } from '../src/desktop/docker.js';
import { agent } from '../src/desktop/agent-client.js';
import { env } from '../src/env.js';
import { OrgoError } from '../src/provider-types.js';

const ID = containerName('k');
const IP = '10.88.0.10';

interface Call { args: string[]; env?: Record<string, string> }

function fakeDocker(handler: (args: string[]) => { code?: number; stdout?: string; stderr?: string } | undefined) {
  const calls: Call[] = [];
  const exec = async (args: string[], opts: { env?: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: string; stderr: string }> => {
    calls.push({ args, env: opts.env ? { ...opts.env } : undefined });
    const r = handler(args) ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  setDockerExec(exec as never);
  const find = (cmd: string, sub?: string) => calls.filter((c) => c.args[0] === cmd && (!sub || c.args.includes(sub)));
  return { calls, find };
}

function inspectResult(status: string, ip = IP) {
  return JSON.stringify({
    State: { Status: status },
    NetworkSettings: { Networks: { [env.desktopNetwork]: { IPAddress: ip } } },
  });
}

let dockerMock: ReturnType<typeof fakeDocker>;

beforeEach(() => {
  resetEndpoint();
  resetDocker();
  setDockerExec(null);
  mock.method(agent, 'health', async () => true);
  mock.method(agent, 'listScreens', async () => []);
});

test('containerName is stable and unique per key', () => {
  const a1 = containerName('grokbot-box-u1');
  assert.match(a1, /^grokbot-desktop-[0-9a-f]{12}$/);
  assert.equal(a1, containerName('grokbot-box-u1'));
  assert.notEqual(a1, containerName('grokbot-box-u2'));
});

test('desktopSecrets are deterministic, distinct, and well-formed', () => {
  const a = desktopSecrets('a');
  assert.match(a.token, /^[0-9a-f]{64}$/);
  assert.match(a.vncPassword, /^[A-Za-z0-9_-]{8}$/);
  assert.deepEqual(desktopSecrets('a'), a);
  const b = desktopSecrets('b');
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.vncPassword, b.vncPassword);
});

test('workspaces returns the local workspace', async () => {
  const ws = await localDesktop.workspaces();
  assert.equal(ws[0].id, 'local');
});

test('getComputer maps docker statuses to computer statuses', async () => {
  const cases: Array<[string, string]> = [
    ['running', 'running'],
    ['paused', 'suspended'],
    ['exited', 'stopped'],
    ['created', 'stopped'],
    ['dead', 'stopped'],
    ['restarting', 'starting'],
  ];
  for (const [status, want] of cases) {
    dockerMock = fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult(status) } : undefined));
    const c = await localDesktop.getComputer(ID);
    assert.equal(c.status, want, `status ${status}`);
    assert.equal(c.id, ID);
    assert.equal(c.name, ID);
  }
});

test('getComputer on a missing container rejects with 404', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { code: 1, stderr: 'Error: No such container: xyz' } : undefined));
  await assert.rejects(
    () => localDesktop.getComputer(ID),
    (e: unknown) => e instanceof OrgoError && e.status === 404,
  );
});

test('getComputer with an unknown status maps to starting', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult('weird-state') } : undefined));
  assert.equal((await localDesktop.getComputer(ID)).status, 'starting');
});

test('createComputer on a fresh system creates the network and the container', async () => {
  let started = false;
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return a1 === 'inspect' ? { code: 1, stderr: 'Error: No such network: grokbot-desktops' } : {};
    if (cmd === 'inspect') return started ? { stdout: inspectResult('running') } : { code: 1, stderr: 'Error: No such container: xyz' };
    if (cmd === 'run') { started = true; return {}; }
    return {};
  });
  const secrets = desktopSecrets(ID);
  const c = await localDesktop.createComputer('n', 'k');
  assert.equal(c.id, ID);
  assert.equal(c.status, 'running');

  const cmds = dockerMock.calls.map((c2) => c2.args[0] + (c2.args[0] === 'network' ? ' ' + c2.args[1] : ''));
  const netInspect = cmds.indexOf('network inspect');
  const netCreate = cmds.indexOf('network create');
  const run = cmds.indexOf('run');
  const postRunInspect = cmds.findIndex((c, i) => i > run && c === 'inspect');
  assert.ok(netInspect < netCreate, 'network inspect before create');
  assert.ok(netCreate < run, 'network create before run');
  assert.ok(postRunInspect > run, 'inspect after run');

  const create = dockerMock.find('network', 'create')[0];
  assert.ok(create.args.join(' ').includes('com.docker.network.bridge.name=gb-desktops'));
  assert.ok(create.args.join(' ').includes('com.docker.network.bridge.enable_icc=false'));

  const runCall = dockerMock.find('run')[0];
  const argv = runCall.args.join(' ');
  for (const flag of ['--cap-drop ALL', '--security-opt no-new-privileges', '--shm-size 2g', '-e DESKTOP_TOKEN', '-e TZ', '-e LANG', `-v ${ID}-root:/root`]) {
    assert.ok(argv.includes(flag), `run argv has ${flag}`);
  }
  assert.equal(runCall.args[runCall.args.length - 1], env.desktopImage, 'image is the last argv element');
  assert.ok(!runCall.args.some((a) => a.includes(secrets.token)), 'token value is not in the run argv');
  assert.equal(runCall.env?.DESKTOP_TOKEN, secrets.token, 'run env carries the token');
  assert.equal(runCall.env?.TZ, env.desktopTimezone, 'run env carries the timezone');
  assert.equal(runCall.env?.LANG, 'en_US.UTF-8', 'run env carries the locale');
});

test('createComputer creates the network on Docker 29 "not found" stderr', async () => {
  let started = false;
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return a1 === 'inspect' ? { code: 1, stderr: 'Error response from daemon: network grokbot-desktops not found' } : {};
    if (cmd === 'inspect') return started ? { stdout: inspectResult('running') } : { code: 1, stderr: 'Error: No such container: xyz' };
    if (cmd === 'run') { started = true; return {}; }
    return {};
  });
  await localDesktop.createComputer('n', 'k');
  assert.equal(dockerMock.find('network', 'create').length, 1, 'network create was called');
  assert.ok(dockerMock.find('network', 'create')[0].args.join(' ').includes('com.docker.network.bridge.name=gb-desktops'));
});

test('createComputer falls through when the name is already in use', async () => {
  let runCalled = false;
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return runCalled ? { stdout: inspectResult('running') } : { code: 1, stderr: 'Error: No such container: xyz' };
    if (cmd === 'run') { runCalled = true; return { code: 125, stderr: 'docker: Error response from daemon: container name "xyz" is already in use' }; }
    return {};
  });
  const c = await localDesktop.createComputer('n', 'k');
  assert.equal(c.id, ID);
  assert.equal(c.status, 'running');
});

test('createComputer resumes an existing paused container behind an in-use name', async () => {
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { stdout: inspectResult('paused') };
    if (cmd === 'run') return { code: 125, stderr: 'docker: Error response from daemon: container name "xyz" is already in use' };
    return {};
  });
  await localDesktop.createComputer('n', 'k');
  assert.equal(dockerMock.find('unpause').length, 1, 'resumed the existing paused container');
});

test('createComputer with a missing image rejects with a build hint', async () => {
  fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { code: 1, stderr: 'Error: No such container: xyz' };
    if (cmd === 'run') return { code: 125, stderr: `Unable to find image '${env.desktopImage}': pull access denied for grokbot-desktop, repository does not exist` };
    return {};
  });
  await assert.rejects(
    () => localDesktop.createComputer('n', 'k'),
    (e: unknown) => e instanceof OrgoError && e.status === 500 && e.message.includes('npm run desktop:build'),
  );
});

test('resume unpause when paused, start when exited; start on a missing container rejects 404', async () => {
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { stdout: inspectResult('paused') };
    return {};
  });
  await localDesktop.resume(ID);
  assert.equal(dockerMock.find('unpause').length, 1, 'unpause was called');

  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { stdout: inspectResult('exited') };
    return {};
  });
  await localDesktop.resume(ID);
  assert.equal(dockerMock.find('start').length, 1, 'start was called for an exited container');

  fakeDocker((args) => (args[0] === 'start' ? { code: 1, stderr: 'Error: No such container: xyz' } : undefined));
  await assert.rejects(
    () => localDesktop.start(ID),
    (e: unknown) => e instanceof OrgoError && e.status === 404,
  );
});

test('suspend pauses a running container and is a no-op when paused', async () => {
  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { stdout: inspectResult('running') };
    return {};
  });
  await localDesktop.suspend(ID);
  assert.equal(dockerMock.find('pause').length, 1, 'pause was called');

  dockerMock = fakeDocker((args) => {
    const [cmd, a1] = args;
    if (cmd === 'network') return {};
    if (cmd === 'inspect') return { stdout: inspectResult('paused') };
    return {};
  });
  const before = dockerMock.calls.length;
  await localDesktop.suspend(ID);
  assert.equal(dockerMock.calls.length, before + 1, 'only the inspect ran');
});

test('vncTarget ports per screen', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult('running') } : undefined));
  const secrets = desktopSecrets(ID);
  const s2 = await localDesktop.vncTarget(ID, 'screen-2');
  assert.deepEqual(s2, { kind: 'tcp', host: IP, port: 5902, password: secrets.vncPassword });
  const def = await localDesktop.vncTarget(ID, 'default');
  assert.equal(def.kind === 'tcp' ? def.port : null, 5900);
  await assert.rejects(
    () => localDesktop.vncTarget(ID, 'screen-9'),
    (e: unknown) => e instanceof OrgoError && e.status === 404,
  );
});

test('bash passes the endpoint and arguments through', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult('running') } : undefined));
  const bashMock = mock.method(agent, 'bash', async () => ({ success: true, output: '', exit_code: 0 }));
  const secrets = desktopSecrets(ID);
  await localDesktop.bash(ID, 'screen-1', 'ls', 30);
  assert.equal(bashMock.mock.calls.length, 1);
  const [ep, screen, command, timeout] = bashMock.mock.calls[0].arguments;
  assert.deepEqual(ep, { host: IP, token: secrets.token });
  assert.equal(screen, 'screen-1');
  assert.equal(command, 'ls');
  assert.equal(timeout, 30);
});

test('cdpFetch passes the endpoint, screen and body through to the agent', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult('running') } : undefined));
  const cdpFetchMock = mock.method(agent, 'cdpFetch', async () => ({ ok: true, mode: 'read', title: 't', url: 'u', text: 'x' } as const));
  const body = { mode: 'read', bot_id: 'b1', url: 'https://example.com/' } as const;
  const r = await localDesktop.cdpFetch(ID, 'default', body);
  assert.deepEqual(r, { ok: true, mode: 'read', title: 't', url: 'u', text: 'x' });
  assert.equal(cdpFetchMock.mock.calls.length, 1);
  const [ep, screen, gotBody] = cdpFetchMock.mock.calls[0].arguments;
  assert.deepEqual(ep, { host: IP, token: desktopSecrets(ID).token });
  assert.equal(screen, 'default');
  assert.deepEqual(gotBody, body);
});

test('exportFile returns a desktop-files url', async () => {
  const r = await localDesktop.exportFile(ID, '/root/grokbot/files/b/x.md');
  assert.ok(r.url?.startsWith('/api/desktop-files/'), r.url);
});

test('desktopEndpoint rejects with 409 when the container has no IP', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { stdout: inspectResult('created', '') } : undefined));
  await assert.rejects(
    () => desktopEndpoint(ID),
    (e: unknown) => e instanceof OrgoError && e.status === 409,
  );
});

test('inspectContainer returns null for a missing container', async () => {
  fakeDocker((args) => (args[0] === 'inspect' ? { code: 1, stderr: 'Error: No such object: xyz' } : undefined));
  assert.equal(await inspectContainer(ID), null);
});
