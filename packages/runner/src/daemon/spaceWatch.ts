// Watches the session storage, and pauses every running session before it is full.
// A paused session loses nothing; on a full disk every session's file system
// goes read-only under it. The runner decides this alone: the storage can fill
// faster than the control server's cleanup comes round.
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerToControl } from '../protocol/messages.ts';
import type { SessionStore } from './containers.ts';

export interface SpaceWatchOptions {
  store: Pick<SessionStore, 'paused' | 'pauseRunning' | 'resumePaused'>;
  /** Size and free bytes of the storage; total 0 when they cannot be read. No docker call: it is asked every few seconds. */
  space: () => Promise<{ total: number; free: number }>;
  /** Sessions that keep running: a save frees nothing by waiting, and its session cannot be freed without it. */
  skip: (sessionId: string) => boolean;
  send: (msg: RunnerToControl) => void;
  /** Sends an inventory now. */
  report: () => void;
  /** Called while there is space, e.g. for repairs that waited for it. */
  onSpace?: () => void;
  /** Free bytes under which the sessions pause. Default 2 GB. */
  floorBytes?: number;
  intervalMs?: number;
  logger?: Logger;
}

/** They continue at this share of the storage, and always clearly above the floor, so they do not pause again at once. */
const RESUME_SHARE = 0.1;
const RESUME_FLOORS = 1.5;

export class SpaceWatch {
  private readonly opts: Required<SpaceWatchOptions>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private isPaused = false;

  constructor(opts: SpaceWatchOptions) {
    this.opts = { floorBytes: 2e9, intervalMs: 5000, onSpace: () => {}, logger: noopLogger, ...opts };
  }

  /** The sessions are paused until there is space. */
  get paused(): boolean {
    return this.isPaused;
  }

  /** Sessions the daemon paused before it was restarted are still paused. */
  start(): void {
    this.isPaused = this.opts.store.paused().length > 0;
    this.timer ??= setInterval(() => void this.tick(), this.opts.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.look();
    } catch (err) {
      this.opts.logger.error(`watching the session storage: ${errorMessage(err)}`, { err: errorMessage(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async look(): Promise<void> {
    const { store, floorBytes, logger } = this.opts;
    const { total, free } = await this.opts.space();
    if (total === 0) return;
    const enough = Math.max(total * RESUME_SHARE, floorBytes * RESUME_FLOORS);
    if (free < floorBytes || (this.isPaused && free < enough)) {
      // Each time: a session may have been started, or resumed for its save, since.
      await store.pauseRunning(this.opts.skip);
      if (this.isPaused) return;
      this.isPaused = true;
      logger.warn(`the session storage is almost full (${free} bytes free): the running sessions are paused`, { free, total });
      this.opts.send({ type: 'event', kind: 'storage.paused', detail: { free, total } });
      this.opts.report();
      return;
    }
    // Also one that could not be resumed the last time.
    if (this.isPaused || store.paused().length > 0) await store.resumePaused();
    if (this.isPaused) {
      this.isPaused = false;
      logger.info(`the session storage has ${free} bytes free: the paused sessions continue`, { free, total });
      this.opts.send({ type: 'event', kind: 'storage.resumed', detail: { free, total } });
      this.opts.report();
    }
    this.opts.onSpace();
  }
}
