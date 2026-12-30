/** Where the rest of the app finds the sessions that runners drive. Pulls nothing in: hostedRegistration.ts does. */
import type { HostedPromptRow } from './hostedPrompts';
import type { HostedSession } from './HostedSession';
import type { HostedSessions } from './HostedSessions';

let hosted: HostedSessions<HostedPromptRow> | null = null;

export function setHostedSessions(sessions: HostedSessions<HostedPromptRow> | null): void {
  hosted = sessions;
}

/** Null before AIService has set it up. */
export function hostedSessions(): HostedSessions<HostedPromptRow> | null {
  return hosted;
}

/** Gives a form's answer to the runner that waits for it. False when no runner does. */
export function answerHostedForm(sessionId: string, promptId: string, { answers, cancelled }: { answers?: Record<string, unknown>; cancelled?: boolean }): boolean {
  const session = hosted?.get(sessionId);
  if (session?.openAsk(promptId)?.kind !== 'form') return false;
  session.answer(promptId, cancelled ? { kind: 'dismissed' } : { kind: 'form', answers: answers ?? {} });
  return true;
}

/** For a session that is about to get a prompt; see HostedSessions.adopt. */
export async function adoptHostedSession(sessionId: string): Promise<HostedSession<HostedPromptRow> | null> {
  return (await hosted?.adopt(sessionId)) ?? null;
}
