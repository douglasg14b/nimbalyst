/**
 * Runner sessions: a Claude Agent session whose CLI runs in a microVM on a
 * runner, reached through the control server (packages/runner). The SDK query
 * stays here; only the process moves.
 *
 * A session is a runner session when its metadata says `runner: { runnerId }`
 * (see runnerMetadata.ts). Such a session never falls back to local: every
 * failure before the CLI starts fails the turn.
 *
 * The desktop owns the state, the runner is a cache. This service decides when
 * something moves; transfer/ decides how (packages/runner/docs/TRANSFER.md):
 * - turn start: send the project's commits, `session.ensure`, and when the
 *   runner rebuilt the session, restore its conversation before the CLI starts;
 * - turn end: collect the conversation, the session branch and the checkpoint,
 *   then `session.kitConfirmed`;
 * - a turn that lost its CLI while this computer was away: the same, and the
 *   messages it missed go to the transcript;
 * - archive/delete: `session.purge`, retried on the next start when it fails.
 *
 * Prebuilt environments (protocol rev 4): every ensure names the session's
 * dev-container config (`repo.envKey`), so the control server can clone the
 * session from a prebuilt base. Picking a runner for a new session
 * (`prepareEnvironment`) and a turn that changed the dev container both send
 * `env.observe`, so a base is built before the next session needs it.
 *
 * Pure apart from the injected deps; `runnerRegistration.ts` supplies the real ones.
 */

import {
  DEFAULT_ENV_ALLOWLIST,
  createRunnerSpawner,
  type ControlClient,
  type RunnerProcess,
} from '@nimbalyst/runner/client';
import {
  withGithubCredentialHelper,
  type ControlBaseRecord,
  type ControlBaseState,
  type ControlEvent,
  type ControlRpcMethods,
  type ControlRunnerRecord,
  type ControlSessionRecord,
} from '@nimbalyst/runner/protocol';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type {
  RunnerExecution,
  RunnerExecutionContext,
  RunnerRecovery,
} from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import type { BlockingUsageLimit } from '@nimbalyst/runtime/ai/server/providers/claudeCode/usageLimit';
import { runnerMcpServers } from './runnerMcpProxy';
import {
  LOCAL_RUNNER_ID,
  RUNNER_SYNC_METADATA_KEY,
  readRunnerIdFromMetadata,
  readRunnerSyncState,
  runnerBranchName,
  type RunnerSyncState,
} from './runnerMetadata';
import { runnerRefs, type RunnerGit } from './runnerGit';
import type { RunnerKitStore } from './runnerKitStore';
import { missedMessages } from './missedMessages';
import { RunnerStartProgress, SETUP_PROGRESS_EVENT } from './runnerStartProgress';
import { ClaudeConfigSync, isSessionStopped, type ClaudeConfigSource } from './claudeConfig';
import { claudeTokenProblem, type RunnerSettings } from './runnerSettings';
import { RunnerTransfer } from './transfer';
import type { ProjectTarget } from './transfer/project';

export interface RunnerLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The parts of `ControlClient` this service uses; tests pass a fake. */
export type RunnerControlPort = Pick<ControlClient, 'connect' | 'close' | 'on' | 'controlRpc' | 'rpc' | 'openProcess' | 'listRunners'>;

export interface RunnerSessionRecord {
  id: string;
  title?: string | null;
  metadata?: Record<string, unknown> | null;
  /** The Claude conversation id; set once the session has run a turn. */
  providerSessionId?: string | null;
  /** The project path. */
  workspacePath: string;
  /** Set when the session lives in a local worktree; its HEAD is the base then. */
  worktreePath?: string | null;
}

export interface RunnerSessionPort {
  get(sessionId: string): Promise<RunnerSessionRecord | null>;
  /** Shallow-merge top-level metadata keys. */
  mergeMetadata(sessionId: string, patch: Record<string, unknown>): Promise<void>;
  /** The Claude message ids (uuids) already in the session's transcript. */
  storedMessageIds(sessionId: string): Promise<Set<string>>;
  /** The workflow phase (kanban column) of each of these sessions that is on this computer. */
  phases(sessionIds: string[]): Promise<Map<string, string | null>>;
}

export interface PendingPurge {
  sessionId: string;
  reason: string;
  /** The session's runner; entries from before local runners have none and go to the remote control server. */
  runnerId?: string;
}

/** A control server to connect to. */
export interface ControlTarget {
  url: string;
  token: string;
}

/**
 * Which control server a runner is reached through: the one in Settings >
 * Runners, or the local runner's own (LOCAL_RUNNER_ID).
 */
export type RunnerConnection = 'remote' | 'local';
const RUNNER_CONNECTIONS: readonly RunnerConnection[] = ['remote', 'local'];

/** The local runner (local/localRunner.ts), as this service needs it. */
export interface LocalRunnerPort {
  /** Where its control server listens; null when it is not set up, or stopped and `start` is false. `start` starts it. */
  target(options: { start: boolean }): Promise<ControlTarget | null>;
  isSetUp(): Promise<boolean>;
}

export interface RunnerServiceDeps {
  settings: { get(): RunnerSettings };
  createClient: () => RunnerControlPort;
  sessions: RunnerSessionPort;
  git: RunnerGit;
  kits: RunnerKitStore;
  pendingPurges: { load(): PendingPurge[]; save(list: PendingPurge[]): void };
  /** Where this computer keeps what it last sent of the Claude config (transfer/config.ts). */
  configDir: () => string;
  /** Scratch directory for bundles. */
  tempDir: () => string;
  /** The `env` block of the user's Claude settings (~/.claude/settings.json). */
  claudeSettingsEnv: () => Promise<Record<string, string>>;
  /** The user's Claude config to copy into a session; none when absent or null. */
  claudeConfig?: (session: RunnerSessionRecord) => Promise<ClaudeConfigSource | null>;
  log: RunnerLog;
  /** How long turn-end sync waits for the CLI to exit before copying anyway. */
  exitWaitMs?: number;
  /** How long the first connection to the control server may take. */
  connectTimeoutMs?: number;
  /** How often a start's progress is read; tests shorten it. */
  startProgressPoll?: { firstPollMs: number; pollMs: number };
  /** Clock for the environment-observe dedupe; tests move it. */
  now?: () => number;
  /** Refuses a new runner session while the runner token's Claude usage limit is reached (runnerUsageGate.ts). */
  usageGate?: {
    check(token: string): Promise<BlockingUsageLimit | null>;
    remember(token: string, limit: BlockingUsageLimit): void;
  };
  /** The local runner; without it, LOCAL_RUNNER_ID is an ordinary remote runner id. */
  local?: LocalRunnerPort;
}

/**
 * Session metadata: the prompt of a first turn refused at the usage limit. A
 * usage-limit resume sends it again instead of "Continue", since no Claude
 * conversation exists yet. Cleared when a start goes ahead.
 */
export const RUNNER_REFUSED_PROMPT_METADATA_KEY = 'runnerUsageRefusedPrompt';

/** "5-hour limit, resets at 14:20" style wording for the refusal. */
function usageLimitWording(limit: BlockingUsageLimit): string {
  const name = limit.limitType === 'five_hour' ? '5-hour' : limit.limitType === 'seven_day' ? 'weekly' : limit.limitType;
  const reset = limit.resetsAtMs != null ? `, resets ${new Date(limit.resetsAtMs).toLocaleString()}` : '';
  return `${name} limit${reset}`;
}

export interface RunnerStateSnapshot {
  configured: boolean;
  runners: ControlRunnerRecord[];
  sessions: ControlSessionRecord[];
  /** Prebuilt environments, newest first, deleted ones left out. Empty when the control server predates rev 4. */
  bases: ControlBaseRecord[];
  /** Set when a control server could not be read (every one that failed, joined). */
  error?: string;
  /** The same errors per connection, for Settings > Runners. */
  connectionErrors?: Partial<Record<RunnerConnection, string>>;
  /** ISO time of this snapshot. */
  at: string;
}

const DEFAULT_EXIT_WAIT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/**
 * session.ensure on a new environment may wait up to 30 minutes for its prebuild,
 * then create the session cold with another 30 (devcontainer up, clone).
 */
const ENSURE_TIMEOUT_MS = 65 * 60_000;
/** One read of a start's progress; short, since the last one is waited for before the turn goes on. */
const START_PROGRESS_TIMEOUT_MS = 5000;
/** A runner pick for the same runner, repo, environment and HEAD within this window observes nothing new. */
const PREPARE_DEDUPE_MS = 5 * 60_000;
/** A turn that changed the dev container observes the new environment at most this often per runner and repo. */
const TURN_ENV_DEDUPE_MS = 60 * 60_000;

/**
 * What `prepareEnvironment` did. Never an exception: picking a runner must not
 * fail in the UI because the project is not a git repo or the runner is away.
 */
export type RunnerPrepareResult =
  | { status: 'observed'; envKey: string; base: { baseId: string; state: ControlBaseState } | null }
  | { status: 'recent'; envKey: string }
  | { status: 'not-configured' }
  | { status: 'not-git'; error: string }
  | { status: 'failed'; error: string };

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/** A runner id as a ref component and channel session id ([A-Za-z0-9_-], at most 50 chars). */
function runnerKey(runnerId: string): string {
  return runnerId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 50) || 'runner';
}

/** The synthetic record of a local runner that is set up but stopped: it starts on the next turn. */
function stoppedLocalRunner(): ControlRunnerRecord {
  return { runnerId: LOCAL_RUNNER_ID, name: 'Local runner', online: false, lastSeenAt: new Date(0).toISOString(), nimBytes: 0, budgetBytes: 0 };
}

export class RunnerService {
  /** One control server connection per kind, keyed by URL and token so a change reconnects. */
  private readonly clients = new Map<RunnerConnection, { ready: Promise<RunnerControlPort>; key: string }>();
  /** The last good snapshot per connection, kept when a refresh cannot read it. */
  private readonly lastStates = new Map<RunnerConnection, Pick<RunnerStateSnapshot, 'runners' | 'sessions' | 'bases'>>();
  /** The latest query per session, for reinitialize() after a gap. */
  private readonly queries = new Map<string, Query>();
  /** Copies the user's Claude config into sessions; see claudeConfig/. */
  private readonly claudeConfig: ClaudeConfigSync;
  /** The latest CLI process per session; turn-end sync waits for its exit. */
  private readonly processes = new Map<string, RunnerProcess>();
  /** How the latest CLI process of a session was lost; none while it runs or after it exited by itself. */
  private readonly lost = new Map<string, { code?: string; opened: boolean }>();
  /** Sessions whose turn is being retried because their VM had stopped; a CLI that starts clears it. */
  private readonly retried = new Set<string>();
  /** Turn-end sync in flight per session; the next turn waits for it. */
  private readonly pendingSync = new Map<string, Promise<void>>();
  private readonly stateListeners = new Set<(state: RunnerStateSnapshot) => void>();
  private lastState: RunnerStateSnapshot | null = null;
  /** env.observe dedupe: key -> time of the last successful observe. */
  private readonly observedAt = new Map<string, number>();
  /** env.observe dedupe: key -> the observe in flight. */
  private readonly observing = new Map<string, Promise<RunnerPrepareResult>>();
  /** Everything that moves between this computer and a runner. */
  private readonly transfer: RunnerTransfer;

  constructor(private readonly deps: RunnerServiceDeps) {
    this.transfer = new RunnerTransfer({
      git: deps.git, kits: deps.kits, configDir: deps.configDir, tempDir: deps.tempDir, log: deps.log,
    });
    this.claudeConfig = new ClaudeConfigSync({
      source: deps.claudeConfig, settingsEnv: deps.claudeSettingsEnv, log: deps.log,
      rememberNotices: (sessionId, value) => deps.sessions.mergeMetadata(sessionId, value),
    });
  }

  // ---------------------------------------------------------------- turns

  /** The runner-execution loader: null keeps the session local; a rejection fails the turn. */
  async resolve(ctx: RunnerExecutionContext): Promise<RunnerExecution | null> {
    const session = await this.deps.sessions.get(ctx.sessionId);
    const runnerId = readRunnerIdFromMetadata(session?.metadata);
    if (!session || !runnerId) return null;
    try {
      return await this.startTurn(session, runnerId, ctx);
    } catch (error) {
      this.deps.log.error(`[runner] session ${ctx.sessionId} could not start on runner ${runnerId}: ${message(error)}`);
      throw error;
    }
  }

  private async startTurn(first: RunnerSessionRecord, runnerId: string, ctx: RunnerExecutionContext): Promise<RunnerExecution> {
    const sessionId = first.id;
    // The previous turn's copy-back must finish first: a rebuild needs its kit.
    const pending = this.pendingSync.get(sessionId);
    if (pending) await pending.catch(() => {});
    // Re-read after the sync: it moved the checkpoint and kitSeq.
    const session = pending ? (await this.deps.sessions.get(sessionId)) ?? first : first;

    const settings = this.deps.settings.get();
    if (!settings.claudeToken) {
      throw new Error('This is a runner session, but no Claude token for runner sessions is saved. Add it in Settings > Runners.');
    }
    const claudeToken = settings.claudeToken;
    // The last gate before the token reaches a runner; it also covers tokens saved before saving refused API keys.
    const tokenProblem = claudeTokenProblem(claudeToken);
    if (tokenProblem) throw new Error(`The Claude token for runner sessions was refused. ${tokenProblem} Fix it in Settings > Runners.`);
    // A new session only (a fork's first turn included): a follow-up turn in its own running conversation is not checked.
    const newSession = !ctx.resumesConversation || !session.providerSessionId;
    if (newSession && !settings.githubToken) {
      throw new Error('This is a new runner session, but no GitHub token for runner sessions is saved, or its token file cannot be read. Add it in Settings > Runners.');
    }
    if (newSession && this.deps.usageGate) {
      const limit = await this.deps.usageGate.check(claudeToken);
      if (limit) {
        if (ctx.prompt) await this.deps.sessions.mergeMetadata(sessionId, { [RUNNER_REFUSED_PROMPT_METADATA_KEY]: ctx.prompt });
        throw Object.assign(
          new Error(`Claude usage limit reached (${usageLimitWording(limit)}). The runner session was not started.`),
          { usageLimit: limit },
        );
      }
      if (session.metadata?.[RUNNER_REFUSED_PROMPT_METADATA_KEY] != null) {
        await this.deps.sessions.mergeMetadata(sessionId, { [RUNNER_REFUSED_PROMPT_METADATA_KEY]: null });
      }
    }
    // A stopped local runner is started here.
    const client = await this.clientForConnection(this.connectionOf(runnerId), { start: true });
    const repoCwd = session.worktreePath || session.workspacePath;
    const repo = await this.prepareRepo(session, repoCwd);
    const envKey = await this.envKeyOrNull(repoCwd, repo.baseSha, sessionId);

    const target: ProjectTarget = {
      ...await this.projectTarget(client, runnerId, sessionId, repoCwd, repo.repoId),
      ...(ctx.onProgress ? { report: ctx.onProgress } : {}),
    };
    await this.transfer.sendProject(target, repo);

    // Working in the session again: a purge left over from an earlier archive must not run later.
    if (this.deps.pendingPurges.load().some((entry) => entry.sessionId === sessionId)) this.setPending(sessionId, null);

    // A new environment's prebuild can take up to 30 minutes, then a cold create up to 30 more.
    const progress = ctx.onProgress && new RunnerStartProgress(sessionId, {
      events: (id) => client.controlRpc('state.events', { sessionId: id, limit: 50 }, { timeoutMs: START_PROGRESS_TIMEOUT_MS }),
      report: ctx.onProgress,
      onError: (error) => this.deps.log.warn(`[runner] session ${sessionId}: cannot read the progress of its start: ${message(error)}`),
      ...this.deps.startProgressPoll,
    });
    const ensureParams = {
      sessionId,
      runnerId,
      repo: {
        repoId: repo.repoId,
        baseSha: repo.baseSha,
        branch: repo.branch,
        ...(repo.sync.checkpointSha ? { checkpointSha: repo.sync.checkpointSha } : {}),
        ...(envKey ? { envKey } : {}),
      },
    };
    const setUp = async () => {
      const ensured = await this.ensureSession(target, ensureParams, ctx.resumesConversation, progress);
      // After the conversation, which replaces the home's projects/ folder (memory included).
      const config = await this.claudeConfig.sync({
        runnerId,
        session,
        rebuilt: ensured.rebuilt === true,
        environment: { featuresMissing: ensured.session.featuresMissing, featuresFailed: ensured.session.featuresFailed },
        send: (copy) => this.transfer.sendConfig(target, copy),
      });
      return { ensured, config };
    };
    const { ensured, config: { plugins, settingsEnvNames, notices } } = await setUp().catch((error: unknown) => {
      if (!isSessionStopped(error)) throw error;
      this.deps.log.warn(`[runner] session ${sessionId}: ${message(error)}; starting it again`);
      return setUp().catch((again: unknown) => {
        throw isSessionStopped(again) ? new Error(`Runner ${runnerId} could not start this session: its VM stopped during setup, twice.`) : again;
      });
    });

    const cwd = ensured.session.workspaceDir;
    const extraEnv = await this.cliEnv(repoCwd, settings.claudeToken, settings.githubToken);
    this.deps.log.info(
      `[runner] session ${sessionId} -> runner ${runnerId} cwd ${cwd}${ensured.rebuilt ? ' (rebuilt)' : ''}`
      + `, GitHub origin ${extraEnv.NIM_GIT_ORIGIN ?? 'none'}, GitHub token ${settings.githubToken ? 'set' : 'not set'}`
      + `, Claude settings env ${settingsEnvNames.length ? settingsEnvNames.join(' ') : 'none'}`,
    );
    this.notifyStateSoon();

    let recovering = false;
    const spawner = createRunnerSpawner({
      client: client as ControlClient,
      runnerId,
      sessionId,
      envAllowlist: [...DEFAULT_ENV_ALLOWLIST, ...settingsEnvNames],
      extraEnv,
      cwd,
      onProcess: (process) => this.watchProcess(sessionId, process),
    });
    return {
      cwd,
      spawnClaudeCodeProcess: spawner,
      describe: `runner ${runnerId}`,
      mcpServers: runnerMcpServers,
      plugins: plugins.map((path) => ({ type: 'local' as const, path })),
      ...(notices.length ? { notices } : {}),
      onQuery: (query) => { this.queries.set(sessionId, query); },
      recover: async ({ claudeSessionId }) => {
        const lost = this.lost.get(sessionId);
        // The VM stopped between session.ensure and the CLI's start (this computer slept): a retry starts it. Once.
        if (lost && !lost.opened) {
          if (lost.code !== 'not_found' || this.retried.delete(sessionId)) return null;
          this.retried.add(sessionId);
          return { kind: 'retry' };
        }
        if (lost?.code !== 'process_gone' || !claudeSessionId || target.transferVersion < 1) return null;
        recovering = true;
        return this.recoverTurn(target, ensureParams, claudeSessionId);
      },
      // A recovery has copied the state back already.
      onTurnEnd: () => { if (!recovering) this.scheduleTurnEndSync(target, envKey); },
      onUsageLimit: (limit) => this.deps.usageGate?.remember(claudeToken, limit),
    };
  }

  /** The session is running on its runner, with its conversation. */
  private async ensureSession(
    target: ProjectTarget, params: ControlRpcMethods['session.ensure']['params'], resumesConversation: boolean, progress?: RunnerStartProgress,
  ): Promise<ControlRpcMethods['session.ensure']['result']> {
    const { client, runnerId, sessionId } = target;
    const ensured = await client.controlRpc('session.ensure', params, { timeoutMs: ENSURE_TIMEOUT_MS }).catch((error: unknown) => {
      // The whole reason (dev container setup output included) becomes the session's transcript error.
      progress?.stop();
      throw Object.assign(new Error(`Runner ${runnerId} could not start this session: ${message(error)}`), { code: (error as { code?: unknown }).code });
    });
    await progress?.finish();
    if (ensured.session.fromBase) {
      this.deps.log.info(`[runner] session ${sessionId} was cloned from prebuilt environment ${ensured.session.fromBase} (${params.repo?.envKey}) on runner ${runnerId}`);
    }
    if (ensured.rebuilt) {
      if (await this.transfer.hasConversation(sessionId)) {
        this.deps.log.info(`[runner] session ${sessionId} was rebuilt on runner ${runnerId}; restoring its conversation`);
        await this.transfer.restoreConversation(target);
      } else if (resumesConversation) {
        throw new Error(
          `Runner ${runnerId} no longer had this session and this desktop holds no copy of its conversation, so it cannot be resumed. Start a new session.`,
        );
      }
    }
    return ensured;
  }

  /**
   * The prompt of this session's first turn when the usage limit refused it, for
   * the usage-limit resume. Null once the session has a conversation or no longer
   * runs on a runner: "Continue" is right for it then.
   */
  async refusedStartPrompt(sessionId: string): Promise<string | null> {
    const session = await this.deps.sessions.get(sessionId);
    if (!session || session.providerSessionId || !readRunnerIdFromMetadata(session.metadata)) return null;
    const value = session.metadata?.[RUNNER_REFUSED_PROMPT_METADATA_KEY];
    return typeof value === 'string' && value ? value : null;
  }

  /**
   * The runner CLI's environment beyond the SDK's allowlisted variables:
   * - the user's commit identity (a clone on the runner has no git config);
   * - NIM_GIT_ORIGIN, the https URL of the repo's GitHub origin, which the
   *   runner adds as `origin` to a workspace that has none;
   * - with a GitHub token: GH_TOKEN (the GitHub CLI reads it) and a git
   *   credential helper for github.com that answers with it;
   * - the Claude token.
   */
  private async cliEnv(repoCwd: string, claudeToken: string, githubToken: string | null): Promise<Record<string, string>> {
    let env: Record<string, string> = { ...(await this.deps.git.commitIdentityEnv(repoCwd)) };
    const origin = await this.deps.git.githubOrigin(repoCwd);
    if (origin) env.NIM_GIT_ORIGIN = origin;
    if (githubToken) env = { ...withGithubCredentialHelper(env), GH_TOKEN: githubToken };
    return { ...env, CLAUDE_CODE_OAUTH_TOKEN: claudeToken };
  }

  /** The envKey at a commit; null (logged) when git cannot tell, so the session starts without a base. */
  private async envKeyOrNull(repoCwd: string, sha: string, label: string): Promise<string | null> {
    try {
      return await this.deps.git.envKey(repoCwd, sha);
    } catch (error) {
      this.deps.log.warn(`[runner] ${label}: cannot read the dev-container config at ${sha}: ${message(error)}`);
      return null;
    }
  }

  /** Branch, base and repo identity; fixed on the first turn and persisted. */
  private async prepareRepo(session: RunnerSessionRecord, repoCwd: string): Promise<{
    repoId: string; baseSha: string; branch: string; sync: RunnerSyncState;
  }> {
    const { git } = this.deps;
    let repoId: string;
    try {
      repoId = await git.repoId(repoCwd);
    } catch (error) {
      throw new Error(`Runner sessions need a git repository with at least one commit (${message(error)}).`);
    }
    const stored = readRunnerSyncState(session.metadata);
    const branch = stored.branch ?? runnerBranchName(session.id, session.title);
    const baseSha = stored.baseSha ?? await git.headSha(repoCwd);
    const sync: RunnerSyncState = { ...stored, branch, baseSha };
    if (stored.branch !== branch || stored.baseSha !== baseSha) {
      await this.deps.sessions.mergeMetadata(session.id, { [RUNNER_SYNC_METADATA_KEY]: sync });
    }
    const baseRef = runnerRefs.base(session.id);
    if (await git.resolveRef(repoCwd, baseRef) !== baseSha) await git.updateRef(repoCwd, baseRef, baseSha);
    return { repoId, baseSha, branch, sync };
  }

  /** What transfers of this project to this runner need to know. `sessionId` may only name the channel. */
  private async projectTarget(client: RunnerControlPort, runnerId: string, sessionId: string, repoCwd: string, repoId: string): Promise<ProjectTarget> {
    // The local runner is on this computer's own link: fetching from GitHub would use it more, not less.
    const url = this.connectionOf(runnerId) === 'local' ? undefined : await this.deps.git.githubOrigin(repoCwd);
    return {
      client, runnerId, sessionId, repoCwd, repoId,
      transferVersion: await this.transfer.versionOf(client, runnerId),
      ...(url ? { github: { url, token: this.deps.settings.get().githubToken } } : {}),
    };
  }

  // ---------------------------------------------------------------- prebuilt environments

  /**
   * A runner was picked for a new session in this project: send the runner the
   * history it lacks for the project's HEAD and observe that commit's
   * environment, so the control server prebuilds it before the first message.
   * Repeated picks within a few minutes observe once. Never throws.
   */
  async prepareEnvironment(workspacePath: string, runnerId: string): Promise<RunnerPrepareResult> {
    if (!(await this.isConfigured(this.connectionOf(runnerId)))) return { status: 'not-configured' };
    const { git, log } = this.deps;
    let repoId: string;
    let head: string;
    let envKey: string;
    try {
      repoId = await git.repoId(workspacePath);
      head = await git.headSha(workspacePath);
      envKey = await git.envKey(workspacePath, head);
    } catch (error) {
      log.info(`[runner] not preparing runner ${runnerId} for ${workspacePath}: not a git repository with commits (${message(error)})`);
      return { status: 'not-git', error: message(error) };
    }
    const key = `prepare\n${runnerId}\n${repoId}\n${envKey}\n${head}`;
    return this.observeOnce(key, PREPARE_DEDUPE_MS, envKey, async () => {
      // Picking the local runner for a session starts it, so its prebuild can begin.
      const client = await this.clientForConnection(this.connectionOf(runnerId), { start: true });
      const ref = runnerRefs.prepare(runnerKey(runnerId));
      // Git bundles named refs only; this one also keeps HEAD's history alive in the mirror.
      if (await git.resolveRef(workspacePath, ref) !== head) await git.updateRef(workspacePath, ref, head);
      await this.transfer.sendCommit(
        await this.projectTarget(client, runnerId, `prepare-${runnerKey(runnerId)}`, workspacePath, repoId),
        { ref, sha: head },
      );
      const { base } = await client.controlRpc('env.observe', { runnerId, repoId, envKey, commit: head });
      log.info(`[runner] runner ${runnerId} prepared for ${envKey} at ${head.slice(0, 12)}: ${base ? `base ${base.baseId} ${base.state}` : 'no prebuilt environment'}`);
      this.notifyStateSoon();
      return { status: 'observed', envKey, base: base ? { baseId: base.baseId, state: base.state } : null };
    });
  }

  /**
   * After a turn: when the session branch's dev-container config is no longer
   * the one the session started with (the agent changed it), send the branch
   * to the mirror and observe the new environment, so the next session on it is
   * fast. Logged, never thrown.
   */
  private async observeChangedEnvironment(
    target: ProjectTarget, sessionEnvKey: string | null, sync: RunnerSyncState, branchHead: string | undefined,
  ): Promise<void> {
    const { client, runnerId, sessionId, repoCwd, repoId } = target;
    if (!sessionEnvKey || !branchHead || !sync.branch) return;
    const repo = { baseSha: sync.baseSha ?? branchHead, branch: sync.branch };
    const envKey = await this.envKeyOrNull(repoCwd, branchHead, `session ${sessionId}`);
    if (!envKey || envKey === sessionEnvKey) return;
    const key = `turn\n${runnerId}\n${repoId}\n${envKey}`;
    await this.observeOnce(key, TURN_ENV_DEDUPE_MS, envKey, async () => {
      await this.transfer.sendProject({ ...target, report: undefined }, repo); // the turn is over: nobody waits for this
      const { base } = await client.controlRpc('env.observe', { runnerId, repoId, envKey, commit: branchHead });
      this.deps.log.info(`[runner] session ${sessionId} changed its dev container (${sessionEnvKey} -> ${envKey}); observed it on runner ${runnerId}: ${base ? `base ${base.baseId} ${base.state}` : 'no prebuilt environment'}`);
      this.notifyStateSoon();
      return { status: 'observed', envKey, base: base ? { baseId: base.baseId, state: base.state } : null };
    });
  }

  /** Run `observe` once per key per window; concurrent callers share the call. Failures are not remembered. */
  private observeOnce(
    key: string, windowMs: number, envKey: string, observe: () => Promise<RunnerPrepareResult>,
  ): Promise<RunnerPrepareResult> {
    const now = this.deps.now ?? Date.now;
    const inFlight = this.observing.get(key);
    if (inFlight) return inFlight;
    const last = this.observedAt.get(key);
    if (last !== undefined && now() - last < windowMs) return Promise.resolve({ status: 'recent', envKey });
    const run = observe().then(
      (result) => {
        this.observedAt.set(key, now());
        return result;
      },
      (error): RunnerPrepareResult => {
        this.deps.log.warn(`[runner] observing environment ${envKey} failed: ${message(error)}`);
        return { status: 'failed', error: message(error) };
      },
    ).finally(() => this.observing.delete(key));
    this.observing.set(key, run);
    return run;
  }

  private scheduleTurnEndSync(target: ProjectTarget, envKey: string | null): void {
    void this.trackSync(target, this.syncAfterTurn(target, envKey));
  }

  /** Makes the next turn wait for `work`. Resolves to null when it fails, which is logged. Call it synchronously, so the next turn's resolve() cannot slip past. */
  private trackSync<T>({ runnerId, sessionId }: ProjectTarget, work: Promise<T>): Promise<T | null> {
    const run = work.catch((error) => {
      this.deps.log.error(`[runner] session ${sessionId}: copying state back from runner ${runnerId} failed; the runner keeps it until the next turn: ${message(error)}`);
      return null;
    });
    const settled = run.then(() => {});
    this.pendingSync.set(sessionId, settled);
    void settled.finally(() => {
      if (this.pendingSync.get(sessionId) === settled) this.pendingSync.delete(sessionId);
      this.notifyStateSoon();
    });
    return run;
  }

  /**
   * The CLI ended on the runner while this computer was disconnected (it slept
   * past the runner's limit): start the VM again, collect the turn's state, and
   * find the messages that never arrived. Null when that fails.
   */
  private recoverTurn(
    target: ProjectTarget, ensureParams: ControlRpcMethods['session.ensure']['params'], claudeSessionId: string,
  ): Promise<RunnerRecovery | null> {
    const { sessionId, runnerId } = target;
    return this.trackSync(target, (async (): Promise<RunnerRecovery | null> => {
      this.deps.log.info(`[runner] session ${sessionId}: its CLI on runner ${runnerId} ended while disconnected; copying back what it did`);
      const { rebuilt } = await this.ensureSession({ ...target, report: undefined }, ensureParams, true);
      if (rebuilt) return null; // the runner lost the turn; it has the last saved conversation again
      await this.saveTurn(target);
      const conversation = await this.transfer.readConversation(sessionId, claudeSessionId);
      if (conversation === null) return null;
      const missed = missedMessages(conversation, await this.deps.sessions.storedMessageIds(sessionId));
      this.deps.log.info(`[runner] session ${sessionId}: recovered ${missed.chunks.length} message(s); the turn ${missed.finished ? 'had finished' : 'was cut off'}`);
      return { kind: 'recovered', ...missed };
    })());
  }

  /** Test hook: resolves when the session's turn-end sync (if any) is done. */
  whenSynced(sessionId: string): Promise<void> {
    return this.pendingSync.get(sessionId) ?? Promise.resolve();
  }

  private async syncAfterTurn(target: ProjectTarget, envKey: string | null): Promise<void> {
    const { sync, runnerBranchHead } = await this.saveTurn(target);
    // After the confirm, so a failure here never costs the turn its copy-back.
    try {
      await this.observeChangedEnvironment(target, envKey, sync, runnerBranchHead);
    } catch (error) {
      this.deps.log.warn(`[runner] session ${target.sessionId}: checking its dev container after the turn failed: ${message(error)}`);
    }
  }

  /**
   * Collect the turn's state, then kitConfirmed. Any failure confirms nothing,
   * so the runner never evicts state this desktop does not hold.
   */
  private async saveTurn(target: ProjectTarget): Promise<{ sync: RunnerSyncState; runnerBranchHead?: string }> {
    const { client, sessionId } = target;
    await this.waitForCliExit(sessionId);
    const sync = readRunnerSyncState((await this.deps.sessions.get(sessionId))?.metadata);
    const { branchSha, checkpointSha, runnerBranchHead, uncommitted, conversationBytes } = await this.transfer.collect(target, sync);
    const kitSeq = (sync.kitSeq ?? 0) + 1;
    await client.controlRpc('session.kitConfirmed', { sessionId, kitSeq, ...(checkpointSha ? { checkpointSha } : {}) });
    await this.deps.sessions.mergeMetadata(sessionId, {
      [RUNNER_SYNC_METADATA_KEY]: { ...sync, kitSeq, branchSha, checkpointSha, uncommitted },
    });
    this.deps.log.info(`[runner] session ${sessionId}: kit ${kitSeq} stored (${conversationBytes} bytes received), ${sync.branch} at ${branchSha ?? sync.baseSha}, checkpoint ${checkpointSha ?? 'none'}${uncommitted ? ' (uncommitted changes)' : ''}`);
    return { sync, runnerBranchHead };
  }

  private waitForCliExit(sessionId: string): Promise<void> {
    const process = this.processes.get(sessionId);
    if (!process || process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
    const waitMs = this.deps.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.deps.log.warn(`[runner] session ${sessionId}: CLI still running ${waitMs} ms after the turn; copying state anyway`);
        done();
      }, waitMs);
      const done = () => {
        clearTimeout(timer);
        process.off('exit', done);
        process.off('error', done);
        resolve();
      };
      process.once('exit', done);
      process.once('error', done);
    });
  }

  private watchProcess(sessionId: string, process: RunnerProcess): void {
    const { log } = this.deps;
    this.processes.set(sessionId, process);
    this.lost.delete(sessionId);
    let opened = false;
    process.on('opened', (o) => {
      opened = true;
      this.retried.delete(sessionId);
      log.info(`[runner] session ${sessionId} process ${o.processId} opened`);
    });
    process.on('detached', (d) => log.warn(`[runner] session ${sessionId} detached (${d.reason})`));
    process.on('reattached', (r) => log.info(`[runner] session ${sessionId} reattached, replayed ${r.replayedBytes} bytes`));
    process.on('error', (error) => {
      if (this.processes.get(sessionId) === process) {
        this.lost.set(sessionId, { code: (error as { code?: string }).code, opened });
        this.processes.delete(sessionId); // no exit will follow: turn-end sync must not wait for one
      }
      log.error(`[runner] session ${sessionId} process error: ${error.message}`);
    });
    process.on('exit', (code, signal) => log.info(`[runner] session ${sessionId} process exited code=${code} signal=${signal}`));
    process.on('gap', (gap) => {
      // Looked up at event time: the query is created after the process.
      const query = this.queries.get(sessionId);
      log.warn(`[runner] session ${sessionId} output gap (expected offset ${gap.expectedOffset}, resumed at ${gap.replayFromOffset}); reinitializing`);
      if (typeof query?.reinitialize !== 'function') return;
      query.reinitialize().then(
        () => log.info(`[runner] session ${sessionId} reinitialized`),
        (error) => log.error(`[runner] session ${sessionId} reinitialize failed: ${message(error)}`),
      );
    });
  }

  // ---------------------------------------------------------------- purge

  /**
   * Archive or delete in Nimbalyst: free the runner's copy now. Never throws;
   * failures are kept and retried by `retryPendingPurges` on the next start.
   */
  async purgeSessions(sessions: Array<{ id: string; metadata?: unknown }>, reason: string): Promise<void> {
    for (const session of sessions) {
      const runnerId = readRunnerIdFromMetadata(session.metadata);
      if (runnerId) await this.purgeOne(session.id, reason, runnerId);
    }
  }

  async retryPendingPurges(): Promise<void> {
    const pending = this.deps.pendingPurges.load();
    if (pending.length === 0) return;
    this.deps.log.info(`[runner] retrying ${pending.length} runner purge(s)`);
    for (const entry of pending) await this.purgeOne(entry.sessionId, entry.reason, entry.runnerId);
  }

  /** Purge by session id, reading each binding first (archive paths that only hold ids). Never throws. */
  async purgeSessionIds(sessionIds: string[], reason: string): Promise<void> {
    try {
      const sessions: Array<{ id: string; metadata?: unknown }> = [];
      for (const id of sessionIds) {
        const session = await this.deps.sessions.get(id);
        if (session) sessions.push(session);
      }
      await this.purgeSessions(sessions, reason);
    } catch (error) {
      this.deps.log.error(`[runner] purge (${reason}) of ${sessionIds.length} session(s) failed: ${message(error)}`);
    }
  }

  /** Called when a runner session is being archived or deleted, before its purge (port forwards end there). */
  onPurge(listener: (sessionId: string) => void): () => void {
    this.purgeListeners.add(listener);
    return () => { this.purgeListeners.delete(listener); };
  }

  private readonly purgeListeners = new Set<(sessionId: string) => void>();

  private async purgeOne(sessionId: string, reason: string, runnerId?: string): Promise<void> {
    for (const listener of this.purgeListeners) {
      try {
        listener(sessionId);
      } catch (error) {
        this.deps.log.warn(`[runner] session ${sessionId}: purge listener failed: ${message(error)}`);
      }
    }
    // Recorded first, so quitting mid-purge still retries it on the next start.
    this.setPending(sessionId, reason, runnerId);
    // Archiving right after a turn: let the copy-back finish before the runner drops the session.
    await this.pendingSync.get(sessionId)?.catch(() => {});
    try {
      // Entries from before local runners name no runner: the remote control server.
      const client = await this.clientForConnection(runnerId ? this.connectionOf(runnerId) : 'remote', { start: true });
      await client.controlRpc('session.purge', { sessionId, reason });
      this.setPending(sessionId, null);
      this.deps.log.info(`[runner] session ${sessionId} purged on its runner (${reason})`);
      this.notifyStateSoon();
    } catch (error) {
      if ((error as { code?: string })?.code === 'not_found') {
        this.setPending(sessionId, null);
        return;
      }
      this.deps.log.error(`[runner] session ${sessionId}: purge (${reason}) failed, will retry on next start: ${message(error)}`);
    }
  }

  /**
   * The local runner was removed with its data: its sessions' pending purges
   * have nothing left to free. (Removed keeping its data, they stay pending and
   * run once it is set up again on the same volumes.)
   */
  dropPendingPurges(runnerId: string): void {
    const list = this.deps.pendingPurges.load();
    const kept = list.filter((entry) => entry.runnerId !== runnerId);
    if (kept.length !== list.length) this.deps.pendingPurges.save(kept);
  }

  private setPending(sessionId: string, reason: string | null, runnerId?: string): void {
    const list = this.deps.pendingPurges.load().filter((entry) => entry.sessionId !== sessionId);
    if (reason) list.push({ sessionId, reason, ...(runnerId ? { runnerId } : {}) });
    this.deps.pendingPurges.save(list);
  }

  // ---------------------------------------------------------------- state

  /**
   * Read runners, sessions and prebuilt environments from every control server
   * set up: the remote one and the local runner's. A local runner that is
   * stopped shows as an offline runner (a turn on it starts it). Never throws;
   * a connection that cannot be read keeps its last snapshot and adds an error.
   */
  async refreshState(): Promise<RunnerStateSnapshot> {
    const at = new Date().toISOString();
    const snapshot: RunnerStateSnapshot = { configured: false, runners: [], sessions: [], bases: [], at };
    const errors: Partial<Record<RunnerConnection, string>> = {};
    for (const connection of RUNNER_CONNECTIONS) {
      if (!(await this.isConfigured(connection))) {
        this.lastStates.delete(connection);
        continue;
      }
      snapshot.configured = true;
      let part = this.lastStates.get(connection) ?? { runners: [], sessions: [], bases: [] };
      try {
        part = await this.readState(connection);
        this.lastStates.set(connection, part);
        void this.reportCompleted(connection, part.sessions);
      } catch (error) {
        errors[connection] = message(error);
      }
      snapshot.runners.push(...part.runners);
      snapshot.sessions.push(...part.sessions);
      snapshot.bases.push(...part.bases);
    }
    if (errors.remote || errors.local) {
      snapshot.connectionErrors = errors;
      snapshot.error = [errors.remote, errors.local && `Local runner: ${errors.local}`].filter(Boolean).join('; ');
    }
    this.lastState = snapshot;
    for (const listener of this.stateListeners) listener(snapshot);
    return snapshot;
  }

  private async readState(connection: RunnerConnection): Promise<Pick<RunnerStateSnapshot, 'runners' | 'sessions' | 'bases'>> {
    let client: RunnerControlPort;
    try {
      client = await this.clientForConnection(connection, { start: false });
    } catch (error) {
      if ((error as { code?: string }).code === 'local_stopped') return { runners: [stoppedLocalRunner()], sessions: [], bases: [] };
      throw error;
    }
    const [runners, sessions, bases] = await Promise.all([
      client.controlRpc('state.runners', {}),
      client.controlRpc('state.sessions', {}),
      // A control server before rev 4 has no bases and rejects the method.
      client.controlRpc('state.bases', {}).catch((): ControlBaseRecord[] => []),
    ]);
    return { runners, sessions, bases: (bases ?? []).filter((b) => b.state !== 'deleted') };
  }

  /**
   * Tell the control server which of its sessions are marked complete here, so
   * its disk budget frees those first. Compared on every state read instead of
   * sent when the phase changes: that also covers a change made while the
   * control server was away. Never throws; the next read tries again.
   */
  private async reportCompleted(connection: RunnerConnection, records: ControlSessionRecord[]): Promise<void> {
    // Without `completed` the control server predates the method. An evicted or purged session holds nothing to free.
    const held = records.filter((r) => r.completed !== undefined && r.state !== 'evicted' && r.state !== 'purged');
    if (held.length === 0) return;
    try {
      const phases = await this.deps.sessions.phases(held.map((r) => r.sessionId));
      // A session missing here belongs to another computer that uses the same control server.
      const changed = held.filter((r) => phases.has(r.sessionId) && (phases.get(r.sessionId) === 'complete') !== r.completed);
      if (changed.length === 0) return;
      const client = await this.clientForConnection(connection, { start: false });
      for (const { sessionId, completed } of changed) await client.controlRpc('session.setCompleted', { sessionId, completed: !completed });
    } catch (error) {
      this.deps.log.warn(`[runner] cannot tell the control server which sessions are complete: ${message(error)}`);
    }
  }

  getLastState(): RunnerStateSnapshot | null {
    return this.lastState;
  }

  /** A session's events from its runner's control server; without a session, the newest from every control server running. */
  async getEvents(params: { sessionId?: string; limit?: number }): Promise<ControlEvent[]> {
    if (params.sessionId) {
      const runnerId = readRunnerIdFromMetadata((await this.deps.sessions.get(params.sessionId))?.metadata);
      const client = await this.clientForConnection(runnerId ? this.connectionOf(runnerId) : 'remote', { start: false });
      return client.controlRpc('state.events', params);
    }
    // Like refreshState: each control server on its own; a stopped local runner has no new events.
    const events: ControlEvent[] = [];
    const errors: unknown[] = [];
    let read = 0;
    for (const connection of RUNNER_CONNECTIONS) {
      if (!(await this.isConfigured(connection))) continue;
      try {
        const client = await this.clientForConnection(connection, { start: false });
        // A build's steps would push everything else out of the list; the session's transcript has them.
        const latest = await client.controlRpc('state.events', { ...params, ...(params.limit ? { limit: params.limit * 4 } : {}) });
        events.push(...latest.filter((event) => event.kind !== SETUP_PROGRESS_EVENT));
        read += 1;
      } catch (error) {
        if ((error as { code?: string }).code !== 'local_stopped') errors.push(error);
      }
    }
    if (read === 0) throw errors[0] ?? new Error('No control server is set up for runner sessions, and the local runner is not set up.');
    events.sort((a, b) => b.at.localeCompare(a.at));
    return params.limit ? events.slice(0, params.limit) : events;
  }

  onState(listener: (state: RunnerStateSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private notifyStateSoon(): void {
    if (this.stateListeners.size === 0 || this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      void this.refreshState();
    }, 500);
  }

  // ---------------------------------------------------------------- connection

  /** Drop a connection (both by default) so the next call reconnects with the current settings. */
  async resetConnection(connection?: RunnerConnection): Promise<void> {
    for (const name of connection ? [connection] : RUNNER_CONNECTIONS) {
      const entry = this.clients.get(name);
      this.clients.delete(name);
      if (entry) await entry.ready.then((client) => client.close()).catch(() => {});
    }
  }

  /** The control server client a runner is reached through, connecting if needed (port forwards use it). */
  connectedClient(runnerId: string): Promise<RunnerControlPort> {
    return this.clientForConnection(this.connectionOf(runnerId), { start: false });
  }

  private connectionOf(runnerId: string): RunnerConnection {
    return runnerId === LOCAL_RUNNER_ID && this.deps.local ? 'local' : 'remote';
  }

  private async isConfigured(connection: RunnerConnection): Promise<boolean> {
    if (connection === 'local') return this.deps.local ? this.deps.local.isSetUp().catch(() => false) : false;
    const settings = this.deps.settings.get();
    return !!settings.controlUrl && !!settings.clientToken;
  }

  private remoteTarget(): ControlTarget {
    const settings = this.deps.settings.get();
    if (!settings.controlUrl || !settings.clientToken) {
      throw new Error('No control server is set up for runner sessions. Add its URL and client token in Settings > Runners.');
    }
    return { url: settings.controlUrl, token: settings.clientToken };
  }

  /**
   * With `start`, a stopped local runner is started first. A local runner that
   * cannot be used rejects with code `local_stopped` or `local_not_set_up`.
   */
  private async clientForConnection(connection: RunnerConnection, options: { start: boolean }): Promise<RunnerControlPort> {
    if (connection === 'remote') return this.connect('remote', this.remoteTarget());
    const target = await this.deps.local!.target(options);
    if (!target) {
      const setUp = await this.deps.local!.isSetUp();
      throw Object.assign(
        new Error(setUp
          ? 'The local runner is stopped. Start it in Settings > Runners.'
          : 'The local runner is not set up on this computer. Set it up in Settings > Runners.'),
        { code: setUp ? 'local_stopped' : 'local_not_set_up' },
      );
    }
    return this.connect('local', target);
  }

  private connect(connection: RunnerConnection, target: ControlTarget): Promise<RunnerControlPort> {
    const key = `${target.url}\n${target.token}`;
    const existing = this.clients.get(connection);
    if (existing && existing.key === key) return existing.ready;
    if (existing) void this.resetConnection(connection);

    const label = connection === 'local' ? `the local runner's control server (${target.url})` : `the control server at ${target.url}`;
    const client = this.deps.createClient();
    client.on('connected', () => this.deps.log.info(`[runner] connected to ${label}`));
    client.on('disconnected', () => this.deps.log.warn(`[runner] disconnected from ${label}`));
    // The client retries an unreachable server forever; a turn must fail instead of hanging.
    const timeoutMs = this.deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = Promise.race([
      client.connect(target.url, target.token),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Cannot reach ${label} (no answer within ${Math.round(timeoutMs / 1000)} s).`)),
          timeoutMs,
        );
      }),
    ]).then(() => client).finally(() => clearTimeout(timer));
    this.clients.set(connection, { ready, key });
    ready.catch((error) => {
      if (this.clients.get(connection)?.ready === ready) this.clients.delete(connection);
      this.deps.log.error(`[runner] cannot reach ${label}: ${message(error)}`);
      void client.close().catch(() => {});
    });
    return ready;
  }
}
