// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, params?: unknown) => unknown>(),
  service: {
    saveOnRunner: vi.fn(async () => {}),
    freeOnRunner: vi.fn(async () => {}),
    deleteFromRunner: vi.fn(async () => {}),
    sessionUsage: vi.fn(async (): Promise<unknown> => null),
    updateRunner: vi.fn(async (_runnerId: string, _force: boolean) => {}),
    refreshState: vi.fn(async () => ({})),
    retryPendingPurges: vi.fn(async () => {}),
    onState: vi.fn(),
  },
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (event: unknown, params?: unknown) => unknown) => { mocks.handlers.set(channel, handler); },
}));
vi.mock('../../utils/logger', () => ({ logger: { aiClaudeCode: { warn: vi.fn() } } }));
vi.mock('../../utils/systemShell', () => ({ systemShell: {} }));
vi.mock('../../mcp/metaAgentServer', () => ({ setForwardPortFn: vi.fn(), setListRunnersFn: vi.fn() }));
vi.mock('../../services/runner/runnerChildStart', () => ({
  setRunnerGithubTokenCheck: vi.fn(), setRunnerLastTurnCheck: vi.fn(), setRunnerSpawnStatusProvider: vi.fn(),
}));
vi.mock('../../services/runner/runnerRegistration', () => ({
  getLocalRunner: () => ({ onChange: vi.fn() }),
  getRunnerPorts: () => ({ onChange: vi.fn() }),
  getRunnerRepoNames: vi.fn(),
  getRunnerService: () => mocks.service,
  getRunnerSessionTitles: vi.fn(),
  getRunnerSettingsStore: vi.fn(),
  localRunnerSettingsStore: {},
}));

import { registerRunnerHandlers } from '../RunnerHandlers';

const invoke = async (channel: string, params?: unknown) => mocks.handlers.get(channel)!({}, params);

/** State reads by when they happened: before the first delay, after it, and two polls later. */
const reads: number[] = [];

beforeAll(async () => {
  vi.useFakeTimers();
  registerRunnerHandlers();
  for (const ms of [0, 10_000, 20_000, 30_000]) {
    await vi.advanceTimersByTimeAsync(ms);
    reads.push(mocks.service.refreshState.mock.calls.length);
  }
  vi.useRealTimers();
});

// Sessions marked complete, saves to fetch and cut off turns are all handled at a state read.
it('reads the runners soon after the start and every 30 s, without Settings open', () => {
  expect(reads).toEqual([0, 1, 2, 3]);
});

it('runner:update passes on the runner and force, and answers an error as text', async () => {
  expect(await invoke('runner:update', { runnerId: 'r1' })).toEqual({ success: true });
  expect(await invoke('runner:update', { runnerId: 'r1', force: true })).toEqual({ success: true });
  expect(mocks.service.updateRunner.mock.calls).toEqual([['r1', false], ['r1', true]]);

  mocks.service.updateRunner.mockRejectedValueOnce(new Error('this runner cannot update itself'));
  expect(await invoke('runner:update', { runnerId: 'r1' })).toEqual({ success: false, error: 'this runner cannot update itself' });
  await expect(invoke('runner:update', {})).rejects.toThrow('requires runnerId');
});

describe('runner:session:* handlers', () => {
  it.each([
    ['runner:session:save', mocks.service.saveOnRunner],
    ['runner:session:free', mocks.service.freeOnRunner],
    ['runner:session:delete', mocks.service.deleteFromRunner],
    ['runner:session:usage', mocks.service.sessionUsage],
  ])('%s passes on the runner and session, answers an error as text, and refuses missing ids', async (channel, method) => {
    expect(await invoke(channel, { runnerId: 'r1', sessionId: 's1' })).toMatchObject({ success: true });
    expect(method).toHaveBeenCalledWith('r1', 's1');

    method.mockRejectedValueOnce(new Error('session s1 cannot be freed: Claude is running in it'));
    expect(await invoke(channel, { runnerId: 'r1', sessionId: 's1' })).toEqual({ success: false, error: 'session s1 cannot be freed: Claude is running in it' });

    await expect(invoke(channel, { sessionId: 's1' })).rejects.toThrow('requires runnerId');
    await expect(invoke(channel, { runnerId: 'r1' })).rejects.toThrow('requires sessionId');
    expect(method).toHaveBeenCalledTimes(2);
  });

  it('answers the folders, or null when they were never read', async () => {
    expect(await invoke('runner:session:usage', { runnerId: 'r1', sessionId: 's1' })).toEqual({ success: true, usage: null });
    const usage = { at: 'now', folders: [] };
    mocks.service.sessionUsage.mockResolvedValueOnce(usage);
    expect(await invoke('runner:session:usage', { runnerId: 'r1', sessionId: 's1' })).toEqual({ success: true, usage });
  });
});
