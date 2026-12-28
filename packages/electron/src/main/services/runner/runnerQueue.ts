/**
 * A start that waits in the runner's memory queue. The control server keeps the
 * order (packages/runner/README.md, "Memory"); this keeps what this computer has
 * to know about it, in the session's `runnerQueue` metadata: the UI and the agent
 * tools read it there, and a prompt whose start was still queued when the app
 * ended is found by it (runnerQueueRecovery.ts).
 */

import { RUNNER_QUEUE_METADATA_KEY, type RunnerQueueState } from './runnerMetadata';

/** The parent of a session is told only about a wait that lasts: a shorter one ends before it could do anything about it. */
export const ANNOUNCE_AFTER_MS = 60_000;

export type RunnerQueueNews =
  | { kind: 'queued'; sessionId: string; reason: string; ahead?: number }
  | { kind: 'started'; sessionId: string; waitedMs: number };

let newsListener: ((news: RunnerQueueNews) => void) | null = null;

/** Who tells the parent of a session about it; MetaAgentService sets it. */
export function setRunnerQueueNewsListener(listener: typeof newsListener): void {
  newsListener = listener;
}

export function tellRunnerQueueNews(news: RunnerQueueNews): void {
  newsListener?.(news);
}

export interface QueuedStartDeps {
  mergeMetadata(sessionId: string, patch: Record<string, unknown>): Promise<void>;
  announce?(news: RunnerQueueNews): void;
  /** The app is quitting: what ends now goes on after its next start. */
  isQuitting?(): boolean;
  warn(message: string): void;
  announceAfterMs?: number;
}

export class QueuedStart {
  private state: RunnerQueueState | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private entered = false;
  private ended = false;
  /** Since when it waits, once the parent was told. */
  private toldSince: string | null;
  /** What is stored is about another runner. */
  private stale: boolean;

  /** `stored`: what an earlier start left behind, when the app ended before it. Its place in the queue is still good. */
  constructor(
    private readonly sessionId: string,
    private readonly runnerId: string,
    private readonly prompt: string | undefined,
    stored: RunnerQueueState | null,
    private readonly deps: QueuedStartDeps,
  ) {
    this.state = stored?.runnerId === runnerId ? stored : null;
    this.stale = stored !== null && this.state === null;
    this.toldSince = this.state?.announced ? this.state.since : null;
  }

  /** When the session first asked for memory, for the control server to give it its place back. Only while it is queued. */
  get since(): string | undefined {
    return this.state?.since;
  }

  enter({ reason, ahead, since }: { reason: string; ahead?: number; since?: string }): void {
    if (this.ended) return;
    if (this.entered && this.state?.reason === reason && this.state.ahead === ahead) return;
    this.entered = true;
    this.state = {
      runnerId: this.runnerId,
      since: this.state?.since ?? since ?? new Date().toISOString(),
      reason,
      ...(ahead !== undefined ? { ahead } : {}),
      ...(this.prompt ? { prompt: this.prompt } : {}),
      ...(this.toldSince ? { announced: true } : {}),
    };
    this.write(this.state);
    if (this.timer || this.toldSince) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.state) return;
      this.state = { ...this.state, announced: true };
      this.toldSince = this.state.since;
      this.write(this.state);
      this.deps.announce?.({ kind: 'queued', sessionId: this.sessionId, reason: this.state.reason, ahead: this.state.ahead });
    }, this.deps.announceAfterMs ?? ANNOUNCE_AFTER_MS);
  }

  /** The runner has room for it, and sets its VM up now. */
  gotIn(): void {
    if (!this.ended) this.leave();
  }

  /** The session runs. The parent hears of it only now, since the runner may still turn it down before. */
  started(): void {
    if (this.ended) return;
    this.leave();
    if (this.toldSince) this.deps.announce?.({ kind: 'started', sessionId: this.sessionId, waitedMs: Math.max(0, Date.now() - Date.parse(this.toldSince)) });
    this.toldSince = null;
  }

  /** The start is over, one way or the other. */
  async end(): Promise<void> {
    if (this.deps.isQuitting?.()) this.clearTimer();
    else this.leave();
    this.ended = true;
    await this.writes;
  }

  private leave(): void {
    this.clearTimer();
    if (!this.state && !this.stale) return;
    this.state = null;
    this.stale = false;
    this.write(null);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private write(state: RunnerQueueState | null): void {
    this.writes = this.writes
      .then(() => this.deps.mergeMetadata(this.sessionId, { [RUNNER_QUEUE_METADATA_KEY]: state }))
      .catch((error: unknown) => this.deps.warn(`[runner] session ${this.sessionId}: cannot save that it is queued: ${(error as Error)?.message ?? String(error)}`));
  }
}
