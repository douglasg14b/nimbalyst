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
  /** Called with each query started on this execution, so the host can `reinitialize()` it after a control server gap. */
  onQuery?(query: Query): void;
  /**
   * Called once when a turn that ran on this execution has ended (not for a
   * superseded or retried turn). The host copies the session's state back
   * here. Must not throw; it runs after the turn is already settled.
   */
  onTurnEnd?(): void;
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
}

/** Resolves to null for a session whose CLI runs locally. A rejection fails the turn; it never falls back to local. */
export type RunnerExecutionLoader = (ctx: RunnerExecutionContext) => Promise<RunnerExecution | null>;

/**
 * Ask the host whether this session's CLI runs on a runner. Null without a host
 * loader or a session id. Errors propagate so the turn fails visibly.
 */
export async function loadRunnerExecution(params: {
  sessionId?: string;
  workspacePath?: string;
  sessions: { getSessionId: (sessionId: string) => string | null | undefined };
  documentContext?: any;
}): Promise<RunnerExecution | null> {
  const { sessionId, workspacePath, sessions, documentContext } = params;
  const loader = ClaudeCodeDeps.runnerExecutionLoader;
  if (!loader || !sessionId || !workspacePath) return null;
  // Same condition buildSdkOptions uses to set `resume` / `forkSession`.
  const resumesConversation =
    !!sessions.getSessionId(sessionId) || !!documentContext?.branchedFromSessionId;
  return loader({ sessionId, workspacePath, resumesConversation });
}
