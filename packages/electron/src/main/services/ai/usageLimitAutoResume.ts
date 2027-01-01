/**
 * Resume a Claude Agent session once the usage limit that stopped it resets.
 *
 * The provider attaches the reset time to the turn's terminal error
 * (`usageLimitResetsAtMs`). With the opt-in setting on, this schedules a
 * session wakeup a minute after the reset; the existing scheduler persists it,
 * shows it in the wakeup banner and fires it. Any later turn on the session
 * cancels it, since the session is moving again without it.
 *
 * Resume wakeups are recognized by their reason string. Wakeups an agent
 * scheduled for itself carry a different reason and are never touched here.
 *
 * The store, settings and scheduler are injected once at startup rather than
 * imported: MessageStreamingHandler imports this module, and RepositoryManager
 * would drag the whole sync/workspace graph into it.
 */

import log from 'electron-log/main';
import {
  planUsageLimitResume, USAGE_LIMIT_RESUME_PROMPT, USAGE_LIMIT_RESUME_REASON, type UsageLimitResumePlan,
} from '@nimbalyst/runtime/ai/server/services/usageLimitResume';
import type { SessionWakeup, SessionWakeupsStore } from '../PGLiteSessionWakeupsStore';
import type { CreateWakeupRequest } from '../sessionWakeupCreation';

export { planUsageLimitResume, USAGE_LIMIT_RESUME_PROMPT, USAGE_LIMIT_RESUME_REASON };

const logger = log.scope('UsageLimitAutoResume');

export interface UsageLimitResumeDeps {
  store: SessionWakeupsStore;
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean) => void;
  create: (request: CreateWakeupRequest) => Promise<SessionWakeup>;
  cancel: (id: string) => Promise<unknown>;
  now: () => number;
  /**
   * The prompt to resume a session with instead of "Continue": a runner
   * session whose first turn was refused at the limit never reached Claude,
   * so its own prompt is sent again.
   */
  resumePrompt?: (sessionId: string) => Promise<string | null>;
}

let configuredDeps: UsageLimitResumeDeps | null = null;

/** Called once at startup, next to the wakeup scheduler's own configure(). */
export function configureUsageLimitAutoResume(deps: UsageLimitResumeDeps): void {
  configuredDeps = deps;
}

function requireDeps(): UsageLimitResumeDeps {
  if (!configuredDeps) throw new Error('configureUsageLimitAutoResume() was not called');
  return configuredDeps;
}

function isUsageLimitResume(row: SessionWakeup): boolean {
  return row.reason === USAGE_LIMIT_RESUME_REASON;
}

/** Schedule the resume regardless of the setting. The widget's button calls this directly. */
export async function scheduleUsageLimitResume(
  request: { sessionId: string; workspacePath: string; resetsAtMs: number },
  deps: UsageLimitResumeDeps = requireDeps(),
): Promise<UsageLimitResumePlan> {
  const pending = await deps.store.listPending();
  const otherPendingResumes = pending.filter(
    (row) => isUsageLimitResume(row) && row.sessionId !== request.sessionId,
  ).length;
  const plan = planUsageLimitResume({ resetsAtMs: request.resetsAtMs, now: deps.now(), otherPendingResumes });
  if ('skip' in plan) {
    logger.info('Not scheduling usage-limit resume', { sessionId: request.sessionId, reason: plan.skip });
    return plan;
  }
  const resumePrompt = await deps.resumePrompt?.(request.sessionId).catch((error: unknown) => {
    logger.warn('Cannot read the session\'s refused prompt; resuming with "Continue"', { sessionId: request.sessionId, error: String(error) });
    return null;
  });
  await deps.create({
    sessionId: request.sessionId,
    workspacePath: request.workspacePath,
    prompt: resumePrompt ?? USAGE_LIMIT_RESUME_PROMPT,
    reason: USAGE_LIMIT_RESUME_REASON,
    fireAt: new Date(plan.fireAt),
  });
  logger.info('Scheduled usage-limit resume', {
    sessionId: request.sessionId,
    fireAt: new Date(plan.fireAt).toISOString(),
  });
  return plan;
}

/** The turn-end path: schedule only when the user turned auto-resume on. */
export async function maybeScheduleUsageLimitResume(
  request: { sessionId: string; workspacePath: string; resetsAtMs: number },
  deps: UsageLimitResumeDeps = requireDeps(),
): Promise<UsageLimitResumePlan> {
  if (!deps.isEnabled()) return { skip: 'auto-resume is off' };
  return scheduleUsageLimitResume(request, deps);
}

/**
 * The transcript card's switch. Turning it on also schedules the session the
 * card belongs to, whose turn already ended before the setting existed.
 * Turning it off cancels every resume that has not fired yet.
 */
export async function setUsageLimitAutoResume(
  enabled: boolean,
  current?: { sessionId: string; workspacePath: string; resetsAtMs: number },
  deps: UsageLimitResumeDeps = requireDeps(),
): Promise<UsageLimitResumePlan | null> {
  deps.setEnabled(enabled);
  if (enabled) return current ? scheduleUsageLimitResume(current, deps) : null;

  const pending = await deps.store.listPending();
  const sessionRows = current ? await deps.store.listActiveForSession(current.sessionId) : [];
  const ids = new Set([...pending, ...sessionRows].filter(isUsageLimitResume).map((row) => row.id));
  for (const id of ids) await deps.cancel(id);
  return null;
}

/** A new turn started, so a pending resume would only send a stray "Continue". */
export async function cancelUsageLimitResume(
  sessionId: string,
  deps: UsageLimitResumeDeps = requireDeps(),
): Promise<void> {
  const active = await deps.store.listActiveForSession(sessionId);
  for (const row of active) {
    if (isUsageLimitResume(row)) await deps.cancel(row.id);
  }
}
