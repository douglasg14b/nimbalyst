// Sessions on this runner: one session host per session, and the dev container
// inside it (README "Isolation: one microVM per session").
//
// - The session host is a container on the runner's engine, started with the
//   runtime chosen by ISOLATION (Kata in production, so it is a microVM, with
//   KATA_HOST_PRIVILEGES; runc gets --privileged), running its own dockerd. It
//   mounts only daemon-owned named volumes: nim-disk-<id> (a bind of the
//   session's directory in the disk store) at /nim/disks and nim-mirrors read-only at /mirrors. Its entrypoint
//   loop-mounts the raw disks (docker.img at /var/lib/docker, ws.img at
//   /workspaces, home.img at HOST_CLAUDE_HOME). An older session has its Claude
//   files in the volume nim-home-<id>, which it keeps: it is mounted at
//   HOST_CLAUDE_HOME, and the session never gets a home.img. It carries the labels
//   nimbalyst.session=<id>, nimbalyst.managed=1 and nimbalyst.layout=disk1 so a
//   restarted daemon rediscovers it.
// - The clone, `devcontainer up` (or `docker run` of the default image) and the
//   dev container all live inside the session host and are driven by its setup
//   script (docker/nim-session-setup.mjs) from a spec the control server builds.
//   The daemon only adds host facts; it does not interpret repo or image fields.
// - The workspace path is the same in every session (/workspaces/project), and
//   the dev container carries the stable label nimbalyst.devcontainer=1, so a
//   session cloned from a base (revision 4) finds and reuses the base's dev
//   container instead of building one.
//
// The daemon never reads workspace files and never runs git or the devcontainer
// CLI on the runner, so neither a planted symlink nor a ${localEnv:...} reference
// in a definition can reach runner files or daemon secrets.
//
// Locks, always taken in this order:
// 1. One per session, for everything that changes its host or disks. A session
//    that will not stop holds up nobody else.
// 2. One per base, for cloning from it, making it and deleting it, so a base is
//    never deleted while a session clones it.
// 3. The change gate, around every step that adds or removes disks and volumes,
//    and around the inventory's reading, so an inventory never mixes sizes from
//    before and after a removal. `docker stop` and `docker rm` stay outside it: they
//    may take minutes and free nothing.
// `docker ps` is asked without a lock, so its answer may be older than what a
// lifecycle step did meanwhile; refresh() then leaves that session alone.
import { createHash } from 'node:crypto';
import { stat, statfs } from 'node:fs/promises';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { RUNNER_CLAUDE_HOME, RUNNER_DEFAULT_DEV_DOCKERFILE, RUNNER_DEV_CONTAINER_FEATURES } from '../protocol/claudeConfig.ts';
import type { RunnerBaseInfo, SessionCreateParams, SessionInfo, SessionRepoSpec, SessionSetupSpec, SystemUsage } from '../protocol/messages.ts';
import { ensureOk, type CommandRunner, type CommandResult } from './command.ts';
import { DOCKER_IMG, HOME_IMG, WS_IMG, type DiskBytes, type DiskStore, type StoreTotals } from './diskStore.ts';
import { DaemonError } from './errors.ts';
import { inHost, TOOLS_BIN_IN_CONTAINER, type ExecTarget } from './exec.ts';
import { parseHostRequirements, type SessionResources } from './hostRequirements.ts';
import { reservedBytes, type SessionVm } from './vmMemory.ts';
import { buildSessions, ChangeGate, KeyedMutex, parseDockerUsage, type DockerUsage, type SessionSizes } from './inventory.ts';

export const LABEL_SESSION = 'nimbalyst.session';
export const LABEL_MANAGED = 'nimbalyst.managed';
/** Rev 4 session hosts; hosts without it are rev 3 (volume layout) and are not used. */
export const LABEL_LAYOUT = 'nimbalyst.layout';
export const LAYOUT = 'disk1';
/** The dev container inside a session host; one per host, so the label alone finds it in a clone. */
export const DEV_LABEL = 'nimbalyst.devcontainer=1';
/** Bare mirrors, one per repoId: /mirrors/<repoId>.git inside session hosts and git helpers. */
export const MIRRORS_VOLUME = 'nim-mirrors';
export const HOST_MIRRORS = '/mirrors';
/** Each desktop's Claude config: /config/<storeId>.git inside git helpers. No session host mounts it. */
export const CONFIG_VOLUME = 'nim-config';
export const HOST_CONFIG = '/config';
/** The Docker Hub cache's blobs (registryCache.ts; the installer creates it). */
const REGISTRY_CACHE_VOLUME = 'nim-registry-mirror';
/** Claude state inside the dev container; ~/.claude links here. The desktop rewrites config paths to it. */
export const CLAUDE_HOME_MOUNT = RUNNER_CLAUDE_HOME;
export const CLAUDE_IN_CONTAINER = '/usr/local/bin/claude';
/** Session-host paths (inside the session host image). */
export const HOST_DISKS = '/nim/disks';
export const HOST_CLAUDE_HOME = '/nim/claude-home';
export const HOST_CLAUDE_BINARY = '/opt/claude/claude';
/**
 * The pinned GitHub CLI, mounted like the Claude binary into every dev container,
 * at GH_IN_CONTAINER in a directory the CLI's PATH ends with (exec.ts), so it
 * never shadows a gh the dev container image already has.
 */
export const HOST_GH_BINARY = '/opt/gh/gh';
export const GH_IN_CONTAINER = `${TOOLS_BIN_IN_CONTAINER}/gh`;
export const SETUP_COMMAND = '/usr/local/bin/nim-session-setup';
/** Every session's workspace, so a base's dev container matches every clone of it. */
export const WORKSPACE_DIR = '/workspaces/project';

export type Isolation = 'kata' | 'runc';

/** Session VM size when the repo asks for none (default) and the most it may get (max); SESSION_VM_* in main.ts. */
export interface SessionVmLimits {
  defaultCpus: number;
  defaultMemoryMb: number;
  maxCpus: number;
  maxMemoryMb: number;
}
export const DEFAULT_SESSION_VM_LIMITS: SessionVmLimits = { defaultCpus: 2, defaultMemoryMb: 4096, maxCpus: 6, maxMemoryMb: 12288 };
/** The smallest session VM: a smaller request (or setting) is raised to it. */
export const MIN_SESSION_VM = { cpus: 1, memoryMb: 2048 };

/**
 * A session VM's size: per dimension the repo's request when it is a positive
 * number, else the default; raised to the minimum, then capped at the maximum.
 * Memory in whole MiB.
 */
export function sessionVmSize(requested: SessionResources | undefined, limits: SessionVmLimits): { cpus: number; memoryMb: number } {
  const pick = (value: unknown, fallback: number, min: number, max: number): number =>
    Math.min(Math.max(typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback, min), max);
  return {
    cpus: pick(requested?.cpus, limits.defaultCpus, MIN_SESSION_VM.cpus, limits.maxCpus),
    memoryMb: Math.ceil(pick(requested?.memoryMb, limits.defaultMemoryMb, MIN_SESSION_VM.memoryMb, limits.maxMemoryMb)),
  };
}

/**
 * Dev container image for workspaces without a devcontainer definition (unless
 * DEFAULT_IMAGE or the setup spec overrides it), built from RUNNER_DEFAULT_DEV_DOCKERFILE:
 * the runner's Node on slim Debian plus git, so agents can commit, and the runner's
 * Corepack. It needs no Features. Built inside the session host on first use; the tag is a
 * hash of the Dockerfile, so a new pin builds a new image.
 */
export const BUILTIN_DEFAULT_IMAGE = `nim-default-dev:${createHash('sha256').update(RUNNER_DEFAULT_DEV_DOCKERFILE).digest('hex').slice(0, 12)}`;

export interface SessionRecord {
  sessionId: string;
  /** The session host, on the runner's engine. */
  containerId: string;
  /** The dev container, on the session host's engine; empty until known. */
  devId: string;
  workspaceDir: string;
  state: SessionInfo['state'];
  /** Frozen by `docker pause`, with everything that runs in it, because the storage is almost full. */
  paused?: boolean;
  /**
   * The host start() gave a slimmed session: no dev container, and its Docker disk is empty. The
   * inventory leaves it out, so the session stays slim. A restarted daemon does not know it any
   * more and reports an ordinary idle host, which the control server stops and slims.
   */
  forSave?: boolean;
  /** Non-root user the CLI runs as; empty until known. */
  user: string;
  /** Only on the record create() returns: that call created the workspace disk. */
  freshWorkspace?: boolean;
  /** Only on the record create() returns: the base that call cloned disks from. */
  fromBase?: string;
  /** Only on the record create() returns: milliseconds per phase of that call (SessionInfo.timings). */
  timings?: Record<string, number>;
  /** Only on the record create() returns, when its setup ran: SessionInfo.featuresMissing and featuresFailed. */
  featuresMissing?: string[];
  featuresFailed?: string;
}

/** What a setup run reports about the runner's Features (SessionInfo.featuresMissing, featuresFailed). */
type SetupFeatures = Pick<SessionRecord, 'featuresMissing' | 'featuresFailed'>;

export interface StoreInventory {
  disk: { total: number; free: number };
  sessions: SessionSizes[];
  store?: StoreTotals;
  bases?: RunnerBaseInfo[];
  system?: Omit<SystemUsage, 'saves'>;
}

/** What the daemon needs from the container side; the tests substitute a fake. */
export interface SessionStore {
  create(params: SessionCreateParams): Promise<SessionRecord>;
  get(sessionId: string): Promise<SessionRecord | null>;
  list(): Promise<SessionRecord[]>;
  destroy(sessionId: string): Promise<boolean>;
  /**
   * Makes the session's host run, resuming a paused one; no setup. A slimmed session has no host
   * and gets one to be saved in, until endSaveHost. False when nothing of the session is here.
   */
  start(sessionId: string): Promise<boolean>;
  /** Removes the host start() gave a slimmed session, unless the session was created again since. */
  endSaveHost(sessionId: string): Promise<void>;
  /** Stops the session host; disks kept. False when there is none. */
  stop(sessionId: string): Promise<boolean>;
  /** Stops a running session host and starts it again, which mounts its disks anew. False when it does not run. */
  restart(sessionId: string): Promise<boolean>;
  /** Host must not be running. Removes the host and docker.img; returns the bytes it held. */
  slim(sessionId: string): Promise<number>;
  /** Removes the host, the session's disks and volumes; returns the bytes they held. */
  purge(sessionId: string): Promise<number>;
  /** Host must be stopped. Copy-on-write snapshot of the session's disks as a base. */
  snapshot(sessionId: string, baseId: string): Promise<{ bytes: number }>;
  /** Removes a base; returns its exclusive bytes. */
  deleteBase(baseId: string): Promise<number>;
  /** Disk totals and per-session state and sizes. quick: measures nothing again, however old the sizes are. */
  inventory(quick?: boolean): Promise<StoreInventory>;
  /** Cached exec target for a running session, without a docker round trip. */
  execTarget(sessionId: string): ExecTarget | null;
  /** The session host while it can run commands, i.e. not paused, stopping or starting. Cached like execTarget. */
  host(sessionId: string): SessionRecord | null;
  /** Sessions whose host is paused, as of the last look at Docker. */
  paused(): string[];
  /** Pauses every running session host except those `skip` names. */
  pauseRunning(skip: (sessionId: string) => boolean): Promise<void>;
  /** Resumes every paused session host. */
  resumePaused(): Promise<void>;
}

export interface ContainerManagerOptions {
  run: CommandRunner;
  /** The disk store holding every session's disks, and the bases. */
  disks: DiskStore;
  /** Dev container image when the spec names none and the workspace has no .devcontainer definition. */
  defaultImage: string;
  isolation: Isolation;
  /** Docker runtime name for ISOLATION=kata. */
  kataRuntime?: string;
  /** Session host image; built from `sessionHostContext` when the runner's engine lacks it. */
  sessionHostImage: string;
  sessionHostContext?: string;
  docker?: string;
  /** Remove the session's disks and volumes on session.destroy (default: keep them). */
  destroyVolumes?: boolean;
  /** How long to wait for a session host's dockerd. */
  hostReadyTimeoutMs?: number;
  /** Pull-through registry mirror URL handed to every session host's dockerd. */
  registryMirror?: string;
  /** Path whose filesystem holds the runner's Docker data, for the disk totals. */
  diskPath?: string;
  /** The disk store's image file on that filesystem, when it is one. */
  storeImage?: string;
  /** `docker system df -v` is slow; its sizes are reused for this long. Default 60 s. */
  sizeCacheMs?: number;
  /** Pause between volume removal attempts. Default 1 s. */
  retryDelayMs?: number;
  /** Session VM default and maximum size (Kata, or runc with runcLimits). Default DEFAULT_SESSION_VM_LIMITS. */
  vmLimits?: SessionVmLimits;
  /** Under runc, size session hosts too, with `--cpus`/`--memory` (SESSION_LIMITS_RUNC=1). Default off. */
  runcLimits?: boolean;
  /**
   * The memory session VMs may use together, and how much of it is free now. A VM that does
   * not fit next to the running ones is not started. Default: not checked.
   */
  vmMemory?: () => Promise<{ totalBytes: number; freeBytes: number } | null>;
  /**
   * Overbooking: VMs started after `since` give unused memory back, so each is counted with
   * this share of its limit, or what it holds when that is more. Default: every VM with its full limit.
   */
  overbook?: { since: number; share: number } | null;
  /** What a session's VM holds of that memory now, as last measured. */
  vmHeld?: (sessionId: string) => number | undefined;
  /** A VM was refused for lack of memory: `nothingFree` when too little is free, else too much is set aside. */
  onLowMemory?: (nothingFree: boolean) => void;
  /**
   * The devcontainer.json the setup builds for a repo, from the runner's mirror (null when
   * there is none); its hostRequirements size a new session host (Kata, or runc with runcLimits). Default: none.
   */
  readDevcontainerConfig?: (repo: SessionRepoSpec) => Promise<string | null>;
  /** The step a session's setup is at (an image build step, a lifecycle command), while it runs. Default: not reported. */
  onProgress?: (sessionId: string, step: string) => void;
  /** Reports at most one step per this long, the latest: cached image steps pass in a burst. Default 3 s. */
  progressIntervalMs?: number;
  logger?: Logger;
}

/** A step line of the setup script's stderr (nim-session-setup.mjs `progress`). */
const SETUP_PROGRESS = /^\[nim-session-setup\] progress: (.+)$/;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_SETUP_BYTES = 64 * 1024;
const MIB = 1024 * 1024;
/** Like the sizes in devcontainer.json: 1 GB is 1024 MB. */
const gb = (bytes: number): string => `${Number((Math.max(0, bytes) / 1024 ** 3).toFixed(1))} GB`;

/** home: only older sessions have it, see the top of this file. */
export function sessionVolumes(sessionId: string): { disk: string; home: string } {
  return { disk: `nim-disk-${sessionId}`, home: `nim-home-${sessionId}` };
}
/** Rev 3 volumes; never created any more, removed by purge. */
export function legacyVolumes(sessionId: string): { workspace: string; docker: string } {
  return { workspace: `nim-ws-${sessionId}`, docker: `nim-docker-${sessionId}` };
}

export function validateSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new DaemonError('bad_request', 'sessionId must match [A-Za-z0-9][A-Za-z0-9_.-]{0,62}');
  }
  return sessionId;
}

/** Base ids are opaque to the daemon but name a directory, so they follow the session id rule. */
export function validateBaseId(baseId: unknown): string {
  if (typeof baseId !== 'string' || !SESSION_ID.test(baseId)) {
    throw new DaemonError('bad_request', 'baseId must match [A-Za-z0-9][A-Za-z0-9_.-]{0,62}');
  }
  return baseId;
}

/**
 * The setup spec from session.create params. A rev 3 control server sends
 * `repo` and `image` instead of `setup`; they are passed on unchanged as the
 * spec's repo and defaultImage, and the setup script validates them.
 */
export function setupFromParams(params: SessionCreateParams): SessionSetupSpec {
  const raw = params as unknown as Record<string, unknown>;
  let setup: unknown = raw.setup;
  if (setup === undefined) {
    setup = {
      ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
      ...(raw.image !== undefined ? { defaultImage: raw.image } : {}),
    };
  }
  if (!setup || typeof setup !== 'object' || Array.isArray(setup)) throw new DaemonError('bad_request', 'setup must be an object');
  if (JSON.stringify(setup).length > MAX_SETUP_BYTES) throw new DaemonError('bad_request', 'setup is too large');
  return setup as SessionSetupSpec;
}

/**
 * The setup script's argument: the spec with the daemon's defaults filled in,
 * then the host facts, which a spec can never override.
 */
export function buildSetupArg(setup: SessionSetupSpec, opts: { defaultImage: string; retarget: boolean; registryMirror?: string }): Record<string, unknown> {
  const defaultImage = setup.defaultImage ?? opts.defaultImage;
  const defaultDockerfile = setup.defaultDockerfile ?? (defaultImage === BUILTIN_DEFAULT_IMAGE ? RUNNER_DEFAULT_DEV_DOCKERFILE : undefined);
  return {
    ...setup,
    defaultImage,
    ...(defaultDockerfile !== undefined ? { defaultDockerfile } : {}),
    retarget: opts.retarget,
    workspaceDir: WORKSPACE_DIR,
    mirrorsDir: HOST_MIRRORS,
    claudeHome: HOST_CLAUDE_HOME,
    claudeHomeMount: CLAUDE_HOME_MOUNT,
    cliBinary: HOST_CLAUDE_BINARY,
    cliInContainer: CLAUDE_IN_CONTAINER,
    ghBinary: HOST_GH_BINARY,
    ghInContainer: GH_IN_CONTAINER,
    // Added to a repo's own dev container config (docs/CLAUDE_CONFIG.md "Runtimes").
    additionalFeatures: RUNNER_DEV_CONTAINER_FEATURES,
    idLabel: DEV_LABEL,
    // A dev container's own dockerd is pointed at it (README "Docker Hub cache").
    registryMirror: opts.registryMirror ?? '',
  };
}

/**
 * What a session host needs to run its own dockerd and loop-mount its disks, granted inside
 * its Kata microVM instead of `--privileged`. Docker gives a privileged container every host
 * device and ignores containerd's privileged_without_host_devices, so under Kata
 * `--privileged` would hand the runner's disks to the session VM (and Kata refuses it
 * anyway: EEXIST creating /dev/full). These flags act only on the VM's own kernel.
 */
export const KATA_HOST_PRIVILEGES = [
  '--cap-add', 'ALL',
  '--security-opt', 'seccomp=unconfined',
  '--security-opt', 'apparmor=unconfined',
  '--security-opt', 'systempaths=unconfined',
  '--device-cgroup-rule', 'b *:* rwm',
  '--device-cgroup-rule', 'c *:* rwm',
];

/**
 * Kata annotations that set a session VM's own vCPUs and memory (MiB). The
 * installer enables them in Kata's config (`kata_size_annotations` in
 * install-runner.sh); Kata refuses a container with an annotation it has not enabled.
 */
export const KATA_VCPUS_ANNOTATION = 'io.katacontainers.config.hypervisor.default_vcpus';
export const KATA_MEMORY_ANNOTATION = 'io.katacontainers.config.hypervisor.default_memory';

/**
 * `docker run` argv for a session host. Only named volumes; never a runner path.
 * `size` is the session's exact size. Under Kata it is set as the VM's own vCPUs
 * and memory, not as `--cpus`/`--memory`, which Kata would hot-plug on top of its
 * default VM size (1 vCPU and 2048 MiB in Kata 3.x). Under runc the session host
 * is a container on the runner itself, so a size applies only with `runcLimits`
 * (SESSION_LIMITS_RUNC=1), as the cgroup limits `--cpus` and `--memory`.
 * `homeVolume`: the session's Claude files are in a volume, not on a disk.
 */
export function sessionHostRunArgs(opts: {
  sessionId: string; image: string; isolation: Isolation; kataRuntime: string; homeVolume: boolean; registryMirror?: string; size?: { cpus: number; memoryMb: number }; runcLimits?: boolean;
}): string[] {
  const vols = sessionVolumes(opts.sessionId);
  const size = !opts.size ? []
    : opts.isolation === 'kata'
      ? ['--annotation', `${KATA_VCPUS_ANNOTATION}=${opts.size.cpus}`, '--annotation', `${KATA_MEMORY_ANNOTATION}=${Math.ceil(opts.size.memoryMb)}`]
      : opts.runcLimits ? ['--cpus', String(opts.size.cpus), '--memory', `${Math.ceil(opts.size.memoryMb)}m`] : [];
  return [
    'run', '-d', '--init',
    '--name', `nim-host-${opts.sessionId}`,
    ...(opts.isolation === 'kata' ? ['--runtime', opts.kataRuntime, ...KATA_HOST_PRIVILEGES] : ['--privileged']),
    ...size,
    '--label', `${LABEL_SESSION}=${opts.sessionId}`,
    '--label', `${LABEL_MANAGED}=1`,
    '--label', `${LABEL_LAYOUT}=${LAYOUT}`,
    // The entrypoint stops containers, dockerd and the mounts on TERM.
    '--stop-timeout', '30',
    '--mount', `type=volume,src=${vols.disk},dst=${HOST_DISKS}`,
    ...(opts.homeVolume ? ['-v', `${vols.home}:${HOST_CLAUDE_HOME}`] : []),
    '--mount', `type=volume,src=${MIRRORS_VOLUME},dst=${HOST_MIRRORS},readonly`,
    ...(opts.registryMirror ? ['-e', `NIM_REGISTRY_MIRROR=${opts.registryMirror}`] : []),
    opts.image,
  ];
}

/**
 * The setup script's own phase timings (its result's `timings`), as `setup.<name>`
 * phases: well-formed names and finite, non-negative milliseconds only.
 */
export function setupTimings(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, ms] of Object.entries(raw as Record<string, unknown>).slice(0, 16)) {
    if (/^[a-z][a-z0-9_]{0,31}$/.test(name) && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) out[`setup.${name}`] = Math.round(ms);
  }
  return out;
}

/** Last stdout line that parses as a JSON object with `key`. */
export function lastJsonLine(stdout: string, key: string): Record<string, unknown> | null {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object' && key in value) return value as Record<string, unknown>;
    } catch {
      // not the result line
    }
  }
  return null;
}

export class ContainerManager implements SessionStore {
  private readonly records = new Map<string, SessionRecord>();
  /** Rev 3 session hosts (no layout label): reported absent, removed by purge. */
  private readonly legacyHosts = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<SessionRecord>>();
  private readonly opts: Required<ContainerManagerOptions>;
  private readonly disks: DiskStore;
  private imageReady: Promise<void> | null = null;
  /** Session host images built by this process; a create that saw it change waited for a build. */
  private imageBuilds = 0;
  private readonly sessionLocks = new KeyedMutex();
  private readonly baseLocks = new KeyedMutex();
  private readonly gate = new ChangeGate();
  /** Sessions whose host is being stopped or started: nothing new runs in them. */
  private readonly switching = new Set<string>();
  /** Session -> the memory its VM was made with, in MB; read from Docker for a VM made before the daemon started. */
  private readonly vmMemoryMb = new Map<string, number>();
  /** Session -> when its running VM started, as Docker says. */
  private readonly vmStartedAt = new Map<string, string>();
  /** Sessions whose VM is about to start, with memory set aside for it. */
  private readonly booting = new Set<string>();
  /** Counts lifecycle steps, to tell a `docker ps` from before one apart: per session, the step that set its state or removed its host. */
  private clock = 0;
  private readonly changedAt = new Map<string, number>();
  /** Hosts whose failed pause was logged. */
  private readonly unpausable = new Set<string>();
  private usageCache: { at: number; usage: DockerUsage } | null = null;

  constructor(opts: ContainerManagerOptions) {
    this.opts = {
      docker: 'docker',
      destroyVolumes: false,
      kataRuntime: 'io.containerd.kata.v2',
      sessionHostContext: '',
      hostReadyTimeoutMs: 120_000,
      registryMirror: '',
      diskPath: '/var/lib/docker',
      storeImage: '',
      sizeCacheMs: 60_000,
      retryDelayMs: 1000,
      vmLimits: DEFAULT_SESSION_VM_LIMITS,
      runcLimits: false,
      vmMemory: async () => null,
      overbook: null,
      vmHeld: () => undefined,
      onLowMemory: () => {},
      readDevcontainerConfig: async () => null,
      onProgress: () => {},
      progressIntervalMs: 3000,
      logger: noopLogger,
      ...opts,
    };
    this.disks = opts.disks;
  }

  get sessionHostImage(): string {
    return this.opts.sessionHostImage;
  }

  /** Makes sure the session host image exists, building it once if needed. */
  ensureSessionHostImage(): Promise<void> {
    if (!this.imageReady) {
      this.imageReady = this.buildImageIfMissing().catch(err => {
        this.imageReady = null;
        throw err;
      });
    }
    return this.imageReady;
  }

  /** On daemon start: relearn session hosts, their dev containers and users. */
  async rediscover(): Promise<SessionRecord[]> {
    await this.refresh();
    for (const rec of this.records.values()) {
      if (rec.state !== 'running' || rec.paused) continue; // resumePaused() looks at a paused one
      try {
        await this.locateDev(rec);
      } catch (err) {
        this.opts.logger.warn(`rediscover ${rec.sessionId}: ${errorMessage(err)}`, { sessionId: rec.sessionId, err: errorMessage(err) });
      }
    }
    const found = [...this.records.values()];
    this.opts.logger.info(`rediscovered ${found.length} session host(s)${this.legacyHosts.size ? `, ${this.legacyHosts.size} rev 3 host(s) left unused` : ''}`, {
      sessions: found.length,
      legacyHosts: this.legacyHosts.size,
    });
    return found;
  }

  /** Session hosts running as of the last docker refresh; no docker call, for the host metrics. */
  runningHosts(): number {
    let n = 0;
    for (const rec of this.records.values()) if (rec.state === 'running') n++;
    return n;
  }

  execTarget(sessionId: string): ExecTarget | null {
    const rec = this.host(sessionId);
    if (!rec?.user || !rec.devId) return null;
    return { hostId: rec.containerId, containerId: rec.devId, user: rec.user, workspaceDir: rec.workspaceDir };
  }

  host(sessionId: string): SessionRecord | null {
    const rec = this.records.get(sessionId);
    return rec?.state === 'running' && !rec.paused && !this.switching.has(sessionId) ? rec : null;
  }

  paused(): string[] {
    return [...this.records.values()].filter((rec) => rec.paused).map((rec) => rec.sessionId);
  }

  async get(sessionId: string): Promise<SessionRecord | null> {
    validateSessionId(sessionId);
    await this.refresh();
    return this.records.get(sessionId) ?? null;
  }

  async list(): Promise<SessionRecord[]> {
    await this.refresh();
    return [...this.records.values()];
  }

  /** Idempotent: an existing session host is returned (restarted if it was stopped). */
  create(params: SessionCreateParams): Promise<SessionRecord> {
    let sessionId: string, fromBase: string | undefined, setup: SessionSetupSpec;
    try {
      sessionId = validateSessionId(params?.sessionId);
      fromBase = params.fromBase === undefined ? undefined : validateBaseId(params.fromBase);
      setup = setupFromParams(params);
    } catch (err) {
      return Promise.reject(err);
    }
    const pending = this.inflight.get(sessionId);
    if (pending) return pending;
    const promise = this.sessionLocks.run(sessionId, () => this.createOrReuse(sessionId, setup, fromBase)).finally(() => this.inflight.delete(sessionId));
    this.inflight.set(sessionId, promise);
    return promise;
  }

  async destroy(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId);
    await this.inflight.get(sessionId)?.catch(() => undefined);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      if (!rec) return false;
      // The dev container lives inside the session host and goes with it.
      await this.removeHost(rec);
      await this.pruneOldHostImages();
      if (this.opts.destroyVolumes) {
        await this.gate.change(async () => {
          for (const vol of Object.values(sessionVolumes(sessionId))) {
            const r = await this.docker(['volume', 'rm', vol]);
            if (r.code !== 0) this.opts.logger.warn(`volume rm ${vol} failed: ${r.stderr.trim()}`, { sessionId, volume: vol, code: r.code, err: r.stderr.trim() });
            else this.usageCache?.usage.volumes.delete(vol);
          }
          await this.disks.removeSession(sessionId);
        });
      }
      this.opts.logger.info(`destroyed session ${sessionId}`, { sessionId });
      return true;
    });
  }

  async start(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId);
    await this.inflight.get(sessionId)?.catch(() => undefined);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId) ?? (await this.newHostForSave(sessionId));
      if (!rec) return false;
      await this.unpause(rec);
      if (rec.state === 'stopped') await this.startStoppedHost(rec);
      if (!rec.devId) await this.locateDev(rec);
      return true;
    });
  }

  async endSaveHost(sessionId: string): Promise<void> {
    return this.sessionLocks.run(sessionId, async () => {
      const rec = this.records.get(sessionId);
      if (rec?.forSave) await this.removeSaveHost(rec);
    });
  }

  /** A host on the disks the session still has. Null when it has none. */
  private async newHostForSave(sessionId: string): Promise<SessionRecord | null> {
    if (!(await this.disks.hasImage(sessionId, WS_IMG))) return null;
    await this.ensureSessionHostImage();
    // With a Docker disk of its own, only its host was lost: the new one is an ordinary host.
    const forSave = !(await this.disks.hasImage(sessionId, DOCKER_IMG));
    const rec: SessionRecord = { sessionId, containerId: '', devId: '', workspaceDir: WORKSPACE_DIR, state: 'starting', user: '', forSave };
    this.records.set(sessionId, rec);
    try {
      const homeVolume = await this.hasHomeVolume(sessionId);
      const size = await this.vmSize(sessionId, undefined);
      await this.withMemory(sessionId, size?.memoryMb, async () => {
        await this.gate.change(() => this.disks.prepareSession(sessionId, undefined, homeVolume));
        await this.runHost(rec, homeVolume, size);
      });
      this.setState(rec, 'running', rec.paused);
      return rec;
    } catch (err) {
      this.records.delete(sessionId);
      if (forSave) await this.gate.change(() => this.disks.dropImage(sessionId, DOCKER_IMG));
      throw err;
    }
  }

  /** Stopped first, so that its disks are unmounted cleanly. */
  private async removeSaveHost(rec: SessionRecord): Promise<void> {
    await this.stopHost(rec);
    await this.removeHost(rec);
    await this.gate.change(() => this.disks.dropImage(rec.sessionId, DOCKER_IMG));
  }

  async stop(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId);
    if (this.inflight.has(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is being created`);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      if (!rec) return false;
      await this.stopHost(rec);
      this.opts.logger.info(`stopped session ${sessionId}`, { sessionId });
      return true;
    });
  }

  async restart(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      if (rec?.state !== 'running') return false;
      await this.stopHost(rec);
      await this.startHost(rec);
      await this.locateDev(rec);
      this.opts.logger.info(`restarted session ${sessionId}`, { sessionId });
      return true;
    });
  }

  async pauseRunning(skip: (sessionId: string) => boolean): Promise<void> {
    await this.refresh();
    const running = [...this.records.values()].filter((rec) => rec.state !== 'stopped' && rec.containerId && !rec.paused && !this.switching.has(rec.sessionId) && !skip(rec.sessionId));
    await Promise.all(running.map((rec) => this.settledHost(rec, async () => {
      // Asked again: the lock may have been held by its stop, or by a start for its save.
      if (rec.paused || rec.state === 'stopped' || this.records.get(rec.sessionId) !== rec || skip(rec.sessionId)) return;
      const r = await this.docker(['pause', rec.containerId], 30_000);
      if (r.code === 0) {
        this.setState(rec, rec.state, true);
        this.unpausable.delete(rec.containerId);
      } else if (!this.unpausable.has(rec.containerId)) {
        this.unpausable.add(rec.containerId);
        this.opts.logger.error(`session ${rec.sessionId} could not be paused: ${r.stderr.trim()}`, { sessionId: rec.sessionId, code: r.code, err: r.stderr.trim() });
      }
    })));
  }

  async resumePaused(): Promise<void> {
    await this.refresh();
    await Promise.all([...this.records.values()].filter((rec) => rec.paused).map((rec) => this.settledHost(rec, async () => {
      await this.unpause(rec);
      // Found paused when the daemon started: its dev container is not known yet.
      if (rec.state === 'running' && !rec.devId) await this.locateDev(rec);
    }).catch((err) => this.opts.logger.error(`session ${rec.sessionId} could not be resumed: ${errorMessage(err)}`, { sessionId: rec.sessionId, err: errorMessage(err) }))));
  }

  /** Under the session's lock. A session being created holds it for as long as its setup runs, and fills the storage meanwhile, so that one is not waited for. */
  private settledHost(rec: SessionRecord, fn: () => Promise<void>): Promise<void> {
    return this.inflight.has(rec.sessionId) ? fn() : this.sessionLocks.run(rec.sessionId, fn);
  }

  /** Docker runs nothing in a paused container, and older versions do not stop or remove one. */
  private async unpause(rec: SessionRecord): Promise<void> {
    if (!rec.paused) return;
    ensureOk(await this.docker(['unpause', rec.containerId], 30_000), 'docker unpause (session host)');
    this.setState(rec, rec.state, false);
  }

  private async stopHost(rec: SessionRecord): Promise<void> {
    if (rec.state !== 'running') return;
    this.switching.add(rec.sessionId);
    try {
      await this.unpause(rec);
      // 30 s: the entrypoint stops the dev container and dockerd and unmounts the disks.
      ensureOk(await this.docker(['stop', '-t', '30', rec.containerId], 90_000), 'docker stop (session host)');
      this.setState(rec, 'stopped');
    } finally {
      this.switching.delete(rec.sessionId);
    }
  }

  private async startStoppedHost(rec: SessionRecord): Promise<void> {
    if (this.opts.isolation === 'kata') await this.readVmMemory([rec]);
    await this.withMemory(rec.sessionId, this.vmMemoryMb.get(rec.sessionId), () => this.startHost(rec));
  }

  /**
   * Starts a session VM with `boot` if its memory fits next to what is set aside for the VMs
   * that run, with room left for the one that can still grow most to grow to its full limit.
   * A VM takes its memory bit by bit, and when it runs out one of them dies in the middle of
   * its work. A VM that is alone is always started, since waiting would not help it. A refusal
   * comes before anything is made: the control server's queue relies on that.
   */
  private async withMemory<T>(sessionId: string, memoryMb: number | undefined, boot: () => Promise<T>): Promise<T> {
    const memory = memoryMb === undefined ? null : await this.readMemory();
    if (memory && memoryMb !== undefined) {
      await this.refresh();
      const upOthers = () => [...this.records.values()].filter((rec) => rec.sessionId !== sessionId && (this.booting.has(rec.sessionId) || (rec.state !== 'stopped' && rec.containerId)));
      await this.readVmMemory(upOthers());
      // No await from here to booting.add: of two VMs that start at once, one has to see the other.
      const others = upOthers();
      const vms = others.map((rec) => ({ limit: this.vmLimit(rec.sessionId), reserved: this.vmReserved(rec.sessionId) }));
      const limit = memoryMb * MIB;
      const needed = this.opts.overbook ? Math.ceil(limit * this.opts.overbook.share) : limit;
      const taken = vms.reduce((n, vm) => n + vm.reserved, 0);
      const growth = vms.reduce((n, vm) => Math.max(n, vm.limit - vm.reserved), limit - needed);
      const left = Math.max(0, Math.min(memory.totalBytes - taken - growth, memory.freeBytes));
      if (others.length > 0 && left < needed) {
        this.opts.logger.warn(`session ${sessionId} was not started: ${gb(left)} of memory left, its VM needs ${gb(needed)}`, { sessionId, memoryMb, neededBytes: needed, leftBytes: left, freeBytes: memory.freeBytes, takenBytes: taken, growthBytes: growth, totalBytes: memory.totalBytes, running: others.length });
        this.opts.onLowMemory(memory.freeBytes < needed);
        throw new DaemonError('runner_full', `The runner is low on memory: ${gb(left)} of its ${gb(memory.totalBytes)} is left, and this session's VM needs ${gb(needed)}${needed < limit ? ' to start' : ''}. `
          + `${others.length === 1 ? 'One other session is' : `${others.length} other sessions are`} running. This session can start once there is room.`);
      }
      this.booting.add(sessionId);
    }
    if (memoryMb !== undefined) this.vmMemoryMb.set(sessionId, memoryMb);
    this.vmStartedAt.delete(sessionId);
    try {
      return await boot();
    } finally {
      this.booting.delete(sessionId);
    }
  }

  private vmLimit(sessionId: string): number {
    return (this.vmMemoryMb.get(sessionId) ?? this.opts.vmLimits.defaultMemoryMb) * MIB;
  }

  private givesBack(sessionId: string): boolean {
    const { overbook } = this.opts;
    // Not read yet for a VM this daemon has just started.
    return !!overbook && (this.booting.has(sessionId) || Date.parse(this.vmStartedAt.get(sessionId) ?? '') >= overbook.since);
  }

  /** A VM that keeps what it once took needs its full limit. */
  private vmMinReserved(sessionId: string): number {
    const limit = this.vmLimit(sessionId);
    return this.opts.overbook && this.givesBack(sessionId) ? Math.ceil(limit * this.opts.overbook.share) : limit;
  }

  /** What is set aside for a running VM. */
  private vmReserved(sessionId: string): number {
    return reservedBytes({ limitBytes: this.vmLimit(sessionId), minReservedBytes: this.vmMinReserved(sessionId) }, this.opts.vmHeld(sessionId) ?? 0);
  }

  /** The session VMs that are up, for their memory. */
  async vms(): Promise<SessionVm[]> {
    const up = () => [...this.records.values()].filter((rec) => rec.state !== 'stopped' && rec.containerId && !this.booting.has(rec.sessionId));
    const ids = new Set(up().map((rec) => rec.sessionId));
    for (const sessionId of this.vmStartedAt.keys()) if (!ids.has(sessionId)) this.vmStartedAt.delete(sessionId);
    await this.readVmMemory(up());
    return up().flatMap(({ sessionId, containerId }) => {
      const startedAt = this.vmStartedAt.get(sessionId);
      return startedAt ? [{ sessionId, containerId, startedAt, limitBytes: this.vmLimit(sessionId), minReservedBytes: this.vmMinReserved(sessionId), givesBack: this.givesBack(sessionId) }] : [];
    });
  }

  /** The VM's own /proc/meminfo; null when it does not answer. */
  async vmMeminfo(containerId: string): Promise<string | null> {
    const r = await this.docker(['exec', containerId, 'cat', '/proc/meminfo'], 10_000);
    return r.code === 0 ? r.stdout : null;
  }

  async dropVmCache(containerId: string): Promise<void> {
    ensureOk(await this.docker(['exec', containerId, 'sh', '-c', 'echo 1 > /proc/sys/vm/drop_caches'], 30_000), 'dropping the file cache');
  }

  /** Null when it is not checked or cannot be read: that must not keep sessions from starting. */
  private async readMemory(): Promise<{ totalBytes: number; freeBytes: number } | null> {
    try {
      return await this.opts.vmMemory();
    } catch (err) {
      this.opts.logger.warn(`cannot read the runner's memory: ${errorMessage(err)}`, { err: errorMessage(err) });
      return null;
    }
  }

  /** Learns when VMs started, and the memory of those this daemon did not make, from the annotation they were made with. */
  private async readVmMemory(recs: SessionRecord[]): Promise<void> {
    const unknown = recs.filter((rec) => rec.containerId && !(this.vmMemoryMb.has(rec.sessionId) && this.vmStartedAt.has(rec.sessionId)));
    if (unknown.length === 0) return;
    const r = await this.docker(['inspect', ...unknown.map((rec) => rec.containerId)]);
    let found: { Id?: string; State?: { StartedAt?: string }; HostConfig?: { Annotations?: Record<string, string> } }[] = [];
    try {
      found = JSON.parse(r.stdout); // also when one of them is gone and the exit code is 1
    } catch {
      this.opts.logger.warn(`cannot read the size of ${unknown.length} session VM(s): ${r.stderr.trim()}`, { err: r.stderr.trim() });
    }
    for (const rec of unknown) {
      const container = found.find((c) => c.Id === rec.containerId);
      const mb = Number(container?.HostConfig?.Annotations?.[KATA_MEMORY_ANNOTATION]);
      if (mb > 0) this.vmMemoryMb.set(rec.sessionId, mb);
      const startedAt = Date.parse(container?.State?.StartedAt ?? '');
      // A stopped one starts again, and one that is starting may still show its last start.
      if (rec.state !== 'stopped' && startedAt > 0 && !this.booting.has(rec.sessionId)) this.vmStartedAt.set(rec.sessionId, new Date(startedAt).toISOString());
    }
  }

  /** `docker start` keeps the VM size the host was created with; the repo's size applies to a new host only. */
  private async startHost(rec: SessionRecord): Promise<void> {
    this.switching.add(rec.sessionId);
    try {
      ensureOk(await this.docker(['start', rec.containerId]), 'docker start (session host)');
      this.setState(rec, 'running');
      await this.waitForHostDocker(rec.containerId);
      // The dev container does not start with the host.
      rec.devId = '';
    } finally {
      this.switching.delete(rec.sessionId);
    }
  }

  private setState(rec: SessionRecord, state: SessionRecord['state'], paused = false): void {
    rec.state = state;
    rec.paused = paused;
    this.changedAt.set(rec.sessionId, ++this.clock);
  }

  async slim(sessionId: string): Promise<number> {
    validateSessionId(sessionId);
    if (this.inflight.has(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is being created`);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      if (rec?.state === 'running') throw new DaemonError('bad_request', `session ${sessionId} is running; stop it before slimming`);
      // A stopped host still has the disk directory mounted: the host goes first.
      if (rec) await this.removeHost(rec);
      const freed = await this.gate.change(() => this.disks.dropImage(sessionId, DOCKER_IMG));
      if (rec) await this.pruneOldHostImages();
      this.opts.logger.info(`slimmed session ${sessionId}: dropped ${DOCKER_IMG} (${freed} bytes)`, { sessionId, freedBytes: freed });
      return freed;
    });
  }

  async purge(sessionId: string): Promise<number> {
    validateSessionId(sessionId);
    await this.inflight.get(sessionId)?.catch(() => undefined);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      const legacyHost = this.legacyHosts.get(sessionId);
      const sizes = (await this.dockerUsage()).volumes;
      const volumes = [...Object.values(sessionVolumes(sessionId)), ...Object.values(legacyVolumes(sessionId))];
      // nim-disk is a bind of the session's store directory: its bytes are the disks', counted below.
      let freed = volumes.filter((v) => v !== sessionVolumes(sessionId).disk).reduce((n, v) => n + (sizes.get(v) ?? 0), 0);
      if (rec) await this.removeHost(rec);
      if (legacyHost) await this.removeContainer(legacyHost);
      this.legacyHosts.delete(sessionId);
      freed += await this.gate.change(async () => {
        for (const volume of volumes) await this.removeVolume(volume);
        return this.disks.removeSession(sessionId);
      });
      if (rec || legacyHost) await this.pruneOldHostImages();
      this.opts.logger.info(`purged session ${sessionId} (${freed} bytes)`, { sessionId, freedBytes: freed });
      return freed;
    });
  }

  async snapshot(sessionId: string, baseId: string): Promise<{ bytes: number }> {
    validateSessionId(sessionId);
    validateBaseId(baseId);
    if (this.inflight.has(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is being created`);
    return this.sessionLocks.run(sessionId, async () => {
      await this.refresh();
      const rec = this.records.get(sessionId);
      if (rec && rec.state !== 'stopped') throw new DaemonError('bad_request', `session ${sessionId} is ${rec.state}; stop it before a snapshot`);
      return this.changeBase(baseId, () => this.disks.snapshot(sessionId, baseId));
    });
  }

  async deleteBase(baseId: string): Promise<number> {
    validateBaseId(baseId);
    return this.changeBase(baseId, () => this.disks.deleteBase(baseId));
  }

  /** A change to the disk store that reads or writes a base. */
  private changeBase<T>(baseId: string, fn: () => Promise<T>): Promise<T> {
    return this.baseLocks.run(baseId, () => this.gate.change(fn));
  }

  async inventory(quick = false): Promise<StoreInventory> {
    const maxAgeMs = quick ? Infinity : this.opts.sizeCacheMs;
    // Slow, so before the gate. A volume removed since then is not in the list read inside it.
    const usage = await this.dockerUsage(maxAgeMs);
    return this.gate.read(async () => {
      await this.refresh();
      const listed = ensureOk(await this.docker(['volume', 'ls', '-q', '--filter', 'name=nim-']), 'docker volume ls');
      const volumes = listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      const sizes = usage.volumes;
      const hosts = new Map<string, 'running' | 'stopped'>();
      const disks = new Map<string, DiskBytes>();
      for (const sessionId of await this.disks.sessionIds()) disks.set(sessionId, await this.disks.sessionBytes(sessionId, maxAgeMs));
      for (const rec of this.records.values()) {
        const bytes = disks.get(rec.sessionId);
        if (!rec.forSave) hosts.set(rec.sessionId, rec.state === 'stopped' ? 'stopped' : 'running');
        else if (bytes) bytes.docker = 0;
      }
      let disk = { total: 0, free: 0 };
      try {
        const s = await statfs(this.opts.diskPath);
        disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
      } catch (err) {
        this.opts.logger.warn(`statfs ${this.opts.diskPath}: ${errorMessage(err)}`, { path: this.opts.diskPath, err: errorMessage(err) });
      }
      return {
        disk,
        sessions: buildSessions({ volumes, volumeSizes: sizes, disks, hosts, legacyHosts: new Set(this.legacyHosts.keys()) }),
        store: await this.disks.totals(),
        bases: await this.disks.bases(maxAgeMs),
        system: await this.systemUsage(usage),
      };
    });
  }

  private async systemUsage({ volumes, images }: DockerUsage): Promise<Omit<SystemUsage, 'saves'>> {
    const image = this.opts.storeImage ? await stat(this.opts.storeImage).catch(() => null) : null;
    let sessionHomes = 0;
    for (const [name, bytes] of volumes) if (name.startsWith('nim-home-')) sessionHomes += bytes;
    return {
      storeFile: image ? image.blocks * 512 : 0,
      dockerImages: images,
      imageCache: volumes.get(REGISTRY_CACHE_VOLUME) ?? 0,
      projectHistory: (volumes.get(MIRRORS_VOLUME) ?? 0) + (volumes.get(CONFIG_VOLUME) ?? 0),
      sessionHomes,
    };
  }

  /** `docker system df -v`, cached; removed volumes are dropped from it at once. */
  private async dockerUsage(maxAgeMs = this.opts.sizeCacheMs): Promise<DockerUsage> {
    if (this.usageCache && Date.now() - this.usageCache.at < maxAgeMs) return this.usageCache.usage;
    const r = await this.docker(['system', 'df', '-v', '--format', '{{json .}}'], 5 * 60_000);
    if (r.code !== 0) {
      this.opts.logger.warn(`docker system df failed: ${r.stderr.trim()}`, { code: r.code, err: r.stderr.trim() });
      return this.usageCache?.usage ?? { volumes: new Map(), images: 0 };
    }
    this.usageCache = { at: Date.now(), usage: parseDockerUsage(r.stdout) };
    return this.usageCache.usage;
  }

  private async removeHost(rec: SessionRecord): Promise<void> {
    // Whether it can be removed anyway is for `docker rm` to say.
    await this.unpause(rec).catch((err) => this.opts.logger.warn(errorMessage(err), { sessionId: rec.sessionId }));
    await this.removeContainer(rec.containerId);
    this.forget(rec.sessionId);
  }

  /**
   * Removes a session host's container and its anonymous volumes (docker:dind declares one for /var/lib/docker).
   * Under Kata the first try kills the VM but fails when something still ran in it ("is zombie and can not be
   * killed"); the second one removes it.
   */
  private async removeContainer(containerId: string): Promise<void> {
    const remove = () => this.docker(['rm', '-f', '-v', containerId]);
    if ((await remove()).code === 0) return;
    await new Promise((resolve) => setTimeout(resolve, this.opts.retryDelayMs));
    ensureOk(await remove(), 'docker rm (session host)');
  }

  private forget(sessionId: string): void {
    this.records.delete(sessionId);
    this.vmMemoryMb.delete(sessionId);
    this.changedAt.set(sessionId, ++this.clock);
  }

  /** Retries, then verifies the volume is really gone; throws if it is not. */
  private async removeVolume(volume: string): Promise<void> {
    let last = '';
    for (let attempt = 1; attempt <= 5; attempt++) {
      const r = await this.docker(['volume', 'rm', volume]);
      if (r.code === 0 || !(await this.volumeExists(volume))) {
        this.usageCache?.usage.volumes.delete(volume);
        return;
      }
      last = r.stderr.trim();
      await new Promise((resolve) => setTimeout(resolve, this.opts.retryDelayMs));
    }
    throw new DaemonError('internal', `volume ${volume} could not be removed: ${last}`);
  }

  /**
   * Whether the session's Claude files are in a volume. Asked with a listing, which
   * fails when Docker cannot say: taking that for "no" would put an empty disk in
   * front of a volume that holds a conversation. With a home.img the answer is no:
   * only an older daemon can have made a volume for such a session, later on.
   */
  private async hasHomeVolume(sessionId: string): Promise<boolean> {
    if (await this.disks.hasImage(sessionId, HOME_IMG)) return false;
    const { home } = sessionVolumes(sessionId);
    const listed = ensureOk(await this.docker(['volume', 'ls', '-q', '--filter', `name=${home}`]), 'docker volume ls (home)');
    return listed.stdout.split('\n').some((name) => name.trim() === home);
  }

  /**
   * An image whose entrypoint does not know home.img would leave the Claude files
   * in the container, to be lost with it. The image named by content always knows
   * it; SESSION_HOST_IMAGE may name another.
   */
  private async assertHomeMounted(host: string): Promise<void> {
    const r = await this.docker(['exec', host, 'grep', '-q', ` ${HOST_CLAUDE_HOME} `, '/proc/mounts']);
    if (r.code !== 0) throw new DaemonError('internal', `session host image ${this.opts.sessionHostImage} did not mount the disk for the Claude files`);
  }

  private async volumeExists(volume: string): Promise<boolean> {
    return (await this.docker(['volume', 'inspect', '--format', '{{.Name}}', volume])).code === 0;
  }

  /**
   * A new session VM's size: the repo's devcontainer.json hostRequirements at the commit the
   * setup builds, read from the mirror, else the default; capped at the maximum. Never throws:
   * a config that cannot be read means the default size. Undefined under runc, where no size
   * is applied unless runcLimits (see sessionHostRunArgs).
   */
  private async vmSize(sessionId: string, repo: SessionRepoSpec | undefined): Promise<{ cpus: number; memoryMb: number } | undefined> {
    if (this.opts.isolation !== 'kata' && !this.opts.runcLimits) return undefined;
    let requested: SessionResources | undefined;
    let from: string;
    let failed = false;
    if (!repo) from = 'no repo in the setup';
    else {
      try {
        const text = await this.opts.readDevcontainerConfig(repo);
        requested = text === null ? undefined : parseHostRequirements(text);
        from = text === null ? 'no devcontainer.json' : requested ? 'devcontainer.json hostRequirements' : 'no hostRequirements in devcontainer.json';
      } catch (err) {
        failed = true;
        from = `cannot read devcontainer.json: ${errorMessage(err)}`;
      }
    }
    const size = sessionVmSize(requested, this.opts.vmLimits);
    this.opts.logger[failed ? 'warn' : 'info'](`session ${sessionId} VM size: ${size.cpus} CPUs, ${size.memoryMb} MB (requested ${requested?.cpus ?? 'default'} CPUs, ${requested?.memoryMb ?? 'default'} MB; ${from})`, {
      sessionId, requested: requested ?? null, cpus: size.cpus, memoryMb: size.memoryMb, from,
    });
    return size;
  }

  private async createOrReuse(sessionId: string, setup: SessionSetupSpec, fromBase: string | undefined): Promise<SessionRecord> {
    await this.refresh();
    // Milliseconds per phase, returned as SessionInfo.timings.
    const timings: Record<string, number> = {};
    // A save in it is cut off, but loses nothing: the workspace disk stays, and the next turn's save has that work too.
    const saveHost = this.records.get(sessionId);
    if (saveHost?.forSave) await this.removeSaveHost(saveHost);
    const existing = this.records.get(sessionId);
    if (existing && existing.state !== 'starting') {
      // Its processes are alive, and a client may attach to one. It resumes with the others.
      if (existing.paused && existing.devId) return { ...existing, freshWorkspace: false };
      await this.unpause(existing);
      if (existing.state === 'stopped') {
        const t = Date.now();
        await this.startStoppedHost(existing);
        timings.host_start = Date.now() - t;
      } else {
        await this.waitForHostDocker(existing.containerId);
      }
      // A base clone carries the base's dev container, so a host left by an interrupted create still needs its retarget.
      const retarget = await this.disks.retargetPending(sessionId);
      let features: SetupFeatures = {};
      if (retarget || !(await this.locateDev(existing))) {
        // Otherwise: the session host survived but its dev container did not; make a new one.
        const ran = await this.runSetup(existing, setup, retarget);
        Object.assign(timings, ran.timings);
        features = ran.features;
        if (retarget) await this.disks.clearRetarget(sessionId);
      }
      return { ...existing, freshWorkspace: false, timings, ...features };
    }
    const builds = this.imageBuilds;
    const imageWait = Date.now();
    const slowImage = setTimeout(() => this.opts.onProgress(sessionId, "building the runner's own session image"), this.opts.progressIntervalMs);
    await this.ensureSessionHostImage().finally(() => clearTimeout(slowImage));
    if (this.imageBuilds !== builds) timings.host_image_build = Date.now() - imageWait;
    const rec: SessionRecord = { sessionId, containerId: '', devId: '', workspaceDir: WORKSPACE_DIR, state: 'starting', user: '' };
    this.records.set(sessionId, rec);
    let features: SetupFeatures = {};
    try {
      const homeVolume = await this.hasHomeVolume(sessionId);
      const size = await this.vmSize(sessionId, setup.repo);
      // Before its disks are made: a session refused for lack of memory leaves nothing behind.
      const prepared = await this.withMemory(sessionId, size?.memoryMb, async () => {
        const diskStart = Date.now();
        const prepare = () => this.disks.prepareSession(sessionId, fromBase, homeVolume);
        const disks = await (fromBase ? this.changeBase(fromBase, prepare) : this.gate.change(prepare));
        timings[disks.clonedFrom ? 'disk_clone' : 'disk_create'] = Date.now() - diskStart;
        timings.host_start = await this.runHost(rec, homeVolume, size);
        return disks;
      });
      try {
        const ran = await this.runSetup(rec, setup, prepared.retarget);
        Object.assign(timings, ran.timings);
        features = ran.features;
        if (prepared.retarget) await this.disks.clearRetarget(sessionId);
      } catch (err) {
        await this.removeHost(rec).catch(() => undefined);
        throw err;
      }
      this.setState(rec, 'running', rec.paused);
      this.opts.logger.info(`session ${sessionId} running: host ${rec.containerId.slice(0, 12)} (${this.opts.isolation}), dev ${rec.devId.slice(0, 12)} as ${rec.user}${prepared.freshWorkspace ? ', fresh workspace' : ''}${prepared.clonedFrom ? `, cloned from base ${prepared.clonedFrom}` : ''}`, {
        sessionId,
        hostId: rec.containerId.slice(0, 12),
        devId: rec.devId.slice(0, 12),
        isolation: this.opts.isolation,
        user: rec.user,
        freshWorkspace: prepared.freshWorkspace,
        baseId: prepared.clonedFrom,
      });
      return { ...rec, freshWorkspace: prepared.freshWorkspace, ...(prepared.clonedFrom ? { fromBase: prepared.clonedFrom } : {}), timings, ...features };
    } catch (err) {
      this.records.delete(sessionId);
      throw err;
    }
  }

  /**
   * Makes the session's host on its prepared disks and waits until its dockerd answers: under Kata,
   * the microVM's boot. Returns how long that took. A host that fails is removed again.
   */
  private async runHost(rec: SessionRecord, homeVolume: boolean, size: { cpus: number; memoryMb: number } | undefined): Promise<number> {
    const { sessionId } = rec;
    const labels = ['--label', `${LABEL_SESSION}=${sessionId}`, '--label', `${LABEL_MANAGED}=1`];
    ensureOk(await this.docker(['volume', 'create', '--driver', 'local', '--opt', 'type=none', '--opt', 'o=bind', '--opt', `device=${this.disks.sessionDir(sessionId)}`, ...labels, sessionVolumes(sessionId).disk]), 'docker volume create (disks)');
    ensureOk(await this.docker(['volume', 'create', '--label', `${LABEL_MANAGED}=1`, MIRRORS_VOLUME]), 'docker volume create (mirrors)');
    // A leftover without labels, or a rev 3 host of this session, would block the name. Rev 3 volumes stay until purge.
    await this.docker(['rm', '-f', '-v', `nim-host-${sessionId}`]);
    this.legacyHosts.delete(sessionId);
    const started = Date.now();
    rec.containerId = ensureOk(await this.docker(sessionHostRunArgs({
      sessionId, image: this.opts.sessionHostImage, isolation: this.opts.isolation, kataRuntime: this.opts.kataRuntime, homeVolume,
      ...(size ? { size, runcLimits: this.opts.runcLimits } : {}),
      ...(this.opts.registryMirror ? { registryMirror: this.opts.registryMirror } : {}),
    }), 5 * 60_000), 'docker run (session host)').stdout.trim();
    try {
      await this.waitForHostDocker(rec.containerId);
      const elapsed = Date.now() - started;
      await this.assertHomeMounted(rec.containerId);
      return elapsed;
    } catch (err) {
      await this.removeHost(rec).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Runs the session host's setup script: workspace, dev container and its
   * user. Exit 2 is a bad spec, exit 3 a commit the mirror lacks (git.push it).
   * Returns its phase timings (`setup`, the whole script, and the script's own
   * `setup.*`) and the runner's Features the dev container lacks.
   */
  private async runSetup(rec: SessionRecord, setup: SessionSetupSpec, retarget: boolean): Promise<{ timings: Record<string, number>; features: SetupFeatures }> {
    const arg = JSON.stringify(buildSetupArg(setup, { defaultImage: this.opts.defaultImage, retarget, registryMirror: this.opts.registryMirror }));
    const started = Date.now();
    const progress = this.setupProgress(rec.sessionId);
    const r = await this.docker(['exec', rec.containerId, SETUP_COMMAND, arg], 45 * 60_000, progress.onStderr).finally(progress.stop);
    const elapsed = Date.now() - started;
    // The script prints its whole reason as {"error"} on stdout (stderr also holds its progress
    // lines); an older script or a crash leaves only stderr.
    const reported = r.code === 0 ? undefined : lastJsonLine(r.stdout, 'error')?.error;
    const reason = typeof reported === 'string' && reported ? reported : '';
    if (r.code === 2) throw new DaemonError('bad_request', reason || r.stderr.trim().split('\n').pop() || 'invalid setup spec');
    if (r.code === 3) throw new DaemonError('not_found', reason || r.stderr.trim().split('\n').pop() || 'the mirror lacks a commit');
    if (r.code !== 0 && reason) throw new DaemonError('internal', `session setup failed (exit ${r.code}): ${reason}`);
    ensureOk(r, 'session setup');
    const out = lastJsonLine(r.stdout, 'devId');
    if (!out || typeof out.devId !== 'string' || !out.devId || typeof out.user !== 'string' || !out.user) {
      throw new DaemonError('internal', `session setup did not report a dev container: ${r.stdout.trim().split('\n').pop() ?? ''}`);
    }
    rec.devId = out.devId;
    rec.user = out.user;
    if (typeof out.workspaceDir === 'string' && out.workspaceDir) rec.workspaceDir = out.workspaceDir;
    // The dev container was built without the runner's Features (docs/CLAUDE_CONFIG.md "Runtimes").
    // Logged once, by the build that fell back; every setup passes the facts on to the desktop.
    const featuresFailed = typeof out.featuresFailed === 'string' && out.featuresFailed ? out.featuresFailed : undefined;
    const featuresMissing = Array.isArray(out.featuresMissing) ? out.featuresMissing.filter((f): f is string => typeof f === 'string' && !!f) : [];
    if (featuresFailed) {
      this.opts.logger.warn(`session ${rec.sessionId}: the runner's runtimes are not available in this environment; its dev container was built without the runner's Dev Container Features, which failed: ${featuresFailed}`, {
        sessionId: rec.sessionId, featuresFailed,
      });
    }
    const features: SetupFeatures = featuresMissing.length ? { featuresMissing, ...(featuresFailed ? { featuresFailed } : {}) } : {};
    return { timings: { setup: elapsed, ...setupTimings(out.timings) }, features };
  }

  /** Finds the dev container inside a running session host (starting it if stopped) and its user. */
  private async locateDev(rec: SessionRecord): Promise<boolean> {
    const r = await this.docker(inHost(rec.containerId, ['ps', '-a', '--no-trunc', '--filter', `label=${DEV_LABEL}`, '--format', '{{.ID}}\t{{.State}}']));
    if (r.code !== 0) throw new Error(`listing dev containers failed: ${r.stderr.trim()}`);
    const rows = r.stdout.split('\n').map(l => l.trim().split('\t')).filter(([id]) => id);
    const row = rows.find(([, state]) => state === 'running') ?? rows[0];
    if (!row) {
      rec.devId = '';
      return false;
    }
    rec.devId = row[0];
    if (row[1] !== 'running') ensureOk(await this.docker(inHost(rec.containerId, ['start', rec.devId])), 'docker start (dev container)');
    if (!rec.user) {
      const owner = await this.docker(inHost(rec.containerId, ['exec', rec.devId, 'stat', '-c', '%U', CLAUDE_HOME_MOUNT]));
      rec.user = owner.code === 0 ? owner.stdout.trim() : '';
    }
    return true;
  }

  private async waitForHostDocker(host: string): Promise<void> {
    const deadline = Date.now() + this.opts.hostReadyTimeoutMs;
    for (;;) {
      const r = await this.docker(['exec', host, 'docker', 'info', '--format', '{{.ServerVersion}}']);
      if (r.code === 0) return;
      if (/is not running/i.test(r.stderr)) {
        const [exitCode, outOfMemory] = (await this.docker(['inspect', '--format', '{{.State.ExitCode}} {{.State.OOMKilled}}', host])).stdout.trim().split(' ');
        const memory = await this.readMemory();
        throw new DaemonError('internal', `the session's VM stopped while it was starting (exit code ${exitCode || 'unknown'}${outOfMemory === 'true' ? ', out of memory' : ''})${memory ? `; the runner has ${gb(memory.freeBytes)} of memory free` : ''}`);
      }
      if (Date.now() > deadline) throw new DaemonError('internal', `session host dockerd did not start: ${r.stderr.trim().split('\n').pop() ?? ''}`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  private async buildImageIfMissing(): Promise<void> {
    const image = this.opts.sessionHostImage;
    if ((await this.docker(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0) return;
    if (!this.opts.sessionHostContext) throw new DaemonError('internal', `session host image ${image} is missing and no build context is configured`);
    this.opts.logger.info(`building session host image ${image} from ${this.opts.sessionHostContext}`, { image, context: this.opts.sessionHostContext });
    const started = Date.now();
    ensureOk(await this.docker(['build', '-t', image, '-f', `${this.opts.sessionHostContext}/session-host.Dockerfile`, this.opts.sessionHostContext], 30 * 60_000), 'docker build (session host)');
    this.imageBuilds++;
    const seconds = Math.round((Date.now() - started) / 1000);
    this.opts.logger.info(`built ${image} in ${seconds}s`, { image, seconds });
    await this.pruneOldHostImages();
  }

  /**
   * Removes session host images from earlier daemon versions (about 1 GB each).
   * An image a remaining session host still uses is refused by docker and kept
   * until that session is slimmed or purged.
   */
  private async pruneOldHostImages(): Promise<void> {
    // `docker image ls` prints an untagged name as name:latest.
    const current = /:[^:/]*$/.test(this.opts.sessionHostImage) ? this.opts.sessionHostImage : `${this.opts.sessionHostImage}:latest`;
    const repo = current.replace(/:[^:/]*$/, '');
    const r = await this.docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', repo]);
    if (r.code !== 0) return;
    for (const tag of r.stdout.split('\n').map(l => l.trim())) {
      if (!tag || tag === current) continue;
      if ((await this.docker(['image', 'rm', tag])).code === 0) this.opts.logger.info(`removed old session host image ${tag}`, { image: tag });
    }
  }

  /**
   * Re-reads session hosts from docker. Records still starting, and those a
   * lifecycle step changed since docker was asked, are left alone; rev 3 hosts
   * are kept apart.
   */
  private async refresh(): Promise<void> {
    const asked = this.clock;
    const r = ensureOk(await this.docker([
      'ps', '-a', '--no-trunc',
      '--filter', `label=${LABEL_MANAGED}=1`,
      '--format', `{{.ID}}\t{{.Label "${LABEL_SESSION}"}}\t{{.State}}\t{{.Label "${LABEL_LAYOUT}"}}`,
    ]), 'docker ps');
    const seen = new Map<string, { containerId: string; state: SessionRecord['state']; paused: boolean }>();
    this.legacyHosts.clear();
    for (const line of r.stdout.split('\n')) {
      const [containerId, sessionId, dockerState, layout] = line.trim().split('\t');
      if (!containerId || !sessionId || !SESSION_ID.test(sessionId)) continue;
      if (layout !== LAYOUT) {
        this.legacyHosts.set(sessionId, containerId);
        continue;
      }
      const paused = dockerState === 'paused';
      const state: SessionRecord['state'] = dockerState === 'running' || paused ? 'running' : 'stopped';
      const prior = seen.get(sessionId);
      if (!prior || (prior.state !== 'running' && state === 'running')) seen.set(sessionId, { containerId, state, paused });
    }
    const newer = (sessionId: string): boolean => this.records.get(sessionId)?.state === 'starting' || (this.changedAt.get(sessionId) ?? 0) > asked;
    for (const sessionId of this.records.keys()) {
      if (!newer(sessionId) && !seen.has(sessionId)) this.records.delete(sessionId);
    }
    for (const [sessionId, { containerId, state, paused }] of seen) {
      if (newer(sessionId)) continue;
      const rec = this.records.get(sessionId);
      if (rec?.containerId === containerId) Object.assign(rec, { state, paused });
      else this.records.set(sessionId, { sessionId, containerId, devId: '', workspaceDir: WORKSPACE_DIR, state, paused, user: '' });
    }
  }

  /** Reads the setup script's stderr and reports the step it is at; a setup shorter than the interval reports nothing. */
  private setupProgress(sessionId: string): { onStderr: (chunk: string) => void; stop: () => void } {
    let rest = '';
    let latest = '';
    let reported = '';
    const timer = setInterval(() => {
      if (latest === reported) return;
      reported = latest;
      this.opts.onProgress(sessionId, latest);
    }, this.opts.progressIntervalMs);
    return {
      onStderr: (chunk) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) latest = SETUP_PROGRESS.exec(line)?.[1] ?? latest;
      },
      stop: () => clearInterval(timer),
    };
  }

  private docker(args: string[], timeoutMs?: number, onStderr?: (chunk: string) => void): Promise<CommandResult> {
    return this.opts.run(this.opts.docker, args, timeoutMs === undefined ? undefined : { timeoutMs, ...(onStderr ? { onStderr } : {}) });
  }
}
