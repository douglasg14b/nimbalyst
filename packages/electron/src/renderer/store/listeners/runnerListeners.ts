/**
 * Central listener for runner state (Settings > Runners, the runner picker,
 * the session-row glyph and the header chip). Main pushes `runner:state` on
 * every refresh and `runner:ports` on every port forward change; components
 * read the atoms in store/atoms/runners.ts.
 */
import { store } from '../index';
import { runnerPortsAtom, runnerStateAtom, type RunnerPortsSnapshot, type RunnerStateSnapshot } from '../atoms/runners';

function apply(state: RunnerStateSnapshot | null | undefined): void {
  if (state && typeof state === 'object') store.set(runnerStateAtom, state);
}

function applyPorts(snapshot: RunnerPortsSnapshot | null | undefined): void {
  if (snapshot && Array.isArray(snapshot.forwards)) store.set(runnerPortsAtom, { forwards: snapshot.forwards, problems: snapshot.problems ?? {} });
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
  const cleanupPorts = window.electronAPI.on('runner:ports', (snapshot: RunnerPortsSnapshot) => applyPorts(snapshot));
  void refreshRunnerState();
  window.electronAPI.invoke('runner:ports:get-forwards').then(applyPorts, (error: unknown) => {
    console.error('[RunnerListeners] Failed to read port forwards:', error);
  });
  return () => {
    cleanup?.();
    cleanupPorts?.();
  };
}
