/**
 * Stands in for the Claude provider of a session that its runner drives. The rest of the
 * app reaches a running turn through the session's provider, to stop it or to answer what
 * it asked; this one passes that on to the runner. It never runs a turn itself.
 *
 * ProviderFactory looks it up each time (`standIn`), so it is there from the moment the app
 * knows the session, whatever the runner's connection does, and nobody can throw it away.
 */
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import type { AIProvider } from '@nimbalyst/runtime/ai/server/AIProvider';
import type { AskAnswer, AskKind } from '@nimbalyst/runner/protocol';

type PermissionResponse = Parameters<ClaudeCodeProvider['resolveToolPermission']>[1];
type PlanResponse = Parameters<ClaudeCodeProvider['resolveExitPlanModeConfirmation']>[1];

export interface AnsweredSession {
  /** False when the runner no longer waits for it. */
  answer(askId: string, kind: AskKind, answer: AskAnswer): boolean;
  stop(): boolean;
}

/** For ProviderFactory.standIn. */
export function hostedStandIns(get: (sessionId: string) => AnsweredSession | null | undefined): (type: string, sessionId: string) => AIProvider | null {
  const made = new WeakMap<AnsweredSession, HostedTurnProvider>();
  return (type, sessionId) => {
    const session = type === 'claude-code' ? get(sessionId) : null;
    if (!session) return null;
    let provider = made.get(session);
    if (!provider) made.set(session, provider = new HostedTurnProvider(session));
    return provider;
  };
}

export class HostedTurnProvider extends ClaudeCodeProvider {
  constructor(private readonly session: AnsweredSession) {
    super();
  }

  override resolveAskUserQuestion(questionId: string, answers: Record<string, string>): boolean {
    return this.session.answer(questionId, 'question', { kind: 'question', answers });
  }

  /** The turn goes on after a dismissal, so the caller must not end it. */
  override rejectAskUserQuestion(questionId: string): 'dismissed' {
    this.session.answer(questionId, 'question', { kind: 'dismissed' });
    return 'dismissed';
  }

  override resolveToolPermission(requestId: string, { decision, scope }: PermissionResponse): void {
    this.session.answer(requestId, 'permission', { kind: 'permission', decision, scope });
  }

  override rejectToolPermission(requestId: string): void {
    this.session.answer(requestId, 'permission', { kind: 'dismissed' });
  }

  override resolveExitPlanModeConfirmation(requestId: string, { approved, clearContext, feedback }: PlanResponse): void {
    this.session.answer(requestId, 'plan', { kind: 'plan', approved, clearContext, feedback });
  }

  override abort(): void {
    this.session.stop();
  }

  /** The turn is the runner's and goes on. */
  override destroy(): void {
    this.removeAllListeners();
  }
}
