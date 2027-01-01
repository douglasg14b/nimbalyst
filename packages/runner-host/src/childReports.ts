// What a session tells the one that started it: which of its log entries are news for that
// one, and the prompt they become there. The prompt has the text of the desktop's own
// (MetaAgentService), which the transcript shows as a card.
import { randomUUID } from 'node:crypto';

import type { Ask, LogBody, QueuedPrompt, TurnOutcome } from '@nimbalyst/runner/protocol';

import { own } from './continuations.ts';
import type { ChildEvent, ChildReport, SessionState } from './db.ts';
import type { Said } from './digest.ts';

export const CHILD_ORIGIN = 'child-session-update';

/** An interrupted turn goes on by itself. */
const EVENTS: Partial<Record<TurnOutcome, ChildEvent>> = {
  completed: 'session:completed', failed: 'session:error', usage_limit: 'session:error', stopped: 'session:interrupted',
};
const STATUS: Record<ChildEvent, string> = {
  'session:completed': 'idle', 'session:error': 'error', 'session:waiting': 'waiting_for_input', 'session:interrupted': 'interrupted',
};
const KINDS: Record<ChildEvent, string> = {
  'session:completed': 'report', 'session:error': 'error', 'session:waiting': 'question', 'session:interrupted': 'error',
};

/** Part of every write to the log: the news that is not told yet is always the last there was. */
export function noteReport(state: SessionState, body: LogBody): void {
  if (!state.origin?.reports) return;
  const news = (event: ChildEvent, error?: string): void => {
    state.report = { reportId: randomUUID(), event, ...(error ? { error } : {}) };
  };
  if (body.kind === 'ask') news('session:waiting');
  else if (body.kind === 'answered') {
    if (state.report?.event === 'session:waiting' && state.asks.length === 0) delete state.report;
  } else if (body.kind === 'status') {
    const event = body.status === 'idle' && body.end ? EVENTS[body.end.outcome] : undefined;
    if (event) news(event, body.end!.error);
    else if (body.status === 'running') delete state.report;
  }
}

/** Not while it goes on by itself: with its next prompt, or when its usage limit is over. */
export function isDue({ report, queue, wakeup }: SessionState): boolean {
  return report?.event === 'session:waiting' || (!!report && queue.length === 0 && wakeup?.kind !== 'usage_limit');
}

/** The update as a prompt for the session that started it. work: where its commits are. */
export function updatePrompt(child: SessionState, { event, error }: ChildReport, recent: Said[], work: string): QueuedPrompt {
  const { sessionId, title, asks } = child;
  const text = [
    '[Child Session Update]',
    `Session: "${title || 'Untitled Session'}" (${sessionId})`,
    `Status: ${STATUS[event]}`,
    `Event: ${event}`,
    ...(work ? [work] : []),
    ...(recent.length > 0 ? ['Recent messages:', ...recent.map(({ by, text: said }) => `- ${by === 'user' ? 'User' : 'Assistant'}: ${said}`)] : []),
    ...(error ? [`Error: ${error}`] : []),
    // Last, so that it is not missed.
    ...(event === 'session:waiting' && asks.length > 0 ? ['', ...actionRequired(sessionId, asks[0])] : []),
  ].join('\n');
  return {
    ...own(text),
    context: { promptProvenance: { actor: 'agent', origin: CHILD_ORIGIN, messageKind: KINDS[event], originSessionId: sessionId } },
  };
}

export function isUpdateOf(childId: string, { context }: QueuedPrompt): boolean {
  const { origin, originSessionId } = (context?.promptProvenance ?? {}) as { origin?: string; originSessionId?: string };
  return origin === CHILD_ORIGIN && originSessionId === childId;
}

export const PROMPT_TYPES = {
  question: 'ask_user_question_request', permission: 'permission_request', plan: 'exit_plan_mode_request', form: 'form_request',
} as const satisfies Record<Ask['kind'], string>;

function actionRequired(sessionId: string, { askId, kind, data }: Ask): string[] {
  return [
    'ACTION REQUIRED: This session is blocked on an interactive prompt.',
    'Use respond_to_prompt with these arguments:',
    `  sessionId: "${sessionId}"`,
    `  promptId: "${askId}"`,
    `  promptType: "${PROMPT_TYPES[kind]}"`,
    ...whatItAsks(kind, data),
  ];
}

function whatItAsks(kind: Ask['kind'], data: Record<string, unknown>): string[] {
  switch (kind) {
    case 'question': {
      const questions = (data.questions ?? []) as Array<{ question: string; options?: Array<{ label: string }> }>;
      return [
        '  Questions:',
        ...questions.flatMap(({ question, options = [] }) => [`    - ${question}`, ...options.map(({ label }) => `      * ${label}`)]),
        '  response format: { "answers": { "<question text>": "<your answer>" } }',
      ];
    }
    case 'permission': {
      const { toolName, rawCommand } = data.request as { toolName: string; rawCommand?: string };
      return [`  Tool requesting permission: ${toolName}`, ...(rawCommand ? [`  Call: ${rawCommand}`] : []), '  response: { "decision": "allow", "scope": "session" }'];
    }
    case 'plan':
      return [...(data.planFilePath ? [`  Plan file: ${String(data.planFilePath)}`] : []), '  response: { "approved": true }'];
    case 'form':
      return [`  Form: ${JSON.stringify(data)}`, '  response format: { "answers": { "<field id>": <value> } }'];
  }
}
