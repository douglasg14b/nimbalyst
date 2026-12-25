// Rules about the records in messages.ts that the control server acts on and the
// desktop shows.
import type { ControlBaseRecord, ControlSessionRecord } from './messages.ts';

/** Marked complete, and no turn started since. The turn it was marked in counts: an agent may mark its own session. */
export function isCompleted(s: Pick<ControlSessionRecord, 'completed' | 'completedTurn' | 'turn'>): boolean {
  return s.completed === true && s.turn <= s.completedTurn!;
}

/** When a base was last useful: its last clone, else when it became ready. */
export function baseLastUse(b: Pick<ControlBaseRecord, 'lastUsedAt' | 'readyAt' | 'createdAt'>): number {
  return Date.parse(b.lastUsedAt ?? b.readyAt ?? b.createdAt);
}

/**
 * The runner has a newer ready base of the same repo, and nothing used this one
 * since that was ready. Of two dev containers in use side by side both stay current.
 */
export function isSuperseded(b: ControlBaseRecord, bases: readonly ControlBaseRecord[]): boolean {
  return bases.some((o) => o.baseId !== b.baseId && o.runnerId === b.runnerId && o.repoId === b.repoId && o.state === 'ready' && Date.parse(o.readyAt ?? o.createdAt) > baseLastUse(b));
}
