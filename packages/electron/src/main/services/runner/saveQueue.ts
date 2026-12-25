/**
 * The saves this computer has yet to fetch, until it has them all. One at a time
 * per runner, since they share its link: the session whose turn just ended first,
 * then the oldest. A save that fails waits, longer each time, while the others go
 * on.
 */
import type { SaveInfo } from '@nimbalyst/runner/protocol';

export interface SaveJob {
  sessionId: string;
  runnerId: string;
  save: SaveInfo;
  /** The environment the session's last start had. */
  envKey?: string;
}

interface Entry {
  job: SaveJob;
  first: boolean;
  failures: number;
  /** Not tried before this time. */
  notBefore: number;
  /** Told when the next attempt is over, whatever came of it. */
  waiting: Array<() => void>;
}

export interface SaveQueueDeps {
  /** Resolves once this computer has the save, or does not need it. */
  fetch: (job: SaveJob) => Promise<void>;
  onError: (job: SaveJob, error: unknown, retryInMs: number) => void;
  /** The wait after a first failure, which then doubles, and its limit. */
  pauseMs?: { first: number; max: number };
}

const PAUSE_MS = { first: 5000, max: 5 * 60_000 };

export class SaveQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly busy = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: SaveQueueDeps) {}

  /** All that is to be fetched from these runners, as their control server has just said. */
  update(runnerIds: string[], jobs: SaveJob[]): void {
    const wanted = new Set(jobs.map((job) => job.sessionId));
    for (const [sessionId, entry] of this.entries) {
      if (runnerIds.includes(entry.job.runnerId) && !wanted.has(sessionId)) this.remove(entry);
    }
    for (const job of jobs) this.put(job);
    for (const runnerId of runnerIds) this.next(runnerId);
  }

  /** Fetch this one ahead of the others. Resolves when that was tried. */
  first(job: SaveJob): Promise<void> {
    const entry = this.put(job);
    entry.first = true;
    entry.notBefore = 0;
    const tried = new Promise<void>((resolve) => entry.waiting.push(resolve));
    this.next(job.runnerId);
    return tried;
  }

  /** The connection is back: whatever failed is worth another try now. */
  retryNow(): void {
    for (const entry of this.entries.values()) entry.notBefore = 0;
    for (const runnerId of new Set([...this.entries.values()].map((entry) => entry.job.runnerId))) this.next(runnerId);
  }

  private put(job: SaveJob): Entry {
    const known = this.entries.get(job.sessionId);
    if (known) {
      if (known.job.save.saveId !== job.save.saveId) Object.assign(known, { job, failures: 0, notBefore: 0 });
      return known;
    }
    const entry: Entry = { job, first: false, failures: 0, notBefore: 0, waiting: [] };
    this.entries.set(job.sessionId, entry);
    return entry;
  }

  private remove(entry: Entry): void {
    if (this.entries.get(entry.job.sessionId) === entry) this.entries.delete(entry.job.sessionId);
    for (const resolve of entry.waiting.splice(0)) resolve();
  }

  private next(runnerId: string): void {
    clearTimeout(this.timers.get(runnerId));
    if (this.busy.has(runnerId)) return;
    const mine = [...this.entries.values()].filter((entry) => entry.job.runnerId === runnerId);
    if (mine.length === 0) return;
    const now = Date.now();
    const ready = mine.filter((entry) => entry.notBefore <= now)
      .sort((a, b) => Number(b.first) - Number(a.first) || a.job.save.at.localeCompare(b.job.save.at));
    if (ready.length === 0) {
      const timer = setTimeout(() => this.next(runnerId), Math.min(...mine.map((entry) => entry.notBefore)) - now);
      timer.unref?.();
      this.timers.set(runnerId, timer);
      return;
    }
    this.busy.add(runnerId);
    void this.fetch(ready[0]).finally(() => {
      this.busy.delete(runnerId);
      this.next(runnerId);
    });
  }

  private async fetch(entry: Entry): Promise<void> {
    const { job } = entry;
    const waiting = entry.waiting.splice(0);
    entry.first = false;
    try {
      await this.deps.fetch(job);
      if (entry.job.save.saveId === job.save.saveId) this.remove(entry);
    } catch (error) {
      // A newer save has taken its place meanwhile: that one is tried at once.
      if (entry.job.save.saveId === job.save.saveId) {
        const { first, max } = this.deps.pauseMs ?? PAUSE_MS;
        const pause = Math.min(first * 2 ** entry.failures, max);
        entry.failures += 1;
        entry.notBefore = Date.now() + pause;
        this.deps.onError(job, error, pause);
      }
    } finally {
      for (const resolve of waiting) resolve();
    }
  }
}
