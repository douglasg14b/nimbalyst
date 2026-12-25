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
  runnerRepoNamesAtom,
  runnerSessionTitlesAtom,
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
  if (!state || typeof state !== 'object') return;
  store.set(runnerStateAtom, state);
  void refreshRepoNames(state);
  void refreshSessionTitles(state);
}

async function refreshSessionTitles(state: RunnerStateSnapshot): Promise<void> {
  const sessionIds = state.sessions.map((record) => record.sessionId);
  if (sessionIds.length === 0) return;
  try {
    store.set(runnerSessionTitlesAtom, await window.electronAPI.invoke('runner:session-titles', { sessionIds }));
  } catch (error) {
    console.error('[RunnerListeners] Failed to read session titles:', error);
  }
}

/** Separate from the state itself: finding a name may read the history of several projects. */
async function refreshRepoNames(state: RunnerStateSnapshot): Promise<void> {
  const repoIds = [...new Set([...state.bases, ...state.sessions].flatMap((record) => record.repoId ?? []))];
  if (repoIds.length === 0) return;
  try {
    store.set(runnerRepoNamesAtom, await window.electronAPI.invoke('runner:repo-names', { repoIds }));
  } catch (error) {
    console.error('[RunnerListeners] Failed to read repository names:', error);
  }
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
