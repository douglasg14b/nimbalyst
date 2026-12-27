// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('../../../utils/store', () => ({ getAppSetting: () => undefined, setAppSetting: () => {} }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

import { readClaudeLogs, withLogUsage } from '../claudeLogUsage';
import { recountResults, withStoppedTurn } from '../claudeUsageRecords';

const at = (minute: number) => `2026-12-26T10:${String(minute).padStart(2, '0')}:00.000Z`;
const message = (minute: number, id: string, output: number, cacheRead: number, sessionId = 'c1') => JSON.stringify({
  type: 'assistant', timestamp: at(minute), sessionId,
  message: { id, usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0 } },
});
const total = (output: number, cacheRead: number, costUSD: number, sessionId = 'c1') => JSON.stringify({
  type: 'cost-state', sessionId,
  modelUsage: { 'claude-opus': { inputTokens: 3, outputTokens: output, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: 0, costUSD } },
});
const log = (...lines: string[]) => lines.join('\n');

describe('readClaudeLogs', () => {
  it('counts a message once, a subagent\'s log too, and nothing twice that the running total has', () => {
    const main = log(message(1, 'm1', 100, 1_000), message(1, 'm1', 100, 1_000), message(3, 'm2', 50, 2_000), total(260, 3_500, 1.5));
    const subagent = log(message(2, 's1', 80, 400));
    expect(readClaudeLogs([main, subagent], 'c1')).toMatchObject({
      // 230 in messages, 30 more in a call no log shows.
      spent: { outputTokens: 260, cacheReadInputTokens: 3_500, costUSD: 1.5 },
      runningTotal: { outputTokens: 260 },
    });
  });

  it('counts the messages of CLIs that were killed before they wrote a total', () => {
    const killedTwice = log(
      message(1, 'm1', 100, 1_000), total(100, 1_000, 1),
      message(2, 'm2', 500, 5_000), // killed: the next total goes on from the one before
      message(3, 'm3', 40, 2_000), total(140, 3_000, 1.4),
      message(4, 'm4', 7, 3_000), '{"type":"assistant","timest',
    );
    expect(readClaudeLogs([killedTwice], 'c1')).toMatchObject({
      spent: { outputTokens: 100 + 540 + 7, cacheReadInputTokens: 1_000 + 7_000 + 3_000 },
      runningTotal: { outputTokens: 140 },
    });
  });

  it('returns null for logs without usage', () => {
    expect(readClaudeLogs([log('{"type":"user","timestamp":"2026-12-26T10:00:00.000Z"}')], 'c1')).toBeNull();
  });
});

describe('withLogUsage', () => {
  const read = (...lines: string[]) => readClaudeLogs([log(...lines)], 'c1')!;

  it('raises the counters to what the logs show, never lowers one, and keeps the context meter', () => {
    const currentContext = { tokens: 9, contextWindow: 200_000 };
    const stored = { inputTokens: 1, outputTokens: 20, totalTokens: 21, cacheReadInputTokens: 99_000, costUSD: 0.5, currentContext };
    const usage = read(message(1, 'm1', 100, 1_000), total(100, 1_000, 1));
    const next = withLogUsage(stored, usage);
    expect(next).toMatchObject({ inputTokens: 3, outputTokens: 100, totalTokens: 103, cacheReadInputTokens: 99_000, costUSD: 1, currentContext });
    expect(withLogUsage(next, usage)).toEqual(next);
  });
});

describe('withStoppedTurn', () => {
  const stored = withLogUsage(undefined, readClaudeLogs([log(message(1, 'm1', 100, 1_000), total(100, 1_000, 1))], 'c1')!);
  const since = (...lines: string[]) => readClaudeLogs([log(message(1, 'm1', 100, 1_000), total(100, 1_000, 1), ...lines)], 'c1', at(5))!;

  it('counts by the total the stopped CLI wrote, or by the turn\'s messages when it wrote none', () => {
    const withTotal = withStoppedTurn(stored, since(message(6, 'm2', 30, 1_100), total(135, 2_200, 1.3)), false);
    expect(withTotal).toMatchObject({ outputTokens: 135, cacheReadInputTokens: 2_200 });
    expect(withTotal.costUSD).toBeCloseTo(1.3);

    expect(withStoppedTurn(stored, since(message(6, 'm2', 30, 1_100)), false)).toMatchObject({ outputTokens: 130, cacheReadInputTokens: 2_100, costUSD: 1 });
    expect(since()).toBeNull();
  });
});

describe('recountResults', () => {
  const result = (output: number, runningOutput: number, costUSD: number) => JSON.stringify({
    type: 'result', usage: { input_tokens: 0, output_tokens: output },
    modelUsage: { 'claude-opus': { outputTokens: runningOutput, costUSD } },
  });

  it('replaces a cost that added up running totals, and keeps tokens no result shows', () => {
    const stored = { inputTokens: 400, outputTokens: 30, totalTokens: 430, costUSD: 28.29, contextWindow: 200_000 };
    expect(recountResults(stored, [result(10, 10, 6.08), result(10, 25, 10.92), 'not json', result(10, 40, 11.29)], false))
      .toMatchObject({ inputTokens: 400, outputTokens: 40, totalTokens: 440, costUSD: 11.29, contextWindow: 200_000, claudeConversationTotal: { outputTokens: 40 } });
    // No result to tell the real cost: none is better than a wrong one.
    expect(recountResults(stored, [], false)).toMatchObject({ outputTokens: 30, costUSD: 0 });
    expect(recountResults(undefined, [], false)).toBeUndefined();
  });
});
