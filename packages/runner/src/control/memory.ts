// The lasting record of what session VMs did with memory (README "Memory of session VMs").
// One row per VM run: written when the VM is first seen, every 15 minutes in place while it
// runs, and at its end. The readings themselves stay on the runner. In between, the newest
// numbers of a run are only held here.
import { noopLogger, type Logger } from '../log/logger.ts';
import type { RepoMemory, RunnerMemory, SessionMemory, SessionMemoryRun } from '../protocol/messages.ts';
import { percentile } from './operations.ts';
import type { ControlStore } from './store.ts';

const WRITE_EVERY_MS = 15 * 60_000;
const MAX_RUNS = 500;

export interface MemoryFilter {
  runnerId?: string;
  repoId?: string;
  sessionId?: string;
}

/** In the units a VM's size is given in: "12gb" of a devcontainer.json is 12 GiB. */
export const formatMemorySize = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`;

const bytes = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/** Null when a needed field is missing or wrong. */
function validMemory(raw: unknown): SessionMemory | null {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const [readings, limitBytes, heldBytes, peakHeldBytes, avgHeldBytes] = [m.readings, m.limitBytes, m.heldBytes, m.peakHeldBytes, m.avgHeldBytes].map(bytes);
  if (typeof m.since !== 'string' || typeof m.at !== 'string' || !(Date.parse(m.since) > 0) || !(Date.parse(m.at) > 0)) return null;
  if (!readings || !limitBytes || heldBytes === undefined || peakHeldBytes === undefined || avgHeldBytes === undefined) return null;
  const [usedBytes, peakUsedBytes, avgUsedBytes] = [m.usedBytes, m.peakUsedBytes, m.avgUsedBytes].map(bytes);
  const used = usedBytes !== undefined && peakUsedBytes !== undefined && avgUsedBytes !== undefined ? { usedBytes, peakUsedBytes, avgUsedBytes } : {};
  return { since: m.since, at: m.at, readings, limitBytes, heldBytes, peakHeldBytes, avgHeldBytes, ...used };
}

export function validRunnerMemory(raw: unknown): RunnerMemory | undefined {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const [totalBytes, freeBytes, heldBytes, usedBytes, reservedBytes, limitBytes] = [m.totalBytes, m.freeBytes, m.heldBytes, m.usedBytes, m.reservedBytes, m.limitBytes].map(bytes);
  if (!totalBytes || freeBytes === undefined || heldBytes === undefined || usedBytes === undefined || reservedBytes === undefined || limitBytes === undefined) return undefined;
  return { totalBytes, freeBytes, heldBytes, usedBytes, reservedBytes, limitBytes };
}

/** Two reports of one run. The runner's daemon counts from zero again after a restart, so peaks add up and the average with more readings stands. */
function merged(before: SessionMemory, next: SessionMemory): SessionMemory {
  const longer = before.readings > next.readings ? before : next;
  const usedBytes = next.usedBytes ?? before.usedBytes;
  const avgUsedBytes = longer.avgUsedBytes ?? next.avgUsedBytes ?? before.avgUsedBytes;
  return {
    ...next,
    readings: longer.readings,
    avgHeldBytes: longer.avgHeldBytes,
    peakHeldBytes: Math.max(before.peakHeldBytes, next.peakHeldBytes),
    ...(usedBytes !== undefined && avgUsedBytes !== undefined
      ? { usedBytes, avgUsedBytes, peakUsedBytes: Math.max(before.peakUsedBytes ?? 0, next.peakUsedBytes ?? 0) } : {}),
  };
}

export class SessionMemoryLog {
  /** Session -> its newest run. */
  private readonly latest = new Map<string, { run: SessionMemoryRun; writtenAt: number }>();
  private readonly store: ControlStore;
  private readonly onEnded: (run: SessionMemoryRun) => void;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(opts: { store: ControlStore; onEnded?: (run: SessionMemoryRun) => void; now?: () => number; logger?: Logger }) {
    this.store = opts.store;
    this.onEnded = opts.onEnded ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? noopLogger;
    // Newest first: the first one of a session is its latest.
    for (const run of this.store.listSessionMemory()) if (!this.latest.has(run.sessionId)) this.latest.set(run.sessionId, { run, writtenAt: 0 });
  }

  /** What an inventory says of a session: the memory of its VM or of the last one, and whether a VM runs now. */
  note(session: { sessionId: string; runnerId: string; repoId?: string; envKey?: string }, raw: unknown, running: boolean): void {
    const memory = validMemory(raw);
    const known = this.latest.get(session.sessionId);
    if (!memory || (known && memory.since < known.run.since)) {
      if (known && !known.run.ended && !running) this.end(known.run);
      return;
    }
    const same = known?.run.since === memory.since ? known : undefined;
    if (known && !same && !known.run.ended) this.end(known.run);
    if (same?.run.ended && !running) return;
    const repoId = session.repoId ?? same?.run.repoId;
    const envKey = session.envKey ?? same?.run.envKey;
    const run: SessionMemoryRun = {
      ...(same ? merged(same.run, memory) : memory),
      sessionId: session.sessionId, runnerId: session.runnerId, ...(repoId ? { repoId } : {}), ...(envKey ? { envKey } : {}), ended: false,
    };
    if (!running) this.end(run);
    else if (!same || same.run.ended || this.now() - same.writtenAt >= WRITE_EVERY_MS) this.write(run);
    else same.run = run;
  }

  of(sessionId: string): SessionMemory | undefined {
    const run = this.latest.get(sessionId)?.run;
    if (!run) return undefined;
    const { sessionId: _s, runnerId: _r, repoId: _p, envKey: _e, ended: _n, ...memory } = run;
    return memory;
  }

  report(filter: MemoryFilter = {}): { repos: RepoMemory[]; runs: SessionMemoryRun[] } {
    const runs = this.store.listSessionMemory(filter).map((run) => {
      const known = this.latest.get(run.sessionId)?.run;
      return known?.since === run.since ? known : run;
    });
    return { repos: byRepo(runs), runs: runs.slice(0, MAX_RUNS) };
  }

  private write(run: SessionMemoryRun): void {
    this.store.putSessionMemory(run);
    this.latest.set(run.sessionId, { run, writtenAt: this.now() });
  }

  private end(open: SessionMemoryRun): void {
    const run = { ...open, ended: true };
    this.write(run);
    const { sessionId, runnerId, repoId, envKey, since, at, readings, limitBytes, peakHeldBytes, avgHeldBytes, peakUsedBytes, avgUsedBytes } = run;
    this.log.info(`session ${sessionId}: its VM ended; its programs used at most ${peakUsedBytes === undefined ? 'an unknown part' : formatMemorySize(peakUsedBytes)} of ${formatMemorySize(limitBytes)}, and it held at most ${formatMemorySize(peakHeldBytes)}`,
      { sessionId, runnerId, repoId, envKey, since, at, readings, limitBytes, peakHeldBytes, avgHeldBytes, peakUsedBytes, avgUsedBytes });
    this.onEnded(run);
  }
}

/** Per repo and VM size, the most used size first. A VM that never answered counts with all it held. */
function byRepo(runs: SessionMemoryRun[]): RepoMemory[] {
  const groups = new Map<string, SessionMemoryRun[]>();
  for (const run of runs) {
    const key = `${run.repoId ?? ''}\n${run.limitBytes}`;
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }
  const spread = (values: number[]): RepoMemory['peakUsed'] => {
    values.sort((a, b) => a - b);
    return { p50: percentile(values, 50)!, p95: percentile(values, 95)!, max: values[values.length - 1] };
  };
  return [...groups.values()].map((group) => {
    const readings = group.reduce((n, run) => n + run.readings, 0);
    return {
      repoId: group[0].repoId ?? null,
      limitBytes: group[0].limitBytes,
      sessions: new Set(group.map((run) => run.sessionId)).size,
      runs: group.length,
      peakUsed: spread(group.map((run) => run.peakUsedBytes ?? run.peakHeldBytes)),
      peakHeld: spread(group.map((run) => run.peakHeldBytes)),
      avgUsedBytes: Math.round(group.reduce((n, run) => n + (run.avgUsedBytes ?? run.avgHeldBytes) * run.readings, 0) / readings),
    };
  }).sort((a, b) => b.runs - a.runs);
}
