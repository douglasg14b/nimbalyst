/** Where the rest of the app finds the sessions that runners drive. Pulls nothing in: hostedRegistration.ts does. */
import type { HostedPromptRow } from './hostedPrompts';
import type { HostedSession } from './HostedSession';
import type { HostedSessions } from './HostedSessions';

let hosted: HostedSessions<HostedPromptRow> | null = null;

export function setHostedSessions(sessions: HostedSessions<HostedPromptRow>): void {
  hosted = sessions;
}

/** Null before AIService has set it up. */
export function hostedSessions(): HostedSessions<HostedPromptRow> | null {
  return hosted;
}

/** For a session that is about to get a prompt; see HostedSessions.adopt. */
export async function adoptHostedSession(sessionId: string): Promise<HostedSession<HostedPromptRow> | null> {
  return (await hosted?.adopt(sessionId)) ?? null;
}
