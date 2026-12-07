// Runner host health from /proc and statfs, without dependencies (README
// "Metrics"). The parsers are pure functions over file contents; HostSampler
// reads the files through an injected reader, keeps the previous counters, and
// turns them into rates. Nothing here is per session: VM processes are summed.

export interface CpuTimes {
  /** user + nice + system + idle + iowait + irq + softirq + steal (guest time is inside user). */
  total: number;
  idle: number;
  iowait: number;
}

/** The aggregate `cpu` line of /proc/stat, in clock ticks. */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split('\n').find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const f = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (f.length < 5 || f.some((n) => !Number.isFinite(n))) return null;
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
  return { total: user + nice + system + idle + iowait + irq + softirq + steal, idle, iowait };
}

/** /proc/loadavg: the 1, 5 and 15 minute load averages. */
export function parseLoadavg(text: string): [number, number, number] | null {
  const f = text.trim().split(/\s+/).slice(0, 3).map(Number);
  return f.length === 3 && f.every(Number.isFinite) ? [f[0], f[1], f[2]] : null;
}

/** /proc/meminfo as bytes by key (the file's kB are KiB). */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)(?:\s+kB)?\s*$/.exec(line);
    if (m) out[m[1]] = Number(m[2]) * (line.trimEnd().endsWith('kB') ? 1024 : 1);
  }
  return out;
}

/** The memory states exported, in bytes. Page cache is Cached (it includes shmem). */
export function memoryStates(mem: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  const pick: [string, string][] = [
    ['total', 'MemTotal'], ['available', 'MemAvailable'], ['free', 'MemFree'], ['cached', 'Cached'], ['buffers', 'Buffers'],
    ['dirty', 'Dirty'], ['writeback', 'Writeback'], ['shmem', 'Shmem'], ['swap_total', 'SwapTotal'],
  ];
  for (const [state, key] of pick) if (mem[key] !== undefined) out[state] = mem[key];
  if (mem.SwapTotal !== undefined && mem.SwapFree !== undefined) out.swap_used = mem.SwapTotal - mem.SwapFree;
  return out;
}

const unescapeMount = (s: string): string => s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));

/** The mount holding `path` (longest mount point that is a prefix of it) from /proc/self/mountinfo. */
export function mountFor(mountinfo: string, path: string): { majorMinor: string; mountPoint: string; fsType: string; source: string } | null {
  let best: { majorMinor: string; mountPoint: string; fsType: string; source: string } | null = null;
  for (const line of mountinfo.split('\n')) {
    const f = line.trim().split(' ');
    const dash = f.indexOf('-');
    if (f.length < 10 || dash < 6) continue;
    const mountPoint = unescapeMount(f[4]);
    const inside = path === mountPoint || mountPoint === '/' || path.startsWith(`${mountPoint}/`);
    if (inside && (!best || mountPoint.length >= best.mountPoint.length)) best = { majorMinor: f[2], mountPoint, fsType: f[dash + 1], source: f[dash + 2] };
  }
  return best;
}

export interface DiskCounters {
  readBytes: number;
  writeBytes: number;
  /** Milliseconds the device had I/O in flight. */
  ioTicksMs: number;
}

/** The device `major:minor` in /proc/diskstats. Sectors are always 512 bytes there. */
export function parseDiskstats(text: string, majorMinor: string): DiskCounters | null {
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 13 || `${f[0]}:${f[1]}` !== majorMinor) continue;
    const n = f.map(Number);
    return { readBytes: n[5] * 512, writeBytes: n[9] * 512, ioTicksMs: n[12] };
  }
  return null;
}

/** Interfaces that are the runner's own links, not container plumbing (veth, bridges, Kata taps). */
export function isHostInterface(name: string): boolean {
  return !/^(lo|veth|docker|br-|virbr|tap|tun|cni|flannel|kata|vxlan|nimbr|cali|vnet)/.test(name);
}

/** /proc/net/dev: received and transmitted bytes summed over the host interfaces. */
export function parseNetDev(text: string): { rxBytes: number; txBytes: number } {
  let rxBytes = 0;
  let txBytes = 0;
  for (const line of text.split('\n')) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!m || !isHostInterface(m[1])) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9 || !Number.isFinite(f[0]) || !Number.isFinite(f[8])) continue;
    rxBytes += f[0];
    txBytes += f[8];
  }
  return { rxBytes, txBytes };
}

/** A runner process that belongs to a session VM: the Kata hypervisor, or virtiofsd. `comm` is at most 15 characters. */
export function classifyProcess(comm: string): 'vm' | 'virtiofsd' | null {
  const c = comm.trim();
  if (/^(qemu|cloud-hyperviso|firecracker)/.test(c)) return 'vm';
  if (c.startsWith('virtiofsd')) return 'virtiofsd';
  return null;
}

/** VmRSS from /proc/<pid>/status, in bytes. */
export function parseStatusRss(text: string): number | null {
  const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
  return m ? Number(m[1]) * 1024 : null;
}

export interface HostSnapshot {
  /** 0..1 over the last interval. */
  cpuUtilization?: number;
  cpuIowait?: number;
  load?: [number, number, number];
  memory: Record<string, number>;
  disk?: { readBps: number; writeBps: number; busy: number };
  network?: { rxBps: number; txBps: number };
  store?: { used: number; free: number; total: number };
  vm: { count: number; rssBytes: number; maxRssBytes: number };
  virtiofsd: { count: number; rssBytes: number };
}

export interface HostSamplerOptions {
  /** Reads a /proc (or other) file; tests pass fixtures. */
  readFile: (path: string) => Promise<string>;
  /** Process ids under procRoot. */
  listPids: () => Promise<string[]>;
  /** Disk store directory: its device's I/O is reported. */
  storeDir: string;
  /** statfs of the store. */
  storeTotals: () => Promise<{ used: number; free: number; total: number }>;
  procRoot?: string;
  now?: () => number;
}

interface Previous {
  at: number;
  cpu?: CpuTimes;
  disk?: DiskCounters;
  net?: { rxBytes: number; txBytes: number };
}

/** A rate from two readings; undefined for the first sample, a counter reset, or no time passed. */
function rate(prev: number | undefined, cur: number, seconds: number): number | undefined {
  if (prev === undefined || seconds <= 0 || cur < prev) return undefined;
  return (cur - prev) / seconds;
}

export class HostSampler {
  private readonly opts: Required<HostSamplerOptions>;
  private prev: Previous | null = null;
  private device: string | null | undefined;
  latest: HostSnapshot | null = null;

  constructor(opts: HostSamplerOptions) {
    this.opts = { procRoot: '/proc', now: Date.now, ...opts };
  }

  private async read(name: string): Promise<string | null> {
    try {
      return await this.opts.readFile(`${this.opts.procRoot}/${name}`);
    } catch {
      return null;
    }
  }

  /** One reading of everything; a file that cannot be read leaves its values out. */
  async sample(): Promise<HostSnapshot> {
    const at = this.opts.now();
    const prev = this.prev;
    const seconds = prev ? (at - prev.at) / 1000 : 0;
    const snap: HostSnapshot = { memory: {}, vm: { count: 0, rssBytes: 0, maxRssBytes: 0 }, virtiofsd: { count: 0, rssBytes: 0 } };
    const next: Previous = { at };

    const stat = await this.read('stat');
    const cpu = stat ? parseProcStat(stat) : null;
    if (cpu) {
      next.cpu = cpu;
      const dt = prev?.cpu ? cpu.total - prev.cpu.total : 0;
      if (prev?.cpu && dt > 0 && cpu.idle >= prev.cpu.idle) {
        snap.cpuUtilization = Math.min(1, Math.max(0, 1 - (cpu.idle + cpu.iowait - prev.cpu.idle - prev.cpu.iowait) / dt));
        snap.cpuIowait = Math.min(1, Math.max(0, (cpu.iowait - prev.cpu.iowait) / dt));
      }
    }
    const load = await this.read('loadavg');
    const parsedLoad = load ? parseLoadavg(load) : null;
    if (parsedLoad) snap.load = parsedLoad;
    const mem = await this.read('meminfo');
    if (mem) snap.memory = memoryStates(parseMeminfo(mem));

    if (this.device === undefined) {
      const mountinfo = await this.read('self/mountinfo');
      this.device = mountinfo ? (mountFor(mountinfo, this.opts.storeDir)?.majorMinor ?? null) : null;
    }
    const diskstats = this.device ? await this.read('diskstats') : null;
    const disk = diskstats && this.device ? parseDiskstats(diskstats, this.device) : null;
    if (disk) {
      next.disk = disk;
      const r = rate(prev?.disk?.readBytes, disk.readBytes, seconds);
      const w = rate(prev?.disk?.writeBytes, disk.writeBytes, seconds);
      const busy = rate(prev?.disk?.ioTicksMs, disk.ioTicksMs, seconds);
      if (r !== undefined && w !== undefined && busy !== undefined) snap.disk = { readBps: r, writeBps: w, busy: Math.min(1, busy / 1000) };
    }
    const netdev = await this.read('net/dev');
    if (netdev) {
      const net = parseNetDev(netdev);
      next.net = net;
      const rx = rate(prev?.net?.rxBytes, net.rxBytes, seconds);
      const tx = rate(prev?.net?.txBytes, net.txBytes, seconds);
      if (rx !== undefined && tx !== undefined) snap.network = { rxBps: rx, txBps: tx };
    }

    try {
      const s = await this.opts.storeTotals();
      if (s.total > 0) snap.store = { used: s.used, free: s.free, total: s.total };
    } catch {
      // statfs failed; the store gauges are left out.
    }

    let pids: string[] = [];
    try {
      pids = (await this.opts.listPids()).filter((p) => /^\d+$/.test(p));
    } catch {
      pids = [];
    }
    for (const pid of pids) {
      const comm = await this.read(`${pid}/comm`);
      const kind = comm ? classifyProcess(comm) : null;
      if (!kind) continue;
      const status = await this.read(`${pid}/status`);
      const rss = status ? parseStatusRss(status) : null;
      if (rss === null) continue;
      if (kind === 'vm') {
        snap.vm.count++;
        snap.vm.rssBytes += rss;
        snap.vm.maxRssBytes = Math.max(snap.vm.maxRssBytes, rss);
      } else {
        snap.virtiofsd.count++;
        snap.virtiofsd.rssBytes += rss;
      }
    }

    this.prev = next;
    this.latest = snap;
    return snap;
  }
}
