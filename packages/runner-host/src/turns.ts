// Runs the sessions' turns: takes the next prompt, drives the provider through it, and
// writes down what it says. Everything that starts a turn comes together here: prompts,
// timers, news of background work, late answers and what a restart cut off. What a turn
// asks a person is in asks.ts. The desktop's counterpart for its own sessions is
// MessageStreamingHandler; this one needs no window and no desktop.
import { randomUUID } from 'node:crypto';

import type { RunnerExecution } from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import type { DocumentContext, StreamChunk } from '@nimbalyst/runtime/ai/server/types';
import type { HostMethods, LiveUpdate, LogBody, QueuedPrompt, TurnEnd, Wakeup } from '@nimbalyst/runner/protocol';
import type { Logger } from '@nimbalyst/runner/log';

import { Asks } from './asks.ts';
import type { Attachments } from './attachments.ts';
import { closesOne, continuation, own, usageLimitWakeup, WAKE_ORIGIN, WAKEUP_ORIGIN } from './continuations.ts';
import type { DaemonLink } from './daemonLink.ts';
import type { SessionState } from './db.ts';
import type { Journal } from './journal.ts';
import { nextPrompt } from './nextPrompt.ts';
import { HostedProvider } from './provider.ts';

const SUMMARY_CHARS = 500;
/** A turn that waits this long for a person is parked, also when nobody needs its VM. */
const PARK_AFTER_MS = 24 * 60 * 60 * 1000;
const NO_WAKEUP: LogBody = { kind: 'wakeup', wakeup: null };

export interface TurnsOptions {
  journal: Journal;
  attachments: Attachments;
  live: (sessionId: string, update: LiveUpdate) => void;
  link: Pick<DaemonLink, 'vmReady' | 'claudeEnded' | 'endClaude' | 'endBrowser'>;
  /** Tells the runner what the session has ahead of it. waitingSince: epoch ms. */
  ahead: (sessionId: string, ahead: boolean, waitingSince: number | undefined) => void;
  /** Before each turn, once the VM is up. Resolves with what did not work, one line each. */
  prepare: (sessionId: string) => Promise<string[]>;
  logger: Logger;
}

interface Running {
  /** user: stopped. runner: its Claude was ended while it waited for a person, and the questions stay open. */
  endedBy: 'user' | 'runner' | null;
  /** Claude has answered, and only background work goes on. */
  answered: boolean;
  /** Ends the wait for the VM. */
  abort: AbortController;
  /** The answer's text so far. */
  text: string;
  done: Promise<void>;
}

export class Turns {
  private readonly journal: Journal;
  private readonly attachments: Attachments;
  private readonly live: TurnsOptions['live'];
  private readonly link: TurnsOptions['link'];
  private readonly ahead: TurnsOptions['ahead'];
  private readonly prepare: TurnsOptions['prepare'];
  private readonly log: Logger;
  private readonly running = new Map<string, Running>();
  /** The ends of turns whose background work goes on; written with what comes next. */
  private readonly ends = new Map<string, TurnEnd>();
  /** One per session, for what it remembers between turns: "allow for this session", background tasks. */
  private readonly providers = new Map<string, HostedProvider>();
  /** What `ahead` was last told. */
  private readonly reported = new Map<string, string>();
  readonly asks: Asks;
  private stopping = false;

  constructor({ journal, attachments, live, link, ahead, prepare, logger }: TurnsOptions) {
    this.journal = journal;
    this.attachments = attachments;
    this.live = live;
    this.link = link;
    this.ahead = ahead;
    this.prepare = prepare;
    this.log = logger;
    this.asks = new Asks({
      journal,
      turn: (sessionId) => {
        const running = this.running.get(sessionId);
        return !running || running.endedBy === 'runner' ? 'none' : running.endedBy === 'user' ? 'stopped' : 'waits';
      },
      isCutOff: (sessionId) => this.isCutOff(sessionId),
      provider: (sessionId) => this.providers.get(sessionId),
      next: (sessionId) => this.next(sessionId),
    });
  }

  private get db(): Journal['db'] {
    return this.journal.db;
  }

  // ---------- what others ask for ----------

  /** Runs the prompt now, or after what is before it. Part of the caller's transaction. */
  prompt(sessionId: string, prompt: QueuedPrompt): void {
    const { queue, wakeup } = this.db.session(sessionId)!;
    this.journal.write(sessionId, [
      // The user goes on without waiting for the limit.
      ...(wakeup?.kind === 'usage_limit' && !prompt.own ? [NO_WAKEUP] : []),
      { kind: 'queue', prompts: [...queue, { queuedAt: Date.now(), ...prompt }] },
    ]);
    this.db.afterCommit(() => this.next(sessionId));
  }

  /** The waiting prompts become these, in this order. Part of the caller's transaction. */
  setQueue(sessionId: string, promptIds: string[]): void {
    const { queue } = this.db.session(sessionId)!;
    const named = promptIds.flatMap((id) => queue.filter((p) => p.promptId === id && !p.own));
    this.journal.write(sessionId, [{ kind: 'queue', prompts: [...queue.filter((p) => p.own), ...named] }]);
  }

  /** Ends the turn and drops what waits, the wakeup too; with `keepQueue`, only news of the turn's own background work. False when nothing ran. */
  stop(sessionId: string, keepQueue = false): boolean {
    const state = this.db.session(sessionId);
    if (!state) return false;
    const kept = keepQueue ? state.queue.filter((p) => p.origin !== WAKE_ORIGIN) : [];
    this.journal.write(sessionId, [
      ...(kept.length < state.queue.length ? [{ kind: 'queue', prompts: kept } satisfies LogBody] : []),
      ...(state.wakeup && !keepQueue ? [NO_WAKEUP] : []),
    ], (s) => {
      if (s.turn) s.turn.stopped = true;
    });
    const running = this.running.get(sessionId);
    if (!running && state.status === 'idle') return false;
    if (running) {
      running.endedBy = 'user';
      running.abort.abort();
    }
    this.providers.get(sessionId)?.abort();
    if (!running) {
      this.rest(sessionId, { outcome: 'stopped' });
      this.db.afterCommit(() => this.next(sessionId));
    }
    return true;
  }

  wakeup(sessionId: string, action: HostMethods['session.wakeup']['params']['action']): void {
    const { wakeup } = this.db.session(sessionId)!;
    if (action.do === 'resume') this.resumeAfterLimit(sessionId, action.resetsAtMs);
    else if (wakeup?.wakeupId !== action.wakeupId) return;
    else if (action.do === 'run') this.fire(sessionId, wakeup);
    else this.journal.write(sessionId, [NO_WAKEUP]);
  }

  /** The user no longer wants sessions to go on by themselves after a usage limit. */
  cancelResumes(): void {
    for (const { sessionId, wakeup } of this.db.sessions()) {
      if (wakeup?.kind === 'usage_limit') this.journal.write(sessionId, [NO_WAKEUP]);
    }
  }

  /** Claude asks to be woken; a later wish replaces an earlier one. */
  schedule(sessionId: string, { prompt, reason, delaySeconds }: { prompt: string; reason: string; delaySeconds: number }): Wakeup {
    const wakeup: Wakeup = { wakeupId: randomUUID(), kind: 'agent', prompt, reason, fireAt: Date.now() + delaySeconds * 1000 };
    this.journal.write(sessionId, [{ kind: 'wakeup', wakeup }]);
    return wakeup;
  }

  /** The session is gone: archived or deleted. */
  async remove(sessionId: string): Promise<void> {
    this.stop(sessionId);
    await this.running.get(sessionId)?.done;
    this.providers.get(sessionId)?.destroy();
    this.providers.delete(sessionId);
    this.reported.delete(sessionId);
    this.attachments.remove(sessionId);
  }

  // ---------- turns that are cut off or parked ----------

  /** The daemon is about to end every Claude process: nothing new starts, and what runs is cut off, not failed. */
  shutDown(): void {
    this.stopping = true;
    for (const { sessionId, asks } of this.db.sessions()) {
      const running = this.running.get(sessionId);
      if (running && asks.length > 0) this.leaveOpen(sessionId, running);
    }
  }

  /** What the last host left: turns that were cut off go on, and what waits starts. */
  start(): void {
    for (const { sessionId, turn, asks, queue } of this.db.sessions()) {
      if (turn?.stopped) this.rest(sessionId, { outcome: 'stopped' });
      else if (turn && asks.length > 0) this.db.update(sessionId, (s) => (s.turn = null)); // the answer goes on with it
      else if (turn) {
        this.journal.write(sessionId, [
          { kind: 'queue', prompts: [continuation(turn), ...queue] },
          { kind: 'status', status: 'idle', end: { outcome: 'interrupted' } },
        ], (s) => (s.turn = null));
      }
      this.report(sessionId);
      this.next(sessionId);
    }
  }

  /** Ends the turn if it waits for a person; the answer then starts a new one. False when it does not wait. */
  async park(sessionId: string): Promise<boolean> {
    if (!this.db.session(sessionId)?.asks.length) return false;
    const running = this.running.get(sessionId);
    if (!running) return true;
    this.leaveOpen(sessionId, running);
    this.link.endClaude(sessionId);
    await running.done;
    return true;
  }

  private leaveOpen(sessionId: string, running: Running): void {
    running.endedBy = 'runner';
    this.db.update(sessionId, (s) => (s.turn = null));
  }

  /** The runner ends the session's Claude, not the user and not Claude itself. Or has ended it: the provider may notice later. */
  private isCutOff(sessionId: string): boolean {
    const running = this.running.get(sessionId);
    return this.stopping || (running ? running.endedBy === 'runner' : !this.db.session(sessionId)?.turn);
  }

  /** What the provider writes about a question because its Claude was ended: the question is still open. */
  isUntrue(sessionId: string, content: string): boolean {
    return this.isCutOff(sessionId) && closesOne(this.db.session(sessionId)?.asks ?? [], content);
  }

  recovery(sessionId: string): NonNullable<RunnerExecution['recover']> {
    return async ({ progress }) => this.isCutOff(sessionId) ? { kind: 'recovered', chunks: [], finished: progress === 'answered', quiet: true } : null;
  }

  // ---------- time ----------

  /** Every second or so. Also right after a start, for what became due while the runner was off. */
  tick(now = Date.now()): void {
    if (this.stopping) return;
    for (const { sessionId, wakeup, waitingSince } of this.db.sessions()) {
      if (wakeup && wakeup.fireAt <= now) this.fire(sessionId, wakeup);
      if (waitingSince !== undefined && now - waitingSince > PARK_AFTER_MS && this.running.get(sessionId)?.endedBy === null) void this.park(sessionId);
      if (this.running.get(sessionId)?.answered) this.next(sessionId); // its Claude may take a prompt by now
    }
  }

  private fire(sessionId: string, { kind, wakeupId, prompt }: Wakeup): void {
    const queue = this.db.session(sessionId)!.queue.filter(({ origin }) => origin !== WAKEUP_ORIGIN);
    const due = own(prompt, WAKEUP_ORIGIN, wakeupId);
    this.journal.write(sessionId, [
      // First: with neither the session would look as if it had nothing to do.
      { kind: 'queue', prompts: kind === 'usage_limit' ? [due, ...queue] : [...queue, due] },
      NO_WAKEUP,
    ]);
    this.db.afterCommit(() => this.next(sessionId));
  }

  private resumeAfterLimit(sessionId: string, resetsAtMs: number): void {
    const others = this.db.sessions().filter((s) => s.sessionId !== sessionId && s.wakeup?.kind === 'usage_limit').length;
    const wakeup = usageLimitWakeup(resetsAtMs, others);
    if (wakeup) this.journal.write(sessionId, [{ kind: 'wakeup', wakeup }]);
  }

  /** Tells the runner what the session has ahead of it, when that is new. */
  report(sessionId: string): void {
    const state = this.db.session(sessionId);
    if (!state) return;
    const ahead = this.hasAhead(state);
    const told = `${ahead} ${state.waitingSince}`;
    if (this.reported.get(sessionId) === told) return;
    this.reported.set(sessionId, told);
    this.ahead(sessionId, ahead, state.waitingSince);
  }

  /** Also while a session that reports to it is at work. */
  private hasAhead({ sessionId, turn, queue, asks, wakeup, report }: SessionState): boolean {
    return !!turn || queue.length > 0 || asks.length > 0 || !!wakeup || !!report
      || this.db.sessions().some((s) => s.origin?.createdBy === sessionId && s.origin.reports && this.hasAhead(s));
  }

  // ---------- turns ----------

  /** Starts the session's next prompt, unless something runs or waits there. */
  next(sessionId: string): void {
    const state = this.db.session(sessionId);
    if (!state || this.stopping || state.queue.length === 0 || state.asks.length > 0 || state.wakeup?.kind === 'usage_limit') return;
    const before = this.running.get(sessionId);
    // Claude has answered, and takes the next prompt while its background work goes on.
    if (before && (before.endedBy === 'user' || !before.answered || !this.providers.get(sessionId)?.canTakeIdleWakeNow())) return;
    const { prompt, others } = nextPrompt(state.queue, (id) => this.db.session(id)?.title);
    const end = this.ends.get(sessionId);
    this.ends.delete(sessionId);
    // In this order: at no entry does the session look as if it had nothing to do.
    this.journal.write(sessionId, [
      { kind: 'status', status: 'running', promptId: prompt.promptId, ...(others.length > 0 ? { others } : {}), ...(end ? { end } : {}) },
      { kind: 'queue', prompts: state.queue.slice(1 + others.length) },
    ], (s) => (s.turn = { prompt, ...(others.length > 0 ? { merged: true } : {}), startedAt: Date.now() }));
    const running: Running = { endedBy: null, answered: false, abort: new AbortController(), text: '', done: Promise.resolve() };
    this.running.set(sessionId, running);
    running.done = this.run(state, prompt, running, before !== undefined)
      .catch((err: Error) => {
        this.log.error(`session ${sessionId}: ${err.message}`, { sessionId, stack: err.stack });
        if (this.isCurrent(sessionId, running) && this.db.session(sessionId)?.turn && !this.stopping) this.rest(sessionId, { outcome: 'failed', error: err.message });
      })
      .finally(() => {
        if (!this.isCurrent(sessionId, running)) return;
        this.running.delete(sessionId);
        this.link.endBrowser(sessionId); // it would keep memory of the VM while nothing uses it
        this.next(sessionId);
      });
  }

  /** False when a follow-up has taken over its Claude. */
  private isCurrent(sessionId: string, running: Running): boolean {
    return this.running.get(sessionId) === running;
  }

  /** inPlace: Claude is there, from the turn before. */
  private async run(state: SessionState, prompt: QueuedPrompt, running: Running, inPlace: boolean): Promise<void> {
    const { sessionId } = state;
    const provider = this.provider(sessionId);
    const end: TurnEnd = { outcome: 'completed' };
    let over = false;
    try {
      if (!inPlace) {
        await this.link.claudeEnded(sessionId);
        const cwd = await this.link.vmReady(sessionId, running.abort.signal);
        if (this.stopping) return; // `turn` stays: the next host sees that it was cut off
        if (running.endedBy === 'user') return this.rest(sessionId, { outcome: 'stopped' });
        if (cwd && cwd !== state.cwd) this.db.update(sessionId, (s) => (s.cwd = cwd));
      }
      const problems = await this.prepare(sessionId);
      if (problems.length > 0) this.db.update(sessionId, ({ turn }) => { if (turn) turn.prompt = { ...turn.prompt, notices: [...turn.prompt.notices ?? [], ...problems] }; });
      await provider.initialize({
        model: state.model,
        ...(state.effortLevel ? { effortLevel: state.effortLevel } : {}),
        ...(state.thinkingMode ? { thinkingMode: state.thinkingMode } : {}),
      } as Parameters<HostedProvider['initialize']>[0]);
      if (state.providerSessionId) provider.setProviderSessionData(sessionId, { providerSessionId: state.providerSessionId, claudeSessionId: state.providerSessionId });
      const context = {
        ...prompt.context,
        sessionType: 'session',
        hasBeenNamed: state.hasBeenNamed,
        mode: prompt.context?.mode ?? state.mode,
        permissionsPath: state.projectPath,
        mcpConfigWorkspacePath: state.projectPath,
        ...(prompt.origin ? { promptOrigin: prompt.origin } : {}),
      } as DocumentContext;
      // Read to its end: the last messages are written after `complete`.
      for await (const chunk of provider.sendMessage(prompt.text, context, sessionId, [], state.projectPath, this.attachments.forProvider(sessionId, prompt.attachments))) {
        if (!this.isCurrent(sessionId, running)) continue;
        this.chunk(sessionId, chunk, running, end);
        if (chunk.type !== 'complete' || end.outcome !== 'completed' || running.endedBy === 'user' || over || this.isCutOff(sessionId)) continue;
        await provider.flush();
        const whole = { ...end, ...summary(running.text) };
        if (this.goesOn(provider)) {
          // Its news, or its end, comes as an event.
          this.ends.set(sessionId, whole);
          running.answered = true;
          this.next(sessionId);
        } else {
          // What is left is the end of Claude's process, which nobody has to wait for.
          this.rest(sessionId, whole);
          over = true;
        }
      }
    } catch (err) {
      Object.assign(end, { outcome: 'failed', error: (err as Error).message });
    }
    await provider.flush();
    if (over || running.endedBy === 'runner' || !this.isCurrent(sessionId, running)) return;
    if (running.endedBy === 'user') end.outcome = 'stopped';
    else if (this.stopping) return;
    else if (end.outcome === 'completed' && this.goesOn(provider)) return;
    this.rest(sessionId, { ...end, ...summary(running.text) });
  }

  private chunk(sessionId: string, chunk: StreamChunk, running: Running, end: TurnEnd): void {
    switch (chunk.type) {
      case 'text':
        if (!chunk.content) return;
        this.live(sessionId, { type: 'text', from: running.text.length, text: chunk.content });
        running.text += chunk.content;
        return;
      case 'prompt_suggestion':
        if (chunk.suggestion) this.live(sessionId, { type: 'suggestion', text: chunk.suggestion });
        return;
      case 'api_retry':
        this.live(sessionId, { type: 'retry', retry: (chunk.apiRetry as unknown as Record<string, unknown>) ?? null });
        return;
      case 'context_usage':
        if (chunk.contextFillTokens !== undefined) this.live(sessionId, { type: 'context', contextFillTokens: chunk.contextFillTokens });
        return;
      case 'error':
        end.outcome = chunk.usageLimitType !== undefined ? 'usage_limit' : 'failed';
        end.error = chunk.error ?? 'Unknown error';
        if (chunk.isAuthError) end.isAuthError = true;
        if (chunk.usageLimitType !== undefined) end.limitType = chunk.usageLimitType;
        if (chunk.usageLimitResetsAtMs !== undefined) end.resetsAtMs = chunk.usageLimitResetsAtMs;
        return;
      case 'complete':
        end.usage = {
          ...(chunk.usage ? { usage: chunk.usage } : {}),
          ...(chunk.modelUsage ? { modelUsage: chunk.modelUsage } : {}),
          ...(chunk.contextFillTokens !== undefined ? { contextFillTokens: chunk.contextFillTokens } : {}),
          ...(chunk.contextCompacted ? { contextCompacted: true } : {}),
        };
    }
  }

  /** The turn is over. Questions nobody can answer any more are closed. */
  private rest(sessionId: string, end: TurnEnd): void {
    const whole = { ...this.ends.get(sessionId), ...end };
    this.ends.delete(sessionId);
    this.db.transaction(() => {
      this.journal.write(sessionId, [
        ...this.asks.abandon(sessionId),
        { kind: 'status', status: 'idle', end: whole },
      ], (s) => {
        s.turn = null;
        delete s.answers;
        delete s.decisions;
      });
      if (whole.outcome === 'usage_limit' && whole.resetsAtMs !== undefined && this.db.config().resumeAfterUsageLimit) this.resumeAfterLimit(sessionId, whole.resetsAtMs);
    });
    this.providers.get(sessionId)?.onIdleWakeDropped();
  }

  private goesOn(provider: HostedProvider): boolean {
    return provider.willResumeAfterCompletion() || provider.hasActiveTeammates();
  }

  // ---------- the provider ----------

  private provider(sessionId: string): HostedProvider {
    let provider = this.providers.get(sessionId);
    if (!provider) {
      provider = new HostedProvider(this.db.session(sessionId)!.toolGroups.includes('session'));
      this.listen(provider);
      this.providers.set(sessionId, provider);
    }
    return provider;
  }

  /** Every event the host relies on; contract.test.ts checks that the provider still sends them. */
  private listen(provider: HostedProvider): void {
    type Payload = Record<string, unknown> & { sessionId: string };
    const on = (event: string, listener: (data: Payload) => void): void => void provider.on(event, listener);

    on('session:providerSessionReceived', (d) => this.journal.write(d.sessionId, [{ kind: 'session', patch: { providerSessionId: d.providerSessionId as string } }]));
    on('session:providerSessionExpired', (d) => this.journal.write(d.sessionId, [{ kind: 'session', patch: { providerSessionId: null } }]));

    on('askUserQuestion:pending', (d) => this.asks.open(d.sessionId, 'question', d.questionId as string, d));
    on('exitPlanMode:confirm', (d) => this.asks.open(d.sessionId, 'plan', d.requestId as string, d));
    on('toolPermission:pending', (d) => this.asks.open(d.sessionId, 'permission', d.requestId as string, d));
    const closed = (id: 'questionId' | 'requestId') => (d: Payload): void => this.asks.closed(d.sessionId, d[id] as string);
    on('askUserQuestion:answered', closed('questionId'));
    on('askUserQuestion:cancelled', closed('questionId'));
    on('exitPlanMode:resolved', closed('requestId'));
    on('toolPermission:resolved', closed('requestId'));

    on('teammate:messageWhileIdle', (d) => this.wake(provider, d.sessionId, d.message as string));
    const settled = (d: Payload): void => {
      if (!d.sessionId || this.running.has(d.sessionId) || this.stopping || provider.isLeadBusy()) return;
      const state = this.db.session(d.sessionId);
      // Without a turn it was parked: its question stays open.
      if (state?.turn && state.status !== 'idle' && state.queue.length === 0) this.rest(d.sessionId, { outcome: 'completed' });
    };
    on('subagents:drainSettled', settled);
    on('teammates:allCompleted', settled);
  }

  /** News of background work: the next turn is about it. */
  private wake(provider: HostedProvider, sessionId: string, message: string): void {
    const state = this.db.session(sessionId);
    if (!state || (state.status === 'idle' && !this.running.has(sessionId))) return provider.onIdleWakeDropped(); // stopped meanwhile
    this.journal.write(sessionId, [{ kind: 'queue', prompts: [own(message, WAKE_ORIGIN), ...state.queue] }]);
    if (state.asks.length > 0) provider.onIdleWakeHeld();
    // After the provider's own work on the event.
    setImmediate(() => this.next(sessionId));
  }
}

function summary(text: string): { summary?: string } {
  const last = text.trim();
  return last ? { summary: last.length > SUMMARY_CHARS ? `${last.slice(0, SUMMARY_CHARS)}...` : last } : {};
}
