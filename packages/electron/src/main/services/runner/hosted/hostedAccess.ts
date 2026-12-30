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

/** The session when its runner drives it; also makes a new runner session one, with its first prompt. */
export async function hostedSession(sessionId: string): Promise<HostedSession<HostedPromptRow> | null> {
  return (await hosted?.find(sessionId)) ?? null;
}
