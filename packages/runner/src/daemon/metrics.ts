// The runner daemon's OpenTelemetry metrics (README "Metrics"): host health
// gauges sampled every 30 s from /proc and statfs (hostSampler.ts), plus the
// Docker Hub cache's size and evictions (registryCache.ts), sent to the
// OTLP/HTTP metrics endpoint. The only label besides small fixed sets (state,
// direction) is `runner`. Nothing per session becomes a label.
import type { LogFields } from '../log/logger.ts';
import { MetricsRegistry, OtlpMetricsExporter, type GaugePoint } from '../log/metrics.ts';
import type { HostSampler, HostSnapshot } from './hostSampler.ts';
import type { RegistryCache } from './registryCache.ts';
import type { VmMemory } from './vmMemory.ts';

/**
 * The metrics endpoint: LOG_OTLP_METRICS_URL, `none` for off, or when it is
 * empty, LOG_OTLP_URL with a trailing /v1/logs replaced by /v1/metrics. Null
 * when metrics are off or no endpoint can be derived.
 */
export function metricsUrlFromEnv(env: Record<string, string | undefined>): string | null {
  const explicit = (env.LOG_OTLP_METRICS_URL ?? '').trim();
  if (explicit === 'none') return null;
  if (explicit) return explicit;
  const logs = (env.LOG_OTLP_URL ?? '').trim();
  return /\/v1\/logs\/?$/.test(logs) ? logs.replace(/\/v1\/logs\/?$/, '/v1/metrics') : null;
}

export interface DaemonMetricsOptions {
  url: string;
  authorization?: string;
  /** service.name, service.version, host.name, runner.name. */
  resource: LogFields;
  sampler: HostSampler;
  /** The runner id once the control server named it, else the runner's name. */
  runner: () => string;
  /** Session hosts running (cached, no docker call). */
  sessionHosts: () => number;
  /** Claude Code processes the daemon is running. */
  cliProcesses: () => number;
  connected: () => boolean;
  cpus: number;
  /** Daemon RSS in bytes. */
  rss?: () => number;
  /** Event loop delay over the last interval, in seconds; reset by the call. */
  eventLoopLag?: () => { max: number; p99: number } | null;
  /** The session VMs' memory, under Kata. */
  vmMemory?: Pick<VmMemory, 'total' | 'cacheDrops' | 'largestShare'>;
  /** The Docker Hub pull-through cache, when the runner has a registry mirror. */
  registryCache?: RegistryCache;
  intervalMs?: number;
  fetch?: typeof fetch;
  onError: (msg: string, fields: LogFields) => void;
}

/** Registers the host gauges and returns a started exporter that samples before each export. */
export function startDaemonMetrics(opts: DaemonMetricsOptions): OtlpMetricsExporter {
  const registry = new MetricsRegistry();
  registerHostGauges(registry, opts);
  const exporter = new OtlpMetricsExporter({
    url: opts.url,
    ...(opts.authorization ? { authorization: opts.authorization } : {}),
    resource: opts.resource,
    scopeName: 'nimbalyst-runner',
    registry,
    intervalMs: opts.intervalMs ?? 30_000,
    beforeExport: async () => {
      await opts.sampler.sample();
    },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    onError: opts.onError,
  });
  exporter.start();
  return exporter;
}

export function registerHostGauges(registry: MetricsRegistry, opts: Omit<DaemonMetricsOptions, 'url' | 'authorization' | 'resource' | 'intervalMs' | 'fetch' | 'onError'>): void {
  const snap = (): HostSnapshot | null => opts.sampler.latest;
  const one = (value: number | undefined): GaugePoint[] => (value === undefined ? [] : [{ attributes: { runner: opts.runner() }, value }]);
  const g = (name: string, description: string, unit: string, read: () => GaugePoint[], int = false, labels: ('state' | 'direction')[] = []): void =>
    registry.gauge({ name, description, unit, labels: ['runner', ...labels], int }, read);

  g('nimbalyst_runner_host_cpu_utilization', 'Share of CPU time not idle or waiting for I/O over the last interval (0..1).', '1', () => one(snap()?.cpuUtilization));
  g('nimbalyst_runner_host_cpu_iowait_ratio', 'Share of CPU time waiting for I/O over the last interval (0..1).', '1', () => one(snap()?.cpuIowait));
  g('nimbalyst_runner_host_cpus', 'CPUs of the runner.', '{cpu}', () => one(opts.cpus), true);
  g('nimbalyst_runner_host_load1', '1 minute load average.', '1', () => one(snap()?.load?.[0]));
  g('nimbalyst_runner_host_load5', '5 minute load average.', '1', () => one(snap()?.load?.[1]));
  g('nimbalyst_runner_host_load15', '15 minute load average.', '1', () => one(snap()?.load?.[2]));
  g('nimbalyst_runner_host_memory_bytes', 'Memory by state from /proc/meminfo (cached is the page cache).', 'By', () => {
    const runner = opts.runner();
    return Object.entries(snap()?.memory ?? {}).map(([state, value]) => ({ attributes: { runner, state }, value }));
  }, true, ['state']);
  g('nimbalyst_runner_host_disk_bytes_per_second', 'Read and write throughput of the device holding the disk store.', 'By/s', () => {
    const d = snap()?.disk;
    const runner = opts.runner();
    return d ? [{ attributes: { runner, direction: 'read' }, value: d.readBps }, { attributes: { runner, direction: 'write' }, value: d.writeBps }] : [];
  }, false, ['direction']);
  g('nimbalyst_runner_host_disk_io_time_ratio', 'Share of the last interval the disk store\'s device had I/O in flight (0..1).', '1', () => one(snap()?.disk?.busy));
  g('nimbalyst_runner_host_network_bytes_per_second', 'Network throughput summed over the runner\'s own interfaces (no loopback, veth, bridges or taps).', 'By/s', () => {
    const n = snap()?.network;
    const runner = opts.runner();
    return n ? [{ attributes: { runner, direction: 'receive' }, value: n.rxBps }, { attributes: { runner, direction: 'transmit' }, value: n.txBps }] : [];
  }, false, ['direction']);
  g('nimbalyst_runner_host_store_bytes', 'The disk store filesystem (statfs).', 'By', () => {
    const s = snap()?.store;
    const runner = opts.runner();
    return s ? (['used', 'free', 'total'] as const).map((state) => ({ attributes: { runner, state }, value: s[state] })) : [];
  }, true, ['state']);
  g('nimbalyst_runner_host_session_hosts', 'Session hosts (session VMs) running.', '{host}', () => one(opts.sessionHosts()), true);
  g('nimbalyst_runner_host_cli_processes', 'Claude Code processes the daemon runs.', '{process}', () => one(opts.cliProcesses()), true);
  g('nimbalyst_runner_host_vm_processes', 'Hypervisor processes of session VMs (qemu, cloud-hypervisor, firecracker).', '{process}', () => one(snap()?.vm.count), true);
  g('nimbalyst_runner_host_vm_rss_bytes', 'Resident memory of all session VM hypervisor processes.', 'By', () => one(snap()?.vm.rssBytes), true);
  g('nimbalyst_runner_host_vm_rss_max_bytes', 'Resident memory of the largest session VM hypervisor process.', 'By', () => one(snap()?.vm.maxRssBytes), true);
  g('nimbalyst_runner_host_virtiofsd_rss_bytes', 'Resident memory of all virtiofsd processes.', 'By', () => one(snap()?.virtiofsd.rssBytes), true);
  g('nimbalyst_runner_host_control_connected', '1 while the daemon is connected to the control server.', '1', () => one(opts.connected() ? 1 : 0), true);
  if (opts.rss) {
    const rss = opts.rss;
    g('nimbalyst_runner_daemon_rss_bytes', 'Resident memory of the runner daemon.', 'By', () => one(rss()), true);
  }
  if (opts.eventLoopLag) {
    // Read once per export by the max gauge and kept for the p99 one, so both describe the same interval.
    let last: { max: number; p99: number } | null = null;
    const lag = opts.eventLoopLag;
    g('nimbalyst_runner_daemon_event_loop_lag_max_seconds', 'Longest event loop delay of the daemon over the last interval.', 's', () => {
      last = lag();
      return one(last?.max);
    });
    g('nimbalyst_runner_daemon_event_loop_lag_p99_seconds', '99th percentile event loop delay of the daemon over the last interval.', 's', () => one(last?.p99));
  }
  if (opts.vmMemory) {
    const memory = opts.vmMemory;
    g('nimbalyst_runner_host_session_memory_bytes', 'Memory of all session VMs: total and free for them, held of it, used by their programs, reserved for them, and limit, their full sizes together.', 'By', () => {
      const m = memory.total();
      const runner = opts.runner();
      return m ? Object.entries({ total: m.totalBytes, free: m.freeBytes, held: m.heldBytes, used: m.usedBytes, reserved: m.reservedBytes, limit: m.limitBytes })
        .map(([state, value]) => ({ attributes: { runner, state }, value })) : [];
    }, true, ['state']);
    g('nimbalyst_runner_host_session_memory_max_ratio', 'Share of its full size the fullest session VM holds (0..1).', '1', () => one(memory.largestShare()));
    g('nimbalyst_runner_host_session_memory_cache_drops', 'Times since the daemon started that a session VM was asked to drop its file cache to make room.', '{drop}', () => one(memory.cacheDrops), true);
  }
  if (opts.registryCache) registerRegistryCacheMetrics(registry, opts.registryCache, opts.runner);
}

/** The Docker Hub cache's size as of its last measurement, and what eviction removed since the daemon started. */
export function registerRegistryCacheMetrics(registry: MetricsRegistry, cache: RegistryCache, runner: () => string): void {
  const one = (value: number | undefined): GaugePoint[] => (value === undefined ? [] : [{ attributes: { runner: runner() }, value }]);
  registry.gauge({ name: 'nimbalyst_runner_registry_cache_bytes', description: 'Bytes of image blobs in the runner\'s Docker Hub pull-through cache, as of its last measurement.', unit: 'By', labels: ['runner'], int: true }, () => one(cache.state?.bytes));
  registry.gauge({ name: 'nimbalyst_runner_registry_cache_blobs', description: 'Image blobs in the runner\'s Docker Hub pull-through cache, as of its last measurement.', unit: '{blob}', labels: ['runner'], int: true }, () => one(cache.state?.blobs));
  const bytes = registry.counter({ name: 'nimbalyst_runner_registry_cache_evicted_bytes_total', description: 'Bytes the daemon evicted from the Docker Hub cache (over its cap or with the disk low).', unit: 'By', labels: ['runner'] });
  const blobs = registry.counter({ name: 'nimbalyst_runner_registry_cache_evicted_blobs_total', description: 'Blobs the daemon evicted from the Docker Hub cache.', unit: '{blob}', labels: ['runner'] });
  cache.onEvicted((e) => {
    bytes.add(e.bytes, { runner: runner() });
    blobs.add(e.blobs, { runner: runner() });
  });
}
