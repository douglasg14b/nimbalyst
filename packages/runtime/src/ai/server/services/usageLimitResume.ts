/**
 * When and with what a session goes on after the usage limit that stopped it. Used by the
 * desktop for its own sessions and by the runner's turn host for those it drives.
 */
export const USAGE_LIMIT_RESUME_REASON = 'Resuming after the usage limit reset';

export const USAGE_LIMIT_RESUME_PROMPT =
  'Continue.\n\n<NIMBALYST_SYSTEM_MESSAGE>Your previous turn stopped because the Claude usage limit was reached. ' +
  'The limit has now reset. Pick up where you left off.</NIMBALYST_SYSTEM_MESSAGE>';

/** Let the limit actually clear before the first request. */
const RESUME_BUFFER_MS = 60_000;
/** Sessions blocked by the same limit resume one after another, not all at once. */
const RESUME_STAGGER_MS = 30_000;
/** The scheduler's own ceiling for a wakeup. */
const MAX_RESUME_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

export type UsageLimitResumePlan = { fireAt: number } | { skip: string };

export function planUsageLimitResume(input: {
  resetsAtMs: number;
  now: number;
  /** Other sessions already waiting on a usage-limit resume. */
  otherPendingResumes: number;
}): UsageLimitResumePlan {
  const { resetsAtMs, now, otherPendingResumes } = input;
  if (!Number.isFinite(resetsAtMs)) return { skip: 'no reset time' };
  if (resetsAtMs - now > MAX_RESUME_AHEAD_MS) return { skip: 'reset is more than 7 days away' };
  // A reset already in the past (the user enabled this later) resumes shortly.
  const base = Math.max(resetsAtMs, now);
  return { fireAt: base + RESUME_BUFFER_MS + otherPendingResumes * RESUME_STAGGER_MS };
}
