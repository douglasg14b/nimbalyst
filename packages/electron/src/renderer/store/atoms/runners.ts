/**
 * Runner state from the control server, pushed by main on `runner:state`
 * (see store/listeners/runnerListeners.ts). Components read these atoms only.
 */
import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import type { ControlBaseRecord, ControlRunnerRecord, ControlSessionRecord } from '@nimbalyst/runner/protocol';
import { sessionRegistryAtom, sessionStoreAtom } from './sessions';

export type RunnerRecord = ControlRunnerRecord;
export type RunnerSessionRecord = ControlSessionRecord;
export type RunnerBaseRecord = ControlBaseRecord;

/** Mirrors main's RunnerStateSnapshot. */
export interface RunnerStateSnapshot {
  configured: boolean;
  runners: RunnerRecord[];
  sessions: RunnerSessionRecord[];
  /** Prebuilt environments, newest first; deleted ones are left out by main. */
  bases: RunnerBaseRecord[];
  error?: string;
  /** The same errors per connection: the control server in Settings > Runners, and the local runner. */
  connectionErrors?: { remote?: string; local?: string };
  /** Session -> why the last try to copy its save to this computer failed. */
  copyErrors?: Record<string, { message: string; at: string }>;
  at: string;
}

/** Null until main answers the first `runner:get-state`. */
export const runnerStateAtom = atom<RunnerStateSnapshot | null>(null);

/** Repository names by repo id (root commit), for the repos opened on this computer. */
export const runnerRepoNamesAtom = atom<Record<string, string>>({});

/** Titles of the runners' sessions that are on this computer, from every project; one that is missing is not here. Null until read. */
export const runnerSessionTitlesAtom = atom<Record<string, string> | null>(null);

/** The local runner's runner id; mirrors LOCAL_RUNNER_ID in main's services/runner/runnerMetadata.ts. */
export const LOCAL_RUNNER_ID = 'local-runner';

/** Mirrors main's LocalRunnerAction (services/runner/local/localRunner.ts). */
export type LocalRunnerAction = 'setup' | 'start' | 'stop' | 'remove' | 'apply';

/** Mirrors main's LocalRunnerStatus (services/runner/local/localRunner.ts). */
export interface LocalRunnerStatus {
  engine: {
    reachable: boolean;
    endpoint?: string;
    facts?: { version: string; apiVersion: string; os: string; arch: string; operatingSystem: string; cpus: number; memoryBytes: number };
    error?: string;
  };
  setUp: boolean;
  running: boolean;
  controlUrl?: string;
  options: { controlImage: string; runnerImage: string; budgetBytes: number; registryCache: boolean };
  changePending: boolean;
  activity: { action: LocalRunnerAction; progress?: string } | null;
  lastError?: string;
}

/** Mirrors main's LocalRunnerSettingsView (services/runner/local/localRunnerSettings.ts); empty images mean the defaults. */
export interface LocalRunnerSettingsView {
  controlImage: string;
  runnerImage: string;
  defaultControlImage: string;
  defaultRunnerImage: string;
  budgetGb: number;
  registryCache: boolean;
}

/** The local runner (containers on this computer's Docker), pushed by main on `runner:local-status`. Null until read. */
export const localRunnerStatusAtom = atom<LocalRunnerStatus | null>(null);

/** True when a control server is set up, so runner choices are offered at all. */
export const runnersConfiguredAtom = atom((get) => get(runnerStateAtom)?.configured === true);

export const runnerListAtom = atom((get) => get(runnerStateAtom)?.runners ?? []);

/** The control server's record of one session (VM state, disk, activity), if any. */
export const runnerSessionRecordAtom = atomFamily((sessionId: string) =>
  atom((get) => get(runnerStateAtom)?.sessions.find((s) => s.sessionId === sessionId) ?? null)
);

function runnerIdFromMetadata(metadata: unknown): string | null {
  const runner = (metadata as { runner?: unknown } | null | undefined)?.runner;
  const parsed = typeof runner === 'string' ? (() => { try { return JSON.parse(runner); } catch { return null; } })() : runner;
  const runnerId = (parsed as { runnerId?: unknown } | null)?.runnerId;
  return typeof runnerId === 'string' && runnerId.trim() ? runnerId.trim() : null;
}

function runnerSyncField(metadata: unknown, key: 'branch' | 'uncommitted'): unknown {
  const raw = (metadata as { runnerSync?: unknown } | null | undefined)?.runnerSync;
  const sync = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  return (sync as Record<string, unknown> | null | undefined)?.[key];
}

/** The session branch (`runner/<slug>`) of a loaded runner session, once its first turn ended. */
export const sessionRunnerBranchAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const branch = runnerSyncField(get(sessionStoreAtom(sessionId))?.metadata, 'branch');
    return typeof branch === 'string' ? branch : null;
  })
);

/** The runner workspace holds changes the agent has not committed (as of the last turn's copy-back). */
export const sessionRunnerUncommittedAtom = atomFamily((sessionId: string) =>
  atom((get) => runnerSyncField(get(sessionStoreAtom(sessionId))?.metadata, 'uncommitted') === true)
);

/** Main's runnerMetadata.ts RunnerQueueState, as far as the UI shows it. */
export interface SessionRunnerQueue {
  reason: string;
  ahead?: number;
}

/** Pushed by main on `sessions:session-updated`; undefined until this window got one. */
export const sessionRunnerQueueUpdateAtom = atomFamily((_sessionId: string) => atom<SessionRunnerQueue | null | undefined>(undefined));

/** Set while the session's start waits for memory on its runner. */
export const sessionRunnerQueueAtom = atomFamily((sessionId: string) =>
  atom((get): SessionRunnerQueue | null => {
    const pushed = get(sessionRunnerQueueUpdateAtom(sessionId));
    if (pushed !== undefined) return pushed;
    const raw = (get(sessionStoreAtom(sessionId))?.metadata as { runnerQueue?: unknown } | null | undefined)?.runnerQueue;
    return raw && typeof raw === 'object' ? raw as SessionRunnerQueue : null;
  })
);

/** "Queued on the runner, 2 sessions ahead" */
export function describeRunnerQueue({ ahead }: SessionRunnerQueue): string {
  return `Queued on the runner${ahead ? `, ${ahead} session${ahead === 1 ? '' : 's'} ahead` : ''}`;
}

/** The runner a session is bound to (loaded session metadata first, else the list row); null when local. */
export const sessionRunnerIdAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const loaded = get(sessionStoreAtom(sessionId));
    if (loaded) return runnerIdFromMetadata(loaded.metadata);
    return get(sessionRegistryAtom).get(sessionId)?.runnerId ?? null;
  })
);

/** The runner of a session as the session list knows it (for list rows). */
export const sessionListRunnerIdAtom = atomFamily((sessionId: string) =>
  atom((get) => get(sessionRegistryAtom).get(sessionId)?.runnerId ?? null)
);

/** Display name for a runner id; the id itself when the control server does not list it. */
export const runnerNameAtom = atomFamily((runnerId: string) =>
  atom((get) => get(runnerListAtom).find((r) => r.runnerId === runnerId)?.name || runnerId)
);

// ---- Port forwards (pushed by main on `runner:ports`; see store/listeners/runnerListeners.ts)

/** Mirrors main's SessionForward (runnerPorts.ts). */
export interface RunnerSessionForward {
  sessionId: string;
  remotePort: number;
  localPort: number;
  url: string;
  connections: number;
  createdAt: string;
}

/** Mirrors main's RunnerPortsSnapshot. */
export interface RunnerPortsSnapshot {
  forwards: RunnerSessionForward[];
  problems: Record<string, { message: string; remotePort?: number; at: string }>;
}

export const runnerPortsAtom = atom<RunnerPortsSnapshot>({ forwards: [], problems: {} });

/** A session's port forwards, by remote port. */
export const sessionPortForwardsAtom = atomFamily((sessionId: string) =>
  atom((get) => get(runnerPortsAtom).forwards.filter((f) => f.sessionId === sessionId).sort((a, b) => a.remotePort - b.remotePort))
);

/** The last forwarding problem of a session (a port nobody listens on, a channel that failed). */
export const sessionPortProblemAtom = atomFamily((sessionId: string) =>
  atom((get) => get(runnerPortsAtom).problems[sessionId] ?? null)
);
