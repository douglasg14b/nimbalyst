// Runner daemon entry point: `node src/daemon/main.ts`.
//
// Env: CONTROL_URL, RUNNER_TOKEN (required); RUNNER_NAME, REPLAY_BUFFER_BYTES (8 MiB),
// DETACHED_TTL_MS (24 h), DEFAULT_IMAGE (default: Node LTS slim plus git, built per session host),
// DESTROY_VOLUMES=1 to drop named volumes on destroy.
// Isolation: ISOLATION (`kata` | `runc`, default runc), KATA_RUNTIME
// (io.containerd.kata.v2), SESSION_HOST_CONTEXT (build context for the session
// host image, /opt/session-host in the runner image), SESSION_HOST_IMAGE (default
// nim-session-host:<hash of the build context>; built on first use if missing).
// Session VM size (ISOLATION=kata, or runc with SESSION_LIMITS_RUNC=1): SESSION_VM_CPUS (2) and SESSION_VM_MEMORY_MB (4096)
// when the repo's devcontainer.json (read from the mirror) sets no hostRequirements, SESSION_VM_MAX_CPUS (6) and
// SESSION_VM_MAX_MEMORY_MB (12288) cap what it asks for. A bad value logs an error and uses the default.
// SESSION_LIMITS_RUNC=1 applies the same size under ISOLATION=runc as `docker run --cpus --memory`
// (the local runner); there the maximums default to this engine's capacity (all CPUs and memory).
// SESSION_VM_GIVES_BACK_SINCE (Kata, written by the installer): VMs started since then give unused
// memory back, so each counts with SESSION_MEMORY_RESERVE_PERCENT (50) of its size; see vmMemory.ts.
// Revision 3: REGISTRY_MIRROR(pull-through mirror URL for session hosts' dockerd and dev
// containers' own dockerd), DISK_PATH (filesystem of the Docker data, default /var/lib/docker),
// Docker Hub cache (with REGISTRY_MIRROR and the installer's nim-registry-mirror container):
// REGISTRY_CACHE_MAX_GB (30, decimals allowed; the oldest blobs are evicted above it, and while
// DISK_PATH has less than 10% free), REGISTRY_CACHE_INTERVAL_MS (between checks, 1 h).
// INVENTORY_INTERVAL_MS (60 s), SIZE_CACHE_MS (`docker system df -v` and filefrag cache, 60 s).
// Revision 4: STORE_DIR (disk store on a reflink filesystem, default
// /var/lib/nimbalyst-runner/store), DOCKER_DISK_BYTES (64 GiB), WS_DISK_BYTES
// (32 GiB) and HOME_DISK_BYTES (32 GiB), the apparent sizes of each session's sparse
// disks. STORE_IMAGE (default <DATA_DIR>/store.img) is the store's file, for its size
// in the inventory; what is freed in the store is given back to its disk every hour.
// DATA_DIR (/var/lib/nimbalyst-runner), on the system disk: saves/ holds the sessions'
// save files and state, blobs/ what desktops upload. Neither may be in the store.
// host/ is the turn host's: transcripts, queues and the user's tokens, readable by root only.
// TURN_HOST_FILE is the host's program (default dist/host.mjs of this package).
// Logging: readable lines on stdout (journald, `docker logs`). LOG_LEVEL (debug, info
// (default), warn, error). LOG_OTLP_URL (full OTLP/HTTP logs endpoint, e.g.
// https://logs.example/api/<org>/v1/logs) also ships every record there; LOG_OTLP_AUTH_FILE
// holds the Authorization header value, LOG_OTLP_STREAM the stream (nimbalyst_runner).
// Metrics: host health every 30 s to LOG_OTLP_METRICS_URL (OTLP/HTTP metrics; default:
// LOG_OTLP_URL with /v1/logs replaced by /v1/metrics; `none` turns them off), same auth file.
// Updates: STATUS_FILE (default /run/nimbalyst-runner/status.json) is where the daemon
// reports version, connection and running processes for the updater; see status.ts. What
// the updater says of itself is reported to the control server; see updater.ts.
// SIGTERM or SIGINT ends the running turns, saves them and then exits; a second one exits at once.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, watchFile } from 'node:fs';
import { readdir, readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, hostname, totalmem } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createLogger, errorMessage, fanOutSink, isLogLevel, OtlpLogShipper, prettySink } from '../log/logger.ts';
import type { OtlpMetricsExporter } from '../log/metrics.ts';
import { encodeDataFrame } from '../protocol/frames.ts';
import type { RunnerToControl } from '../protocol/messages.ts';
import { runCommand } from './command.ts';
import { BUILTIN_DEFAULT_IMAGE, ContainerManager, DEFAULT_SESSION_VM_LIMITS, type Isolation, type SessionVmLimits } from './containers.ts';
import { ControlConnection } from './controlConnection.ts';
import { RunnerDaemon } from './daemon.ts';
import { DiskRepair } from './diskRepair.ts';
import { DiskStore } from './diskStore.ts';
import { DockerExecBackend } from './exec.ts';
import { HostSampler, type HostSamplerOptions } from './hostSampler.ts';
import { InventoryReporter } from './inventory.ts';
import { metricsUrlFromEnv, startDaemonMetrics } from './metrics.ts';
import { DockerOps } from './ops.ts';
import { ProcessManager } from './processManager.ts';
import { RegistryCache } from './registryCache.ts';
import { TurnHost } from './turnHost.ts';
import { SessionSaver } from './sessionSaver.ts';
import { readSessionUsage } from './sessionUsage.ts';
import { SpaceWatch } from './spaceWatch.ts';
import { DEFAULT_STATUS_FILE, readReleaseVersion, StatusFile } from './status.ts';
import { BlobStore } from './transfer/blobs.ts';
import { SaveFiles } from './transfer/saveFiles.ts';
import { Updater } from './updater.ts';
import { VmMemory } from './vmMemory.ts';

const STORE_TRIM_INTERVAL_MS = 3_600_000;

/** The release this daemon belongs to (the bundle's VERSION file), or `dev` for a source checkout. */
const releaseVersion = readReleaseVersion(new URL('../../VERSION', import.meta.url));

function daemonVersion(): string {
  if (releaseVersion !== 'dev') return releaseVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** A tag that changes whenever the session host build context does, so a stale image is never reused. */
function contextTag(dir: string): string {
  const hash = createHash('sha256');
  for (const file of readdirSync(dir).sort()) {
    hash.update(file);
    hash.update(readFileSync(join(dir, file)));
  }
  return `nim-session-host:${hash.digest('hex').slice(0, 12)}`;
}

// ---------- logging ----------

const name = process.env.RUNNER_NAME || hostname();
const rawLevel = process.env.LOG_LEVEL || 'info';
const pretty = prettySink();
/** Stdout only: the shipper's own problems must never be fed back into it. */
const stdoutLogger = createLogger({ sink: pretty });

function createShipper(): OtlpLogShipper | null {
  const url = process.env.LOG_OTLP_URL;
  if (!url) return null;
  try {
    new URL(url);
  } catch {
    stdoutLogger.error('LOG_OTLP_URL is not a URL; remote log shipping is off', { url });
    return null;
  }
  const authFile = process.env.LOG_OTLP_AUTH_FILE;
  let authorization: string | undefined;
  if (authFile) {
    try {
      authorization = readFileSync(authFile, 'utf8').trim();
    } catch (err) {
      stdoutLogger.error(`cannot read LOG_OTLP_AUTH_FILE: ${errorMessage(err)}; remote log shipping is off`, { file: authFile, err: errorMessage(err) });
      return null;
    }
    if (!authorization) {
      stdoutLogger.error('LOG_OTLP_AUTH_FILE is empty; remote log shipping is off', { file: authFile });
      return null;
    }
  } else {
    stdoutLogger.warn('LOG_OTLP_AUTH_FILE is not set; shipping logs without an Authorization header');
  }
  const shipper = new OtlpLogShipper({
    url,
    authorization,
    stream: process.env.LOG_OTLP_STREAM || 'nimbalyst_runner',
    resource: { 'service.name': 'nimbalyst-runner', 'service.version': daemonVersion(), 'host.name': hostname(), 'runner.name': name },
    scopeName: 'nimbalyst-runner',
    onError: (msg, fields) => stdoutLogger.warn(msg, fields),
  });
  shipper.start();
  return shipper;
}

const shipper = createShipper();
const logger = createLogger({ sink: shipper ? fanOutSink(pretty, shipper) : pretty, level: isLogLevel(rawLevel) ? rawLevel : 'info' });
if (!isLogLevel(rawLevel)) logger.warn(`LOG_LEVEL must be debug, info, warn or error, got ${rawLevel}; using info`, { logLevel: rawLevel });
if (shipper) logger.info(`shipping logs to ${process.env.LOG_OTLP_URL}`, { url: process.env.LOG_OTLP_URL, stream: process.env.LOG_OTLP_STREAM || 'nimbalyst_runner' });

// ---------- metrics ----------

/**
 * Host health metrics (metrics.ts) when an endpoint is configured: LOG_OTLP_METRICS_URL,
 * else derived from LOG_OTLP_URL; `none` turns them off. Same Authorization file as the logs.
 */
function startMetrics(sources: { vmMemory?: VmMemory; storeDir: string; storeTotals: HostSamplerOptions['storeTotals']; runner: () => string; sessionHosts: () => number; cliProcesses: () => number; connected: () => boolean; registryCache?: RegistryCache }): OtlpMetricsExporter | null {
  const url = metricsUrlFromEnv(process.env);
  if (!url) return null;
  try {
    new URL(url);
  } catch {
    logger.error('LOG_OTLP_METRICS_URL is not a URL; metrics are off', { url });
    return null;
  }
  let authorization: string | undefined;
  const authFile = process.env.LOG_OTLP_AUTH_FILE;
  if (authFile) {
    try {
      authorization = readFileSync(authFile, 'utf8').trim() || undefined;
    } catch (err) {
      logger.error(`cannot read LOG_OTLP_AUTH_FILE: ${errorMessage(err)}; metrics are off`, { file: authFile, err: errorMessage(err) });
      return null;
    }
  }
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const exporter = startDaemonMetrics({
    url,
    ...(authorization ? { authorization } : {}),
    resource: { 'service.name': 'nimbalyst-runner', 'service.version': daemonVersion(), 'host.name': hostname(), 'runner.name': name },
    sampler: new HostSampler({
      readFile: (path) => readFile(path, 'utf8'),
      listPids: () => readdir('/proc'),
      storeDir: sources.storeDir,
      storeTotals: sources.storeTotals,
    }),
    runner: sources.runner,
    sessionHosts: sources.sessionHosts,
    cliProcesses: sources.cliProcesses,
    connected: sources.connected,
    ...(sources.registryCache ? { registryCache: sources.registryCache } : {}),
    cpus: cpus().length,
    rss: () => process.memoryUsage().rss,
    eventLoopLag: () => {
      const out = lag.count ? { max: lag.max / 1e9, p99: lag.percentile(99) / 1e9 } : null;
      lag.reset();
      return out;
    },
    // Not the shipper's onError path: a metrics failure is an ordinary warning line.
    onError: (msg, fields) => logger.warn(msg, fields),
  });
  logger.info(`exporting metrics to ${url} every 30 s`, { url });
  return exporter;
}

/** Last records out before the process ends; bounded so a dead endpoint cannot hold up an exit. */
function flushLogs(): Promise<void> {
  return shipper ? shipper.close(2000) : Promise.resolve();
}

process.on('uncaughtException', (err) => {
  logger.error(`uncaught exception: ${errorMessage(err)}`, { err: errorMessage(err), stack: err instanceof Error ? err.stack : undefined });
  void flushLogs().finally(() => process.exit(1));
});

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    logger.error(`${key} is required`, { name: key });
    process.exit(2);
  }
  return value;
}

function positiveInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    logger.error(`${key} must be a positive integer, got ${raw}`, { name: key, value: raw });
    process.exit(2);
  }
  return value;
}

/** Like positiveInt, but a bad value is logged and the default used instead of exiting. */
function positiveIntOrDefault(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;
  logger.error(`${key} must be a positive integer, got ${raw}; using ${fallback}`, { name: key, value: raw, fallback });
  return fallback;
}

/** Like positiveIntOrDefault, for a positive number that may have decimals. */
function positiveNumberOrDefault(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  logger.error(`${key} must be a positive number, got ${raw}; using ${fallback}`, { name: key, value: raw, fallback });
  return fallback;
}

async function main(): Promise<void> {
  const controlUrl = required('CONTROL_URL');
  const token = required('RUNNER_TOKEN');
  const replayBufferBytes = positiveInt('REPLAY_BUFFER_BYTES', 8 * 1024 * 1024);
  const detachedTtlMs = positiveInt('DETACHED_TTL_MS', 24 * 60 * 60 * 1000);
  const defaultImage = process.env.DEFAULT_IMAGE || BUILTIN_DEFAULT_IMAGE;
  const isolation = (process.env.ISOLATION || 'runc') as Isolation;
  if (isolation !== 'kata' && isolation !== 'runc') {
    logger.error(`ISOLATION must be kata or runc, got ${isolation}`, { isolation });
    process.exit(2);
  }
  const sessionHostContext = process.env.SESSION_HOST_CONTEXT || '';
  const sessionHostImage = process.env.SESSION_HOST_IMAGE || (sessionHostContext ? contextTag(sessionHostContext) : '');
  if (!sessionHostImage) {
    logger.error('SESSION_HOST_IMAGE or SESSION_HOST_CONTEXT is required');
    process.exit(2);
  }
  if (isolation === 'runc') logger.warn('ISOLATION=runc: session hosts are privileged containers on this runner; never run untrusted code like this', { isolation });
  const runcLimits = isolation === 'runc' && process.env.SESSION_LIMITS_RUNC === '1';
  // Under runc the engine's own capacity (what the daemon reports) is the default maximum.
  const capacityMemoryMb = Math.floor(totalmem() / 1024 / 1024);
  const vmLimits: SessionVmLimits = {
    defaultCpus: positiveIntOrDefault('SESSION_VM_CPUS', DEFAULT_SESSION_VM_LIMITS.defaultCpus),
    defaultMemoryMb: positiveIntOrDefault('SESSION_VM_MEMORY_MB', DEFAULT_SESSION_VM_LIMITS.defaultMemoryMb),
    // Kata refuses a default_vcpus annotation above the runner's core count, and Docker a --cpus
    // above the engine's, either of which would fail the session's start.
    maxCpus: Math.min(positiveIntOrDefault('SESSION_VM_MAX_CPUS', runcLimits ? cpus().length : DEFAULT_SESSION_VM_LIMITS.maxCpus), cpus().length),
    maxMemoryMb: positiveIntOrDefault('SESSION_VM_MAX_MEMORY_MB', runcLimits ? capacityMemoryMb : DEFAULT_SESSION_VM_LIMITS.maxMemoryMb),
  };

  let control: ControlConnection | null = null;
  let status: StatusFile | null = null;
  const sizeCacheMs = positiveInt('SIZE_CACHE_MS', 60_000);
  const dataDir = process.env.DATA_DIR || '/var/lib/nimbalyst-runner';
  const disks = new DiskStore({
    dir: process.env.STORE_DIR || join(dataDir, 'store'),
    dockerDiskBytes: positiveInt('DOCKER_DISK_BYTES', 64 * 1024 ** 3),
    wsDiskBytes: positiveInt('WS_DISK_BYTES', 32 * 1024 ** 3),
    homeDiskBytes: positiveInt('HOME_DISK_BYTES', 32 * 1024 ** 3),
    run: runCommand,
    sizeCacheMs,
    logger,
  });
  // Without the store no session can start; fail loudly instead of reporting an empty runner.
  await disks.init();
  // Likewise: without its saves a daemon could not say which work is safe.
  const saves = new SaveFiles({ dir: join(dataDir, 'saves'), logger });
  saves.init();
  const blobs = new BlobStore({ dir: join(dataDir, 'blobs'), logger });
  await blobs.init();
  if (statSync(join(dataDir, 'saves')).dev === statSync(disks.dir).dev) {
    logger.warn(`saves are on the same disk as the session storage ${disks.dir}: when that is full, no turn can be saved`, { dataDir, storeDir: disks.dir });
  }
  // Kata keeps the memory of every session VM in /dev/shm. Node's freemem() is the kernel's MemAvailable.
  const vmSpace = async (): Promise<{ totalBytes: number; freeBytes: number }> => {
    const shm = await statfs('/dev/shm');
    return { totalBytes: shm.blocks * shm.bsize, freeBytes: Math.min(shm.bavail * shm.bsize, freemem()) };
  };
  // Written by the installer once it saw a VM give memory back; without it no VM is overbooked.
  const givesBackSince = Date.parse(process.env.SESSION_VM_GIVES_BACK_SINCE || '');
  const reservePercent = Math.min(100, positiveIntOrDefault('SESSION_MEMORY_RESERVE_PERCENT', 50));
  const overbook = givesBackSince > 0 && reservePercent < 100 ? { since: givesBackSince, share: reservePercent / 100 } : null;
  const containers: ContainerManager = new ContainerManager({
    run: runCommand,
    disks,
    defaultImage,
    isolation,
    kataRuntime: process.env.KATA_RUNTIME || 'io.containerd.kata.v2',
    sessionHostImage,
    sessionHostContext,
    destroyVolumes: process.env.DESTROY_VOLUMES === '1',
    registryMirror: process.env.REGISTRY_MIRROR || '',
    diskPath: process.env.DISK_PATH || '/var/lib/docker',
    storeImage: process.env.STORE_IMAGE || join(dataDir, 'store.img'),
    sizeCacheMs,
    vmLimits,
    runcLimits,
    ...(isolation === 'kata' ? {
      vmMemory: vmSpace,
      overbook,
      vmHeld: (sessionId: string) => vmMemory?.held(sessionId),
      onLowMemory: (nothingFree: boolean) => void vmMemory?.makeRoom(!nothingFree),
    } : {}),
    // Called only when a session host is created, after `ops` below exists.
    readDevcontainerConfig: (repo): Promise<string | null> => ops.readDevcontainerConfig(repo),
    onProgress: (sessionId, text) => {
      control?.send({ type: 'event', sessionId, kind: 'setup.progress', detail: { text } });
    },
    logger,
  });
  let reporter: InventoryReporter | null = null;
  const vmMemory: VmMemory | undefined = isolation === 'kata' ? new VmMemory({
    vms: () => containers.vms(),
    space: vmSpace,
    readFile: (path) => readFile(path, 'utf8'),
    listPids: () => readdir('/proc'),
    meminfo: (containerId) => containers.vmMeminfo(containerId),
    dropCache: (containerId) => containers.dropVmCache(containerId),
    onRoom: () => void reporter?.report(),
    logger,
  }) : undefined;
  const processes = new ProcessManager({
    backend: new DockerExecBackend({ run: runCommand, logger }),
    sink: {
      send: msg => {
        control?.send(msg);
      },
      sendData: (channelId, stream, payload) => {
        control?.sendFrame(encodeDataFrame(channelId, stream, payload));
      },
      congested: () => control?.congested ?? false,
    },
    replayBufferBytes,
    detachedTtlMs,
    onChange: () => {
      reporter?.poke();
      status?.write();
    },
    onClaudeExit: (sessionId) => saver.ended(sessionId),
    logger,
  });
  // Short-lived helper containers (git on the mirrors, the Docker Hub cache) run the session host image.
  const helperImage = async (): Promise<string> => {
    await containers.ensureSessionHostImage();
    return containers.sessionHostImage;
  };
  const ops = new DockerOps({
    run: runCommand,
    helperImage,
    blobs,
    saves,
    onConversationRestored: (sessionId, commit) => saver.restored(sessionId, commit),
    onConfigApplied: (sessionId, commit) => saver.configured(sessionId, commit),
    logger,
  });
  const send = (msg: RunnerToControl): boolean => control?.send(msg) ?? false;
  const saver = new SessionSaver({
    run: runCommand,
    files: saves,
    store: containers,
    hasClaude: (sessionId) => processes.hasClaude(sessionId),
    repos: ops.repos,
    send,
    changed: () => {
      reporter?.poke();
      status?.write();
    },
    onSaved: (sessionId) => void repair.check(sessionId).catch((err) => logger.warn(`checking the disks of session ${sessionId}: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) })),
    logger,
  });
  saver.init();
  const repair = new DiskRepair({
    run: runCommand,
    store: containers,
    isIdle: (sessionId) => processes.list(sessionId).length === 0 && !saver.isSaving(sessionId),
    hasSpace: () => !spaceWatch.paused,
    send,
    logger,
  });
  const spaceWatch: SpaceWatch = new SpaceWatch({
    store: containers,
    space: () => disks.totals(),
    skip: (sessionId) => daemon.mustRun(sessionId),
    send,
    report: () => void reporter?.report(),
    onSpace: () => void repair.repairWaiting(),
    logger,
  });
  const registryCache = process.env.REGISTRY_MIRROR
    ? new RegistryCache({
      run: runCommand,
      helperImage,
      capBytes: Math.round(positiveNumberOrDefault('REGISTRY_CACHE_MAX_GB', 30) * 1e9),
      diskPath: process.env.DISK_PATH || '/var/lib/docker',
      intervalMs: positiveInt('REGISTRY_CACHE_INTERVAL_MS', 3_600_000),
      logger,
    })
    : undefined;
  // Built by packages/runner-host/build.mjs; a source checkout has it after that.
  const hostFile = process.env.TURN_HOST_FILE || fileURLToPath(new URL('../../dist/host.mjs', import.meta.url));
  const hostDir = join(dataDir, 'host');
  const host = existsSync(hostFile) ? new TurnHost({
    file: hostFile,
    env: { PATH: process.env.PATH ?? '', HOME: hostDir, HOST_DIR: hostDir, UPLOADS_DIR: join(dataDir, 'blobs') },
    processes,
    sessions: () => daemon.hosted,
    logger,
  }) : undefined;
  if (!host) logger.error(`the turn host is missing (${hostFile}): this runner cannot run turns by itself`, { file: hostFile });
  const updater = new Updater({ run: runCommand });
  // Whoever asked for an update sees each step, not only what the next regular inventory finds.
  watchFile(updater.statusFile, { interval: 2000, persistent: false }, () => reporter?.poke());
  const daemon: RunnerDaemon = new RunnerDaemon({
    store: containers,
    ...(vmMemory ? { memory: vmMemory } : {}),
    updater,
    processes,
    saver,
    saves,
    uploadBytes: () => blobs.bytes(),
    readUsage: (host) => readSessionUsage('docker', runCommand, host),
    repair: (sessionId) => repair.repair(sessionId),
    pausedForSpace: () => spaceWatch.paused,
    ...(host ? { host } : {}),
    ops,
    send,
    name,
    daemonVersion: daemonVersion(),
    capacity: () => ({ cpus: cpus().length, memoryMb: Math.round(totalmem() / 1024 / 1024), processes: processes.list().length }),
    changed: () => reporter?.poke(),
    onActivity: () => status?.write(),
    logger,
  });
  reporter = new InventoryReporter({
    build: () => daemon.inventory(),
    send: msg => {
      control?.send(msg);
    },
    intervalMs: positiveInt('INVENTORY_INTERVAL_MS', 60_000),
    logger,
  });

  try {
    await containers.rediscover();
  } catch (err) {
    logger.error(`container rediscovery failed: ${errorMessage(err)}`, { err: errorMessage(err) });
  }
  // The host may start turns at once, so not before the containers are known.
  host?.start();
  spaceWatch.start();
  void disks.trim();
  setInterval(() => void disks.trim(), STORE_TRIM_INTERVAL_MS).unref();
  // Build the session host image now so the first session.create does not wait for it.
  containers.ensureSessionHostImage().catch(err => logger.error(`session host image: ${errorMessage(err)}`, { image: sessionHostImage, err: errorMessage(err) }));

  control = new ControlConnection({
    url: controlUrl,
    token,
    hello: () => daemon.hello(),
    onMessage: msg => daemon.handleMessage(msg),
    onBinary: frame => daemon.handleBinary(frame),
    onDisconnect: () => {
      daemon.handleDisconnect();
      status?.write();
    },
    onReady: () => {
      void reporter?.report();
      status?.write();
    },
    logger,
  });
  status = new StatusFile({
    path: process.env.STATUS_FILE || DEFAULT_STATUS_FILE,
    version: releaseVersion,
    state: () => ({ connected: control?.connected ?? false, runningProcesses: processes.running, activeRpcs: daemon.activeRpcs + saver.saving.length }),
    logger,
  });
  status.start();
  control.start();
  reporter.start();
  logger.info(`runner ${name} dialing ${controlUrl}`, { runnerName: name, controlUrl, isolation, ...(isolation === 'kata' || runcLimits ? { vmLimits } : {}), ...(isolation === 'kata' ? { reservePercent: overbook ? reservePercent : 100 } : {}) });
  vmMemory?.start();

  const metrics = startMetrics({
    ...(vmMemory ? { vmMemory } : {}),
    storeDir: disks.dir,
    storeTotals: () => disks.totals(),
    runner: () => control?.runnerId ?? name,
    sessionHosts: () => containers.runningHosts(),
    cliProcesses: () => processes.list().length,
    connected: () => control?.connected ?? false,
    ...(registryCache ? { registryCache } : {}),
  });
  registryCache?.start();

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) process.exit(0);
    stopping = true;
    logger.info(`${signal}: ending and saving the running turns`, { signal });
    // The status file is written until then: a daemon that is stopping is still busy.
    await daemon.stop().catch((err) => logger.error(`stopping: ${errorMessage(err)}`, { err: errorMessage(err) }));
    logger.info('closing control server connection');
    metrics?.stop();
    vmMemory?.stop();
    registryCache?.stop();
    spaceWatch.stop();
    blobs.stop();
    reporter?.stop();
    status?.stop();
    control?.stop();
    // At least 500 ms for the socket to close; the log flush has its own 2 s deadline.
    void Promise.all([new Promise(resolve => setTimeout(resolve, 500)), flushLogs()]).finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(err => {
  logger.error(`fatal: ${errorMessage(err)}`, { err: errorMessage(err), stack: err instanceof Error ? err.stack : undefined });
  process.exitCode = 1;
  void flushLogs();
});
