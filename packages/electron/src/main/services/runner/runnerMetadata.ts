/**
 * Session metadata for runner sessions.
 *
 * - `runner: { runnerId }` is the user's choice (launch composer, session
 *   settings, the `runner` param of spawn_session/create_session). Locked once
 *   the session has a provider conversation.
 * - `runnerSync` is owned by the main process: what has been copied back from
 *   the runner. Renderer writes of it are dropped.
 *
 * Pure: no Electron, no database. Values may arrive as JSON text (SQLite) or
 * as parsed objects (PGLite), so every reader parses defensively.
 */

export const RUNNER_METADATA_KEY = 'runner';
export const RUNNER_SYNC_METADATA_KEY = 'runnerSync';
/**
 * The runner id of the local runner (local/localRunner.ts): containers on this
 * machine's Docker engine, reached through its own control server. Not "local",
 * which the `runner` param of spawn_session already uses for "no runner".
 */
export const LOCAL_RUNNER_ID = 'local-runner';

export interface RunnerSessionSetting {
  runnerId: string;
}

export interface RunnerSyncState {
  /** Session branch, `runner/<slug>`, visible in the project repo. Fixed at the first turn. */
  branch?: string;
  /** Commit the session branch starts from. Fixed at creation (child) or the first turn. */
  baseSha?: string;
  /** Session branch head as last fetched from the runner. */
  branchSha?: string;
  /** Last checkpoint fetched (uncommitted files of the runner workspace). */
  checkpointSha?: string;
  /** The last checkpoint holds changes the agent has not committed. */
  uncommitted?: boolean;
}

function asObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** The runner id this session is bound to, or undefined for a local session. */
export function readRunnerIdFromMetadata(metadata: unknown): string | undefined {
  const runner = asObject(asObject(metadata)?.[RUNNER_METADATA_KEY]);
  const runnerId = runner?.runnerId;
  return typeof runnerId === 'string' && runnerId.trim() ? runnerId.trim() : undefined;
}

export function readRunnerSyncState(metadata: unknown): RunnerSyncState {
  const sync = asObject(asObject(metadata)?.[RUNNER_SYNC_METADATA_KEY]);
  if (!sync) return {};
  const str = (key: string) => (typeof sync[key] === 'string' && sync[key] ? sync[key] as string : undefined);
  return {
    branch: str('branch'),
    baseSha: str('baseSha'),
    branchSha: str('branchSha'),
    checkpointSha: str('checkpointSha'),
    ...(sync.uncommitted === true ? { uncommitted: true } : {}),
  };
}

/** True when `updates` would change the runner binding of a session currently bound to `current`. */
export function changesRunnerBinding(currentMetadata: unknown, updates: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(updates, RUNNER_METADATA_KEY)) return false;
  return readRunnerIdFromMetadata(currentMetadata) !== readRunnerIdFromMetadata(updates);
}

/**
 * Guard for renderer/IPC metadata writes:
 * - `runnerSync` is main-owned and always dropped;
 * - `runner` may change only while the session has no provider conversation.
 * Returns the metadata to write; throws when the runner change is refused.
 */
export function guardRunnerMetadataUpdate(
  current: { metadata?: unknown; providerSessionId?: string | null },
  updates: Record<string, unknown>,
): Record<string, unknown> {
  let next = updates;
  if (Object.prototype.hasOwnProperty.call(next, RUNNER_SYNC_METADATA_KEY)) {
    next = { ...next };
    delete next[RUNNER_SYNC_METADATA_KEY];
  }
  if (current.providerSessionId && changesRunnerBinding(current.metadata, next)) {
    throw new Error('The runner of a session cannot change after its first turn. Start a new session instead.');
  }
  return next;
}

/** Only Claude Agent sessions run on runners. */
export const RUNNER_PROVIDER = 'claude-code';

/**
 * A session switched to another provider stops being a runner session; left
 * bound, it would run locally while still marked as a runner session.
 * Returns the metadata patch to apply, or null when nothing changes.
 */
export function runnerPatchForProviderChange(currentMetadata: unknown, nextProvider: string | undefined): Record<string, unknown> | null {
  if (!nextProvider || nextProvider === RUNNER_PROVIDER) return null;
  return readRunnerIdFromMetadata(currentMetadata) ? { [RUNNER_METADATA_KEY]: null } : null;
}

/**
 * The `list_runners` tool result: runner ids an agent can pass as the `runner`
 * param, and where the caller itself runs. No disk or budget figure: the budget
 * is where the runner starts clearing space by itself, going over it is normal,
 * and agents read it as a full disk. A runner that is really full refuses the
 * start with its own message. A runner that starts nothing until it has updated
 * itself says so.
 */
export function describeRunnersForAgent(
  state: { configured: boolean; error?: string; runners: Array<{ runnerId: string; name: string; online: boolean; outdated?: boolean }> },
  callerMetadata: unknown,
): Record<string, unknown> {
  const callerRunnerId = readRunnerIdFromMetadata(callerMetadata) ?? null;
  return {
    configured: state.configured,
    ...(state.error ? { error: state.error } : {}),
    youRunOn: callerRunnerId ?? 'local',
    runners: state.runners.map((r) => ({
      runnerId: r.runnerId,
      name: r.name,
      online: r.online,
      ...(r.outdated ? { updating: 'It starts no sessions until it has updated itself, which it does once nothing runs on it. The user can update it at once with Force update in Settings > Runners.' } : {}),
    })),
    usage: state.configured
      ? 'Pass a runnerId as the runner param of spawn_session or create_session to run that child on the runner; pass "local" to run it on this computer. Omitted, a child runs where you run.'
      : 'No control server is set up (Settings > Runners), so children can only run locally.',
  };
}

/** Branch-safe slug: lowercase, [a-z0-9-], at most 40 chars, plus a session id fragment so titles never collide. */
export function runnerBranchName(sessionId: string, title?: string | null): string {
  const idPart = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'session';
  const titlePart = (title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const generic = !titlePart || /^(untitled|untitled-session|new-session|meta-task)$/.test(titlePart);
  return `runner/${generic ? idPart : `${titlePart}-${idPart}`}`;
}
