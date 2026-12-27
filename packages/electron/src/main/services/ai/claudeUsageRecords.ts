/**
 * Corrects the stored token totals of Claude Code sessions where the results that
 * arrived do not tell all of it: runner sessions from the logs copied back, a local
 * turn that was stopped from the end of its log, and once, every session stored
 * before the totals were right.
 */
import * as fs from 'fs';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { resolveClaudeConfigDir } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir';
import type { StreamChunk } from '@nimbalyst/runtime/ai/server/types';
import { database } from '../../database/PGLiteDatabaseWorker';
import { logger } from '../../utils/logger';
import { getAppSetting, setAppSetting } from '../../utils/store';
import { broadcastTokenUsage } from './claudeCliContextUsage';
import { resolveClaudeCliJsonlPath } from './claudeCliJsonlPath';
import { readClaudeLogs, withLogUsage, type ClaudeLogUsage } from './claudeLogUsage';
import {
  accumulateClaudeCodeTurnUsage, combineTotals, modelUsageTotals, storedTotals, withTotals, type StoredTokenUsage,
} from './tokenUsageAccumulation';

const REPAIRED_SETTING = 'claudeUsageRepaired';
/** A stopped CLI has written its last lines by then. */
const STOPPED_CLI_MS = 5_000;
/** More than one turn writes to its log. */
const LOG_END_BYTES = 32 * 1024 * 1024;
const AFTER_STARTUP_MS = 30_000;
const RETRY_RUNNING_MS = 60_000;

function isRunning(sessionId: string): boolean {
  const state = getSessionStateManager().getSessionState(sessionId);
  return !!state && (state.status === 'running' || state.isStreaming === true);
}

async function store(sessionId: string, tokenUsage: StoredTokenUsage): Promise<void> {
  await AISessionsRepository.updateMetadata(sessionId, { metadata: { tokenUsage } });
  broadcastTokenUsage(sessionId, tokenUsage);
}

/** RunnerSessionPort.countLogs. A turn that runs now ends with a save of its own, which is counted again. */
export async function countRunnerLogs(sessionId: string, logs: string[]): Promise<void> {
  const session = await AISessionsRepository.get(sessionId);
  // A fork's log begins with its parent's, which cannot be told apart.
  if (!session || session.branchedFromSessionId) return;
  const usage = readClaudeLogs(logs, session.providerSessionId);
  if (usage) await store(sessionId, withLogUsage(session.tokenUsage, usage));
}

/** After a local turn that ended without a result: counts what its log shows of it. */
export function countStoppedTurn(sessionId: string, startedAt: number): void {
  setTimeout(() => {
    void (async () => {
      const session = await AISessionsRepository.get(sessionId);
      if (!session?.providerSessionId || session.metadata?.runner || isRunning(sessionId)) return;
      const log = await readEnd(resolveClaudeCliJsonlPath({
        configDir: resolveClaudeConfigDir(process.env),
        cwd: session.worktreePath || session.workspacePath || '',
        sessionId: session.providerSessionId,
      }));
      const usage = log && readClaudeLogs([log], session.providerSessionId, new Date(startedAt).toISOString());
      if (usage) await store(sessionId, withStoppedTurn(session.tokenUsage, usage, !!session.branchedFromSessionId));
    })().catch((error) => logger.main.warn(`[ClaudeUsage] session ${sessionId}: its stopped turn could not be counted:`, error));
  }, STOPPED_CLI_MS).unref();
}

/** Like a result: a running total written meanwhile, or else the turn's own messages. */
export function withStoppedTurn(
  stored: StoredTokenUsage | undefined,
  { spent, runningTotal }: ClaudeLogUsage,
  isFork: boolean,
): StoredTokenUsage {
  return accumulateClaudeCodeTurnUsage(stored, {
    usage: {
      input_tokens: spent.inputTokens,
      output_tokens: spent.outputTokens,
      total_tokens: spent.inputTokens + spent.outputTokens,
      cache_read_input_tokens: spent.cacheReadInputTokens,
      cache_creation_input_tokens: spent.cacheCreationInputTokens,
      cache_creation_ephemeral_5m_input_tokens: spent.cacheCreationEphemeral5mInputTokens,
      cache_creation_ephemeral_1h_input_tokens: spent.cacheCreationEphemeral1hInputTokens,
    },
    modelUsage: runningTotal ? { total: runningTotal } : {},
    isFork,
    contextFillTokens: undefined,
    contextCompacted: false,
    contextWindow: stored?.contextWindow,
  });
}

async function readEnd(file: string): Promise<string | null> {
  const handle = await fs.promises.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - LOG_END_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * The totals as they would be had every stored result been counted right. Tokens
 * never go down: a result can be missing. The cost does, because it was the wrong one.
 */
export function recountResults(stored: StoredTokenUsage | undefined, results: string[], isFork: boolean): StoredTokenUsage | undefined {
  let counted: StoredTokenUsage | undefined;
  for (const text of results) {
    let result: any;
    try {
      result = JSON.parse(text);
    } catch {
      continue;
    }
    if (result?.type !== 'result' || !modelUsageTotals(result.modelUsage)) continue;
    counted = accumulateClaudeCodeTurnUsage(counted, {
      usage: result.usage as StreamChunk['usage'],
      modelUsage: result.modelUsage,
      isFork,
      contextFillTokens: undefined,
      contextCompacted: false,
      contextWindow: undefined,
    });
  }
  if (!stored && !counted) return undefined;
  const base = stored ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const recounted = storedTotals(counted);
  return {
    ...withTotals(base, { ...combineTotals(storedTotals(base), recounted, Math.max), costUSD: recounted.costUSD }),
    ...(counted?.claudeConversationTotal ? { claudeConversationTotal: counted.claudeConversationTotal } : {}),
  };
}

/**
 * Once per installation, in the background: recounts every Claude Code session, and
 * writes out the logs of runner sessions. A session that runs is done after its turn.
 */
export function startClaudeUsageRepair(recordRunnerLogs: (sessionId: string) => Promise<void>): void {
  if (getAppSetting<boolean>(REPAIRED_SETTING)) return;
  setTimeout(() => {
    repair(recordRunnerLogs).catch((error) => logger.main.error('[ClaudeUsage] the token totals could not be recounted:', error));
  }, AFTER_STARTUP_MS).unref();
}

async function repair(recordRunnerLogs: (sessionId: string) => Promise<void>): Promise<void> {
  const { rows } = await database.query<{ id: string }>(`SELECT id FROM ai_sessions WHERE provider = 'claude-code'`);
  let pending = rows.map((row) => row.id);
  let failed = 0;
  while (pending.length > 0) {
    const running: string[] = [];
    for (const sessionId of pending) {
      try {
        const results = await database.query<{ content: string }>(
          `SELECT content FROM ai_agent_messages WHERE session_id = $1 AND direction = 'output' AND content LIKE '%"modelUsage":%' ORDER BY id`,
          [sessionId],
        );
        const session = await AISessionsRepository.get(sessionId);
        if (!session) continue;
        if (isRunning(sessionId)) {
          running.push(sessionId);
          continue;
        }
        const usage = recountResults(session.tokenUsage, results.rows.map((row) => row.content), !!session.branchedFromSessionId);
        if (usage) await store(sessionId, usage);
        if (session.metadata?.runner) await recordRunnerLogs(sessionId);
      } catch (error) {
        failed += 1;
        logger.main.warn(`[ClaudeUsage] session ${sessionId}: its totals could not be recounted:`, error);
      }
    }
    pending = running;
    if (pending.length > 0) await new Promise((resolve) => { setTimeout(resolve, RETRY_RUNNING_MS).unref(); });
  }
  logger.main.info(`[ClaudeUsage] recounted the token totals of ${rows.length - failed} of ${rows.length} Claude Code sessions`);
  setAppSetting(REPAIRED_SETTING, true);
}
