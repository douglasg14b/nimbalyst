/**
 * Runner execution of a Claude Agent session's CLI.
 *
 * The desktop keeps the Agent SDK `query()`; only the Claude Code process runs
 * elsewhere (a dev container on a runner, reached through the control server). The host builds the
 * spawner, so this package stays free of any transport: it only sees an SDK
 * `spawnClaudeCodeProcess` function and the working directory on the far side.
 */

import type { Options as ClaudeAgentSdkOptions, Query } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeCodeDeps } from './dependencyInjection';
import type { BlockingUsageLimit } from './usageLimit';

/** A message of the CLI in the shape the SDK streams it. */
export interface RecoveredChunk {
  type: 'assistant' | 'user';
  uuid: string;
  [field: string]: unknown;
}

/** What the host could do about a turn that lost its CLI. */
export type RunnerRecovery =
  /** The CLI did nothing of the turn yet, and can now: run the turn again. */
  | { kind: 'retry' }
  /**
   * The CLI ended before this computer saw the turn's end. `chunks` is what it did since the
   * last stored message; `finished` says whether the conversation ends with a completed answer.
   * `quiet`: a restart of the runner ended it. That is no error, and continuing is up to the host.
   */
  | { kind: 'recovered'; chunks: RecoveredChunk[]; finished: boolean; quiet?: boolean };

/** How far a turn was when its CLI ended. answered: it had its result, and no background work was left. */
export type RunnerTurnProgress = 'none' | 'working' | 'answered';

export interface RunnerExecution {
  /** Working directory inside the runner's dev container (e.g. /workspaces/<id>). */
  cwd: string;
  /** Replaces the SDK's local child process. Ignores the SDK's `command`. */
  spawnClaudeCodeProcess: NonNullable<ClaudeAgentSdkOptions['spawnClaudeCodeProcess']>;
  /** Short human-readable target for logs, e.g. "runner sim-runner-1". */
  describe: string;
  /**
   * Maps the MCP servers a local CLI would get to ones the runner CLI can use
   * (the host proxies them over the session's channel). Without it the runner
   * CLI gets none.
   */
  mcpServers?(servers: Record<string, unknown>): Record<string, unknown>;
  /** Plugin folders on the runner (the host copied Nimbalyst's extension plugins there). Without it the runner CLI gets none. */
  plugins?: Array<{ type: 'local'; path: string }>;
  /**
   * Problems that do not stop the turn (a disabled hook, a failed skill dependency
   * install, ...), one line each, shown once in the session's transcript after the
   * turn's prompt. The host already filtered out the ones the session has shown.
   */
  notices?: string[];
  /** Called with each query started on this execution, so the host can `reinitialize()` it after a control server gap. */
  onQuery?(query: Query): void;
  /**
   * Called when a turn on this execution failed, before the error is reported, and
   * when its CLI ended without an error before the turn was over. Null: nothing to
   * recover, end the turn as usual. Must not reject.
   */
  recover?(params: { claudeSessionId: string | null; progress: RunnerTurnProgress }): Promise<RunnerRecovery | null>;
  /** Called before onTurnEnd when the user stopped the turn, also while it was being recovered. Must not throw. */
  onStop?(): void;
  /**
   * Called once when a turn that ran on this execution has ended (not for a
   * superseded or retried turn). The host copies the session's state back
   * here. Must not throw; it runs after the turn is already settled.
   */
  onTurnEnd?(): void;
  /** Called when a turn on this execution was stopped by the Claude usage limit. Must not throw. */
  onUsageLimit?(limit: BlockingUsageLimit): void;
}

export interface RunnerExecutionContext {
  sessionId: string;
  /** The Nimbalyst project path. Local; never the CLI's cwd for a runner session. */
  workspacePath: string;
  /**
   * True when this turn resumes or forks an existing Claude conversation. A
   * runner that lost the session must then restore the conversation from the
   * desktop's copy before the CLI starts, or fail the turn.
   */
  resumesConversation: boolean;
  /** The turn's prompt text, so a host that refuses the start can send it again later. */
  prompt?: string;
  /** Tells the user what a slow start is waiting for (a dev container build and its steps), one line each. */
  onProgress?: (text: string) => void;
  /** Aborted when the turn is stopped while the start is still going on, which can wait for hours. */
  signal?: AbortSignal;
}

/** Resolves to null for a session whose CLI runs locally. A rejection fails the turn; it never falls back to local. */
export type RunnerExecutionLoader = (ctx: RunnerExecutionContext) => Promise<RunnerExecution | null>;

/**
 * The runner could not start the session (control server, dev container setup).
 * Its message is the host's whole reason, which can include a failing setup
 * command's output, so the turn's error handling must report it as is: never
 * read it as a user abort or a CLI crash.
 *
 * `usageLimit` is set when the host refused the start because the Claude usage
 * limit is reached; the turn then ends like one the limit stopped.
 */
export class RunnerStartError extends Error {
  readonly usageLimit?: BlockingUsageLimit;

  constructor(message: string, options?: { cause?: unknown; usageLimit?: BlockingUsageLimit }) {
    super(message, options);
    this.name = 'RunnerStartError';
    if (options?.usageLimit) this.usageLimit = options.usageLimit;
  }
}

/** The host error's usage limit, when it carries a well-formed one. */
function usageLimitOf(error: unknown): BlockingUsageLimit | undefined {
  const limit = (error as { usageLimit?: Partial<BlockingUsageLimit> } | null)?.usageLimit;
  if (!limit || typeof limit.limitType !== 'string') return undefined;
  return { limitType: limit.limitType, resetsAtMs: typeof limit.resetsAtMs === 'number' ? limit.resetsAtMs : null };
}

/**
 * Ask the host whether this session's CLI runs on a runner. Null without a host
 * loader or a session id. A host failure is rethrown as a RunnerStartError so the
 * turn fails visibly; after a stop, as an abort, so that it ends quietly.
 */
export async function loadRunnerExecution(params: {
  sessionId?: string;
  workspacePath?: string;
  sessions: { getSessionId: (sessionId: string) => string | null | undefined };
  documentContext?: any;
  prompt?: string;
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
}): Promise<RunnerExecution | null> {
  const { sessionId, workspacePath, sessions, documentContext, prompt, onProgress, signal } = params;
  const loader = ClaudeCodeDeps.runnerExecutionLoader;
  if (!loader || !sessionId || !workspacePath) return null;
  // Same condition buildSdkOptions uses to set `resume` / `forkSession`.
  const resumesConversation =
    !!sessions.getSessionId(sessionId) || !!documentContext?.branchedFromSessionId;
  try {
    return await loader({ sessionId, workspacePath, resumesConversation, ...(prompt !== undefined ? { prompt } : {}), ...(onProgress ? { onProgress } : {}), ...(signal ? { signal } : {}) });
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('The runner start was aborted.', { cause: error }), { name: 'AbortError' });
    throw new RunnerStartError((error as Error)?.message ?? String(error), { cause: error, usageLimit: usageLimitOf(error) });
  }
}
