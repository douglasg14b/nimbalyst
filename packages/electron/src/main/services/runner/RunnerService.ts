/**
 * Runner sessions: a Claude Agent session whose CLI runs in a microVM on a
 * runner, reached through the control server (packages/runner). The SDK query
 * stays here; only the process moves.
 *
 * A session is a runner session when its metadata says `runner: { runnerId }`
 * (see runnerMetadata.ts). Such a session never falls back to local: every
 * failure before the CLI starts fails the turn.
 *
 * The desktop owns the state, the runner is a cache. When a turn ends, the runner
 * saves the session's work in one file and keeps that until this computer has
 * it, so no turn waits for a copy. This service decides when something moves;
 * transfer/ decides how (packages/runner/docs/TRANSFER.md):
 * - whenever a state read shows saves this computer lacks, they are fetched, the
 *   session whose turn just ended first (saveQueue.ts), then `session.copied`;
 * - turn start: send the project's commits, `session.ensure`, and when the
 *   runner rebuilt the session, restore its conversation before the CLI starts.
 *   A session whose disks the runner has freed has its save fetched before that;
 * - a turn whose CLI is gone because its VM went down while this computer was
 *   away: its save is fetched and the messages it missed go to the transcript;
 * - a turn that a restart of the runner cut off ends the same way, without an
 *   error, and is continued once the runner is back (interruptedTurns.ts);
 * - archive/delete: `session.purge`, retried whenever this computer or the runner is
 *   connected again, until the runner has done it.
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
  createRunnerSpawner,
  type ControlClient,
  type RunnerProcess,
} from '@nimbalyst/runner/client';
import * as fs from 'fs';
import {
  DEFAULT_ENV_ALLOWLIST,
  MISSING_SAVE_EXIT,
  withTokens,
  type ControlBaseRecord,
  type ControlBaseState,
  type ControlEvent,
  type ControlRpcMethods,
  type ControlRunnerRecord,
  type ControlSessionRecord,
  type RunnerInfo,
  type SessionUsage,
} from '@nimbalyst/runner/protocol';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type {
  RunnerExecution,
  RunnerExecutionContext,
  RunnerRecovery,
  RunnerTurnProgress,
} from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';
import type { BlockingUsageLimit } from '@nimbalyst/runtime/ai/server/providers/claudeCode/usageLimit';
import { runnerMcpServers } from './runnerMcpProxy';
import {
  LOCAL_RUNNER_ID,
  RUNNER_SYNC_METADATA_KEY,
  readRunnerIdFromMetadata,
  readRunnerQueue,
  readRunnerSyncState,
  runnerBranchName,
  type RunnerSyncState,
} from './runnerMetadata';
import { runnerRefs, type RunnerGit } from './runnerGit';
import type { RunnerKitStore } from './runnerKitStore';
import { missedMessages } from './missedMessages';
import { InterruptedTurns, RESTARTED_NOTICE, isCutOff } from './interruptedTurns';
import { QueuedStart, type RunnerQueueNews } from './runnerQueue';
import { RunnerStartProgress, SETUP_PROGRESS_EVENT, WAITING_FOR_RESTART, type RunnerStartProgressDeps } from './runnerStartProgress';
import { ClaudeConfigSync, isSessionStopped, type ClaudeConfigSource } from './claudeConfig';
import { claudeTokenProblem, type RunnerSettings } from './runnerSettings';
import { SaveQueue, type SaveJob, type SaveQueueDeps } from './saveQueue';
import { RunnerTransfer, type TransferTarget } from './transfer';
import { formatBytes } from './transfer/channel';
import type { ProjectTarget } from './transfer/project';
import { KeyedQueue } from './transfer/queue';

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
  isArchived?: boolean;
}

export interface RunnerSessionPort {
  get(sessionId: string): Promise<RunnerSessionRecord | null>;
  /** Shallow-merge top-level metadata keys. */
  mergeMetadata(sessionId: string, patch: Record<string, unknown>): Promise<void>;
  /** The Claude message ids (uuids) already in the session's transcript. */
  storedMessageIds(sessionId: string): Promise<Set<string>>;
  /** The workflow phase (kanban column) of each of these sessions that is on this computer. */
  phases(sessionIds: string[]): Promise<Map<string, string | null>>;
  /** Brings the session's token totals up to what its complete Claude logs show. */
  countLogs(sessionId: string, logs: string[]): Promise<void>;
  /** Adds a line to the session's transcript while its turn runs. */
  addNotice(sessionId: string, text: string): Promise<void>;
  /** The app has a turn of the session running. */
  isRunning(sessionId: string): boolean;
  /** Queues a prompt of Nimbalyst's own for the session. */
  sendPrompt(sessionId: string, prompt: string): Promise<void>;
}

/** deleted: nothing of the session is kept. */
export type PurgeListener = (sessionId: string, deleted: boolean) => void | Promise<void>;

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
  /** Where the logs of runner sessions are written as plain files (`~/.claude/projects`). */
  logsDir: () => string;
  /** The `env` block of the user's Claude settings (~/.claude/settings.json). */
  claudeSettingsEnv: () => Promise<Record<string, string>>;
  /** The user's Claude config to copy into a session; none when absent or null. */
  claudeConfig?: (session: RunnerSessionRecord) => Promise<ClaudeConfigSource | null>;
  log: RunnerLog;
  /** How long after a turn the CLI may take to exit. */
  exitWaitMs?: number;
  /** How a turn's end is watched until the runner has saved it; tests shorten it. */
  saveWait?: { pollMs: number; turnEndMs: number; recoverMs: number };
  /** See SaveQueueDeps and ResumeDeps; tests shorten them. */
  retryPauseMs?: SaveQueueDeps['pauseMs'];
  resumePausesMs?: readonly number[];
  /** How long the first connection to the control server may take. */
  connectTimeoutMs?: number;
  /** How often a start's progress is read; tests shorten it. */
  startProgressPoll?: { firstPollMs: number; pollMs: number };
  /** A session has waited in a runner's memory queue for a while, or got in after that. */
  onQueueNews?: (news: RunnerQueueNews) => void;
  isQuitting?: () => boolean;
  /** Pauses around the memory queue; tests shorten them. */
  queueTiming?: { announceAfterMs: number; retryPauseMs: number };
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

/** A session that is up on its runner, and what a turn in it needs. */
export interface PreparedSession {
  client: RunnerControlPort;
  target: ProjectTarget;
  cwd: string;
  /** Folders of the extension plugins in the session. */
  plugins: string[];
  /** Problems of the setup that do not stop the turn. */
  notices: string[];
  settingsEnvNames: string[];
  /** Without the tokens. */
  cliEnv: Record<string, string>;
  claudeToken: string;
  githubToken: string | null;
}

export interface CopyError {
  message: string;
  /** ISO time of the failed try. */
  at: string;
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
  /** Session -> why the last try to copy its save to this computer failed. It is tried again. */
  copyErrors?: Record<string, CopyError>;
  /** ISO time of this snapshot. */
  at: string;
}

const DEFAULT_EXIT_WAIT_MS = 15_000;
/** What git says of a bundle whose base commits are not here. */
const LACKS_COMMITS = /prerequisite commits/i;
/** Why a CLI could not start although a new session.ensure can help: its VM had stopped, or the runner is about to restart. */
const RETRY_CODES = new Set<string | undefined>(['not_found', 'restarting']);
/** What a session that is in the runner's memory queue waits out, besides `queued` itself: the connection or the runner is away for a while. */
const QUEUED_RETRY_CODES = new Set<string | undefined>(['disconnected', 'runner_offline', 'restarting', 'timeout', 'save_pending']);
const QUEUED_RETRY_PAUSE_MS = 10_000;
/** The runner may have to start the session's VM and copy everything it holds. */
const SAVE_TIMEOUT_MS = 35 * 60_000;
/**
 * A save takes seconds, or minutes when the runner has to start the session's VM
 * for it. After a turn, the regular state reads take over from there. A turn
 * that lost its CLI has only this wait to get its messages. A runner that
 * restarts is given as long to come back.
 */
const SAVE_WAIT = { pollMs: 500, turnEndMs: 2 * 60_000, recoverMs: 5 * 60_000 };
const SAVE_POLL_MAX_MS = 10_000;
/** The purge reason of a deleted session (purgeSessions): nothing of it is kept, on either side. */
const DELETED = 'deleted';
/** Archiving, freeing or deleting a session. An archive waits for the runner to save it first. */
const REMOVE_TIMEOUT_MS = 10 * 60_000;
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

type RecordWithSave = ControlSessionRecord & Required<Pick<ControlSessionRecord, 'save'>>;

/** The runner holds a save of the session that this computer lacks. */
function lacksSave(record: ControlSessionRecord | null | undefined): record is RecordWithSave {
  return !!record?.save && (record.copiedTurn ?? 0) < record.save.turn;
}

/** The runner holds nothing of the session but perhaps its save. A failed one without bytes was lost. */
function hasNoDisks({ state, bytes }: ControlSessionRecord): boolean {
  return state === 'evicted' || state === 'purged' || (state === 'failed' && bytes.ws + bytes.home + bytes.docker === 0);
}

const PAUSED_NOTICE = "Paused: the runner's storage is full. It continues when there is space.";
const CONTINUED_NOTICE = 'The runner has space again. This session continues.';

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
  /** The latest CLI process per session. */
  private readonly processes = new Map<string, RunnerProcess>();
  /** How the latest CLI process of a session was lost; none while it runs or after it exited by itself. */
  private readonly lost = new Map<string, { code?: string; opened: boolean }>();
  /** Sessions whose turn is being retried (RETRY_CODES); a CLI that starts clears it. */
  private readonly retried = new Set<string>();
  private readonly interrupted: InterruptedTurns;
  /** Per session, the end of its last turn until its save was tried to fetch; see whenSynced. */
  private readonly turnEnds = new Map<string, Promise<void>>();
  /** The saves this computer lacks. */
  private readonly saves: SaveQueue;
  private readonly saveListeners = new Set<(session: ControlSessionRecord) => void>();
  /** Session -> the save for which a complete one was asked. */
  private readonly fullSaveAsked = new Map<string, string>();
  /** One copy at a time per session: the queue's and a turn start's can meet. */
  private readonly copies = new KeyedQueue();
  /** Session -> the save last copied. A state read from before that must not fetch it again. */
  private readonly copied = new Map<string, string>();
  /** Session -> the last failed copy, of the save it names. */
  private readonly copyErrors = new Map<string, CopyError & { saveId: string }>();
  /** Sessions whose transcript says they are paused. */
  private readonly paused = new Set<string>();
  /** Purges in flight, by session. */
  private readonly purging = new Map<string, Promise<void>>();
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
      git: deps.git, kits: deps.kits, configDir: deps.configDir, tempDir: deps.tempDir, logsDir: deps.logsDir, log: deps.log, pausesMs: deps.resumePausesMs,
    });
    this.interrupted = new InterruptedTurns({
      sessions: deps.sessions, readConversation: (...ids) => this.transfer.readConversation(...ids), log: deps.log,
    });
    this.saves = new SaveQueue({
      fetch: (job) => this.fetchSave(job),
      onError: ({ sessionId, runnerId, save }, error, retryInMs) => {
        this.copyErrors.set(sessionId, { saveId: save.saveId, message: message(error), at: new Date().toISOString() });
        deps.log.warn(
          `[runner] session ${sessionId}: turn ${save.turn} could not be copied from runner ${runnerId}, which keeps it; next try in ${Math.round(retryInMs / 1000)} s: ${message(error)}`,
        );
      },
      pauseMs: deps.retryPauseMs,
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
    return this.starting(session, runnerId, ctx, (queue) => this.startTurn(session, runnerId, ctx, queue));
  }

  /**
   * For a session its runner's turn host drives: brings it up there, with its conversation and the user's Claude config.
   * waitsForLimit: at the usage limit the runner keeps the prompt, and goes on when it is over.
   */
  async prepareHosted(ctx: RunnerExecutionContext, { waitsForLimit = false }: { waitsForLimit?: boolean } = {}): Promise<PreparedSession> {
    const session = await this.deps.sessions.get(ctx.sessionId);
    const runnerId = readRunnerIdFromMetadata(session?.metadata);
    if (!session || !runnerId) throw new Error(`Session ${ctx.sessionId} is not a runner session.`);
    return this.starting(session, runnerId, ctx, (queue) => this.prepareSession(session, runnerId, ctx, queue, { waitsForLimit }));
  }

  /** Reports what a start waits for that the runner began by itself, until the returned function is called. */
  followStart(sessionId: string, runnerId: string, report: (text: string) => void): () => void {
    const progress = new RunnerStartProgress(sessionId, this.startProgress(sessionId, async () => this.connectedClient(runnerId), report));
    return () => progress.stop();
  }

  private startProgress(sessionId: string, client: () => Promise<RunnerControlPort>, report: (text: string) => void): RunnerStartProgressDeps {
    return {
      events: async (id) => (await client()).controlRpc('state.events', { sessionId: id, limit: 50 }, { timeoutMs: START_PROGRESS_TIMEOUT_MS }),
      report,
      onError: (error) => this.deps.log.warn(`[runner] session ${sessionId}: cannot read the progress of its start: ${message(error)}`),
      ...this.deps.startProgressPoll,
    };
  }

  private async starting<T>(session: RunnerSessionRecord, runnerId: string, ctx: RunnerExecutionContext, start: (queue: QueuedStart) => Promise<T>): Promise<T> {
    const queue = new QueuedStart(ctx.sessionId, runnerId, ctx.prompt, readRunnerQueue(session.metadata), {
      mergeMetadata: (id, patch) => this.deps.sessions.mergeMetadata(id, patch),
      announce: this.deps.onQueueNews,
      isQuitting: this.deps.isQuitting,
      warn: (text) => this.deps.log.warn(text),
      announceAfterMs: this.deps.queueTiming?.announceAfterMs,
    });
    try {
      return await start(queue);
    } catch (error) {
      if (ctx.signal?.aborted) this.deps.log.info(`[runner] session ${ctx.sessionId}: its start on runner ${runnerId} was stopped`);
      else this.deps.log.error(`[runner] session ${ctx.sessionId} could not start on runner ${runnerId}: ${message(error)}`);
      throw error;
    } finally {
      // However it ended, also before it reached the queue: a session that is not waiting must not say so.
      await queue.end();
    }
  }

  private async startTurn(session: RunnerSessionRecord, runnerId: string, ctx: RunnerExecutionContext, queue: QueuedStart): Promise<RunnerExecution> {
    const { client, target, cwd, plugins, notices, settingsEnvNames, cliEnv, claudeToken, githubToken } = await this.prepareSession(session, runnerId, ctx, queue);
    const sessionId = session.id;
    const spawner = createRunnerSpawner({
      client: client as ControlClient,
      runnerId,
      sessionId,
      envAllowlist: [...DEFAULT_ENV_ALLOWLIST, ...settingsEnvNames],
      extraEnv: withTokens(cliEnv, claudeToken, githubToken),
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
      recover: async ({ claudeSessionId, progress }) => {
        const lost = this.lost.get(sessionId);
        // The VM stopped between session.ensure and the CLI's start (this computer slept): a retry starts it. Once.
        if (lost && !lost.opened) {
          if (!RETRY_CODES.has(lost.code) || this.retried.delete(sessionId)) return null;
          this.retried.add(sessionId);
          return { kind: 'retry' };
        }
        const record = await this.sessionRecord(client, runnerId, sessionId).catch((error: unknown) => {
          this.deps.log.warn(`[runner] session ${sessionId}: cannot tell whether a restart of runner ${runnerId} ended its turn: ${message(error)}`);
          return null;
        });
        // Turns of the local runner are not continued (noteState).
        if (isCutOff(record) && this.connectionOf(runnerId) === 'remote') return this.endCutOffTurn(target, claudeSessionId, record.turn, progress);
        if (lost?.code !== 'process_gone' || !claudeSessionId) return null;
        return this.recoverTurn(target, claudeSessionId);
      },
      onStop: () => this.interrupted.noteStopped(sessionId),
      onTurnEnd: () => this.turnEnded(client, runnerId, sessionId),
      onUsageLimit: (limit) => this.deps.usageGate?.remember(claudeToken, limit),
    };
  }

  /** Sends the project's commits and brings the session up on the runner: a new one, a stopped one, or one that has to be rebuilt. */
  private async prepareSession(session: RunnerSessionRecord, runnerId: string, ctx: RunnerExecutionContext, queue: QueuedStart, { waitsForLimit = false }: { waitsForLimit?: boolean } = {}): Promise<PreparedSession> {
    const sessionId = session.id;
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
    if (newSession && !waitsForLimit && this.deps.usageGate) {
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
    // session.ensure waits for a restart too, but the project's commits go to the runner before it.
    await this.waitForRestart(client, runnerId, ctx.onProgress);
    await this.assertUpToDate(client, runnerId);
    const repoCwd = session.worktreePath || session.workspacePath;
    let repo = await this.prepareRepo(await this.withItsCommits(client, runnerId, session, repoCwd), repoCwd);
    const envKey = await this.envKeyOrNull(repoCwd, repo.baseSha, sessionId);

    const target: ProjectTarget = {
      ...await this.projectTarget(client, runnerId, sessionId, repoCwd, repo.repoId),
      ...(ctx.onProgress ? { report: ctx.onProgress } : {}),
    };
    await this.transfer.sendProject(target, repo);

    // Working in the session again: a purge left over from an earlier archive must not run later.
    if (this.isPurgePending(sessionId)) this.setPending(sessionId, null);

    let started = false;
    // A new environment's prebuild can take up to 30 minutes, then a cold create up to 30 more.
    const progress = ctx.onProgress && new RunnerStartProgress(sessionId, {
      ...this.startProgress(sessionId, async () => client, ctx.onProgress),
      onQueue: (place) => {
        if (started) return;
        if (place) queue.enter(place);
        else queue.gotIn();
      },
    });
    const setUp = async () => {
      started = false;
      // Right before the start, since the runner may free the session during a long upload, or while it is queued.
      if (await this.fetchFreedSession(target)) {
        repo = await this.prepareRepo((await this.deps.sessions.get(sessionId)) ?? session, repoCwd);
        await this.transfer.sendProject(target, repo);
      }
      const ensured = await this.ensureSession(target, {
        sessionId,
        runnerId,
        repo: {
          repoId: repo.repoId,
          baseSha: repo.baseSha,
          branch: repo.branch,
          ...(repo.sync.checkpointSha ? { checkpointSha: repo.sync.checkpointSha } : {}),
          ...(envKey ? { envKey } : {}),
        },
        ...(queue.since ? { waitingSince: queue.since } : {}),
      }, ctx.resumesConversation, () => {
        started = true;
        queue.started();
        ctx.signal?.throwIfAborted();
        return progress?.finish();
      });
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
    /** setUp, again and again while the session is in the runner's memory queue. */
    const setUpWhenItFits = async (): ReturnType<typeof setUp> => {
      for (;;) {
        try {
          return await setUp();
        } catch (error) {
          const { code, reason } = error as { code?: string; reason?: string };
          if (ctx.signal?.aborted || started) throw error;
          if (code === 'queued') {
            // Its progress says more, but may not have been read yet.
            if (!queue.since) queue.enter({ reason: reason ?? message(error) });
          } else if (!queue.since || !QUEUED_RETRY_CODES.has(code)) {
            throw error;
          } else {
            this.deps.log.warn(`[runner] session ${sessionId} is queued on runner ${runnerId}; asking again: ${message(error)}`);
            await new Promise((resolve) => setTimeout(resolve, this.deps.queueTiming?.retryPauseMs ?? QUEUED_RETRY_PAUSE_MS));
          }
          ctx.signal?.throwIfAborted();
        }
      }
    };
    const { ensured, config: { plugins, settingsEnvNames, notices } } = await this.unlessStopped(ctx.signal, setUpWhenItFits().catch((error: unknown) => {
      if (!isSessionStopped(error)) throw error;
      this.deps.log.warn(`[runner] session ${sessionId}: ${message(error)}; starting it again`);
      return setUpWhenItFits().catch((again: unknown) => {
        throw isSessionStopped(again) ? new Error(`Runner ${runnerId} could not start this session: its VM stopped during setup, twice.`) : again;
      });
    })).catch((error: unknown) => {
      if (ctx.signal?.aborted && !started) this.cancelStart(client, sessionId);
      throw error;
    }).finally(() => progress?.stop());

    const cwd = ensured.session.workspaceDir;
    const cliEnv = await this.cliEnv(repoCwd);
    this.deps.log.info(
      `[runner] session ${sessionId} -> runner ${runnerId} cwd ${cwd}${ensured.rebuilt ? ' (rebuilt)' : ''}`
      + `, GitHub origin ${cliEnv.NIM_GIT_ORIGIN ?? 'none'}, GitHub token ${settings.githubToken ? 'set' : 'not set'}`
      + `, Claude settings env ${settingsEnvNames.length ? settingsEnvNames.join(' ') : 'none'}`,
    );
    this.notifyStateSoon();
    return { client, target, cwd, plugins, notices, settingsEnvNames, cliEnv, claudeToken, githubToken: settings.githubToken };
  }

  /** What `work` gives, unless the turn is stopped first; `work` then ends on its own. */
  private async unlessStopped<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
    if (!signal) return work;
    let onAbort = (): void => {};
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** A stopped session leaves the runner's memory queue. One that is not in it, or an older control server: nothing to do. */
  private cancelStart(client: RunnerControlPort, sessionId: string): void {
    client.controlRpc('session.cancelStart', { sessionId }).catch((error: unknown) => {
      this.deps.log.info(`[runner] session ${sessionId}: its start could not be cancelled: ${message(error)}`);
    });
  }

  /** The session is running on its runner, with its conversation. */
  private async ensureSession(
    target: ProjectTarget, params: ControlRpcMethods['session.ensure']['params'], resumesConversation: boolean, onStarted: () => Promise<void> | undefined,
  ): Promise<ControlRpcMethods['session.ensure']['result']> {
    const { client, runnerId, sessionId } = target;
    const ensured = await client.controlRpc('session.ensure', params, { timeoutMs: ENSURE_TIMEOUT_MS }).catch((error: unknown) => {
      // The whole reason (dev container setup output included) becomes the session's transcript error.
      throw Object.assign(new Error(`Runner ${runnerId} could not start this session: ${message(error)}`), { code: (error as { code?: unknown }).code, reason: message(error) });
    });
    await onStarted();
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
   *   runner adds as `origin` to a workspace that has none.
   * withTokens adds the rest: the Claude token and, with a GitHub token, GH_TOKEN and a
   * git credential helper for github.com that answers with it.
   */
  async cliEnv(repoCwd: string): Promise<Record<string, string>> {
    const env: Record<string, string> = { ...(await this.deps.git.commitIdentityEnv(repoCwd)) };
    const origin = await this.deps.git.githubOrigin(repoCwd);
    if (origin) env.NIM_GIT_ORIGIN = origin;
    return env;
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

  /** The session, once this project has the commit it starts at: one that was made on the runner may start at a commit that comes with its save. */
  private async withItsCommits(client: RunnerControlPort, runnerId: string, session: RunnerSessionRecord, repoCwd: string): Promise<RunnerSessionRecord> {
    const { git, sessions } = this.deps;
    const { baseSha } = readRunnerSyncState(session.metadata);
    if (!baseSha || await git.resolveRef(repoCwd, baseSha)) return session;
    const target = await this.projectTarget(client, runnerId, session.id, repoCwd, await git.repoId(repoCwd));
    const record = await this.waitForSave(client, runnerId, session.id, 'recoverMs');
    if (record) await this.copyMissing(target, record);
    if (!await git.resolveRef(repoCwd, baseSha)) {
      throw new Error(`The commits this session builds on are still on runner ${runnerId}${record?.saveError ? `, which could not save them: ${record.saveError}` : ''}. Send your message again in a moment.`);
    }
    return (await sessions.get(session.id)) ?? session;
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
      ...(url ? { github: { url, token: this.deps.settings.get().githubToken } } : {}),
    };
  }

  private async assertUpToDate(client: RunnerControlPort, runnerId: string): Promise<void> {
    const runner = (await client.listRunners()).find((r) => r.runnerId === runnerId);
    if (runner?.outdated) {
      throw new Error(`Runner ${runner.name || runnerId} runs another version than the control server. It updates itself once it is idle, or at once with Force update in Settings > Runners.`);
    }
  }

  /** Resolves when the runner is back from a restart, or did not come back in time. */
  private async waitForRestart(client: RunnerControlPort, runnerId: string, report?: (text: string) => void): Promise<void> {
    const { pollMs, recoverMs } = this.deps.saveWait ?? SAVE_WAIT;
    const until = Date.now() + recoverMs;
    for (let pause = pollMs, told = false; Date.now() < until; pause = Math.min(pause * 1.5, SAVE_POLL_MAX_MS)) {
      const runner = (await client.listRunners()).find((r) => r.runnerId === runnerId);
      if (!runner?.restarting) return;
      if (!told) report?.(WAITING_FOR_RESTART);
      told = true;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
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
      await this.assertUpToDate(client, runnerId);
      const ref = runnerRefs.prepare(runnerKey(runnerId));
      // Git bundles named refs only; this one also keeps HEAD's history alive in the mirror.
      if (await git.resolveRef(workspacePath, ref) !== head) await git.updateRef(workspacePath, ref, head);
      await this.transfer.sendCommit(
        await this.projectTarget(client, runnerId, `prepare-${runnerKey(runnerId)}`, workspacePath, repoId),
        { ref, sha: head },
      );
      const base = await this.observe(client, { runnerId, repoId, envKey, commit: head });
      log.info(`[runner] runner ${runnerId} prepared for ${envKey} at ${head.slice(0, 12)}: ${base ? `base ${base.baseId} ${base.state}` : 'no prebuilt environment'}`);
      return { status: 'observed', envKey, base: base ? { baseId: base.baseId, state: base.state } : null };
    });
  }

  /** `env.observe`, with the Claude config the runner holds of this computer, so that a prebuild includes it. */
  private async observe(client: RunnerControlPort, params: ControlRpcMethods['env.observe']['params']): Promise<ControlBaseRecord | null> {
    const config = await this.transfer.storedConfig(params.runnerId).catch((error: unknown) => {
      this.deps.log.warn(`[runner] cannot tell which Claude config runner ${params.runnerId} holds; prebuilding without it: ${message(error)}`);
      return null;
    });
    const { base } = await client.controlRpc('env.observe', { ...params, ...(config ? { config } : {}) });
    this.notifyStateSoon();
    return base;
  }

  /**
   * After a turn: when the session branch's dev-container config is not the one
   * the session started with (the agent changed it), send the branch to the
   * mirror and observe the new environment, so the next session on it is fast.
   */
  private async observeChangedEnvironment(
    target: ProjectTarget, sessionEnvKey: string | undefined, sync: RunnerSyncState, branchHead: string | undefined,
  ): Promise<void> {
    const { client, runnerId, sessionId, repoCwd, repoId } = target;
    if (!sessionEnvKey || !branchHead || !sync.branch) return;
    const repo = { baseSha: sync.baseSha ?? branchHead, branch: sync.branch };
    const envKey = await this.envKeyOrNull(repoCwd, branchHead, `session ${sessionId}`);
    if (!envKey || envKey === sessionEnvKey) return;
    const key = `turn\n${runnerId}\n${repoId}\n${envKey}`;
    await this.observeOnce(key, TURN_ENV_DEDUPE_MS, envKey, async () => {
      await this.transfer.sendProject(target, repo);
      const base = await this.observe(client, { runnerId, repoId, envKey, commit: branchHead });
      this.deps.log.info(`[runner] session ${sessionId} changed its dev container (${sessionEnvKey} -> ${envKey}); observed it on runner ${runnerId}: ${base ? `base ${base.baseId} ${base.state}` : 'no prebuilt environment'}`);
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

  // ---------------------------------------------------------------- saves

  /** Watches for the runner's save of the turn, to fetch it before the others. Never throws. */
  private turnEnded(client: RunnerControlPort, runnerId: string, sessionId: string): void {
    const end = (async () => {
      await this.waitForCliExit(sessionId);
      const record = await this.waitForSave(client, runnerId, sessionId, 'turnEndMs');
      if (lacksSave(record)) await this.saves.first({ sessionId, runnerId, save: record.save, envKey: record.envKey });
    })().catch((error: unknown) => {
      this.deps.log.warn(`[runner] session ${sessionId}: cannot tell whether runner ${runnerId} has saved the turn: ${message(error)}`);
    }).finally(() => {
      if (this.turnEnds.get(sessionId) === end) this.turnEnds.delete(sessionId);
      this.notifyStateSoon();
    });
    this.turnEnds.set(sessionId, end);
  }

  /** A turn that the runner's turn host drove has ended. limit: the usage limit that stopped it. */
  async hostedTurnEnded(sessionId: string, runnerId: string, limit?: BlockingUsageLimit): Promise<void> {
    const { claudeToken } = this.deps.settings.get();
    if (limit && claudeToken) this.deps.usageGate?.remember(claudeToken, limit);
    this.turnEnded(await this.connectedClient(runnerId), runnerId, sessionId);
  }

  /** Puts a file on the runner; its SHA-256, which names it there. */
  uploadFile(target: TransferTarget, file: string): Promise<string> {
    return this.transfer.uploadFile(target, file);
  }

  /** Resolves when the save of the session's last turn was tried to fetch, or did not come in time. */
  whenSynced(sessionId: string): Promise<void> {
    return this.turnEnds.get(sessionId) ?? Promise.resolve();
  }

  /**
   * Whether this computer has the work of the session's last ended turn, after
   * waiting up to `waitMs` for a copy under way. A child of the session starts
   * from what is here, and a turn does not wait for the one before to be copied.
   */
  async hasLastTurn(sessionId: string, waitMs: number): Promise<boolean> {
    const runnerId = readRunnerIdFromMetadata((await this.deps.sessions.get(sessionId))?.metadata);
    if (!runnerId) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.whenSynced(sessionId), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
    const client = await this.clientForConnection(this.connectionOf(runnerId), { start: false });
    const record = await this.sessionRecord(client, runnerId, sessionId);
    return !record || (record.copiedTurn ?? 0) >= (record.work === 'working' ? record.turn - 1 : record.turn);
  }

  private async sessionRecord(client: RunnerControlPort, runnerId: string, sessionId: string): Promise<ControlSessionRecord | null> {
    return (await client.controlRpc('state.sessions', { sessionId })).find((record) => record.runnerId === runnerId) ?? null;
  }

  /**
   * The session's record once its last turn is saved, or as it is when the time
   * is up. After a turn, one failed save ends the wait too: the runner tries
   * again by itself, and the state reads show when it has worked.
   */
  private async waitForSave(
    client: RunnerControlPort, runnerId: string, sessionId: string, limit: 'turnEndMs' | 'recoverMs',
  ): Promise<ControlSessionRecord | null> {
    const wait = this.deps.saveWait ?? SAVE_WAIT;
    const until = Date.now() + wait[limit];
    for (let pause = wait.pollMs; ; pause = Math.min(pause * 1.5, SAVE_POLL_MAX_MS)) {
      const record = await this.sessionRecord(client, runnerId, sessionId).catch((error: unknown) => {
        if (Date.now() + pause > until) throw error;
        return undefined; // the connection dropped: the next read waits for it
      });
      if (record !== undefined) {
        if (!record || (record.work !== 'working' && record.work !== 'unsaved') || hasNoDisks(record)) return record;
        if (Date.now() + pause > until || (limit === 'turnEndMs' && record.saveError)) {
          this.deps.log.warn(`[runner] session ${sessionId}: runner ${runnerId} has not saved the turn yet and keeps trying${record.saveError ? `: ${record.saveError}` : ''}`);
          return record;
        }
      }
      await this.savedOr(sessionId, pause);
    }
  }

  /** Resolves when the control server announces a save of the session, at the latest after `ms`. */
  private savedOr(sessionId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.saveListeners.delete(listener);
        resolve();
      };
      const listener = (session: ControlSessionRecord) => { if (session.sessionId === sessionId) done(); };
      const timer = setTimeout(done, ms);
      this.saveListeners.add(listener);
    });
  }

  /**
   * A restart of the runner ended the CLI. That is no error: a state read
   * continues the turn (InterruptedTurns), also when its messages cannot be had here.
   */
  private async endCutOffTurn(target: ProjectTarget, claudeSessionId: string | null, turn: number, progress: RunnerTurnProgress): Promise<RunnerRecovery> {
    const { sessionId } = target;
    if (progress === 'none' || !claudeSessionId) return { kind: 'retry' };
    const ended = { kind: 'recovered', chunks: [], finished: progress === 'answered', quiet: true } satisfies RunnerRecovery;
    if (progress === 'answered') return ended;
    this.interrupted.noteActive(sessionId, turn);
    this.addNotice(sessionId, RESTARTED_NOTICE);
    return { ...ended, ...await this.recoverTurn(target, claudeSessionId) };
  }

  /**
   * The CLI is gone, not just out of reach: its VM or the runner went down.
   * Fetches the runner's save of the turn and finds the messages that never
   * arrived. Null when there is none.
   */
  private async recoverTurn(target: ProjectTarget, claudeSessionId: string): Promise<Extract<RunnerRecovery, { kind: 'recovered' }> | null> {
    const { client, sessionId, runnerId } = target;
    try {
      this.deps.log.info(`[runner] session ${sessionId}: its CLI on runner ${runnerId} ended before the turn did; fetching what it did`);
      const record = await this.waitForSave(client, runnerId, sessionId, 'recoverMs');
      if (record?.work !== 'saved' && record?.work !== 'copied') return null;
      await this.waitForRestart(client, runnerId);
      await this.copyMissing(target, record);
      const conversation = await this.transfer.readConversation(sessionId, claudeSessionId);
      if (conversation === null) return null;
      const missed = missedMessages(conversation, await this.deps.sessions.storedMessageIds(sessionId));
      this.deps.log.info(`[runner] session ${sessionId}: recovered ${missed.chunks.length} message(s); the turn ${missed.finished ? 'had finished' : 'was cut off'}`);
      return { kind: 'recovered', ...missed };
    } catch (error) {
      this.deps.log.error(`[runner] session ${sessionId}: cannot recover its turn from runner ${runnerId}: ${message(error)}`);
      return null;
    }
  }

  /**
   * Before a start: when the runner has freed the session's disks, the save with
   * its last turn must be here first, because the start rebuilds the session from
   * this computer's copy. True when one was fetched.
   */
  private async fetchFreedSession(target: ProjectTarget): Promise<boolean> {
    const { client, runnerId, sessionId, report } = target;
    const record = await this.sessionRecord(client, runnerId, sessionId);
    if (!lacksSave(record) || !hasNoDisks(record)) return false;
    report?.(`Fetching the last turn's work from the runner (${formatBytes(record.save.bytes)}) before the session starts again.`);
    try {
      await this.copyMissing(target, record);
      return true;
    } catch (error) {
      throw new Error(`This session's last turn is saved on runner ${runnerId} and could not be fetched: ${message(error)}. What arrived is kept: send your message again to continue there.`);
    }
  }

  /** Copies the session's save now; when a newer one has replaced it, that one. */
  private async copyMissing(target: ProjectTarget, record: ControlSessionRecord): Promise<void> {
    if (!lacksSave(record)) return;
    try {
      await this.copySave(target, record.save);
    } catch (error) {
      if ((error as { exitCode?: unknown }).exitCode !== MISSING_SAVE_EXIT) throw error;
      const newer = await this.sessionRecord(target.client, target.runnerId, target.sessionId);
      if (!lacksSave(newer)) return;
      if (newer.save.saveId === record.save.saveId) throw error;
      await this.copySave(target, newer.save);
    }
  }

  /** The queue's work: a save into the project and the session's folder, then what follows from it. */
  private async fetchSave({ sessionId, runnerId, save, envKey }: SaveJob): Promise<void> {
    const session = await this.deps.sessions.get(sessionId);
    if (!session) return; // deleted since the state was read
    const client = await this.clientForConnection(this.connectionOf(runnerId), { start: false });
    // An archived worktree is gone, but its branches are the project's.
    const repoCwd = session.worktreePath && fs.existsSync(session.worktreePath) ? session.worktreePath : session.workspacePath;
    const target = await this.projectTarget(client, runnerId, sessionId, repoCwd, await this.deps.git.repoId(repoCwd));
    let copied;
    try {
      copied = await this.copySave(target, save);
    } catch (error) {
      // Replaced by a newer save: the state names that one, and the queue goes on with it.
      if ((error as { exitCode?: unknown }).exitCode === MISSING_SAVE_EXIT) await this.refreshState();
      else if (LACKS_COMMITS.test(message(error))) this.askForFullSave(client, sessionId, save.saveId);
      throw error;
    }
    if (!copied) return;
    try {
      await this.observeChangedEnvironment(target, envKey, copied.sync, copied.runnerBranchHead);
    } catch (error) {
      this.deps.log.warn(`[runner] session ${sessionId}: checking its dev container after the turn failed: ${message(error)}`);
    }
  }

  /** This computer no longer has a commit the save builds on, so it can never use it: the runner writes a complete one. Asked once per save, and not waited for: other saves are fetched meanwhile. */
  private askForFullSave(client: RunnerControlPort, sessionId: string, saveId: string): void {
    if (this.fullSaveAsked.get(sessionId) === saveId) return;
    this.fullSaveAsked.set(sessionId, saveId);
    this.deps.log.warn(`[runner] session ${sessionId}: this computer lacks commits its save builds on; asking the runner for a complete one`);
    client.controlRpc('session.save', { sessionId, full: true }, { timeoutMs: SAVE_TIMEOUT_MS }).catch((error: unknown) => {
      // The next try to fetch it asks again.
      if (this.fullSaveAsked.get(sessionId) === saveId) this.fullSaveAsked.delete(sessionId);
      this.deps.log.warn(`[runner] session ${sessionId}: the runner could not write a complete save: ${message(error)}`);
    });
  }

  /**
   * Fetches a save, keeps its contents, and tells the control server, which then
   * lets the runner delete it. Nothing is told before all of it is kept, and
   * doing it again after a crash in between changes nothing. Null when it was
   * copied already.
   */
  private copySave(target: ProjectTarget, save: NonNullable<ControlSessionRecord['save']>): Promise<{ sync: RunnerSyncState; runnerBranchHead?: string } | null> {
    const { client, sessionId, runnerId } = target;
    const readSync = async () => readRunnerSyncState((await this.deps.sessions.get(sessionId))?.metadata);
    return this.copies.run(sessionId, async () => {
      if (this.copied.get(sessionId) === save.saveId) return null;
      const { branchSha, checkpointSha, runnerBranchHead, uncommitted } = await this.transfer.receiveSave(target, await readSync(), save);
      // Read again: a turn may have started meanwhile.
      const sync = { ...await readSync(), branchSha, checkpointSha, uncommitted };
      await this.deps.sessions.mergeMetadata(sessionId, { [RUNNER_SYNC_METADATA_KEY]: sync });
      await client.controlRpc('session.copied', { sessionId, turn: save.turn, saveId: save.saveId, ...(checkpointSha ? { checkpointSha } : {}) });
      this.copied.set(sessionId, save.saveId);
      this.transfer.dropSave(sessionId);
      this.deps.log.info(`[runner] session ${sessionId}: turn ${save.turn} copied from runner ${runnerId} (${formatBytes(save.bytes)}), ${sync.branch} at ${branchSha ?? sync.baseSha}, checkpoint ${checkpointSha ?? 'none'}${uncommitted ? ' (uncommitted changes)' : ''}`);
      this.notifyStateSoon();
      await this.recordLogs(sessionId);
      return { sync, runnerBranchHead };
    });
  }

  /** Writes the session's saved logs as plain files and counts what they show. The save is good without either. */
  async recordLogs(sessionId: string): Promise<void> {
    try {
      await this.deps.sessions.countLogs(sessionId, await this.transfer.conversationLogs(sessionId));
      await this.transfer.exportLogs(sessionId);
    } catch (error) {
      this.deps.log.warn(`[runner] session ${sessionId}: its logs could not be counted or written to ${this.deps.logsDir()}: ${message(error)}`);
    }
  }

  /** What a state read says about the sessions of this computer: saves to fetch, sessions that are paused, and turns to continue. Never throws. */
  private async noteState(connection: RunnerConnection, runners: ControlRunnerRecord[], records: ControlSessionRecord[]): Promise<void> {
    for (const runner of runners) this.notePaused(runner);
    // The local runner is stopped by the user, who then does not expect it to go on by itself.
    if (connection === 'remote') void this.interrupted.resume(runners, records);
    try {
      // The others get their turn when they are back, which brings a new state read.
      const reachable = runners.filter((runner) => runner.online && !runner.outdated).map((runner) => runner.runnerId);
      const missing = records.filter(lacksSave).filter((r) => reachable.includes(r.runnerId) && this.copied.get(r.sessionId) !== r.save.saveId);
      // A session missing here belongs to another computer that uses the same control server.
      const here = missing.length ? await this.deps.sessions.phases(missing.map((r) => r.sessionId)) : new Map();
      this.saves.update(runners.map((runner) => runner.runnerId), missing.filter((r) => here.has(r.sessionId))
        .map(({ sessionId, runnerId, save, envKey }) => ({ sessionId, runnerId, save, envKey })));
    } catch (error) {
      this.deps.log.warn(`[runner] cannot tell which saves this computer lacks: ${message(error)}`);
    }
  }

  /** Tells the running sessions of a runner, in their transcripts, that it paused them, and that they continue. */
  private notePaused(runner: RunnerInfo): void {
    if (!runner.online) return;
    for (const [sessionId, process] of this.processes) {
      if (process.runnerId !== runner.runnerId || process.exitCode !== null || process.signalCode !== null) continue;
      if (this.paused.has(sessionId) === !!runner.pausedForSpace) continue;
      if (runner.pausedForSpace) this.paused.add(sessionId);
      else this.paused.delete(sessionId);
      this.addNotice(sessionId, runner.pausedForSpace ? PAUSED_NOTICE : CONTINUED_NOTICE);
    }
  }

  private addNotice(sessionId: string, text: string): void {
    this.deps.sessions.addNotice(sessionId, text).catch((error: unknown) => {
      this.deps.log.warn(`[runner] session ${sessionId}: cannot add a line to its transcript: ${message(error)}`);
    });
  }

  private waitForCliExit(sessionId: string): Promise<void> {
    const process = this.processes.get(sessionId);
    if (!process || process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
    const waitMs = this.deps.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.deps.log.warn(`[runner] session ${sessionId}: CLI still running ${waitMs} ms after the turn; the runner saves the turn once it ends`);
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
    this.paused.delete(sessionId);
    this.interrupted.noteStarted(sessionId);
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
        this.processes.delete(sessionId); // no exit will follow: the turn's end must not wait for one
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
   * Archive or delete in Nimbalyst: free the runner's space now. An archived
   * session's work is saved first, and its save is still fetched afterwards; of a
   * deleted one nothing is kept. Never throws; failures are kept and retried by
   * `retryPendingPurges` on the next connection.
   */
  async purgeSessions(sessions: Array<{ id: string; metadata?: unknown }>, reason: string): Promise<void> {
    for (const session of sessions) {
      const runnerId = readRunnerIdFromMetadata(session.metadata);
      if (runnerId) await this.purgeOne(session.id, reason, runnerId);
    }
  }

  /** The session was archived or deleted here, and its runner has not freed it yet. */
  isPurgePending(sessionId: string): boolean {
    return this.deps.pendingPurges.load().some((entry) => entry.sessionId === sessionId);
  }

  /** All of them, or those that go through one connection, or those for one runner there. */
  async retryPendingPurges(connection?: RunnerConnection, runnerId?: string): Promise<void> {
    const pending = this.deps.pendingPurges.load().filter((entry) => (!connection || this.purgeConnection(entry.runnerId) === connection)
      && (!runnerId || !entry.runnerId || entry.runnerId === runnerId));
    if (pending.length === 0) return;
    this.deps.log.info(`[runner] retrying ${pending.length} runner purge(s)`);
    // Together: one can take minutes, while the runner saves its session.
    await Promise.all(pending.map((entry) => this.purgeOne(entry.sessionId, entry.reason, entry.runnerId)));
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

  /**
   * Called when a runner session is archived, deleted, or removed from its runner (port
   * forwards end there), and again when its purge is retried. The purge waits for the listener.
   */
  onPurge(listener: PurgeListener): () => void {
    this.purgeListeners.add(listener);
    return () => { this.purgeListeners.delete(listener); };
  }

  private readonly purgeListeners = new Set<PurgeListener>();

  /** Entries from before local runners name no runner: the remote control server. */
  private purgeConnection(runnerId: string | undefined): RunnerConnection {
    return runnerId ? this.connectionOf(runnerId) : 'remote';
  }

  /** One request at a time per session: a retry can meet the first one, which was waiting for the connection. */
  private purgeOne(sessionId: string, reason: string, runnerId?: string): Promise<void> {
    const running = this.purging.get(sessionId);
    if (running && reason !== DELETED) return running;
    const purge = this.purgeNow(sessionId, reason, runnerId).finally(() => {
      if (this.purging.get(sessionId) === purge) this.purging.delete(sessionId);
    });
    this.purging.set(sessionId, purge);
    return purge;
  }

  private async tellPurgeListeners(sessionId: string, deleted: boolean): Promise<void> {
    await Promise.all([...this.purgeListeners].map(async (listener) => {
      try {
        await listener(sessionId, deleted);
      } catch (error) {
        this.deps.log.warn(`[runner] session ${sessionId}: purge listener failed: ${message(error)}`);
      }
    }));
  }

  private async purgeNow(sessionId: string, reason: string, runnerId?: string): Promise<void> {
    const told = this.tellPurgeListeners(sessionId, reason === DELETED);
    // Recorded first, so quitting mid-purge still retries it on the next start.
    this.setPending(sessionId, reason, runnerId);
    if (reason === DELETED) this.transfer.dropSave(sessionId);
    try {
      await told;
      const client = await this.clientForConnection(this.purgeConnection(runnerId), { start: true });
      await client.controlRpc('session.purge', { sessionId, reason, ...(reason === DELETED ? { force: true } : {}) }, { timeoutMs: REMOVE_TIMEOUT_MS });
      this.setPending(sessionId, null);
      this.deps.log.info(`[runner] session ${sessionId} purged on its runner (${reason})`);
      this.notifyStateSoon();
    } catch (error) {
      if ((error as { code?: string })?.code === 'not_found') {
        this.setPending(sessionId, null);
        return;
      }
      this.deps.log.error(`[runner] session ${sessionId}: purge (${reason}) failed, will retry on the next connection: ${message(error)}`);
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

  // ---------------------------------------------------------------- a runner and its sessions, from Settings > Runners

  /**
   * By runner id, not by the session's metadata: the runner may hold sessions this
   * computer does not know. Unlike the purges above these reject, since someone is
   * waiting for the answer, and each one ends with a state read.
   */
  private async onRunner(runnerId: string, action: (client: RunnerControlPort) => Promise<unknown>): Promise<void> {
    const client = await this.connectedClient(runnerId);
    try {
      await action(client);
    } finally {
      await this.refreshState();
    }
  }

  /** Start the runner's own updater. It installs a newer version once nothing runs; with `force` it ends the running turns first. */
  updateRunner(runnerId: string, force: boolean): Promise<void> {
    return this.onRunner(runnerId, (client) => client.controlRpc('runner.update', { runnerId, ...(force ? { force } : {}) }));
  }

  /** Save the session's last turn on the runner without waiting for the runner's next try. */
  saveOnRunner(runnerId: string, sessionId: string): Promise<void> {
    return this.onRunner(runnerId, (client) => client.controlRpc('session.save', { sessionId }, { timeoutMs: SAVE_TIMEOUT_MS }));
  }

  /** Free the session's disks. A save this computer lacks stays on the runner. */
  freeOnRunner(runnerId: string, sessionId: string): Promise<void> {
    return this.onRunner(runnerId, (client) => client.controlRpc('session.free', { sessionId }, { timeoutMs: REMOVE_TIMEOUT_MS }));
  }

  /** Remove all of the session from the runner, its save and what was fetched of that too. Work already copied to this computer stays. */
  deleteFromRunner(runnerId: string, sessionId: string): Promise<void> {
    return this.onRunner(runnerId, async (client) => {
      await client.controlRpc('session.purge', { sessionId, reason: 'deleted from the runner in Settings', force: true }, { timeoutMs: REMOVE_TIMEOUT_MS });
      void this.tellPurgeListeners(sessionId, true);
      this.setPending(sessionId, null);
      this.transfer.dropSave(sessionId);
    });
  }

  /** The session's largest folders; null when the runner never read them. */
  async sessionUsage(runnerId: string, sessionId: string): Promise<SessionUsage | null> {
    const client = await this.connectedClient(runnerId);
    try {
      return await client.rpc(runnerId, 'session.usage', { sessionId });
    } catch (error) {
      if ((error as { code?: string }).code === 'not_found') return null;
      throw error;
    }
  }

  /** What the runner's session VMs did with memory, per repo and per run; null from a control server that does not record it. */
  async getMemory(runnerId: string, sessionId?: string): Promise<ControlRpcMethods['state.memory']['result'] | null> {
    const client = await this.clientForConnection(this.connectionOf(runnerId), { start: false });
    try {
      return await client.controlRpc('state.memory', { runnerId, ...(sessionId ? { sessionId } : {}) });
    } catch (error) {
      if (/unknown control method/.test((error as Error).message)) return null;
      throw error;
    }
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
        void this.noteState(connection, part.runners, part.sessions);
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
    for (const record of snapshot.sessions) {
      const failed = this.copyErrors.get(record.sessionId);
      if (!failed || !lacksSave(record) || record.save.saveId !== failed.saveId) continue;
      (snapshot.copyErrors ??= {})[record.sessionId] = { message: failed.message, at: failed.at };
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
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      void this.refreshState();
    }, 500);
    this.notifyTimer.unref?.();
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
    client.on('connected', () => {
      this.deps.log.info(`[runner] connected to ${label}`);
      // Whatever could not be done while it was away: purges, then saves, the known ones at once.
      void this.retryPendingPurges(connection);
      this.saves.retryNow();
      this.notifyStateSoon();
    });
    client.on('disconnected', (reason) => this.deps.log.warn(`[runner] disconnected from ${label}${reason ? ` (${reason})` : ''}`));
    client.on('session_saved', (session) => {
      for (const listener of [...this.saveListeners]) listener(session);
      this.notifyStateSoon();
    });
    client.on('runner_status', (runner) => {
      this.notePaused(runner);
      if (!runner.online) return;
      void this.retryPendingPurges(connection, runner.runnerId);
      this.notifyStateSoon();
    });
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
