/**
 * What a runner session is waiting for while `session.ensure` is pending, as
 * lines for its transcript. A new project's dev container can take many minutes
 * to build, and the RPC says nothing until it is done.
 *
 * Read from the control server's events: `session.waiting_for_space` says that
 * the runner's storage is full, `session.waiting_for_restart` that the runner
 * is restarting; `session.waiting_for_base` names the
 * prebuild the session waits for, whose own events are under the builder session
 * `pb-<baseId>`; the runner sends the step a build is at as `setup.progress`. One
 * with `waiting` is from the control server: the session is in the runner's memory queue,
 * until `session.waited_for_memory` says that it got in.
 * A runner from before that event gives the first and last line only.
 */

import type { ControlEvent } from '@nimbalyst/runner/protocol';

/** The control server stores a runner's `setup.progress` event under this kind. */
export const SETUP_PROGRESS_EVENT = 'runner.setup.progress';
export const WAITING_FOR_RESTART = 'The runner is restarting to update. The session starts once it is back.';
/** Events that end a start; older ones belong to an earlier start of the session. */
const START_ENDED = new Set(['session.created', 'session.started', 'session.rebuilt', 'session.create_failed', 'session.waited_for_memory']);
/** A start shorter than this says nothing. */
const FIRST_POLL_MS = 5000;
const POLL_MS = 5000;
/** A queued session can wait for hours. */
const QUEUED_POLL_MS = 30_000;

export interface RunnerStartProgressDeps {
  /** A session's latest events, newest first. */
  events: (sessionId: string) => Promise<ControlEvent[]>;
  report: (text: string) => void;
  /** The session is in the runner's memory queue, or got in (null). */
  onQueue?: (queue: { reason: string; ahead?: number; since?: string } | null) => void;
  onError: (error: unknown) => void;
  firstPollMs?: number;
  pollMs?: number;
}

function duration(seconds: unknown): string {
  if (typeof seconds !== 'number') return '';
  const minutes = Math.floor(seconds / 60);
  return ` after ${minutes ? `${minutes} min ` : ''}${seconds % 60} s`;
}

export class RunnerStartProgress {
  private timer: ReturnType<typeof setTimeout>;
  private polling: Promise<void> = Promise.resolve();
  private stopped = false;
  /** The last event of the session's earlier starts; set by the first poll. */
  private after: number | null = null;
  private lastStep = 0;
  private queued = false;
  private readonly said = new Set<string>();

  constructor(private readonly sessionId: string, private readonly deps: RunnerStartProgressDeps) {
    this.timer = this.schedule(deps.firstPollMs ?? FIRST_POLL_MS);
  }

  /** The start succeeded: report how the build ended, if anything was reported. */
  async finish(): Promise<void> {
    this.stop();
    await this.polling;
    if (this.said.size > 0) await this.poll();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(ms: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.polling = this.poll().then(() => {
        if (!this.stopped) this.timer = this.schedule(this.deps.pollMs ?? (this.queued ? QUEUED_POLL_MS : POLL_MS));
      });
    }, ms);
  }

  private say(text: string): void {
    if (this.said.has(text)) return;
    this.said.add(text);
    this.deps.report(text);
  }

  /** Never throws: progress must not fail the turn. */
  private async poll(): Promise<void> {
    try {
      const all = await this.deps.events(this.sessionId);
      const after = this.after ??= all.find((e) => START_ENDED.has(e.kind))?.id ?? 0;
      const own = all.filter((e) => e.id > after);
      const waitsFor = (what: string) => {
        const latest = own.find((e) => e.kind === `session.waiting_for_${what}` || e.kind === `session.waited_for_${what}`);
        return latest?.kind === `session.waiting_for_${what}`;
      };
      if (waitsFor('restart')) this.say(WAITING_FOR_RESTART);
      if (waitsFor('space')) this.say("The runner's storage is full, so it is making room. The session starts when there is space.");
      const waiting = own.find((e) => e.kind === 'session.waiting_for_base');
      const waited = own.find((e) => e.kind === 'session.waited_for_base' && e.id > (waiting?.id ?? 0));
      const build = waiting ? await this.deps.events(`pb-${String(waiting.detail?.baseId)}`) : [];

      if (waiting && !waited) {
        this.say(build.some((e) => e.kind !== 'base.queued')
          ? "Building this project's dev container on the runner. The session starts when it is ready."
          : "Waiting to build this project's dev container. The runner is building another one first.");
      }
      if (waited) {
        this.say(waited.detail?.state === 'ready'
          ? `Dev container ready${duration(waited.detail.seconds)}. Starting the session.`
          : "The dev container was not built ahead of the session, so it is being built in the session.");
      }
      // The newest step only: steps that passed since the last poll are not worth a line each.
      const step = [...own, ...(waited ? [] : build)].filter((e) => e.kind === SETUP_PROGRESS_EVENT).sort((a, b) => b.id - a.id)[0];
      if (step && step.id > this.lastStep && typeof step.detail?.text === 'string') {
        this.lastStep = step.id;
        this.say(step.detail.waiting === true ? `Queued. ${step.detail.text} It starts by itself.` : `Dev container: ${step.detail.text}`);
      }
      const place = own.find((e) => (e.kind === SETUP_PROGRESS_EVENT && e.detail?.waiting === true) || e.kind === 'session.waited_for_memory');
      if (place?.kind === SETUP_PROGRESS_EVENT) {
        const { text, ahead, since } = place.detail!;
        this.queued = true;
        this.deps.onQueue?.({
          reason: String(text),
          ...(typeof ahead === 'number' ? { ahead } : {}),
          ...(typeof since === 'string' ? { since } : {}),
        });
      } else if (place?.detail?.admitted === true && this.queued) {
        this.queued = false;
        this.deps.onQueue?.(null);
        this.say('The runner has room again. Starting the session.');
      }
    } catch (error) {
      this.deps.onError(error);
    }
  }
}
