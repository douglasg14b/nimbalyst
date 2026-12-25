/**
 * The local runner: a control server and a runner daemon in containers on this
 * machine's own Docker engine (Docker Desktop, Rancher Desktop, OrbStack, or
 * Docker Engine on Linux), created and managed by Nimbalyst through the Docker
 * Engine API (dockerEngine.ts). The same images as a remote setup
 * (packages/runner, README "Local runner"):
 *
 * - `nimbalyst-local-control`: the control server, published on 127.0.0.1 at a
 *   port Docker picks (read back from the container on every connect), its
 *   state in the `nimbalyst-local-control-state` volume;
 * - `nimbalyst-local-runner`: privileged, its own Docker engine plus the daemon
 *   (ISOLATION=runc: there is no Kata here), sessions in the
 *   `nimbalyst-local-runner-docker` and `nimbalyst-local-runner-store` volumes;
 * - a private network between them, where the control server is `control`.
 *
 * The tokens are made at creation and live only in the containers' environment;
 * the desktop reads its client token back from the control container. Anyone
 * who can read that can drive Docker, which is root-equivalent already.
 *
 * The runner shows up as runner id `local-runner` (LOCAL_RUNNER_ID). It keeps
 * running when Nimbalyst quits, like a remote runner (restart policy
 * unless-stopped); idle sessions stop on the control server's usual timer.
 *
 * Changed images or options apply by recreating both containers (the volumes,
 * so every session and prebuilt environment, stay), on a start, or at a turn's
 * start while the runner is idle (`isIdle`); until then `changePending` says so.
 */

import { createHash, randomBytes } from 'crypto';
import type { ControlSessionRecord } from '@nimbalyst/runner/protocol';
import type { ContainerDetails, DockerEnginePort, EngineFacts } from './dockerEngine';
import { LOCAL_RUNNER_ID } from '../runnerMetadata';
import type { ControlTarget, RunnerLog } from '../RunnerService';

export const LOCAL_RUNNER_NAMES = {
  network: 'nimbalyst-local',
  control: 'nimbalyst-local-control',
  runner: 'nimbalyst-local-runner',
  controlState: 'nimbalyst-local-control-state',
  runnerDocker: 'nimbalyst-local-runner-docker',
  runnerStore: 'nimbalyst-local-runner-store',
} as const;

const LABEL = 'nimbalyst.local-runner';
const CONFIG_LABEL = 'nimbalyst.local-runner.config';
const CONTROL_PORT = '8787/tcp';
const GIB = 1024 ** 3;

export interface LocalRunnerOptions {
  controlImage: string;
  runnerImage: string;
  /** Disk the local runner's sessions and prebuilt environments may use before the oldest are slimmed or evicted. */
  budgetBytes: number;
  /** A pull-through Docker Hub cache inside the runner (README "Docker Hub cache"). */
  registryCache: boolean;
}

export type LocalRunnerAction = 'setup' | 'start' | 'stop' | 'remove' | 'apply';

export interface LocalRunnerStatus {
  engine: { reachable: boolean; endpoint?: string; facts?: EngineFacts; error?: string };
  /** Both containers exist. */
  setUp: boolean;
  /** Both containers are running. */
  running: boolean;
  /** ws URL of the control server on this machine, while it runs. */
  controlUrl?: string;
  options: LocalRunnerOptions;
  /** The containers were made with other images or options; applied on the next start, or at a turn's start while the runner is idle. */
  changePending: boolean;
  activity: { action: LocalRunnerAction; progress?: string } | null;
  lastError?: string;
}

/** Where to connect: RunnerService's ControlTarget. */
export type LocalRunnerTarget = ControlTarget;

/** Both containers, inspected together, and whether they were made with other options than the current ones. */
interface Containers {
  control: ContainerDetails | null;
  runner: ContainerDetails | null;
  setUp: boolean;
  running: boolean;
  pending: boolean;
}

export interface LocalRunnerRemoveResult {
  removed: boolean;
  /** Sessions whose latest state this desktop has not copied back yet; deleting the data would lose it. Set when `removed` is false. */
  unconfirmedSessions?: string[];
}

export interface LocalRunnerDeps {
  /** A connected engine, or a rejection saying why there is none. */
  engine(): Promise<DockerEnginePort>;
  options(): LocalRunnerOptions;
  log: RunnerLog;
  fetch?: typeof fetch;
  token?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the control server, then for the runner, after a start. */
  readyTimeoutMs?: number;
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/** Hash of everything that is baked into the containers at creation. */
export function optionsKey(options: LocalRunnerOptions): string {
  return createHash('sha256').update(JSON.stringify([
    options.controlImage, options.runnerImage, options.budgetBytes, options.registryCache,
  ])).digest('hex').slice(0, 16);
}

/** The sparse disk store image: twice the budget, at least 100 GiB. A raised budget grows it on the next start; it never shrinks. */
export function storeBytes(budgetBytes: number): string {
  return `${Math.max(100, Math.ceil((budgetBytes * 2) / GIB))}G`;
}

export function controlSpec(options: LocalRunnerOptions, clientToken: string, runnerToken: string): Record<string, unknown> {
  return {
    Image: options.controlImage,
    Labels: { [LABEL]: '1', [CONFIG_LABEL]: optionsKey(options) },
    Env: [
      // The image names a config file; empty means tokens from the environment (envConfig.ts).
      'CONTROL_CONFIG=',
      `CONTROL_CLIENT_TOKENS=${clientToken}`,
      `CONTROL_RUNNER_TOKENS=${LOCAL_RUNNER_ID}=${runnerToken}`,
      'CONTROL_STATE_PATH=/var/lib/nimbalyst-control/state.sqlite',
      `CONTROL_BUDGET_BYTES=${Math.round(options.budgetBytes)}`,
    ],
    ExposedPorts: { [CONTROL_PORT]: {} },
    HostConfig: {
      // Loopback only, at a port Docker picks: the runner behind it is privileged.
      PortBindings: { [CONTROL_PORT]: [{ HostIp: '127.0.0.1', HostPort: '' }] },
      Mounts: [{ Type: 'volume', Source: LOCAL_RUNNER_NAMES.controlState, Target: '/var/lib/nimbalyst-control' }],
      NetworkMode: LOCAL_RUNNER_NAMES.network,
      RestartPolicy: { Name: 'unless-stopped' },
    },
    NetworkingConfig: { EndpointsConfig: { [LOCAL_RUNNER_NAMES.network]: { Aliases: ['control'] } } },
  };
}

export function runnerSpec(options: LocalRunnerOptions, runnerToken: string): Record<string, unknown> {
  return {
    Image: options.runnerImage,
    Labels: { [LABEL]: '1', [CONFIG_LABEL]: optionsKey(options) },
    Env: [
      'CONTROL_URL=ws://control:8787/v1/connect',
      `RUNNER_TOKEN=${runnerToken}`,
      'RUNNER_NAME=Local runner',
      `STORE_BYTES=${storeBytes(options.budgetBytes)}`,
      // Exact session sizes from devcontainer.json hostRequirements, as Docker CPU and memory limits.
      'SESSION_LIMITS_RUNC=1',
      ...(options.registryCache ? ['REGISTRY_CACHE=1'] : []),
    ],
    HostConfig: {
      // Its own Docker engine and loop-mounted disks need it (README "Local runner").
      Privileged: true,
      Mounts: [
        { Type: 'volume', Source: LOCAL_RUNNER_NAMES.runnerDocker, Target: '/var/lib/docker' },
        { Type: 'volume', Source: LOCAL_RUNNER_NAMES.runnerStore, Target: '/var/lib/nimbalyst-runner' },
      ],
      NetworkMode: LOCAL_RUNNER_NAMES.network,
      RestartPolicy: { Name: 'unless-stopped' },
    },
  };
}

function envValue(env: string[], name: string): string | undefined {
  const entry = env.find((e) => e.startsWith(`${name}=`));
  return entry?.slice(name.length + 1);
}

/** The parts of the control server's `GET /v1/state` read here. */
interface ControlStateView {
  runners?: Array<{ runnerId: string; online: boolean }>;
  sessions?: { openChannels: number; active?: string[] };
  bases?: { byState?: Record<string, number> };
}

export class LocalRunnerManager {
  private activity: LocalRunnerStatus['activity'] = null;
  private lastError: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: LocalRunnerDeps) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.deps.log.warn(`[local-runner] change listener failed: ${message(error)}`);
      }
    }
  }

  private progress(text: string): void {
    if (!this.activity) return;
    this.activity = { ...this.activity, progress: text };
    this.changed();
  }

  /** One lifecycle action at a time. */
  private run<T>(action: LocalRunnerAction, work: (engine: DockerEnginePort) => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(async () => {
      this.activity = { action };
      this.lastError = undefined;
      this.changed();
      try {
        return await work(await this.deps.engine());
      } catch (error) {
        this.lastError = message(error);
        this.deps.log.error(`[local-runner] ${action} failed: ${this.lastError}`);
        throw error;
      } finally {
        this.activity = null;
        this.changed();
      }
    });
    this.queue = next;
    return next;
  }

  async status(): Promise<LocalRunnerStatus> {
    const options = this.deps.options();
    const base: LocalRunnerStatus = {
      engine: { reachable: false },
      setUp: false,
      running: false,
      options,
      changePending: false,
      activity: this.activity,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
    let engine: DockerEnginePort;
    try {
      engine = await this.deps.engine();
      base.engine = { reachable: true, endpoint: engine.label, facts: await engine.facts() };
    } catch (error) {
      base.engine = { reachable: false, error: message(error) };
      return base;
    }
    const { control, setUp, running, pending } = await this.inspect(engine);
    base.setUp = setUp;
    base.running = running;
    base.changePending = pending;
    const port = control?.ports[CONTROL_PORT];
    if (running && port) base.controlUrl = `ws://127.0.0.1:${port}/v1/connect`;
    return base;
  }

  /** Whether the local runner exists on this machine's engine (false when Docker is not reachable). */
  async isSetUp(): Promise<boolean> {
    try {
      return (await this.inspect(await this.deps.engine())).setUp;
    } catch {
      return false;
    }
  }

  private async inspect(engine: DockerEnginePort): Promise<Containers> {
    const [control, runner] = await Promise.all([
      engine.inspectContainer(LOCAL_RUNNER_NAMES.control),
      engine.inspectContainer(LOCAL_RUNNER_NAMES.runner),
    ]);
    const key = optionsKey(this.deps.options());
    const setUp = !!control && !!runner;
    return {
      control,
      runner,
      setUp,
      running: !!control?.running && !!runner?.running,
      pending: setUp && (control!.labels[CONFIG_LABEL] !== key || runner!.labels[CONFIG_LABEL] !== key),
    };
  }

  /** The runner first: its engine stops every session host (README: a stopped host's disks are clean). */
  private async stopBoth(engine: DockerEnginePort): Promise<void> {
    await engine.stopContainer(LOCAL_RUNNER_NAMES.runner, 60);
    await engine.stopContainer(LOCAL_RUNNER_NAMES.control, 10);
  }

  /** Download the images, create the network, volumes and containers, start them and wait for the runner. */
  setUp(): Promise<void> {
    return this.run('setup', async (engine) => {
      await this.create(engine, this.deps.options());
    });
  }

  /** Start both containers; a pending change is applied first (nothing can run while they are stopped). */
  start(): Promise<void> {
    return this.run('start', (engine) => this.startWith(engine));
  }

  stop(): Promise<void> {
    return this.run('stop', async (engine) => {
      await this.stopBoth(engine);
      this.deps.log.info('[local-runner] stopped');
    });
  }

  /**
   * Remove the containers and network. With `deleteData`, also the volumes: every
   * session's workspace and every prebuilt environment on the local runner. That
   * is refused while a session's latest state has not been copied back to this
   * desktop, unless `force`; sessions whose state was copied back are rebuilt
   * from it on their next turn.
   */
  remove(options: { deleteData: boolean; force?: boolean }): Promise<LocalRunnerRemoveResult> {
    return this.run('remove', async (engine) => {
      if (options.deleteData && !options.force) {
        const unconfirmed = await this.unconfirmedSessions(engine);
        if (unconfirmed === null) {
          throw new Error('Cannot check whether every local runner session was copied back to this computer, because the local runner is not running. Start it first, or remove it while keeping its data.');
        }
        if (unconfirmed.length > 0) return { removed: false, unconfirmedSessions: unconfirmed };
      }
      await this.stopBoth(engine);
      await engine.removeContainer(LOCAL_RUNNER_NAMES.runner);
      await engine.removeContainer(LOCAL_RUNNER_NAMES.control);
      await engine.removeNetwork(LOCAL_RUNNER_NAMES.network);
      if (options.deleteData) {
        for (const volume of [LOCAL_RUNNER_NAMES.runnerStore, LOCAL_RUNNER_NAMES.runnerDocker, LOCAL_RUNNER_NAMES.controlState]) {
          await engine.removeVolume(volume);
        }
      }
      this.deps.log.info(`[local-runner] removed${options.deleteData ? ' with its data' : ' (data kept)'}`);
      return { removed: true };
    });
  }

  /** The last lines of a container's log. */
  async logs(which: 'control' | 'runner', tail = 300): Promise<string> {
    const engine = await this.deps.engine();
    return engine.containerLogs(which === 'control' ? LOCAL_RUNNER_NAMES.control : LOCAL_RUNNER_NAMES.runner, tail);
  }

  /**
   * Where to connect, or null when the local runner is not set up (or is
   * stopped and `start` is false). With `start`, a stopped runner is started
   * and a pending change applied while nothing runs, before answering.
   */
  async target(options: { start: boolean }): Promise<LocalRunnerTarget | null> {
    const engine = await this.deps.engine().catch((error: unknown) => {
      throw new Error(`The local runner needs Docker, and no Docker engine answered (${message(error)}). Start Docker and try again.`);
    });
    const found = await this.inspect(engine);
    if (!found.setUp) return null;
    if (!options.start) return found.control!.running ? this.targetOf(found.control!) : null;

    if (!found.running) {
      await this.start();
    } else if (found.pending) {
      // Checked again inside the queue: another turn may have applied it, or started work, meanwhile.
      await this.run('apply', async (eng) => {
        const now = await this.inspect(eng);
        if (now.pending && now.running && await this.isIdle(this.targetOf(now.control!))) await this.create(eng, this.deps.options());
      });
    }
    const control = await engine.inspectContainer(LOCAL_RUNNER_NAMES.control);
    if (!control?.running) throw new Error('The local runner did not start. See Settings > Runners > Local runner for its log.');
    return this.targetOf(control);
  }

  private targetOf(control: { env: string[]; ports: Record<string, number> }): LocalRunnerTarget {
    const port = control.ports[CONTROL_PORT];
    const token = envValue(control.env, 'CONTROL_CLIENT_TOKENS')?.split(',')[0];
    if (!port || !token) throw new Error('The local runner\'s control server container has no published port or client token; remove the local runner and set it up again.');
    return { url: `ws://127.0.0.1:${port}/v1/connect`, token };
  }

  private async startWith(engine: DockerEnginePort): Promise<void> {
    const found = await this.inspect(engine);
    if (!found.setUp) throw new Error('The local runner is not set up. Set it up in Settings > Runners.');
    if (found.pending) {
      await this.create(engine, this.deps.options());
      return;
    }
    await engine.startContainer(LOCAL_RUNNER_NAMES.control);
    await engine.startContainer(LOCAL_RUNNER_NAMES.runner);
    await this.waitReady(engine);
  }

  /** (Re)create both containers with fresh tokens. The volumes, and so the sessions, stay. */
  private async create(engine: DockerEnginePort, options: LocalRunnerOptions): Promise<void> {
    for (const image of [options.controlImage, options.runnerImage]) {
      if (await engine.imageExists(image)) continue;
      this.progress(`Downloading ${image}`);
      await engine.pullImage(image, (status) => this.progress(`${image}: ${status}`));
    }
    this.progress('Creating containers');
    if (!(await engine.networkExists(LOCAL_RUNNER_NAMES.network))) await engine.createNetwork(LOCAL_RUNNER_NAMES.network, { [LABEL]: '1' });
    for (const volume of [LOCAL_RUNNER_NAMES.controlState, LOCAL_RUNNER_NAMES.runnerDocker, LOCAL_RUNNER_NAMES.runnerStore]) {
      await engine.createVolume(volume, { [LABEL]: '1' });
    }
    if ((await this.inspect(engine)).running) await this.stopBoth(engine);
    await engine.removeContainer(LOCAL_RUNNER_NAMES.runner);
    await engine.removeContainer(LOCAL_RUNNER_NAMES.control);
    const token = this.deps.token ?? (() => randomBytes(24).toString('base64url'));
    const clientToken = token();
    const runnerToken = token();
    await engine.createContainer(LOCAL_RUNNER_NAMES.control, controlSpec(options, clientToken, runnerToken));
    await engine.createContainer(LOCAL_RUNNER_NAMES.runner, runnerSpec(options, runnerToken));
    await engine.startContainer(LOCAL_RUNNER_NAMES.control);
    await engine.startContainer(LOCAL_RUNNER_NAMES.runner);
    await this.waitReady(engine);
    this.deps.log.info(`[local-runner] created with ${options.controlImage} and ${options.runnerImage} (config ${optionsKey(options)})`);
  }

  /** Until the control server answers and the runner is connected to it. */
  private async waitReady(engine: DockerEnginePort): Promise<void> {
    this.progress('Waiting for the runner to connect');
    const control = await engine.inspectContainer(LOCAL_RUNNER_NAMES.control);
    if (!control) throw new Error('The local runner\'s control server container disappeared.');
    const target = this.targetOf(control);
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = Date.now() + (this.deps.readyTimeoutMs ?? 120_000);
    let last = 'no answer yet';
    while (Date.now() < deadline) {
      try {
        const state = await this.readState(target);
        if (state.runners?.some((r) => r.runnerId === LOCAL_RUNNER_ID && r.online)) return;
        last = 'the runner has not connected yet';
      } catch (error) {
        last = message(error);
      }
      await sleep(1000);
    }
    throw new Error(`The local runner did not come up (${last}). See its log in Settings > Runners > Local runner.`);
  }

  private async readState<T = ControlStateView>(target: LocalRunnerTarget, path = '/v1/state'): Promise<T> {
    const base = target.url.replace(/^ws/, 'http').replace(/\/v1\/connect$/, '');
    const res = await (this.deps.fetch ?? fetch)(`${base}${path}`, { headers: { Authorization: `Bearer ${target.token}` } });
    if (!res.ok) throw new Error(`control server answered HTTP ${res.status}`);
    return await res.json() as T;
  }

  /**
   * Nothing is going on: no open channel, no session VM running or being
   * created, no prebuild. Session VMs stop after the control server's idle
   * timeout, so a pending change waits at most that long after the last turn.
   */
  private async isIdle(target: LocalRunnerTarget): Promise<boolean> {
    try {
      const state = await this.readState(target);
      return state.sessions?.openChannels === 0
        && (state.sessions.active?.length ?? 0) === 0
        && (state.bases?.byState?.building ?? 0) === 0;
    } catch {
      return false;
    }
  }

  /** Sessions whose latest work is on the runner only, or null when the control server cannot be read. */
  private async unconfirmedSessions(engine: DockerEnginePort): Promise<string[] | null> {
    const { control, runner } = await this.inspect(engine);
    if (!control && !runner) return [];
    if (!control?.running) return null;
    try {
      const sessions = await this.readState<ControlSessionRecord[]>(this.targetOf(control), '/v1/state/sessions');
      return sessions
        // A save outlives its session's disks; unsaved work does not.
        .filter((s) => s.work === 'saved'
          || ((s.work === 'working' || s.work === 'unsaved') && s.state !== 'evicted' && s.state !== 'purged'))
        .map((s) => s.sessionId);
    } catch (error) {
      this.deps.log.warn(`[local-runner] cannot read sessions before removing data: ${message(error)}`);
      return null;
    }
  }
}
