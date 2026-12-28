// What the session VMs do with the runner's memory (README "Memory of session VMs"). Kata only.
// Two numbers per VM: what it holds of the runner's memory (its hypervisor's resident memory),
// and what its programs use (asked of the VM's own kernel). They differ by the files Linux
// keeps in memory after reading them. Everything here is in memory: the control server
// keeps one row per VM run, and the sums go out as metrics.
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerMemory, SessionMemory } from '../protocol/messages.ts';
import { classifyProcess, parseMeminfo, parseStatusRss } from './hostSampler.ts';

/** A session VM that is up. */
export interface SessionVm {
  sessionId: string;
  containerId: string;
  limitBytes: number;
  /** What is set aside for it even when it holds less. */
  minReservedBytes: number;
  /** ISO time the VM started; with the session it names the run. */
  startedAt: string;
  /** It returns memory it no longer uses to the runner. */
  givesBack: boolean;
}

/** What is set aside for a VM: its minimum, or what it holds when that is more. */
export function reservedBytes(vm: Pick<SessionVm, 'limitBytes' | 'minReservedBytes'>, heldBytes: number): number {
  return Math.min(vm.limitBytes, Math.max(vm.minReservedBytes, heldBytes));
}

export interface VmMemoryOptions {
  vms: () => Promise<SessionVm[]>;
  /** The memory session VMs may use together, and how much of it is free now. */
  space: () => Promise<{ totalBytes: number; freeBytes: number }>;
  readFile: (path: string) => Promise<string>;
  /** Process ids under /proc. */
  listPids: () => Promise<string[]>;
  /** /proc/meminfo as the VM's kernel reports it; null when it does not answer. */
  meminfo: (containerId: string) => Promise<string | null>;
  /** Has the VM forget the files it only keeps to read them faster. */
  dropCache: (containerId: string) => Promise<void>;
  /** Memory was given back: tell the control server, so that a waiting session tries again. */
  onRoom: () => void;
  intervalMs?: number;
  /** How long a VM takes to give back what it dropped. */
  settleMs?: number;
  now?: () => number;
  logger?: Logger;
}

interface Run {
  vm: SessionVm;
  memory: SessionMemory;
  heldSum: number;
  usedSum: number;
  usedReadings: number;
  droppedAt: number;
  /** When the VM was first seen to be gone. */
  endedAt?: number;
}

/** Below this share of free memory the VMs drop their file cache, before a VM runs out in the middle of its work. */
const LOW_SHARE = 0.15;
/** Asking a VM to drop less than this is not worth slowing it down, nor is asking again so soon. */
const MIN_CACHE_BYTES = 1024 ** 3;
const DROP_AGAIN_MS = 2 * 60_000;
/** A finished run is reported this long, so that a control server that was away gets its last numbers. */
const KEEP_ENDED_MS = 10 * 60_000;

export class VmMemory {
  private readonly opts: Required<VmMemoryOptions>;
  private readonly runs = new Map<string, Run>();
  /** Session host -> its hypervisor's process id. */
  private readonly pids = new Map<string, string>();
  private space: { totalBytes: number; freeBytes: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sampling: Promise<void> | null = null;
  private dropping = false;
  /** Times a VM was asked to drop its file cache. */
  cacheDrops = 0;

  constructor(opts: VmMemoryOptions) {
    this.opts = { intervalMs: 15_000, settleMs: 5000, now: Date.now, logger: noopLogger, ...opts };
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.opts.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The session's VM, or its last one for a while after it ended. */
  session(sessionId: string): SessionMemory | undefined {
    return this.runs.get(sessionId)?.memory;
  }

  held(sessionId: string): number | undefined {
    const run = this.runs.get(sessionId);
    return run && run.endedAt === undefined ? run.memory.heldBytes : undefined;
  }

  /** All VMs together; undefined before the first reading. */
  total(): RunnerMemory | undefined {
    if (!this.space) return undefined;
    const up = [...this.runs.values()].filter((run) => run.endedAt === undefined);
    const sum = (value: (run: Run) => number): number => up.reduce((n, run) => n + value(run), 0);
    return {
      ...this.space,
      heldBytes: sum((run) => run.memory.heldBytes),
      // One that did not answer yet counts with all it holds.
      usedBytes: sum((run) => run.memory.usedBytes ?? run.memory.heldBytes),
      reservedBytes: sum((run) => reservedBytes(run.vm, run.memory.heldBytes)),
      limitBytes: sum((run) => run.vm.limitBytes),
    };
  }

  /** How full the fullest VM is, 0..1; undefined without VMs. */
  largestShare(): number | undefined {
    const shares = [...this.runs.values()].filter((run) => run.endedAt === undefined).map(({ memory }) => memory.heldBytes / memory.limitBytes);
    return shares.length ? Math.min(1, Math.max(...shares)) : undefined;
  }

  private async tick(): Promise<void> {
    await this.sample();
    if (this.space && this.space.freeBytes < this.space.totalBytes * LOW_SHARE) await this.makeRoom();
  }

  /** One reading of every VM; never rejects. A call during a reading waits for that one. */
  sample(): Promise<void> {
    this.sampling ??= this.read()
      .catch((err) => this.opts.logger.warn(`reading the memory of the session VMs failed: ${errorMessage(err)}`, { err: errorMessage(err) }))
      .finally(() => (this.sampling = null));
    return this.sampling;
  }

  private async read(): Promise<void> {
    const vms = await this.opts.vms();
    this.space = await this.opts.space();
    await this.findPids(vms);
    await Promise.all(vms.map((vm) => this.readVm(vm)));
    const up = new Set(vms.map((vm) => vm.sessionId));
    for (const [sessionId, run] of this.runs) {
      if (up.has(sessionId)) continue;
      run.endedAt ??= this.opts.now();
      if (this.opts.now() - run.endedAt > KEEP_ENDED_MS) this.runs.delete(sessionId);
    }
  }

  private async readVm(vm: SessionVm): Promise<void> {
    const { readFile, meminfo, now } = this.opts;
    const pid = this.pids.get(vm.containerId);
    const status = pid ? await readFile(`/proc/${pid}/status`).catch(() => '') : '';
    const heldBytes = parseStatusRss(status);
    // Starting, or gone since: no reading rather than a wrong one.
    if (heldBytes === null) return;
    const guest = parseMeminfo((await meminfo(vm.containerId).catch(() => null)) ?? '');
    const usedBytes = guest.MemTotal && guest.MemAvailable !== undefined ? guest.MemTotal - guest.MemAvailable : undefined;

    const known = this.runs.get(vm.sessionId);
    const run: Run = known && known.memory.since === vm.startedAt ? known : {
      vm, heldSum: 0, usedSum: 0, usedReadings: 0, droppedAt: 0,
      memory: { since: vm.startedAt, at: '', readings: 0, limitBytes: 0, heldBytes: 0, peakHeldBytes: 0, avgHeldBytes: 0 },
    };
    const m = run.memory;
    run.heldSum += heldBytes;
    const readings = m.readings + 1;
    const next: SessionMemory = {
      ...m, at: new Date(now()).toISOString(), readings, limitBytes: vm.limitBytes,
      heldBytes, peakHeldBytes: Math.max(m.peakHeldBytes, heldBytes), avgHeldBytes: Math.round(run.heldSum / readings),
    };
    if (usedBytes !== undefined) {
      run.usedSum += usedBytes;
      run.usedReadings++;
      next.usedBytes = usedBytes;
      next.peakUsedBytes = Math.max(m.peakUsedBytes ?? 0, usedBytes);
      next.avgUsedBytes = Math.round(run.usedSum / run.usedReadings);
    }
    this.runs.set(vm.sessionId, { ...run, vm, memory: next, endedAt: undefined });
  }

  /** Kata names a VM's hypervisor process after the container (`-name sandbox-<id>`). */
  private async findPids(vms: SessionVm[]): Promise<void> {
    const hosts = new Set(vms.map((vm) => vm.containerId));
    for (const containerId of this.pids.keys()) if (!hosts.has(containerId)) this.pids.delete(containerId);
    const missing = [...hosts].filter((containerId) => !this.pids.has(containerId));
    if (missing.length === 0) return;
    for (const pid of await this.opts.listPids()) {
      if (!/^\d+$/.test(pid)) continue;
      const read = (file: string): Promise<string> => this.opts.readFile(`/proc/${pid}/${file}`).catch(() => '');
      if (classifyProcess(await read('comm')) !== 'vm') continue;
      const cmdline = await read('cmdline');
      const containerId = missing.find((id) => cmdline.includes(id));
      if (containerId) this.pids.set(containerId, pid);
    }
  }

  /**
   * Has the VMs that keep many files in memory drop them, and give the memory back. Nothing
   * is lost: a file is read again when it is needed. With `reservedOnly`, only those for which
   * less is set aside then: the rest would drop them for nothing.
   */
  async makeRoom(reservedOnly = false): Promise<void> {
    if (this.dropping) return;
    this.dropping = true;
    try {
      const { now, logger } = this.opts;
      const runs = [...this.runs.values()].filter(({ vm, memory, droppedAt, endedAt }) => vm.givesBack && endedAt === undefined
        && memory.usedBytes !== undefined && memory.heldBytes - memory.usedBytes >= MIN_CACHE_BYTES && now() - droppedAt >= DROP_AGAIN_MS
        && (!reservedOnly || memory.heldBytes > vm.minReservedBytes));
      if (runs.length === 0) return;
      const before = this.total()!.heldBytes;
      await Promise.all(runs.map(async (run) => {
        this.runs.set(run.vm.sessionId, { ...run, droppedAt: now() });
        this.cacheDrops++;
        await this.opts.dropCache(run.vm.containerId)
          .catch((err) => logger.warn(`session ${run.vm.sessionId}: its VM did not drop its file cache: ${errorMessage(err)}`, { sessionId: run.vm.sessionId, err: errorMessage(err) }));
      }));
      await new Promise((resolve) => setTimeout(resolve, this.opts.settleMs));
      await this.sample();
      const freedBytes = before - this.total()!.heldBytes;
      logger.info(`${runs.length} session VM(s) dropped their file cache and gave back ${(freedBytes / 1024 ** 3).toFixed(1)} GB`, { vms: runs.length, freedBytes });
      if (freedBytes > 0) this.opts.onRoom();
    } finally {
      this.dropping = false;
    }
  }
}
