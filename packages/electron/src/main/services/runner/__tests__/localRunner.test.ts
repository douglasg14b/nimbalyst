// @vitest-environment node
import { createHash } from 'crypto';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { demuxLogs, dockerEndpoints, endpointFromHost, type ContainerDetails, type DockerEnginePort } from '../local/dockerEngine';
import { LOCAL_RUNNER_NAMES, LocalRunnerManager, type LocalRunnerOptions } from '../local/localRunner';
import { LOCAL_RUNNER_ID } from '../runnerMetadata';

/** An in-memory Docker engine: containers, volumes, a network and images. */
class FakeEngine implements DockerEnginePort {
  readonly label = 'npipe:////./pipe/fake';
  images = new Set<string>();
  pulled: string[] = [];
  volumes = new Set<string>();
  networks = new Set<string>();
  containers = new Map<string, { spec: any; running: boolean; port: number }>();
  nextPort = 50000;
  facts = vi.fn(async () => ({ version: '27.0', apiVersion: '1.47', os: 'linux', arch: 'amd64', operatingSystem: 'Docker Desktop', cpus: 8, memoryBytes: 16e9 }));
  imageExists = vi.fn(async (ref: string) => this.images.has(ref));
  pullImage = vi.fn(async (ref: string) => { this.pulled.push(ref); this.images.add(ref); });
  networkExists = vi.fn(async (name: string) => this.networks.has(name));
  createNetwork = vi.fn(async (name: string) => { this.networks.add(name); });
  removeNetwork = vi.fn(async (name: string) => { this.networks.delete(name); });
  createVolume = vi.fn(async (name: string) => { this.volumes.add(name); });
  removeVolume = vi.fn(async (name: string) => { this.volumes.delete(name); });
  createContainer = vi.fn(async (name: string, spec: Record<string, unknown>) => {
    this.containers.set(name, { spec, running: false, port: this.nextPort++ });
  });
  inspectContainer = vi.fn(async (name: string): Promise<ContainerDetails | null> => {
    const c = this.containers.get(name);
    if (!c) return null;
    return {
      name,
      running: c.running,
      status: c.running ? 'running' : 'exited',
      env: c.spec.Env,
      labels: c.spec.Labels,
      ports: c.spec.ExposedPorts ? { '8787/tcp': c.port } : {},
    };
  });
  startContainer = vi.fn(async (name: string) => { this.containers.get(name)!.running = true; });
  stopContainer = vi.fn(async (name: string) => { const c = this.containers.get(name); if (c) c.running = false; });
  removeContainer = vi.fn(async (name: string) => { this.containers.delete(name); });
  containerLogs = vi.fn(async () => 'log');
}

const options = (over: Partial<LocalRunnerOptions> = {}): LocalRunnerOptions => ({
  controlImage: 'ghcr.io/x/control:1', runnerImage: 'ghcr.io/x/runner:1', budgetBytes: 60e9, registryCache: true, ...over,
});

/** The control server's HTTP state API as the manager reads it. */
function fakeControl(state: { online?: boolean; openChannels?: number; active?: string[]; sessions?: any[] }) {
  return vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    const body = url.endsWith('/v1/state/sessions')
      ? state.sessions ?? []
      : {
        runners: [{ runnerId: LOCAL_RUNNER_ID, online: state.online ?? true }],
        sessions: { openChannels: state.openChannels ?? 0, active: state.active ?? [] },
        bases: { byState: {} },
        auth: init?.headers?.Authorization,
      };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
}

function make(over: { options?: LocalRunnerOptions; control?: Parameters<typeof fakeControl>[0] } = {}) {
  const engine = new FakeEngine();
  let current = over.options ?? options();
  let n = 0;
  const control = { online: true, ...over.control };
  const fetch = fakeControl(control);
  const manager = new LocalRunnerManager({
    engine: async () => engine,
    options: () => current,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    fetch: fetch as unknown as typeof globalThis.fetch,
    token: () => `token-${++n}`,
    sleep: async () => {},
    readyTimeoutMs: 50,
  });
  return { engine, manager, fetch, control, setOptions: (o: LocalRunnerOptions) => { current = o; } };
}

describe('LocalRunnerManager', () => {
  it('sets up a loopback-only control server and a privileged runner that share tokens, pulling only missing images', async () => {
    const { engine, manager } = make();
    engine.images.add('ghcr.io/x/control:1');
    await manager.setUp();

    expect(engine.pulled).toEqual(['ghcr.io/x/runner:1']);
    expect([...engine.volumes].sort()).toEqual([
      LOCAL_RUNNER_NAMES.controlState, LOCAL_RUNNER_NAMES.runnerDocker, LOCAL_RUNNER_NAMES.runnerStore,
    ].sort());
    const control = engine.containers.get(LOCAL_RUNNER_NAMES.control)!.spec;
    const runner = engine.containers.get(LOCAL_RUNNER_NAMES.runner)!.spec;
    expect(control.HostConfig.PortBindings['8787/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: '' }]);
    expect(control.Env).toContain('CONTROL_CLIENT_TOKENS=token-1');
    expect(control.Env).toContain(`CONTROL_RUNNER_TOKENS=${LOCAL_RUNNER_ID}=token-2`);
    expect(control.Env).toContain('CONTROL_BUDGET_BYTES=60000000000');
    expect(runner.HostConfig.Privileged).toBe(true);
    expect(runner.Env).toEqual(expect.arrayContaining(['RUNNER_TOKEN=token-2', 'SESSION_LIMITS_RUNC=1', 'REGISTRY_CACHE=1', 'STORE_BYTES=112G']));
    expect(runner.HostConfig.PortBindings).toBeUndefined();

    const status = await manager.status();
    expect(status).toMatchObject({ setUp: true, running: true, changePending: false, controlUrl: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/connect$/) });
  });

  it('answers where to connect, starting a stopped runner only when asked', async () => {
    const { engine, manager } = make();
    expect(await manager.target({ start: true })).toBeNull(); // not set up
    await manager.setUp();
    await manager.stop();

    expect(await manager.target({ start: false })).toBeNull();
    const target = await manager.target({ start: true });
    expect(target).toEqual({ url: `ws://127.0.0.1:${engine.containers.get(LOCAL_RUNNER_NAMES.control)!.port}/v1/connect`, token: 'token-1' });
    expect(engine.containers.get(LOCAL_RUNNER_NAMES.runner)!.running).toBe(true);
  });

  it('applies changed options by recreating the containers only while nothing runs, keeping the volumes', async () => {
    const { engine, manager, control, setOptions } = make();
    await manager.setUp();
    setOptions(options({ budgetBytes: 100e9 }));
    expect((await manager.status()).changePending).toBe(true);

    control.active = ['s-1'];
    await manager.target({ start: true });
    expect(engine.containers.get(LOCAL_RUNNER_NAMES.control)!.spec.Env).toContain('CONTROL_BUDGET_BYTES=60000000000');

    control.active = [];
    const target = await manager.target({ start: true });
    expect(engine.containers.get(LOCAL_RUNNER_NAMES.control)!.spec.Env).toContain('CONTROL_BUDGET_BYTES=100000000000');
    expect(target?.token).toBe('token-3');
    expect(engine.removeVolume).not.toHaveBeenCalled();
    expect((await manager.status()).changePending).toBe(false);
  });

  it('applies a change once when two turns start together, stopping the runner gracefully first', async () => {
    const { engine, manager, setOptions } = make();
    await manager.setUp();
    engine.createContainer.mockClear();
    setOptions(options({ registryCache: false }));

    const [a, b] = await Promise.all([manager.target({ start: true }), manager.target({ start: true })]);
    expect(engine.createContainer).toHaveBeenCalledTimes(2); // control and runner, once
    expect(a).toEqual(b);
    expect(engine.stopContainer).toHaveBeenCalledWith(LOCAL_RUNNER_NAMES.runner, 60);
  });

  it('refuses to delete the data while a session was not copied back, unless forced', async () => {
    const { engine, manager, control } = make();
    await manager.setUp();
    control.sessions = [
      { sessionId: 's-copied', state: 'stopped', lastActiveAt: '2026-12-09T10:00:00Z', kitConfirmedAt: '2026-12-09T10:00:00Z' },
      { sessionId: 's-pending', state: 'running', lastActiveAt: '2026-12-09T11:00:00Z', kitConfirmedAt: '2026-12-09T10:00:00Z' },
      { sessionId: 's-gone', state: 'evicted', lastActiveAt: '2026-12-09T11:00:00Z' },
    ];

    expect(await manager.remove({ deleteData: true })).toEqual({ removed: false, unconfirmedSessions: ['s-pending'] });
    expect(engine.containers.size).toBe(2);

    expect(await manager.remove({ deleteData: true, force: true })).toEqual({ removed: true });
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
  });

  it('keeps the volumes when removing without deleting the data', async () => {
    const { engine, manager } = make();
    await manager.setUp();
    await manager.stop();
    expect(await manager.remove({ deleteData: false })).toEqual({ removed: true });
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(3);
  });

  it('fails a setup whose runner never connects, with the reason', async () => {
    const { manager } = make({ control: { online: false } });
    await expect(manager.setUp()).rejects.toThrow(/did not come up \(the runner has not connected yet\)/);
    expect((await manager.status()).lastError).toMatch(/did not come up/);
  });
});

describe('Docker engine endpoints', () => {
  it('reads npipe, unix and plain tcp hosts, and skips what it cannot use', () => {
    expect(endpointFromHost('npipe:////./pipe/dockerDesktopLinuxEngine')).toMatchObject({ kind: 'socket', socketPath: '\\\\.\\pipe\\dockerDesktopLinuxEngine' });
    expect(endpointFromHost('unix:///var/run/docker.sock')).toMatchObject({ kind: 'socket', socketPath: '/var/run/docker.sock' });
    expect(endpointFromHost('tcp://127.0.0.1:2375')).toMatchObject({ kind: 'tcp', host: '127.0.0.1', port: 2375 });
    expect(endpointFromHost('ssh://me@host')).toBeNull();
  });

  it('tries DOCKER_HOST, then the current Docker context, then the platform defaults', () => {
    const home = path.join('/home', 'me');
    const contextDir = createHash('sha256').update('rancher-desktop').digest('hex');
    const files: Record<string, string> = {
      [path.join(home, '.docker', 'config.json')]: JSON.stringify({ currentContext: 'rancher-desktop' }),
      [path.join(home, '.docker', 'contexts', 'meta', contextDir, 'meta.json')]: JSON.stringify({ Endpoints: { docker: { Host: 'unix:///home/me/.rd/docker.sock' } } }),
    };
    const readFile = (file: string) => {
      if (!(file in files)) throw new Error('ENOENT');
      return files[file];
    };
    const found = dockerEndpoints({ env: { DOCKER_HOST: 'unix:///tmp/custom.sock' }, homedir: home, platform: 'linux', readFile });
    expect(found.map((e) => (e.kind === 'socket' ? e.socketPath : e.host))).toEqual(['/tmp/custom.sock', '/home/me/.rd/docker.sock', '/var/run/docker.sock']);

    const windows = dockerEndpoints({ env: {}, homedir: home, platform: 'win32', readFile: () => { throw new Error('ENOENT'); } });
    expect(windows.map((e) => (e.kind === 'socket' ? e.socketPath : ''))).toEqual(['\\\\.\\pipe\\dockerDesktopLinuxEngine', '\\\\.\\pipe\\docker_engine']);
  });

  it('splits a multiplexed log stream, and passes a TTY log through', () => {
    const frame = (stream: number, text: string) => {
      const body = Buffer.from(text);
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(body.length, 4);
      return Buffer.concat([header, body]);
    };
    expect(demuxLogs(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')]))).toBe('out\nerr\n');
    expect(demuxLogs(Buffer.from('plain text log\n'))).toBe('plain text log\n');
  });
});
