/**
 * Session metadata for runner sessions.
 *
 * - `runner: { runnerId }` is the user's choice (launch composer, session
 *   settings, the `runner` param of spawn_session/create_session). Locked once
 *   the session has a provider conversation.
 * - `runnerSync` is owned by the main process: what has been copied back from
 *   the runner. Renderer writes of it are dropped.
 * - `runnerQueue` is there while the session's start waits for the runner's
 *   memory (runnerQueue.ts). Main-owned too.
 * - `runnerHosted: true` says that the runner's turn host drives the session
 *   (hosted/). Set with its first prompt, for as long as it stays on that
 *   runner. Main-owned too.
 *
 * Pure: no Electron, no database. Values may arrive as JSON text (SQLite) or
 * as parsed objects (PGLite), so every reader parses defensively.
 */

export const RUNNER_METADATA_KEY = 'runner';
export const RUNNER_SYNC_METADATA_KEY = 'runnerSync';
export const RUNNER_QUEUE_METADATA_KEY = 'runnerQueue';
export const RUNNER_HOSTED_METADATA_KEY = 'runnerHosted';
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

/** Session metadata while the session's start is in the runner's memory queue. */
export interface RunnerQueueState {
  runnerId: string;
  /** When it asked first; its place in the queue. */
  since: string;
  /** The runner's words for why. */
  reason: string;
  /** Sessions in front of it. */
  ahead?: number;
  /** The prompt that waits, to send it again after the app was closed. */
  prompt?: string;
  /** The session that started this one was told. */
  announced?: true;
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

/** The runner whose turn host drives the session; undefined when this app runs its turns. */
export function readHostingRunner(metadata: unknown): string | undefined {
  return asObject(metadata)?.[RUNNER_HOSTED_METADATA_KEY] === true ? remoteRunner(metadata) : undefined;
}

/** Whether the first prompt of a session makes its runner's turn host drive it. */
export function becomesHosted({ metadata, provider, providerSessionId }: { metadata?: unknown; provider?: string | null; providerSessionId?: string | null }): boolean {
  return provider === RUNNER_PROVIDER && !providerSessionId && remoteRunner(metadata) !== undefined;
}

/** The local runner is this computer, asleep and awake with it. */
function remoteRunner(metadata: unknown): string | undefined {
  const runnerId = readRunnerIdFromMetadata(metadata);
  return runnerId === LOCAL_RUNNER_ID ? undefined : runnerId;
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

/** Null when the session is not queued. */
export function readRunnerQueue(metadata: unknown): RunnerQueueState | null {
  const queue = asObject(asObject(metadata)?.[RUNNER_QUEUE_METADATA_KEY]);
  if (!queue || typeof queue.runnerId !== 'string' || typeof queue.since !== 'string' || !Number.isFinite(Date.parse(queue.since))) return null;
  return {
    runnerId: queue.runnerId,
    since: queue.since,
    reason: typeof queue.reason === 'string' ? queue.reason : '',
    ...(typeof queue.ahead === 'number' ? { ahead: queue.ahead } : {}),
    ...(typeof queue.prompt === 'string' ? { prompt: queue.prompt } : {}),
    ...(queue.announced === true ? { announced: true } : {}),
  };
}

/** What the agent tools say about a queued session; undefined when it is not queued. */
export function describeRunnerQueueForAgent(metadata: unknown): Record<string, unknown> | undefined {
  const queue = readRunnerQueue(metadata);
  if (!queue) return undefined;
  return {
    state: 'queued',
    reason: queue.reason,
    waitingSince: queue.since,
    ...(queue.ahead !== undefined ? { sessionsAhead: queue.ahead } : {}),
    note: RUNNER_QUEUE_NOTE,
  };
}

export const RUNNER_QUEUE_NOTE = 'The session waits for free memory on its runner. Its prompt is kept, and it starts by itself as soon as there is room. '
  + 'Do not send the prompt again, interrupt the session or poll it.';

/** True when `updates` would change the runner binding of a session currently bound to `current`. */
export function changesRunnerBinding(currentMetadata: unknown, updates: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(updates, RUNNER_METADATA_KEY)) return false;
  return readRunnerIdFromMetadata(currentMetadata) !== readRunnerIdFromMetadata(updates);
}

/**
 * Guard for renderer/IPC metadata writes:
 * - `runnerSync`, `runnerQueue` and `runnerHosted` are main-owned and always dropped;
 * - `runner` may change only while the session has no provider conversation.
 * Returns the metadata to write; throws when the runner change is refused.
 */
export function guardRunnerMetadataUpdate(
  current: { metadata?: unknown; providerSessionId?: string | null },
  updates: Record<string, unknown>,
): Record<string, unknown> {
  let next = updates;
  for (const key of [RUNNER_SYNC_METADATA_KEY, RUNNER_QUEUE_METADATA_KEY, RUNNER_HOSTED_METADATA_KEY]) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    next = { ...next };
    delete next[key];
  }
  if (current.providerSessionId && changesRunnerBinding(current.metadata, next)) {
    throw new Error('The runner of a session cannot change after its first turn. Start a new session instead.');
  }
  // Its first turn failed: the next one decides again who drives the session.
  if (asObject(current.metadata)?.[RUNNER_HOSTED_METADATA_KEY] && changesRunnerBinding(current.metadata, next)) return { ...next, [RUNNER_HOSTED_METADATA_KEY]: null };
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
  return readRunnerIdFromMetadata(currentMetadata) ? { [RUNNER_METADATA_KEY]: null, [RUNNER_HOSTED_METADATA_KEY]: null } : null;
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
