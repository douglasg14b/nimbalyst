/**
 * What a session used, read from Claude Code's own logs (`<conversation id>.jsonl`
 * and its `subagents/*.jsonl`). They have what no result reported: a turn that was
 * stopped, or that ended while this computer was disconnected from its runner.
 *
 * Two kinds of lines count:
 * - `cost-state`: the conversation's running total, written when a CLI exits. It
 *   includes calls that are nowhere else in the log, and the cost.
 * - an assistant message's usage. A message has one line per content block, all with
 *   the same usage.
 *
 * A CLI that was killed writes no `cost-state`, and the next one goes on from the
 * older total. So each stretch between two totals counts as the larger of what the
 * total grew by and what its messages add up to.
 */
import type { ClaudeTokenTotals } from '@nimbalyst/runtime/ai/server/types';
import { addTotals, combineTotals, modelUsageTotals, storedTotals, withTotals, type StoredTokenUsage } from './tokenUsageAccumulation';

export interface ClaudeLogUsage {
  spent: ClaudeTokenTotals;
  /** The last running total of the conversation asked for, which its next result goes on from. */
  runningTotal?: ClaudeTokenTotals;
}

interface Conversation {
  messages: Map<string, { at: string; usage: ClaudeTokenTotals }>;
  totals: Array<{ at: string; total: ClaudeTokenTotals }>;
  /** The running total before the part that counts; undefined when that is unknown. */
  before?: ClaudeTokenTotals;
}

const NOTHING = storedTotals(undefined);

function messageTotals(usage: Record<string, any>): ClaudeTokenTotals {
  return storedTotals({
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: 0,
    cacheReadInputTokens: usage.cache_read_input_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
    cacheCreationEphemeral5mInputTokens: usage.cache_creation?.ephemeral_5m_input_tokens,
    cacheCreationEphemeral1hInputTokens: usage.cache_creation?.ephemeral_1h_input_tokens,
  });
}

/** `since`: an ISO time; only what comes after it counts, for the end of a log. Null when nothing does. */
export function readClaudeLogs(logs: Iterable<string>, conversationId: string | null | undefined, since = ''): ClaudeLogUsage | null {
  const conversations = new Map<string, Conversation>();
  for (const log of logs) {
    let at = '';
    for (const line of log.split('\n')) {
      // Most of a log is tool output: only lines that can count or carry a time are parsed.
      const isTotal = line.includes('"cost-state"');
      if (!isTotal && !line.includes('"usage"')) {
        at = /"timestamp":"([^"]+)"/.exec(line)?.[1] ?? at;
        continue;
      }
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // the CLI was killed while it wrote this line
      }
      at = entry.timestamp ?? at; // a cost-state has none: it is as old as the line before it
      const id = entry.sessionId ?? '';
      let conversation = conversations.get(id);
      if (!conversation) conversations.set(id, conversation = { messages: new Map(), totals: [], before: since ? undefined : NOTHING });
      if (entry.type === 'cost-state') {
        const total = modelUsageTotals(entry.modelUsage);
        if (total && at <= since) conversation.before = total;
        else if (total) conversation.totals.push({ at, total });
      } else if (at > since && entry.type === 'assistant' && entry.message?.id && entry.message.usage) {
        const known = conversation.messages.get(entry.message.id);
        const usage = messageTotals(entry.message.usage);
        conversation.messages.set(entry.message.id, known ? { at: known.at, usage: combineTotals(known.usage, usage, Math.max) } : { at, usage });
      }
    }
  }

  let spent = NOTHING;
  for (const { messages, totals, before } of conversations.values()) {
    const sorted = [...messages.values()].sort((a, b) => a.at.localeCompare(b.at));
    let next = 0;
    let previous = before;
    for (const { at, total } of [...totals, { at: '\uffff', total: undefined }]) {
      let stretch = NOTHING;
      while (next < sorted.length && sorted[next].at <= at) stretch = addTotals(stretch, sorted[next++].usage);
      if (total) {
        if (previous) stretch = combineTotals(combineTotals(total, previous, (now, then) => now - then), stretch, Math.max);
        previous = total;
      }
      spent = addTotals(spent, stretch);
    }
  }
  const runningTotal = conversations.get(conversationId ?? '')?.totals.at(-1)?.total;
  return [...conversations.values()].some(({ messages, totals }) => messages.size + totals.length > 0) ? { spent, ...(runningTotal ? { runningTotal } : {}) } : null;
}

/**
 * The stored usage with everything the session's complete logs show. A counter never
 * goes down: a session can have turns its logs lack.
 */
export function withLogUsage(stored: StoredTokenUsage | undefined, log: ClaudeLogUsage): StoredTokenUsage {
  const base = stored ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  return {
    ...withTotals(base, combineTotals(storedTotals(base), log.spent, Math.max)),
    ...(log.runningTotal ? { claudeConversationTotal: log.runningTotal } : {}),
  };
}
