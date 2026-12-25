// What the runner reports to the control server (README "Revision 3" and
// "Revision 4"): disk totals, the disk store and its bases, and per session the
// host state, disk and volume sizes and live processes.
// Sending happens on connect, every 60 s and shortly after any change.
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerInventorySession, RunnerToControl } from '../protocol/messages.ts';
import type { DiskBytes } from './diskStore.ts';

export type Inventory = Extract<RunnerToControl, { type: 'inventory' }>;

const UNITS: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };

/** Parses docker's human sizes ("31B", "299.4kB", "1.12GB"; decimal units). Unknown text is 0. */
export function parseDockerSize(text: unknown): number {
  if (typeof text !== 'string') return 0;
  const m = /^\s*([\d.]+)\s*([kKmMgGtTpP]?B)\s*$/.exec(text);
  if (!m) return 0;
  const value = Number(m[1]);
  const unit = UNITS[m[2].toUpperCase()];
  return Number.isFinite(value) && unit ? Math.round(value * unit) : 0;
}

const VOLUME = /^nim-(ws|home|docker|disk)-([A-Za-z0-9][A-Za-z0-9_.-]{0,62})$/;

/** What `docker system df` says of the runner's own engine. */
export interface DockerUsage {
  /** Volume name -> bytes. */
  volumes: Map<string, number>;
  images: number;
}

/** From `docker system df -v --format '{{json .}}'`. */
export function parseDockerUsage(dfJson: string): DockerUsage {
  const out: DockerUsage = { volumes: new Map(), images: 0 };
  let parsed: { Volumes?: { Name?: unknown; Size?: unknown }[]; Images?: { UniqueSize?: unknown; SharedSize?: unknown }[] };
  try {
    parsed = JSON.parse(dfJson.trim().split('\n')[0] ?? '{}');
  } catch {
    return out;
  }
  for (const v of parsed.Volumes ?? []) {
    if (typeof v?.Name === 'string') out.volumes.set(v.Name, parseDockerSize(v.Size));
  }
  // Docker does not say which images share which layers. Versions of one image share
  // nearly all of theirs, so the largest share is counted once.
  let shared = 0;
  for (const image of parsed.Images ?? []) {
    out.images += parseDockerSize(image?.UniqueSize);
    shared = Math.max(shared, parseDockerSize(image?.SharedSize));
  }
  out.images += shared;
  return out;
}

export interface SessionFacts {
  /** Names of the runner's nim-* volumes. */
  volumes: string[];
  volumeSizes: ReadonlyMap<string, number>;
  /** Sessions with a directory in the disk store: the exclusive bytes of their disks. */
  disks: ReadonlyMap<string, DiskBytes>;
  /** Rev 4 session hosts. */
  hosts: ReadonlyMap<string, 'running' | 'stopped'>;
  /** Sessions with a rev 3 host (no layout label). */
  legacyHosts: ReadonlySet<string>;
}

/** A session as the disks and Docker show it; the daemon adds what it knows of its processes and saves. */
export type SessionSizes = Pick<RunnerInventorySession, 'sessionId' | 'hostState' | 'bytes' | 'homeInStore'>;

/**
 * Per-session inventory (rev 4). The bytes are the exclusive bytes of the session's
 * disks; for a session without a home disk, home is the size of its nim-home
 * volume and homeInStore false. A rev 3 session (a host
 * without the layout label, or nim-ws/nim-docker volumes, and no disks) is
 * reported absent with zero bytes: it is not migrated, and the control server
 * treats it as evicted.
 */
export function buildSessions(facts: SessionFacts): SessionSizes[] {
  const { volumes, volumeSizes, disks, hosts, legacyHosts } = facts;
  const home = new Map<string, number>();
  const legacy = new Set(legacyHosts);
  const ids = new Set<string>([...disks.keys(), ...hosts.keys(), ...legacyHosts]);
  for (const name of volumes) {
    const m = VOLUME.exec(name);
    if (!m) continue;
    ids.add(m[2]);
    if (m[1] === 'home') home.set(m[2], volumeSizes.get(name) ?? 0);
    if (m[1] === 'ws' || m[1] === 'docker') legacy.add(m[2]);
  }
  const sessions: SessionSizes[] = [];
  for (const sessionId of ids) {
    const current = disks.has(sessionId) || hosts.has(sessionId);
    const d = disks.get(sessionId);
    const bytes = current
      ? { ws: d?.ws ?? 0, home: d?.home ?? home.get(sessionId) ?? 0, docker: d?.docker ?? 0 }
      : legacy.has(sessionId)
        ? { ws: 0, home: 0, docker: 0 }
        : { ws: 0, home: home.get(sessionId) ?? 0, docker: 0 };
    sessions.push({ sessionId, hostState: hosts.get(sessionId) ?? 'absent', bytes, homeInStore: d?.home !== undefined });
  }
  return sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

export interface InventoryReporterOptions {
  build: () => Promise<Inventory>;
  send: (msg: Inventory) => void;
  intervalMs?: number;
  /** Coalesces bursts of changes. Default 1 s. */
  debounceMs?: number;
  logger?: Logger;
}

/** Sends an inventory now, periodically, and debounced after changes; never two builds at once. */
export class InventoryReporter {
  private readonly opts: Required<InventoryReporterOptions>;
  private interval: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(opts: InventoryReporterOptions) {
    this.opts = { intervalMs: 60_000, debounceMs: 1000, logger: noopLogger, ...opts };
  }

  start(): void {
    this.interval ??= setInterval(() => void this.report(), this.opts.intervalMs);
    this.interval.unref?.();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    if (this.debounce) clearTimeout(this.debounce);
    this.interval = null;
    this.debounce = null;
  }

  /** Something changed: report soon. */
  poke(): void {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.report();
    }, this.opts.debounceMs);
    this.debounce.unref?.();
  }

  /** Builds and sends one inventory; a request during a build runs one more afterwards. */
  report(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        this.opts.send(await this.opts.build());
      } catch (err) {
        this.opts.logger.error(`inventory failed: ${errorMessage(err)}`, { err: errorMessage(err) });
      }
    })().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.report();
      }
    });
    return this.running;
  }
}

/** One holder at a time, in arrival order. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Any number of changes at once, or one reading: a reading sees all of a change or nothing of it. */
export class ChangeGate {
  private readonly changes = new Set<Promise<unknown>>();
  private reading: Promise<void> | null = null;

  async change<T>(fn: () => Promise<T>): Promise<T> {
    while (this.reading) await this.reading;
    const change = fn();
    this.changes.add(change);
    try {
      return await change;
    } finally {
      this.changes.delete(change);
    }
  }

  async read<T>(fn: () => Promise<T>): Promise<T> {
    while (this.reading) await this.reading;
    let done!: () => void;
    this.reading = new Promise((resolve) => (done = resolve));
    try {
      await Promise.allSettled(this.changes);
      return await fn();
    } finally {
      this.reading = null;
      done();
    }
  }
}

/** A Mutex per key, made on first use. */
export class KeyedMutex {
  private readonly locks = new Map<string, Mutex>();
  private readonly pending = new Map<string, number>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    let lock = this.locks.get(key);
    if (!lock) this.locks.set(key, (lock = new Mutex()));
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    try {
      return await lock.run(fn);
    } finally {
      this.pending.set(key, this.pending.get(key)! - 1);
    }
  }

  /** Whether a run() for this key would wait. */
  isHeld(key: string): boolean {
    return (this.pending.get(key) ?? 0) > 0;
  }
}
