/**
 * Central listener for runner state (Settings > Runners, the runner picker,
 * the session-row glyph and the header chip). Main pushes `runner:state` on
 * every refresh; components read the atoms in store/atoms/runners.ts.
 */
import { store } from '../index';
import { runnerStateAtom, type RunnerStateSnapshot } from '../atoms/runners';

function apply(state: RunnerStateSnapshot | null | undefined): void {
  if (state && typeof state === 'object') store.set(runnerStateAtom, state);
}

/** Ask main to read the control server now; the answer also arrives as `runner:state`. */
export async function refreshRunnerState(): Promise<void> {
  try {
    apply(await window.electronAPI.invoke('runner:get-state'));
  } catch (error) {
    console.error('[RunnerListeners] Failed to read runner state:', error);
  }
}

export function initRunnerListeners(): () => void {
  const cleanup = window.electronAPI.on('runner:state', (state: RunnerStateSnapshot) => apply(state));
  void refreshRunnerState();
  return () => { cleanup?.(); };
}
