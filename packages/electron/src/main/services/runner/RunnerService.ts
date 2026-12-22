/**
 * Runner sessions: a Claude Agent session whose CLI runs in a microVM on a
 * runner, reached through the control server (packages/runner). The SDK query
 * stays here; only the process moves.
 *
 * A session is a runner session when its metadata says `runner: { runnerId }`
 * (see runnerMetadata.ts). Such a session never falls back to local: every
 * failure before the CLI starts fails the turn.
 *
 * The desktop owns the state, the runner is a cache:
 * - turn start: send the repo history the runner's mirror lacks (git.push),
 *   `session.ensure`, and when the runner rebuilt the session, restore the
 *   conversation folder (kit.import) before the CLI starts;
 * - turn end: copy the conversation folder back (kit.export), fetch the session
 *   branch and checkpoint (git.export), then `session.kitConfirmed`;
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

import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import type { Readable } from 'stream';
import {
  DEFAULT_ENV_ALLOWLIST,
  createRunnerSpawner,
  type ControlClient,
  type OpenProcessOptions,
  type RunnerProcess,
} from '@nimbalyst/runner/client';
import type {
  ControlBaseRecord,
  ControlBaseState,
  ControlEvent,
  ControlRunnerRecord,
  ControlSessionRecord,
} from '@nimbalyst/runner/protocol';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type {
  RunnerExecution,
  RunnerExecutionContext,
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
import { runnerRefs, withGithubCredentialHelper, type RunnerGit } from './runnerGit';
import type { KitReceipt, RunnerKitStore } from './runnerKitStore';
import { RunnerStartProgress, SETUP_PROGRESS_EVENT } from './runnerStartProgress';
import { ClaudeConfigSync, type ClaudeConfigSource } from './claudeConfig';
import { claudeTokenProblem, type RunnerSettings } from './runnerSettings';

export interface RunnerLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The parts of `ControlClient` this service uses; tests pass a fake. */
export type RunnerControlPort = Pick<ControlClient, 'connect' | 'close' | 'on' | 'controlRpc' | 'rpc' | 'openProcess'>;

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
  /** Scratch directory for bundles. */
  tempDir: () => string;
  /** The `env` block of the user's Claude settings (~/.claude/settings.json). */
  claudeSettingsEnv: () => Promise<Record<string, string>>;
  /** The user's Claude config to copy into a session; none when absent or null. */
  claudeConfig?: (session: RunnerSessionRecord) => Promise<ClaudeConfigSource | null>;
  log: RunnerLog;
  /** How long turn-end sync waits for the CLI to exit before copying anyway. */
  exitWaitMs?: number;
  /** Upper bound for one kit/git channel op. */
  opTimeoutMs?: number;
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
/** Channel loss during a kit/git op: the op is re-run once (README rev 3). Not a clean non-zero exit. */
const RETRYABLE_OP_CODES = new Set(['output_gap', 'stdin_lost', 'process_gone', 'spawn_interrupted', 'replaced', 'runner_offline', 'disconnected']);
const DEFAULT_OP_TIMEOUT_MS = 10 * 60_000;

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
  /** Turn-end sync in flight per session; the next turn waits for it. */
  private readonly pendingSync = new Map<string, Promise<void>>();
  private readonly stateListeners = new Set<(state: RunnerStateSnapshot) => void>();
  private lastState: RunnerStateSnapshot | null = null;
  /** env.observe dedupe: key -> time of the last successful observe. */
  private readonly observedAt = new Map<string, number>();
  /** env.observe dedupe: key -> the observe in flight. */
  private readonly observing = new Map<string, Promise<RunnerPrepareResult>>();
  /** The last push queued per runner and repo; never rejects. See pushTips. */
  private readonly pushQueues = new Map<string, Promise<void>>();

  constructor(private readonly deps: RunnerServiceDeps) {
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

    await this.pushMissingHistory(client, runnerId, sessionId, repoCwd, repo);

    // Working in the session again: a purge left over from an earlier archive must not run later.
    if (this.deps.pendingPurges.load().some((entry) => entry.sessionId === sessionId)) this.setPending(sessionId, null);

    // A new environment's prebuild can take up to 30 minutes, then a cold create up to 30 more.
    const progress = ctx.onProgress && new RunnerStartProgress(sessionId, {
      events: (id) => client.controlRpc('state.events', { sessionId: id, limit: 50 }, { timeoutMs: START_PROGRESS_TIMEOUT_MS }),
      report: ctx.onProgress,
      onError: (error) => this.deps.log.warn(`[runner] session ${sessionId}: cannot read the progress of its start: ${message(error)}`),
      ...this.deps.startProgressPoll,
    });
    const ensured = await client.controlRpc('session.ensure', {
      sessionId,
      runnerId,
      repo: {
        repoId: repo.repoId,
        baseSha: repo.baseSha,
        branch: repo.branch,
        ...(repo.sync.checkpointSha ? { checkpointSha: repo.sync.checkpointSha } : {}),
        ...(envKey ? { envKey } : {}),
      },
    }, { timeoutMs: ENSURE_TIMEOUT_MS }).catch((error: unknown) => {
      // The whole reason (dev container setup output included) becomes the session's transcript error.
      progress?.stop();
      throw Object.assign(new Error(`Runner ${runnerId} could not start this session: ${message(error)}`), { code: (error as { code?: unknown }).code });
    });
    await progress?.finish();
    if (ensured.session.fromBase) {
      this.deps.log.info(`[runner] session ${sessionId} was cloned from prebuilt environment ${ensured.session.fromBase} (${envKey}) on runner ${runnerId}`);
    }
    if (ensured.rebuilt) {
      if (this.deps.kits.has(sessionId)) {
        this.deps.log.info(`[runner] session ${sessionId} was rebuilt on runner ${runnerId}; restoring its conversation`);
        await this.runOp(client, { runnerId, sessionId, op: 'kit.import' }, { input: () => this.deps.kits.openRead(sessionId) });
      } else if (ctx.resumesConversation) {
        throw new Error(
          `Runner ${runnerId} no longer had this session and this desktop holds no copy of its conversation, so it cannot be resumed. Start a new session.`,
        );
      }
    }

    // After kit.import, which replaces the home's projects/ folder (memory included).
    const { plugins, settingsEnvNames, notices } = await this.claudeConfig.sync({
      runnerId,
      session,
      rebuilt: ensured.rebuilt === true,
      environment: { featuresMissing: ensured.session.featuresMissing, featuresFailed: ensured.session.featuresFailed },
      runOp: (op, input, consume) => this.runOp(client, { runnerId, sessionId, op }, { input, consume }),
    });

    const cwd = ensured.session.workspaceDir;
    const extraEnv = await this.cliEnv(repoCwd, settings.claudeToken, settings.githubToken);
    this.deps.log.info(
      `[runner] session ${sessionId} -> runner ${runnerId} cwd ${cwd}${ensured.rebuilt ? ' (rebuilt)' : ''}`
      + `, GitHub origin ${extraEnv.NIM_GIT_ORIGIN ?? 'none'}, GitHub token ${settings.githubToken ? 'set' : 'not set'}`
      + `, Claude settings env ${settingsEnvNames.length ? settingsEnvNames.join(' ') : 'none'}`,
    );
    this.notifyStateSoon();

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
      onTurnEnd: () => this.scheduleTurnEndSync(client, runnerId, sessionId, repoCwd, repo.repoId, envKey),
      onUsageLimit: (limit) => this.deps.usageGate?.remember(claudeToken, limit),
    };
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

  /**
   * Send the runner's mirror the history it lacks for the base and, after a
   * rebuild-worthy eviction, the session branch and checkpoint as last fetched.
   */
  private async pushMissingHistory(
    client: RunnerControlPort, runnerId: string, sessionId: string, repoCwd: string,
    repo: { repoId: string; baseSha: string; branch: string },
  ): Promise<void> {
    const { git } = this.deps;
    const tips: Array<{ ref: string; sha: string }> = [{ ref: runnerRefs.base(sessionId), sha: repo.baseSha }];
    for (const ref of [runnerRefs.branch(repo.branch), runnerRefs.checkpoint(sessionId)]) {
      const sha = await git.resolveRef(repoCwd, ref);
      if (sha) tips.push({ ref, sha });
    }
    await this.pushTips(client, runnerId, sessionId, repoCwd, repo.repoId, tips);
  }

  /**
   * Bundle the tips the runner's mirror lacks, minus the history it already
   * has (`tip ^have`), and send them with git.push. `channelSessionId` only
   * names the channel; git.push needs no session on the runner.
   *
   * Pushes to one runner and repo run one at a time: sessions started together
   * would otherwise each upload the same history. A later push probes the mirror
   * after the earlier one finished, so it sends only what is still missing.
   */
  private pushTips(
    client: RunnerControlPort, runnerId: string, channelSessionId: string, repoCwd: string, repoId: string,
    tips: Array<{ ref: string; sha: string }>,
  ): Promise<void> {
    const key = `${runnerId}\n${repoId}`;
    const run = (this.pushQueues.get(key) ?? Promise.resolve())
      .then(() => this.pushTipsNow(client, runnerId, channelSessionId, repoCwd, repoId, tips));
    const tail = run.catch(() => {}); // a failed push must not fail the ones queued behind it
    this.pushQueues.set(key, tail);
    void tail.then(() => {
      if (this.pushQueues.get(key) === tail) this.pushQueues.delete(key);
    });
    return run;
  }

  private async pushTipsNow(
    client: RunnerControlPort, runnerId: string, channelSessionId: string, repoCwd: string, repoId: string,
    tips: Array<{ ref: string; sha: string }>,
  ): Promise<void> {
    const { git } = this.deps;
    const probes = [...new Set((await Promise.all(tips.map((tip) => git.probeCommits(repoCwd, tip.sha)))).flat())];
    const { missing } = await client.rpc(runnerId, 'git.mirrorHas', { repoId, shas: probes });
    const missingSet = new Set(missing);
    const send = tips.filter((tip) => missingSet.has(tip.sha));
    if (send.length === 0) return;
    const present = probes.filter((sha) => !missingSet.has(sha));
    const file = this.tempFile(channelSessionId, 'push.bundle');
    try {
      if (!await git.createBundle(repoCwd, file, send.map((tip) => tip.ref), present)) return;
      this.deps.log.info(`[runner] ${channelSessionId}: sending ${send.map((t) => t.ref).join(', ')} to runner ${runnerId}`);
      await this.runOp(client, { runnerId, sessionId: channelSessionId, op: 'git.push', opArgs: { repoId } }, { input: () => fs.createReadStream(file) });
    } finally {
      fs.rmSync(file, { force: true });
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
      const channel = `prepare-${runnerKey(runnerId)}`;
      const ref = runnerRefs.prepare(runnerKey(runnerId));
      // Git bundles named refs only; this one also keeps HEAD's history alive in the mirror.
      if (await git.resolveRef(workspacePath, ref) !== head) await git.updateRef(workspacePath, ref, head);
      await this.pushTips(client, runnerId, channel, workspacePath, repoId, [{ ref, sha: head }]);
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
    client: RunnerControlPort, runnerId: string, sessionId: string, repoCwd: string, repoId: string,
    sessionEnvKey: string | null, branch: string, branchHead: string | undefined,
  ): Promise<void> {
    if (!sessionEnvKey || !branchHead) return;
    const envKey = await this.envKeyOrNull(repoCwd, branchHead, `session ${sessionId}`);
    if (!envKey || envKey === sessionEnvKey) return;
    const key = `turn\n${runnerId}\n${repoId}\n${envKey}`;
    await this.observeOnce(key, TURN_ENV_DEDUPE_MS, envKey, async () => {
      const sync = readRunnerSyncState((await this.deps.sessions.get(sessionId))?.metadata);
      await this.pushMissingHistory(client, runnerId, sessionId, repoCwd, { repoId, baseSha: sync.baseSha ?? branchHead, branch });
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

  private scheduleTurnEndSync(
    client: RunnerControlPort, runnerId: string, sessionId: string, repoCwd: string, repoId: string, envKey: string | null,
  ): void {
    // Registered synchronously so the next turn's resolve() cannot slip past it.
    const run = this.syncAfterTurn(client, runnerId, sessionId, repoCwd, repoId, envKey).catch((error) => {
      this.deps.log.error(`[runner] session ${sessionId}: copying state back from runner ${runnerId} failed; the runner keeps it until the next turn: ${message(error)}`);
    });
    this.pendingSync.set(sessionId, run);
    void run.finally(() => {
      if (this.pendingSync.get(sessionId) === run) this.pendingSync.delete(sessionId);
      this.notifyStateSoon();
    });
  }

  /** Test hook: resolves when the session's turn-end sync (if any) is done. */
  whenSynced(sessionId: string): Promise<void> {
    return this.pendingSync.get(sessionId) ?? Promise.resolve();
  }

  /**
   * kit.export -> stored tar, git.export -> fetched branch + checkpoint, then
   * kitConfirmed. Any failure confirms nothing, so the runner never evicts
   * state this desktop does not hold.
   */
  private async syncAfterTurn(
    client: RunnerControlPort, runnerId: string, sessionId: string, repoCwd: string, repoId: string, envKey: string | null,
  ): Promise<void> {
    await this.waitForCliExit(sessionId);
    const { git, kits } = this.deps;

    const received: { kit?: KitReceipt } = {};
    try {
      await this.runOp(client, { runnerId, sessionId, op: 'kit.export' }, {
        consume: async (stdout) => {
          received.kit?.discard(); // a re-run replaces an earlier attempt's partial kit
          received.kit = await kits.receive(sessionId, stdout);
        },
      });
    } catch (error) {
      received.kit?.discard();
      throw error;
    }
    const receivedKit = received.kit;
    if (!receivedKit) throw new Error('kit.export produced no kit');

    const session = await this.deps.sessions.get(sessionId);
    const sync = readRunnerSyncState(session?.metadata);
    const branch = sync.branch;
    if (!branch) {
      receivedKit.discard();
      throw new Error('no session branch recorded');
    }
    const since = [...new Set([sync.baseSha, sync.branchSha, sync.checkpointSha].filter((s): s is string => !!s))];
    const file = this.tempFile(sessionId, 'export.bundle');
    let checkpointSha: string | undefined;
    let branchSha = sync.branchSha;
    /** The branch head on the runner as fetched, even when git kept the local branch where it was. */
    let runnerBranchHead = sync.branchSha;
    let uncommitted = false;
    try {
      await this.runOp(client, { runnerId, sessionId, op: 'git.export', opArgs: { repoId, since } }, {
        consume: (stdout) => pipeline(stdout, fs.createWriteStream(file)),
      });
      // The runner sends nothing when this desktop already has everything, and
      // git may leave out a ref whose tip is in `since`; that tip is the one we hold.
      const heads = fs.statSync(file).size > 0 ? await git.bundleHeads(repoCwd, file) : [];
      const checkpointRef = runnerRefs.checkpoint(sessionId);
      const branchRef = runnerRefs.branch(branch);
      const checkpoint = heads.find((h) => h.ref === checkpointRef);
      const branchHead = heads.find((h) => h.ref === branchRef);
      const checkpointSpec = checkpoint ? [`${checkpointRef}:${checkpointRef}`] : [];
      let branchMoved = false;
      if (branchHead) {
        try {
          await git.fetchBundle(repoCwd, file, [...checkpointSpec, `${branchRef}:${branchRef}`]);
          branchMoved = true;
        } catch (error) {
          // Git refuses to move a branch checked out locally. The checkpoint's
          // parent chain still carries the runner's commits, so keep going.
          this.deps.log.warn(`[runner] session ${sessionId}: ${branch} was not moved (${message(error)}); fetched the checkpoint only`);
          if (checkpointSpec.length > 0) await git.fetchBundle(repoCwd, file, checkpointSpec);
        }
      } else if (checkpointSpec.length > 0) {
        await git.fetchBundle(repoCwd, file, checkpointSpec);
      }
      // Nothing new is "no change": the kit is still confirmed, with the checkpoint we hold (if any).
      checkpointSha = checkpoint?.sha ?? sync.checkpointSha;
      if (branchHead && branchMoved) branchSha = branchHead.sha;
      if (branchHead) runnerBranchHead = branchHead.sha;
      // The session branch is visible from the first turn, at its base until the agent commits.
      if (!(await git.resolveRef(repoCwd, branchRef)) && sync.baseSha) await git.updateRef(repoCwd, branchRef, branchSha ?? sync.baseSha);
      uncommitted = checkpointSha ? await git.checkpointHasChanges(repoCwd, checkpointSha) : false;
    } catch (error) {
      receivedKit.discard();
      throw error;
    } finally {
      fs.rmSync(file, { force: true });
    }

    receivedKit.commit();
    const kitSeq = (sync.kitSeq ?? 0) + 1;
    await client.controlRpc('session.kitConfirmed', { sessionId, kitSeq, ...(checkpointSha ? { checkpointSha } : {}) });
    await this.deps.sessions.mergeMetadata(sessionId, {
      [RUNNER_SYNC_METADATA_KEY]: { ...sync, kitSeq, branchSha, checkpointSha, uncommitted },
    });
    this.deps.log.info(`[runner] session ${sessionId}: kit ${kitSeq} stored (${receivedKit.bytes} bytes), ${branch} at ${branchSha ?? sync.baseSha}, checkpoint ${checkpointSha ?? 'none'}${uncommitted ? ' (uncommitted changes)' : ''}`);

    // After the confirm, so a failure here never costs the turn its copy-back.
    try {
      await this.observeChangedEnvironment(client, runnerId, sessionId, repoCwd, repoId, envKey, branch, runnerBranchHead);
    } catch (error) {
      this.deps.log.warn(`[runner] session ${sessionId}: checking its dev container after the turn failed: ${message(error)}`);
    }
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

  /**
   * Run one non-claude channel op to completion: stdin from `input` (or none),
   * stdout to `consume` (or drained). Succeeds only on exit code 0.
   */
  private async runOp(
    client: RunnerControlPort,
    options: Pick<OpenProcessOptions, 'runnerId' | 'sessionId' | 'op' | 'opArgs'>,
    io: { input?: () => Readable; consume?: (stdout: Readable) => Promise<unknown> },
  ): Promise<void> {
    try {
      await this.runOpOnce(client, options, io);
    } catch (error) {
      // A lost channel (detach, gap, process gone) re-runs the op once; a clean non-zero exit does not.
      if (!RETRYABLE_OP_CODES.has(String((error as { code?: unknown }).code))) throw error;
      this.deps.log.warn(`[runner] ${message(error)}; running ${options.op} again`);
      await this.runOpOnce(client, options, io);
    }
  }

  private async runOpOnce(
    client: RunnerControlPort,
    options: Pick<OpenProcessOptions, 'runnerId' | 'sessionId' | 'op' | 'opArgs'>,
    io: { input?: () => Readable; consume?: (stdout: Readable) => Promise<unknown> },
  ): Promise<void> {
    const label = `${options.op} on runner ${options.runnerId}`;
    const process = client.openProcess({ ...options, args: [], env: {} });
    const exited = new Promise<void>((resolve, reject) => {
      const timeoutMs = this.deps.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        process.kill('SIGKILL');
        reject(new Error(`${label} did not finish within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      process.once('error', (error) => {
        clearTimeout(timer);
        reject(Object.assign(new Error(`${label} failed: ${message(error)}`), { code: (error as { code?: unknown }).code }));
      });
      process.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`${label} failed (exit ${code ?? signal ?? 'unknown'})`));
      });
    });
    const fed = io.input ? pipeline(io.input(), process.stdin) : Promise.resolve(process.stdin.end());
    const consumed = io.consume ? io.consume(process.stdout) : Promise.resolve(process.stdout.resume());
    try {
      await Promise.all([exited, fed, consumed]);
    } catch (error) {
      // Release this attempt's streams before a retry reuses the same files.
      process.stdin.destroy();
      process.stdout.destroy();
      await Promise.allSettled([fed, consumed]);
      throw error;
    }
  }

  private tempFile(sessionId: string, name: string): string {
    const dir = this.deps.tempDir();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${sessionId}-${Date.now()}-${name}`);
  }

  private watchProcess(sessionId: string, process: RunnerProcess): void {
    const { log } = this.deps;
    this.processes.set(sessionId, process);
    process.on('opened', (o) => log.info(`[runner] session ${sessionId} process ${o.processId} opened`));
    process.on('detached', (d) => log.warn(`[runner] session ${sessionId} detached (${d.reason})`));
    process.on('reattached', (r) => log.info(`[runner] session ${sessionId} reattached, replayed ${r.replayedBytes} bytes`));
    process.on('error', (error) => log.error(`[runner] session ${sessionId} process error: ${error.message}`));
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
