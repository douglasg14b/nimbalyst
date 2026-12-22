/**
 * What a runner session's CLI did after this computer last heard from it, read
 * from the conversation file (`<conversation id>.jsonl`) copied back from the runner.
 */
import type { RecoveredChunk } from '@nimbalyst/runtime/ai/server/providers/claudeCode/runnerExecution';

interface Entry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  toolUseResult?: unknown;
  message?: { content?: unknown; stop_reason?: string | null };
}

/** A user entry that answers tool calls; the others are prompts, which this computer wrote or does not show. */
function isToolResult({ type, message }: Entry): boolean {
  return type === 'user' && Array.isArray(message?.content) && message.content.some((block) => block?.type === 'tool_result');
}

function parse(line: string): Entry | null {
  try {
    return JSON.parse(line) as Entry;
  } catch {
    return null; // the CLI was killed while it wrote its last line
  }
}

/** The messages after the last one in `stored`, and whether the conversation ends with a completed answer. */
export function missedMessages(conversation: string, stored: ReadonlySet<string>): { chunks: RecoveredChunk[]; finished: boolean } {
  const entries = conversation.split('\n').map(parse).filter((entry): entry is Entry & { uuid: string } =>
    !!entry?.uuid && !!entry.message && !entry.isMeta && !entry.isSidechain && (entry.type === 'user' || entry.type === 'assistant'));
  // Nothing stored of this file (a fork's first turn, whose file begins with a copy of its parent): only what follows the prompt.
  const lastKnown = entries.findLastIndex((entry) => stored.has(entry.uuid));
  const from = lastKnown >= 0 ? lastKnown : entries.findLastIndex((entry) => entry.type === 'user' && !isToolResult(entry));
  const chunks = entries.slice(from + 1)
    .filter((entry) => entry.type === 'assistant' || isToolResult(entry))
    .map((entry): RecoveredChunk => ({
      type: entry.type as RecoveredChunk['type'],
      message: entry.message,
      parent_tool_use_id: null,
      session_id: entry.sessionId,
      uuid: entry.uuid,
      ...(entry.toolUseResult !== undefined ? { tool_use_result: entry.toolUseResult } : {}),
    }));
  const last = entries.at(-1);
  return { chunks, finished: last?.type === 'assistant' && last.message?.stop_reason === 'end_turn' };
}
