/**
 * Central listener for runner state (Settings > Runners, the runner picker,
 * the session-row glyph and the header chip). Main pushes `runner:state` on
 * every refresh and `runner:ports` on every port forward change; components
 * read the atoms in store/atoms/runners.ts.
 */
import { store } from '../index';
import {
  localRunnerStatusAtom,
  runnerPortsAtom,
  runnerStateAtom,
  type LocalRunnerStatus,
  type RunnerPortsSnapshot,
  type RunnerStateSnapshot,
} from '../atoms/runners';

function applyLocal(status: LocalRunnerStatus | null | undefined): void {
  if (status && typeof status === 'object' && status.engine) store.set(localRunnerStatusAtom, status);
}

/** Ask main for the local runner's status now (Docker reachable, containers, activity). */
export async function refreshLocalRunnerStatus(): Promise<void> {
  try {
    applyLocal(await window.electronAPI.invoke('runner:local:get-status'));
  } catch (error) {
    console.error('[RunnerListeners] Failed to read the local runner status:', error);
  }
}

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
  const cleanupLocal = window.electronAPI.on('runner:local-status', (status: LocalRunnerStatus) => applyLocal(status));
  void refreshRunnerState();
  window.electronAPI.invoke('runner:ports:get-forwards').then(applyPorts, (error: unknown) => {
    console.error('[RunnerListeners] Failed to read port forwards:', error);
  });
  return () => {
    cleanup?.();
    cleanupPorts?.();
    cleanupLocal?.();
  };
}
