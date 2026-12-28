// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { checkMetricsPayload, startReceiver } from '../../log/__tests__/otlpReceiver.ts';
import {
  HostSampler,
  classifyProcess,
  memoryStates,
  mountFor,
  parseDiskstats,
  parseLoadavg,
  parseMeminfo,
  parseNetDev,
  parseProcStat,
  parseStatusRss,
} from '../hostSampler.ts';
import { metricsUrlFromEnv, startDaemonMetrics } from '../metrics.ts';

// Fixtures in the formats of a Linux 6.x /proc.
const STAT = (user: number, idle: number, iowait: number) =>
  `cpu  ${user} 0 100 ${idle} ${iowait} 0 0 0 0 0\ncpu0 ${user} 0 100 ${idle} ${iowait} 0 0 0 0 0\nintr 12345\nctxt 999\n`;
const MEMINFO = [
  'MemTotal:       16384000 kB',
  'MemFree:         2048000 kB',
  'MemAvailable:   10240000 kB',
  'Buffers:          102400 kB',
  'Cached:          7168000 kB',
  'SwapCached:            0 kB',
  'Shmem:            204800 kB',
  'Dirty:              1024 kB',
  'Writeback:             0 kB',
  'SwapTotal:       4096000 kB',
  'SwapFree:        3072000 kB',
  'HugePages_Total:       0',
].join('\n');
const MOUNTINFO = [
  '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw',
  '30 22 0:26 / /run rw,nosuid shared:5 - tmpfs tmpfs rw',
  '95 22 7:3 / /var/lib/nimbalyst-runner/store rw,relatime shared:50 - xfs /dev/loop3 rw,attr2,inode64',
  '96 22 7:4 / /var/lib/nimbalyst\\040other rw,relatime shared:51 - xfs /dev/loop4 rw',
].join('\n');
const DISKSTATS = (readSectors: number, writeSectors: number, ioTicks: number) => [
  '   8       0 sda 5000 10 900000 3000 7000 20 800000 9000 0 12000 12000 0 0 0 0',
  `   7       3 loop3 400 0 ${readSectors} 50 900 0 ${writeSectors} 400 0 ${ioTicks} 450 0 0 0 0`,
].join('\n');
const NETDEV = (rx: number, tx: number) => [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  `    lo: 999999    100    0    0    0     0          0         0   999999     100    0    0    0     0       0          0`,
  `  ens18: ${rx}  2000    0    0    0     0          0         0  ${tx}    1500    0    0    0     0       0          0`,
  `docker0: 5000000   10    0    0    0     0          0         0  5000000     10    0    0    0     0       0          0`,
  `veth1a2b: 7000000  10    0    0    0     0          0         0  7000000     10    0    0    0     0       0          0`,
  `tap0_kata: 8000000 10    0    0    0     0          0         0  8000000     10    0    0    0     0       0          0`,
].join('\n');
const STATUS = (kb: number) => `Name:\tqemu-system-x86\nState:\tS (sleeping)\nVmPeak:\t 9000000 kB\nVmRSS:\t ${kb} kB\nThreads:\t9\n`;

/** A /proc in memory whose counters the test moves between samples. */
function fakeProc() {
  const files: Record<string, string> = {
    '/proc/stat': STAT(1000, 8000, 100),
    '/proc/loadavg': '0.52 0.41 0.30 2/345 6789\n',
    '/proc/meminfo': MEMINFO,
    '/proc/self/mountinfo': MOUNTINFO,
    '/proc/diskstats': DISKSTATS(1000, 2000, 500),
    '/proc/net/dev': NETDEV(1_000_000, 500_000),
    '/proc/101/comm': 'qemu-system-x86\n',
    '/proc/101/status': STATUS(2_000_000),
    '/proc/102/comm': 'cloud-hyperviso\n',
    '/proc/102/status': STATUS(1_000_000),
    '/proc/103/comm': 'virtiofsd\n',
    '/proc/103/status': STATUS(50_000),
    '/proc/104/comm': 'node\n',
    '/proc/104/status': STATUS(300_000),
  };
  let now = Date.parse('2026-12-07T10:00:00.000Z');
  const sampler = new HostSampler({
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return text;
    },
    listPids: async () => ['1', '101', '102', '103', '104', 'self', 'net'],
    storeDir: '/var/lib/nimbalyst-runner/store',
    storeTotals: async () => ({ total: 60e9, free: 40e9, used: 20e9 }),
    now: () => now,
  });
  return { files, sampler, advance: (ms: number) => { now += ms; } };
}

describe('host sampler parsing', () => {
  it('reads the aggregate cpu line, the load averages and meminfo in bytes', () => {
    expect(parseProcStat(STAT(1000, 8000, 100))).toEqual({ total: 9200, idle: 8000, iowait: 100 });
    expect(parseProcStat('intr 1\n')).toBeNull();
    expect(parseLoadavg('0.52 0.41 0.30 2/345 6789\n')).toEqual([0.52, 0.41, 0.3]);
    const mem = parseMeminfo(MEMINFO);
    expect(mem.MemTotal).toBe(16_384_000 * 1024);
    expect(mem.HugePages_Total).toBe(0);
    expect(memoryStates(mem)).toEqual({
      total: 16_384_000 * 1024, available: 10_240_000 * 1024, free: 2_048_000 * 1024, cached: 7_168_000 * 1024, buffers: 102_400 * 1024,
      dirty: 1024 * 1024, writeback: 0, shmem: 204_800 * 1024, swap_total: 4_096_000 * 1024, swap_used: 1_024_000 * 1024,
    });
  });

  it('finds the store\'s device through mountinfo and its counters in diskstats (512-byte sectors)', () => {
    expect(mountFor(MOUNTINFO, '/var/lib/nimbalyst-runner/store')).toEqual({ majorMinor: '7:3', mountPoint: '/var/lib/nimbalyst-runner/store', fsType: 'xfs', source: '/dev/loop3' });
    expect(mountFor(MOUNTINFO, '/var/lib/nimbalyst-runner/store/sessions/s1')?.majorMinor).toBe('7:3');
    expect(mountFor(MOUNTINFO, '/var/lib/nimbalyst other')?.majorMinor).toBe('7:4');
    expect(mountFor(MOUNTINFO, '/var/lib/docker')?.majorMinor).toBe('8:2');
    expect(parseDiskstats(DISKSTATS(1000, 2000, 500), '7:3')).toEqual({ readBytes: 512_000, writeBytes: 1_024_000, ioTicksMs: 500 });
    expect(parseDiskstats(DISKSTATS(1000, 2000, 500), '9:9')).toBeNull();
  });

  it('sums network bytes over the runner\'s own interfaces only, and classifies session VM processes', () => {
    expect(parseNetDev(NETDEV(1_000_000, 500_000))).toEqual({ rxBytes: 1_000_000, txBytes: 500_000 });
    expect(['qemu-system-x86', 'qemu-kvm', 'cloud-hyperviso', 'firecracker'].map(classifyProcess)).toEqual(['vm', 'vm', 'vm', 'vm']);
    expect(['virtiofsd', 'node', 'dockerd', 'containerd-shim'].map(classifyProcess)).toEqual(['virtiofsd', null, null, null]);
    expect(parseStatusRss(STATUS(2048))).toBe(2048 * 1024);
    expect(parseStatusRss('Name:\tkthreadd\n')).toBeNull();
  });
});

describe('HostSampler', () => {
  it('leaves rates out of the first sample, then computes them from counter deltas', async () => {
    const p = fakeProc();
    const first = await p.sampler.sample();
    expect(first.cpuUtilization).toBeUndefined();
    expect(first.disk).toBeUndefined();
    expect(first.network).toBeUndefined();
    expect(first.load).toEqual([0.52, 0.41, 0.3]);
    expect(first.store).toEqual({ total: 60e9, free: 40e9, used: 20e9 });
    expect(first.vm).toEqual({ count: 2, rssBytes: 3_000_000 * 1024, maxRssBytes: 2_000_000 * 1024 });
    expect(first.virtiofsd).toEqual({ count: 1, rssBytes: 50_000 * 1024 });

    p.advance(30_000);
    // 1000 ticks pass: 300 busy, 600 idle, 100 iowait.
    p.files['/proc/stat'] = STAT(1300, 8600, 200);
    p.files['/proc/diskstats'] = DISKSTATS(1000 + 60_000, 2000 + 120_000, 500 + 15_000);
    p.files['/proc/net/dev'] = NETDEV(1_000_000 + 3_000_000, 500_000 + 600_000);
    const second = await p.sampler.sample();
    expect(second.cpuUtilization).toBeCloseTo(0.3);
    expect(second.cpuIowait).toBeCloseTo(0.1);
    expect(second.disk).toEqual({ readBps: (60_000 * 512) / 30, writeBps: (120_000 * 512) / 30, busy: 0.5 });
    expect(second.network).toEqual({ rxBps: 100_000, txBps: 20_000 });
  });

  it('skips a rate after a counter reset and keeps going when a file cannot be read', async () => {
    const p = fakeProc();
    await p.sampler.sample();
    p.advance(30_000);
    p.files['/proc/net/dev'] = NETDEV(10, 10); // interface reset
    delete p.files['/proc/meminfo'];
    const s = await p.sampler.sample();
    expect(s.network).toBeUndefined();
    expect(s.memory).toEqual({});
    expect(s.load).toEqual([0.52, 0.41, 0.3]);
  });
});

describe('daemon metrics', () => {
  it('derives the metrics endpoint from the logs endpoint unless set, and none turns it off', () => {
    expect(metricsUrlFromEnv({})).toBeNull();
    expect(metricsUrlFromEnv({ LOG_OTLP_URL: 'https://logs.example.com/api/default/v1/logs' })).toBe('https://logs.example.com/api/default/v1/metrics');
    expect(metricsUrlFromEnv({ LOG_OTLP_URL: 'https://logs.example.com/ingest' })).toBeNull();
    expect(metricsUrlFromEnv({ LOG_OTLP_URL: 'https://a/v1/logs', LOG_OTLP_METRICS_URL: 'https://b/api/o/v1/metrics' })).toBe('https://b/api/o/v1/metrics');
    expect(metricsUrlFromEnv({ LOG_OTLP_URL: 'https://a/v1/logs', LOG_OTLP_METRICS_URL: 'none' })).toBeNull();
  });

  it('posts host gauges labelled by runner only (plus state or direction) to a receiver', async () => {
    const receiver = await startReceiver();
    const p = fakeProc();
    let runner = 'proxmox-name';
    const exporter = startDaemonMetrics({
      url: receiver.url, authorization: 'Basic abc',
      resource: { 'service.name': 'nimbalyst-runner', 'service.version': '0.1.3', 'host.name': 'vm', 'runner.name': 'proxmox-name' },
      sampler: p.sampler, runner: () => runner, sessionHosts: () => 2, cliProcesses: () => 3, connected: () => true, cpus: 8,
      vmMemory: { total: () => ({ totalBytes: 97, freeBytes: 60, heldBytes: 30, usedBytes: 20, reservedBytes: 42, limitBytes: 84 }), cacheDrops: 2, largestShare: () => 0.8 },
      rss: () => 123_456_789, eventLoopLag: () => ({ max: 0.05, p99: 0.02 }), intervalMs: 3_600_000, onError: () => {},
    });
    try {
      await exporter.exportNow();
      runner = 'proxmox-1'; // the control server named it
      p.advance(30_000);
      p.files['/proc/stat'] = STAT(1300, 8600, 200);
      await exporter.exportNow();
      expect(receiver.requests).toHaveLength(2);
      expect(receiver.requests[1].headers.authorization).toBe('Basic abc');
      const { resource, points } = checkMetricsPayload(receiver.requests[1].body);
      expect(resource['service.name']).toBe('nimbalyst-runner');
      for (const pt of points) {
        expect(pt.attributes.runner).toBe('proxmox-1');
        expect(Object.keys(pt.attributes).every((k) => ['runner', 'state', 'direction'].includes(k))).toBe(true);
      }
      const value = (metric: string, attrs: Record<string, string> = {}) => {
        const pt = points.find((x) => x.metric === metric && Object.entries(attrs).every(([k, v]) => x.attributes[k] === v));
        return pt ? (pt.point.asInt ?? pt.point.asDouble) : undefined;
      };
      expect(value('nimbalyst_runner_host_cpu_utilization')).toBeCloseTo(0.3);
      expect(value('nimbalyst_runner_host_memory_bytes', { state: 'cached' })).toBe(String(7_168_000 * 1024));
      expect(value('nimbalyst_runner_host_store_bytes', { state: 'free' })).toBe('40000000000');
      expect(value('nimbalyst_runner_host_session_hosts')).toBe('2');
      expect(['total', 'free', 'reserved', 'limit', 'held', 'used'].map((state) => value('nimbalyst_runner_host_session_memory_bytes', { state }))).toEqual(['97', '60', '42', '84', '30', '20']);
      expect(value('nimbalyst_runner_host_session_memory_cache_drops')).toBe('2');
      expect(value('nimbalyst_runner_host_vm_rss_max_bytes')).toBe(String(2_000_000 * 1024));
      expect(value('nimbalyst_runner_daemon_event_loop_lag_p99_seconds')).toBe(0.02);
      // The first sample had no previous counters: no CPU rate in the first export.
      expect(checkMetricsPayload(receiver.requests[0].body).points.some((x) => x.metric === 'nimbalyst_runner_host_cpu_utilization')).toBe(false);
    } finally {
      exporter.stop();
      await receiver.close();
    }
  });
});
