/**
 * The wakeups of sessions that runners drive. The runner keeps the time, and starts the
 * turn also when this computer is off; here is a copy in the session's metadata, so that
 * the banner shows it without a connection too. SessionWakeupScheduler has nothing to do
 * with these.
 */
import type { Wakeup } from '@nimbalyst/runner/protocol';
import { database } from '../../../database/PGLiteDatabaseWorker';
import type { SessionWakeup } from '../../PGLiteSessionWakeupsStore';
import { hostedSessions } from './hostedAccess';

/** Session metadata: the wakeup as the runner's log last had it, or null. */
export const HOSTED_WAKEUP_METADATA_KEY = 'runnerWakeup';

/** As the renderer knows wakeups. Nothing shows when one was made, and the runner does not say. */
export function wakeupRow(sessionId: string, workspacePath: string, wakeup: Wakeup, status: 'pending' | 'fired' | 'cancelled' = 'pending'): SessionWakeup {
  const { wakeupId, prompt, reason, fireAt } = wakeup;
  return { id: wakeupId, sessionId, workspaceId: workspacePath, prompt, reason, fireAt, status, createdAt: fireAt, firedAt: null, error: null };
}

export async function listHostedWakeups(): Promise<SessionWakeup[]> {
  const { rows } = await database.query<{ id: string; workspace_id: string; metadata: unknown }>(
    `SELECT id, workspace_id, metadata FROM ai_sessions WHERE metadata->>'${HOSTED_WAKEUP_METADATA_KEY}' IS NOT NULL AND is_archived = $1`, [false],
  );
  return rows.flatMap(({ id, workspace_id, metadata }) => {
    const wakeup = ((typeof metadata === 'string' ? JSON.parse(metadata) : metadata) as Record<string, Wakeup | null>)[HOSTED_WAKEUP_METADATA_KEY];
    return wakeup ? [wakeupRow(id, workspace_id, wakeup)] : [];
  });
}

/** Has the runner drop the wakeup or carry it out now. Null when it is not one of these; the runner's log then says what became of it. */
export async function changeHostedWakeup(wakeupId: string, action: 'cancel' | 'run'): Promise<SessionWakeup | null> {
  const row = (await listHostedWakeups()).find(({ id }) => id === wakeupId);
  if (!row) return null;
  const session = hostedSessions()?.get(row.sessionId);
  if (!session) throw new Error('the runner of this session is not known here');
  await session.changeWakeup({ do: action, wakeupId });
  return { ...row, status: action === 'run' ? 'fired' : 'cancelled' };
}
