// What a turn waits for a person for: questions, plans, permissions and forms. Each is open
// in the session's log until it is answered, also when its turn was ended meanwhile; the
// last answer then starts a new one.
import type { Ask, AskAnswer, AskKind, LogBody } from '@nimbalyst/runner/protocol';

import { answerRow, answersPrompt, answerText, permissionKey } from './continuations.ts';
import type { Journal } from './journal.ts';
import type { HostedProvider } from './provider.ts';

export interface AsksOptions {
  journal: Journal;
  /** How the session's turn stands: it waits for the answer, is being stopped, or there is none that waits (any more). */
  turn: (sessionId: string) => 'waits' | 'stopped' | 'none';
  /** The runner ends the session's Claude, or has: what is open stays open. */
  isCutOff: (sessionId: string) => boolean;
  provider: (sessionId: string) => HostedProvider | undefined;
  /** Starts what waits behind the question. */
  next: (sessionId: string) => void;
}

export class Asks {
  private readonly journal: Journal;
  private readonly turn: AsksOptions['turn'];
  private readonly isCutOff: AsksOptions['isCutOff'];
  private readonly provider: AsksOptions['provider'];
  private readonly next: AsksOptions['next'];
  /** The tool calls that wait for a form's answer, by ask. */
  private readonly forms = new Map<string, (answer: AskAnswer) => void>();

  constructor({ journal, turn, isCutOff, provider, next }: AsksOptions) {
    this.journal = journal;
    this.turn = turn;
    this.isCutOff = isCutOff;
    this.provider = provider;
    this.next = next;
  }

  private get db(): Journal['db'] {
    return this.journal.db;
  }

  open(sessionId: string, kind: AskKind, askId: string, data: Record<string, unknown>): void {
    const { decisions } = this.db.session(sessionId) ?? {};
    const key = kind === 'permission' && decisions ? permissionKey(data) : '';
    const decided = decisions?.[key];
    if (decided) {
      this.db.update(sessionId, (s) => delete s.decisions![key]);
      setImmediate(() => this.deliver(sessionId, kind, askId, decided)); // the provider waits for it from now on
      return;
    }
    this.journal.write(sessionId, [{ kind: 'status', status: 'waiting' }, { kind: 'ask', ask: { askId, kind, data } }]);
  }

  /** A form that a tool call shows. Resolves when it is answered, however long that takes; not when its Claude is ended first. */
  form(sessionId: string, askId: string, data: Record<string, unknown>, signal: AbortSignal): Promise<AskAnswer> {
    return new Promise((resolve) => {
      this.forms.set(askId, resolve);
      signal.addEventListener('abort', () => {
        if (this.forms.delete(askId)) this.closed(sessionId, askId);
      }, { once: true });
      this.open(sessionId, 'form', askId, data);
    });
  }

  /** False when the question is no longer open. Part of the caller's transaction. */
  answer(sessionId: string, askId: string, answer: AskAnswer): boolean {
    const ask = this.db.session(sessionId)?.asks.find((a) => a.askId === askId);
    if (!ask) return false;
    if (this.turn(sessionId) === 'none') this.answerLate(sessionId, ask, answer);
    else {
      this.close(sessionId, askId, answer);
      this.db.afterCommit(() => this.deliver(sessionId, ask.kind, askId, answer));
    }
    return true;
  }

  /** The provider no longer waits for it: it has an answer from here, which closed it already, or nobody gave one. */
  closed(sessionId: string, askId: string): void {
    if (!this.isCutOff(sessionId)) this.close(sessionId, askId, null);
  }

  /** The turn is over, so nobody can answer these any more: the entries that say so. */
  abandon(sessionId: string): LogBody[] {
    return (this.db.session(sessionId)?.asks ?? []).flatMap((ask): LogBody[] => {
      this.forms.delete(ask.askId);
      return [{ kind: 'answered', askId: ask.askId, answer: null }, { kind: 'message', message: answerRow(ask, null) }];
    });
  }

  private close(sessionId: string, askId: string, answer: AskAnswer | null): void {
    const state = this.db.session(sessionId);
    if (!state?.asks.some((ask) => ask.askId === askId)) return;
    const goesOn = state.status === 'waiting' && state.asks.length === 1 && this.turn(sessionId) !== 'stopped';
    this.journal.write(sessionId, [
      { kind: 'answered', askId, answer },
      ...(goesOn ? [{ kind: 'status', status: 'running' } satisfies LogBody] : []),
    ]);
    // News of background work, held for the question.
    if (goesOn) this.db.afterCommit(() => this.next(sessionId));
  }

  private deliver(sessionId: string, kind: AskKind, askId: string, answer: AskAnswer): void {
    const provider = this.provider(sessionId);
    switch (kind) {
      case 'form':
        this.forms.get(askId)?.(answer);
        this.forms.delete(askId);
        return;
      case 'question':
        if (answer.kind === 'question') provider?.resolveAskUserQuestion(askId, answer.answers, sessionId);
        else provider?.rejectAskUserQuestion(askId, new Error('User cancelled'));
        return;
      case 'permission':
        provider?.resolveToolPermission(askId, answer.kind === 'permission' ? { decision: answer.decision, scope: answer.scope } : { decision: 'deny', scope: 'once' }, sessionId);
        return;
      case 'plan': {
        const { approved, clearContext, feedback } = answer.kind === 'plan' ? answer : { approved: false, clearContext: undefined, feedback: undefined };
        provider?.resolveExitPlanModeConfirmation(askId, { approved, clearContext, feedback }, sessionId);
      }
    }
  }

  /** No turn waits for it any more: once every question is answered, a new turn starts with what was said. */
  private answerLate(sessionId: string, ask: Ask, answer: AskAnswer): void {
    const { asks, queue, answers = [] } = this.db.session(sessionId)!;
    const said = [...answers, answerText(ask, answer)];
    const isLast = asks.length === 1;
    this.journal.write(sessionId, [
      ...(isLast ? [{ kind: 'queue', prompts: [answersPrompt(said), ...queue] } satisfies LogBody] : []),
      { kind: 'message', message: answerRow(ask, answer) },
      ...(answer.kind === 'plan' && answer.approved ? [{ kind: 'session', patch: { mode: 'agent' } } satisfies LogBody] : []),
      { kind: 'answered', askId: ask.askId, answer },
    ], (s) => {
      if (isLast) delete s.answers;
      else s.answers = said;
      if (ask.kind === 'permission' && answer.kind === 'permission') s.decisions = { ...s.decisions, [permissionKey(ask.data)]: answer };
    });
    this.db.afterCommit(() => this.next(sessionId));
  }
}
