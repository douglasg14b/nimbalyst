// Runs the sessions' turns: takes the next prompt, drives the provider through it, and
// writes down what it says. The desktop's counterpart for its own sessions is
// MessageStreamingHandler; this one needs no window and no desktop.
import type { RunnerExecution } from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import type { DocumentContext, StreamChunk } from '@nimbalyst/runtime/ai/server/types';
import type { AskAnswer, AskKind, LiveUpdate, LogBody, QueuedPrompt, TurnEnd } from '@nimbalyst/runner/protocol';
import type { Logger } from '@nimbalyst/runner/log';

import type { Attachments } from './attachments.ts';
import type { SessionState } from './db.ts';
import type { Journal } from './journal.ts';
import { HostedProvider } from './provider.ts';

const SUMMARY_CHARS = 500;

/** `origin` of a prompt the provider itself asked for: a background task or teammate has news. */
const WAKE_ORIGIN = 'background_task';

export interface TurnsOptions {
  journal: Journal;
  attachments: Attachments;
  live: (sessionId: string, update: LiveUpdate) => void;
  /** Resolves when no Claude process of the session is left. */
  claudeEnded: (sessionId: string) => Promise<void>;
  logger: Logger;
}

interface Running {
  stopped: boolean;
  /** The answer's text so far. */
  text: string;
  done: Promise<void>;
}

export class Turns {
  private readonly journal: Journal;
  private readonly attachments: Attachments;
  private readonly live: TurnsOptions['live'];
  private readonly claudeEnded: TurnsOptions['claudeEnded'];
  private readonly log: Logger;
  private readonly running = new Map<string, Running>();
  /** One per session, for what it remembers between turns: "allow for this session", background tasks. */
  private readonly providers = new Map<string, HostedProvider>();
  private stopping = false;

  constructor({ journal, attachments, live, claudeEnded, logger }: TurnsOptions) {
    this.journal = journal;
    this.attachments = attachments;
    this.live = live;
    this.claudeEnded = claudeEnded;
    this.log = logger;
  }

  private get db(): Journal['db'] {
    return this.journal.db;
  }

  // ---------- what others ask for ----------

  /** Runs the prompt now, or after what is before it. Part of the caller's transaction. */
  prompt(sessionId: string, prompt: QueuedPrompt): void {
    const { queue } = this.db.session(sessionId)!;
    this.journal.write(sessionId, [{ kind: 'queue', prompts: [...queue, prompt] }]);
    this.db.afterCommit(() => this.next(sessionId));
  }

  /** The waiting prompts become these, in this order. Part of the caller's transaction. */
  setQueue(sessionId: string, promptIds: string[]): void {
    const { queue } = this.db.session(sessionId)!;
    const named = promptIds.flatMap((id) => queue.filter((p) => p.promptId === id && !p.own));
    this.journal.write(sessionId, [{ kind: 'queue', prompts: [...queue.filter((p) => p.own), ...named] }]);
  }

  /** Ends the turn and drops what waits, except the prompts with `keepQueue`. False when nothing ran. */
  stop(sessionId: string, keepQueue = false): boolean {
    const state = this.db.session(sessionId);
    if (!state) return false;
    // News of background work is always part of what is stopped.
    const kept = keepQueue ? state.queue.filter((p) => !p.own) : [];
    if (kept.length < state.queue.length) this.journal.write(sessionId, [{ kind: 'queue', prompts: kept }]);
    const running = this.running.get(sessionId);
    if (running) running.stopped = true;
    else if (state.status === 'idle') return false;
    this.providers.get(sessionId)?.abort();
    if (!running) {
      this.rest(sessionId, { outcome: 'stopped' });
      this.db.afterCommit(() => this.next(sessionId));
    }
    return true;
  }

  /** False when the question is no longer open. Part of the caller's transaction. */
  answer(sessionId: string, askId: string, answer: AskAnswer): boolean {
    const ask = this.db.session(sessionId)?.asks.find((a) => a.askId === askId);
    if (!ask) return false;
    this.close(sessionId, askId, answer);
    this.db.afterCommit(() => this.deliver(sessionId, ask.kind, askId, answer));
    return true;
  }

  /** The session is gone: archived or deleted. */
  async remove(sessionId: string): Promise<void> {
    this.stop(sessionId);
    await this.running.get(sessionId)?.done;
    this.providers.get(sessionId)?.destroy();
    this.providers.delete(sessionId);
    this.attachments.remove(sessionId);
  }

  /** The daemon is about to end every Claude process: nothing new starts, and what runs is cut off, not failed. */
  shutDown(): void {
    this.stopping = true;
  }

  /** Whether the provider's Claude ended because the runner stops. */
  recovery(): NonNullable<RunnerExecution['recover']> {
    return async ({ progress }) => this.stopping ? { kind: 'recovered', chunks: [], finished: progress === 'answered', quiet: true } : null;
  }

  // ---------- turns ----------

  /** Starts the session's next prompt, unless something runs there. */
  next(sessionId: string): void {
    const state = this.db.session(sessionId);
    if (!state || this.stopping || this.running.has(sessionId) || state.queue.length === 0) return;
    const [prompt, ...rest] = state.queue;
    // In this order: at no entry does the session look as if it had nothing to do.
    this.journal.write(sessionId, [
      { kind: 'status', status: 'running', promptId: prompt.promptId },
      { kind: 'queue', prompts: rest },
    ],(s) => (s.turn = { prompt, startedAt: Date.now() }));
    const running: Running = { stopped: false, text: '', done: Promise.resolve() };
    this.running.set(sessionId, running);
    running.done = this.run(state, prompt, running)
      .catch((err: Error) => {
        this.log.error(`session ${sessionId}: ${err.message}`, { sessionId, stack: err.stack });
        if (this.db.session(sessionId)?.turn && !this.stopping) this.rest(sessionId, { outcome: 'failed', error: err.message });
      })
      .finally(() => {
        this.running.delete(sessionId);
        this.next(sessionId);
      });
  }

  private async run(state: SessionState, prompt: QueuedPrompt, running: Running): Promise<void> {
    const { sessionId } = state;
    const provider = this.provider(sessionId);
    const end: TurnEnd = { outcome: 'completed' };
    let answered = false;
    try {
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
      await this.claudeEnded(sessionId);
      if (this.stopping) return;
      if (running.stopped) return this.rest(sessionId, { outcome: 'stopped' });
      // Read to its end: the last messages are written after `complete`.
      for await (const chunk of provider.sendMessage(prompt.text, context, sessionId, [], state.projectPath, this.attachments.forProvider(sessionId, prompt.attachments))) {
        this.chunk(sessionId, chunk, running, end);
        if (chunk.type !== 'complete' || end.outcome !== 'completed' || running.stopped || this.stopping || this.goesOn(provider)) continue;
        // Claude has answered. What is left is its process's end, which nobody has to wait for.
        await provider.flush();
        this.rest(sessionId, { ...end, ...summary(running.text) });
        answered = true;
      }
    } catch (err) {
      Object.assign(end, { outcome: 'failed', error: (err as Error).message });
    }
    await provider.flush();
    if (answered) return;
    if (this.stopping) return; // `turn` stays: the next host sees that it was cut off
    if (running.stopped) end.outcome = 'stopped';
    // Background work goes on; its news, or its end, comes as an event.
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
    const asks = this.db.session(sessionId)?.asks ?? [];
    this.journal.write(sessionId, [
      ...asks.map((ask): LogBody => ({ kind: 'answered', askId: ask.askId, answer: null })),
      { kind: 'status', status: 'idle', end },
    ], (s) => (s.turn = null));
  }

  private goesOn(provider: HostedProvider): boolean {
    return provider.willResumeAfterCompletion() || provider.hasActiveTeammates();
  }

  // ---------- the provider ----------

  private provider(sessionId: string): HostedProvider {
    let provider = this.providers.get(sessionId);
    if (!provider) {
      provider = new HostedProvider();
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

    on('askUserQuestion:pending', (d) => this.ask(d.sessionId, 'question', d.questionId as string, d));
    on('exitPlanMode:confirm', (d) => this.ask(d.sessionId, 'plan', d.requestId as string, d));
    on('toolPermission:pending', (d) => this.ask(d.sessionId, 'permission', d.requestId as string, d));
    // Also after an answer from here, which has closed it already.
    on('askUserQuestion:answered', (d) => this.close(d.sessionId, d.questionId as string, null));
    on('askUserQuestion:cancelled', (d) => this.close(d.sessionId, d.questionId as string, null));
    on('exitPlanMode:resolved', (d) => this.close(d.sessionId, d.requestId as string, null));
    on('toolPermission:resolved', (d) => this.close(d.sessionId, d.requestId as string, null));

    on('teammate:messageWhileIdle', (d) => this.wake(d.sessionId, d.message as string));
    const settled = (d: Payload): void => {
      if (!d.sessionId || this.running.has(d.sessionId) || this.stopping || provider.isLeadBusy()) return;
      const state = this.db.session(d.sessionId);
      if (state && state.status !== 'idle' && state.queue.length === 0) this.rest(d.sessionId, { outcome: 'completed' });
    };
    on('subagents:drainSettled', settled);
    on('teammates:allCompleted', settled);
  }

  private wake(sessionId: string, message: string): void {
    const state = this.db.session(sessionId);
    if (!state || (state.status === 'idle' && !this.running.has(sessionId))) return; // stopped meanwhile
    this.journal.write(sessionId, [{ kind: 'queue', prompts: [{ promptId: `wake-${Date.now()}`, text: message, origin: WAKE_ORIGIN, own: true },...state.queue] }]);
    // After the provider's own work on the event.
    setImmediate(() => this.next(sessionId));
  }

  private ask(sessionId: string, kind: AskKind, askId: string, data: Record<string, unknown>): void {
    this.journal.write(sessionId, [{ kind: 'status', status: 'waiting' }, { kind: 'ask', ask: { askId, kind, data } }]);
  }

  private close(sessionId: string, askId: string, answer: AskAnswer | null): void {
    const state = this.db.session(sessionId);
    if (!state?.asks.some((ask) => ask.askId === askId)) return;
    const goesOn = state.status === 'waiting' && state.asks.length === 1 && !this.running.get(sessionId)?.stopped;
    this.journal.write(sessionId, [
      { kind: 'answered', askId, answer },
      ...(goesOn ? [{ kind: 'status', status: 'running' } satisfies LogBody] : []),
    ]);
  }

  private deliver(sessionId: string, kind: AskKind, askId: string, answer: AskAnswer): void {
    const provider = this.providers.get(sessionId);
    if (!provider) return;
    if (kind === 'question') {
      if (answer.kind === 'question') provider.resolveAskUserQuestion(askId, answer.answers, sessionId);
      else provider.rejectAskUserQuestion(askId, new Error('User cancelled'));
    } else if (kind === 'permission') {
      provider.resolveToolPermission(askId, answer.kind === 'permission' ? { decision: answer.decision, scope: answer.scope } : { decision: 'deny', scope: 'once' }, sessionId);
    } else if (kind === 'plan') {
      const { approved, clearContext, feedback } = answer.kind === 'plan' ? answer : { approved: false, clearContext: undefined, feedback: undefined };
      provider.resolveExitPlanModeConfirmation(askId, { approved, clearContext, feedback }, sessionId);
    }
  }
}

function summary(text: string): { summary?: string } {
  const last = text.trim();
  return last ? { summary: last.length > SUMMARY_CHARS ? `${last.slice(0, SUMMARY_CHARS)}...` : last } : {};
}
