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
  RUNNER_SYNC_METADATA_KEY,
  readRunnerIdFromMetadata,
  readRunnerSyncState,
  runnerBranchName,
  type RunnerSyncState,
} from './runnerMetadata';
import { runnerRefs, withGithubCredentialHelper, type RunnerGit } from './runnerGit';
import type { KitReceipt, RunnerKitStore } from './runnerKitStore';
import type { RunnerSettings } from './runnerSettings';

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
  log: RunnerLog;
  /** How long turn-end sync waits for the CLI to exit before copying anyway. */
  exitWaitMs?: number;
  /** Upper bound for one kit/git channel op. */
  opTimeoutMs?: number;
  /** How long the first connection to the control server may take. */
  connectTimeoutMs?: number;
  /** Clock for the environment-observe dedupe; tests move it. */
  now?: () => number;
  /** Refuses a new runner session while the runner token's Claude usage limit is reached (runnerUsageGate.ts). */
  usageGate?: {
    check(token: string): Promise<BlockingUsageLimit | null>;
    remember(token: string, limit: BlockingUsageLimit): void;
  };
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
  /** Set when the control server could not be read. */
  error?: string;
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
/** A runner pick for the same runner, repo, environment and HEAD within this window observes nothing new. */
const PREPARE_DEDUPE_MS = 5 * 60_000;
/** A turn that changed the dev container observes the new environment at most this often per runner and repo. */
const TURN_ENV_DEDUPE_MS = 60 * 60_000;
/** Channel loss during a kit/git op: the op is re-run once (README rev 3). Not a clean non-zero exit. */
const RETRYABLE_OP_CODES = new Set(['output_gap', 'process_gone', 'spawn_interrupted', 'replaced', 'runner_offline', 'disconnected']);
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

export class RunnerService {
  private clientReady: Promise<RunnerControlPort> | null = null;
  private clientKey = '';
  /** The latest query per session, for reinitialize() after a gap. */
  private readonly queries = new Map<string, Query>();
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

  constructor(private readonly deps: RunnerServiceDeps) {}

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
    // A new session only (a fork's first turn included): a follow-up turn in its own running conversation is not checked.
    const newSession = !ctx.resumesConversation || !session.providerSessionId;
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
    const client = await this.getClient(settings);
    const repoCwd = session.worktreePath || session.workspacePath;
    const repo = await this.prepareRepo(session, repoCwd);
    const envKey = await this.envKeyOrNull(repoCwd, repo.baseSha, sessionId);

    await this.pushMissingHistory(client, runnerId, sessionId, repoCwd, repo);

    // Working in the session again: a purge left over from an earlier archive must not run later.
    if (this.deps.pendingPurges.load().some((entry) => entry.sessionId === sessionId)) this.setPending(sessionId, null);

    // A new environment's prebuild can take up to 30 minutes, then a cold create up to 30 more.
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
      throw Object.assign(new Error(`Runner ${runnerId} could not start this session: ${message(error)}`), { code: (error as { code?: unknown }).code });
    });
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

    const cwd = ensured.session.workspaceDir;
    const extraEnv = await this.cliEnv(repoCwd, settings.claudeToken, settings.githubToken);
    this.deps.log.info(
      `[runner] session ${sessionId} -> runner ${runnerId} cwd ${cwd}${ensured.rebuilt ? ' (rebuilt)' : ''}`
      + `, GitHub origin ${extraEnv.NIM_GIT_ORIGIN ?? 'none'}, GitHub token ${settings.githubToken ? 'set' : 'not set'}`,
    );
    this.notifyStateSoon();

    const spawner = createRunnerSpawner({
      client: client as ControlClient,
      runnerId,
      sessionId,
      envAllowlist: DEFAULT_ENV_ALLOWLIST,
      extraEnv,
      cwd,
      onProcess: (process) => this.watchProcess(sessionId, process),
    });
    return {
      cwd,
      spawnClaudeCodeProcess: spawner,
      describe: `runner ${runnerId}`,
      mcpServers: runnerMcpServers,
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
   */
  private async pushTips(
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
    const settings = this.deps.settings.get();
    if (!settings.controlUrl || !settings.clientToken) return { status: 'not-configured' };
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
      const client = await this.getClient(settings);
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
    const targets = sessions.filter((s) => readRunnerIdFromMetadata(s.metadata));
    for (const session of targets) await this.purgeOne(session.id, reason);
  }

  async retryPendingPurges(): Promise<void> {
    const pending = this.deps.pendingPurges.load();
    if (pending.length === 0) return;
    this.deps.log.info(`[runner] retrying ${pending.length} runner purge(s)`);
    for (const entry of pending) await this.purgeOne(entry.sessionId, entry.reason);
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

  private async purgeOne(sessionId: string, reason: string): Promise<void> {
    for (const listener of this.purgeListeners) {
      try {
        listener(sessionId);
      } catch (error) {
        this.deps.log.warn(`[runner] session ${sessionId}: purge listener failed: ${message(error)}`);
      }
    }
    // Recorded first, so quitting mid-purge still retries it on the next start.
    this.setPending(sessionId, reason);
    // Archiving right after a turn: let the copy-back finish before the runner drops the session.
    await this.pendingSync.get(sessionId)?.catch(() => {});
    try {
      const client = await this.getClient(this.deps.settings.get());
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

  private setPending(sessionId: string, reason: string | null): void {
    const list = this.deps.pendingPurges.load().filter((entry) => entry.sessionId !== sessionId);
    if (reason) list.push({ sessionId, reason });
    this.deps.pendingPurges.save(list);
  }

  // ---------------------------------------------------------------- state

  /** Read runners, sessions and prebuilt environments from the control server. Never throws. */
  async refreshState(): Promise<RunnerStateSnapshot> {
    const settings = this.deps.settings.get();
    const at = new Date().toISOString();
    let snapshot: RunnerStateSnapshot;
    if (!settings.controlUrl || !settings.clientToken) {
      snapshot = { configured: false, runners: [], sessions: [], bases: [], at };
    } else {
      try {
        const client = await this.getClient(settings);
        const [runners, sessions, bases] = await Promise.all([
          client.controlRpc('state.runners', {}),
          client.controlRpc('state.sessions', {}),
          // A control server before rev 4 has no bases and rejects the method.
          client.controlRpc('state.bases', {}).catch((): ControlBaseRecord[] => []),
        ]);
        snapshot = { configured: true, runners, sessions, bases: (bases ?? []).filter((b) => b.state !== 'deleted'), at };
      } catch (error) {
        snapshot = {
          configured: true,
          runners: this.lastState?.runners ?? [],
          sessions: this.lastState?.sessions ?? [],
          bases: this.lastState?.bases ?? [],
          error: message(error),
          at,
        };
      }
    }
    this.lastState = snapshot;
    for (const listener of this.stateListeners) listener(snapshot);
    return snapshot;
  }

  getLastState(): RunnerStateSnapshot | null {
    return this.lastState;
  }

  async getEvents(params: { sessionId?: string; limit?: number }): Promise<ControlEvent[]> {
    const client = await this.getClient(this.deps.settings.get());
    return client.controlRpc('state.events', params);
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

  /** Drop the connection so the next call reconnects with the current settings. */
  async resetConnection(): Promise<void> {
    const ready = this.clientReady;
    this.clientReady = null;
    this.clientKey = '';
    if (ready) await ready.then((client) => client.close()).catch(() => {});
  }

  /** The control server client for the current settings, connecting if needed (port forwards use it). */
  connectedClient(): Promise<RunnerControlPort> {
    return this.getClient(this.deps.settings.get());
  }

  private getClient(settings: RunnerSettings): Promise<RunnerControlPort> {
    if (!settings.controlUrl || !settings.clientToken) {
      return Promise.reject(new Error('No control server is set up for runner sessions. Add its URL and client token in Settings > Runners.'));
    }
    const key = `${settings.controlUrl}\n${settings.clientToken}`;
    if (this.clientReady && this.clientKey !== key) void this.resetConnection();
    if (!this.clientReady) {
      const client = this.deps.createClient();
      client.on('connected', () => this.deps.log.info(`[runner] control server connected ${settings.controlUrl}`));
      client.on('disconnected', () => this.deps.log.warn('[runner] control server disconnected'));
      // The client retries an unreachable server forever; a turn must fail instead of hanging.
      const timeoutMs = this.deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ready = Promise.race([
        client.connect(settings.controlUrl, settings.clientToken),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Cannot reach the control server at ${settings.controlUrl} (no answer within ${Math.round(timeoutMs / 1000)} s).`)),
            timeoutMs,
          );
        }),
      ]).then(() => client).finally(() => clearTimeout(timer));
      this.clientReady = ready;
      this.clientKey = key;
      ready.catch((error) => {
        if (this.clientReady === ready) {
          this.clientReady = null;
          this.clientKey = '';
        }
        this.deps.log.error(`[runner] cannot reach control server ${settings.controlUrl}: ${message(error)}`);
        void client.close().catch(() => {});
      });
    }
    return this.clientReady;
  }
}
