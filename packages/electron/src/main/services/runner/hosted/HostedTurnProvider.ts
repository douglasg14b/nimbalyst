/**
 * Stands in for the Claude provider of a session that its runner drives. The rest of the
 * app reaches a running turn through the session's provider, to stop it or to answer what
 * it asked; this one passes that on to the runner. It never runs a turn itself.
 */
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import type { AskAnswer } from '@nimbalyst/runner/protocol';
import { logger } from '../../../utils/logger';
import type { HostedSession } from './HostedSession';
import type { HostedPromptRow } from './hostedPrompts';

type Session = Pick<HostedSession<HostedPromptRow>, 'sessionId' | 'openAsk' | 'answer' | 'stop'>;
type PermissionResponse = Parameters<ClaudeCodeProvider['resolveToolPermission']>[1];
type PlanResponse = Parameters<ClaudeCodeProvider['resolveExitPlanModeConfirmation']>[1];

export class HostedTurnProvider extends ClaudeCodeProvider {
  constructor(private readonly session: Session) {
    super();
  }

  override resolveAskUserQuestion(questionId: string, answers: Record<string, string>): boolean {
    return this.answer(questionId, { kind: 'question', answers });
  }

  /** The turn goes on after a dismissal, so the caller must not end it. */
  override rejectAskUserQuestion(questionId: string): 'dismissed' {
    this.answer(questionId, { kind: 'dismissed' });
    return 'dismissed';
  }

  override resolveToolPermission(requestId: string, response: PermissionResponse): void {
    this.saveRule(requestId, response);
    this.answer(requestId, { kind: 'permission', decision: response.decision, scope: response.scope });
  }

  override rejectToolPermission(requestId: string): void {
    this.answer(requestId, { kind: 'dismissed' });
  }

  override resolveExitPlanModeConfirmation(requestId: string, { approved, clearContext, feedback }: PlanResponse): void {
    this.answer(requestId, { kind: 'plan', approved, clearContext, feedback });
  }

  override abort(): void {
    this.session.stop();
  }

  /** The turn is the runner's and goes on. */
  override destroy(): void {
    this.removeAllListeners();
  }

  private answer(askId: string, answer: AskAnswer): boolean {
    if (!this.session.openAsk(askId)) return false;
    this.session.answer(askId, answer);
    return true;
  }

  /** "Always" is a rule of the project in the user's own settings. The runner keeps one for its session's turns. */
  private saveRule(requestId: string, { decision, scope }: PermissionResponse): void {
    const { workspacePath, request } = (this.session.openAsk(requestId)?.data ?? {}) as {
      workspacePath?: string;
      request?: { toolName?: string; actionsNeedingApproval?: Array<{ action?: { pattern?: string } }> };
    };
    const pattern = request?.actionsNeedingApproval?.[0]?.action?.pattern;
    if (decision !== 'allow' || (scope !== 'always' && scope !== 'always-all') || !workspacePath || !pattern || pattern.startsWith('Bash:compound:')) return;
    const rule = scope === 'always-all' && request?.toolName === 'WebFetch' ? 'WebFetch' : pattern;
    ClaudeCodeDeps.claudeSettingsPatternSaver?.(workspacePath, rule).catch((error: Error) => {
      logger.main.error(`[runner] session ${this.session.sessionId}: the rule ${rule} was not saved: ${error.message}`);
    });
  }
}
