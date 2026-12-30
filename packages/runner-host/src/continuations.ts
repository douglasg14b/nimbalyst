// What the host writes in a person's place: the prompts of turns it starts by itself, and
// the transcript rows of answers that come when no turn waits for them any more.
import { randomUUID } from 'node:crypto';

import { exitPlanModeDenialReason } from '@nimbalyst/runtime/ai/exitPlanModeDeferral';
import { DISMISSED_ANSWER_TEXT } from '@nimbalyst/runtime/ai/server/providers/claudeCode/askUserQuestion';
import type { Ask, AskAnswer, LogMessage, QueuedPrompt, Wakeup } from '@nimbalyst/runner/protocol';

/** `origin` of a prompt the provider itself asked for: a background task or teammate has news. */
export const WAKE_ORIGIN = 'background_task';
/** Of the prompt of a wakeup that came due; the transcript shows such a prompt as one. */
export const WAKEUP_ORIGIN = 'wakeup_resume';
/** Of the prompt that carries late answers. */
const ANSWER_ORIGIN = 'interactive-question';

const CONTINUE_PROMPT =
  'Continue.\n\n<NIMBALYST_SYSTEM_MESSAGE>The runner this session runs on was restarted, which cut your previous turn off. '
  + 'Your files and this conversation are intact. Shell commands and servers you had running in the background have ended: '
  + 'start them again if you still need them. Pick up where you left off.</NIMBALYST_SYSTEM_MESSAGE>';

const USAGE_LIMIT_PROMPT =
  'Continue.\n\n<NIMBALYST_SYSTEM_MESSAGE>Your previous turn stopped because the Claude usage limit was reached. '
  + 'The limit has now reset. Pick up where you left off.</NIMBALYST_SYSTEM_MESSAGE>';

/** Let the limit actually clear before the first request. */
const RESUME_BUFFER_MS = 60_000;
/** Sessions stopped by the same limit go on one after another, not all at once. */
const RESUME_STAGGER_MS = 30_000;
const MAX_RESUME_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

export function own(text: string, origin?: string, promptId: string = randomUUID()): QueuedPrompt {
  return { promptId, text, ...(origin ? { origin } : {}), own: true };
}

/** For the turn that was cut off. A prompt Claude never got is run again, as the host's own: the desktop has it down as started. */
export function continuation({ prompt, promptLogged }: { prompt: QueuedPrompt; promptLogged?: boolean }): QueuedPrompt {
  return promptLogged ? own(CONTINUE_PROMPT) : { ...prompt, own: true };
}

/** `others`: sessions that wait for the limit already. Null: the reset is too far away. */
export function usageLimitWakeup(resetsAtMs: number, others: number, now = Date.now()): Wakeup | null {
  if (!Number.isFinite(resetsAtMs) || resetsAtMs - now > MAX_RESUME_AHEAD_MS) return null;
  return {
    wakeupId: randomUUID(),
    kind: 'usage_limit',
    prompt: USAGE_LIMIT_PROMPT,
    reason: 'Resuming after the usage limit reset',
    fireAt: Math.max(resetsAtMs, now) + RESUME_BUFFER_MS + others * RESUME_STAGGER_MS,
  };
}

/** All of a session's late answers in one prompt. */
export function answersPrompt(texts: string[]): QueuedPrompt {
  return own(`[Resuming after answering a question]\n\n${texts.join('\n')}`, ANSWER_ORIGIN);
}

/** What Claude is told of an answer that its turn did not wait for. */
export function answerText({ kind, data }: Ask, answer: AskAnswer): string {
  if (kind === 'plan') {
    return answer.kind === 'plan' && answer.approved
      ? 'The user approved your plan. Plan mode is over: carry the plan out now.'
      : exitPlanModeDenialReason({ approved: false, ...(answer.kind === 'plan' ? { feedback: answer.feedback } : {}) });
  }
  if (kind === 'permission') {
    const { toolName, rawCommand } = data.request as PermissionRequest;
    return answer.kind === 'permission' && answer.decision === 'allow'
      ? `The user allowed this ${toolName} call. Make it again: ${rawCommand}`
      : `The user did not allow this ${toolName} call: ${rawCommand}`;
  }
  if (kind === 'form') {
    const form = typeof data.title === 'string' ? `the form "${data.title}"` : 'your form';
    return answer.kind === 'form' ? `The user filled in ${form}. By field id: ${JSON.stringify(answer.answers)}` : `The user closed ${form} without an answer.`;
  }
  const questions = (data.questions ?? []) as Array<{ question: string }>;
  return Object.entries(answer.kind === 'question' ? answer.answers : Object.fromEntries(questions.map(({ question }) => [question, DISMISSED_ANSWER_TEXT])))
    .map(([question, text]) => `${question}: ${text}`)
    .join('\n');
}

interface PermissionRequest {
  toolName: string;
  rawCommand: string;
  actionsNeedingApproval?: Array<{ action: { pattern: string } }>;
}

/** The same for two requests about the same call. */
export function permissionKey(data: Record<string, unknown>): string {
  const { toolName, rawCommand, actionsNeedingApproval } = data.request as PermissionRequest;
  return JSON.stringify([toolName, rawCommand, actionsNeedingApproval?.map(({ action }) => action.pattern)]);
}

/** The row with which the provider closes a question in the transcript. null: nobody answered. */
export function answerRow({ askId, kind }: Ask, answer: AskAnswer | null): LogMessage {
  const at = { respondedAt: Date.now(), respondedBy: answer ? 'desktop' : 'system' };
  const given = answer && answer.kind !== 'dismissed' ? answer : null;
  if (kind === 'plan') {
    const { approved, clearContext, feedback } = given?.kind === 'plan' ? given : { approved: false, clearContext: undefined, feedback: undefined };
    return row({ type: 'exit_plan_mode_response', requestId: askId, approved, clearContext, feedback, ...(given ? {} : { cancelled: true }), ...at }, { messageType: 'exit_plan_mode_response' });
  }
  const { kind: _, ...result } = given ?? { kind: null, cancelled: true };
  return row({ type: 'nimbalyst_tool_result', tool_use_id: askId, result: JSON.stringify({ ...result, ...at }), ...(given ? {} : { is_error: true }) });
}

function row(content: Record<string, unknown>, metadata?: Record<string, unknown>): LogMessage {
  return { source: 'claude-code', direction: 'output', content: JSON.stringify(content), ...(metadata ? { metadata } : {}) };
}

/** Whether a row of the provider closes one of these questions. */
export function closesOne(asks: Ask[], content: string): boolean {
  if (!asks.some(({ askId }) => content.includes(askId))) return false;
  const { type, tool_use_id, requestId } = JSON.parse(content) as { type?: string; tool_use_id?: string; requestId?: string };
  if (type === 'nimbalyst_tool_result') return asks.some(({ askId }) => askId === tool_use_id);
  return type === 'exit_plan_mode_response' && asks.some(({ askId }) => askId === requestId);
}
