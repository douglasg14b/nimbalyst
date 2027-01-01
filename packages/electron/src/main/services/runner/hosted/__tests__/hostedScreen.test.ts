// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { TurnEnd } from '@nimbalyst/runner/protocol';

const app = vi.hoisted(() => ({
  send: vi.fn(),
  push: vi.fn(async () => {}),
  notify: vi.fn(async () => {}),
  sound: vi.fn(),
  state: { startSession: vi.fn(async () => {}), updateActivity: vi.fn(async () => {}), endSession: vi.fn(async () => {}), interruptSession: vi.fn(async () => {}), markTurnAlive: vi.fn() },
  rows: [] as Array<{ content: string }>,
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: app.send } }] } }));
vi.mock('../../../../utils/logger', () => ({ logger: { main: { warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../../window/WindowManager', () => ({}));
vi.mock('../../../ai/mobilePushRequest', () => ({ requestMobilePush: app.push }));
vi.mock('../../../ai/claudeCliUserPromptLog', () => ({ broadcastMessageLogged: vi.fn() }));
vi.mock('../../../ai/turnExecutingSync', () => ({ publishTurnNotExecuting: vi.fn() }));
vi.mock('../../../NotificationService', () => ({ notificationService: { showNotification: app.notify, showBlockedNotification: vi.fn() } }));
vi.mock('../../../SessionFileTracker', () => ({ sessionFileTracker: {} }));
vi.mock('../../../SoundNotificationService', () => ({ SoundNotificationService: { getInstance: () => ({ playCompletionSound: app.sound }) } }));
vi.mock('../../../SyncedAgentMessagesStore', () => ({ publishStoredMessages: vi.fn() }));
vi.mock('../../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }), isDesktopTrulyAway: () => false }));
vi.mock('../../../ToolCallMatcher', () => ({ toolCallMatcher: { matchSession: vi.fn(async () => 0) } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => app.state }));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({ AgentMessagesRepository: { create: async (row: { content: string }) => void app.rows.push(row) } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: async () => ({ id: 's1', title: 'Worker', workspacePath: '/projects/one' }) } }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({ TranscriptMigrationRepository: { getService: () => ({ processNewMessages: async () => {} }) } }));

import { HostedScreenOutput, type HostedScreenDeps } from '../hostedScreen';

const deps = { forwardPort: vi.fn(), turnEnded: vi.fn() };
const screen = new HostedScreenOutput(deps as unknown as HostedScreenDeps);
const sent = (channel: string) => app.send.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload);
const end = (outcome: TurnEnd['outcome'], more: Partial<TurnEnd> = {}) => screen.status('s1', 'idle', { outcome, ...more } as TurnEnd);

beforeEach(() => {
  vi.clearAllMocks();
  app.rows.length = 0;
});

it('sends a critical notification of the agent to the phone as well, also when the user seems to be here', async () => {
  await screen.task('s1', { do: 'notify', title: 'Done', body: 'Have a look' }, 't1');
  expect(app.push).not.toHaveBeenCalled();
  await screen.task('s1', { do: 'notify', title: 'Help', body: 'I am stuck', urgency: 'critical' }, 't2');
  expect(app.push.mock.calls).toEqual([['s1', 'Worker', 'I am stuck', { force: true, reason: 'notify_urgent' }]]);
  expect(app.notify.mock.calls.map(([shown]: unknown[]) => shown)).toMatchObject([{ body: 'Have a look', urgency: 'normal' }, { body: 'I am stuck', urgency: 'critical' }]);
});

it('tells the user when something the agent was promised did not work', async () => {
  deps.forwardPort.mockRejectedValueOnce(new Error('no such port'));
  await screen.task('s1', { do: 'port', port: 5173 }, 't1');
  expect(app.rows.map(({ content }) => JSON.parse(content).content)).toEqual(['The agent wanted to open a port of its dev container here, which failed: no such port']);
});

it('ends a turn the way it ended on the runner', async () => {
  await end('completed', { summary: 'all done' });
  expect(app.notify.mock.calls).toMatchObject([[{ body: 'all done' }]]);
  expect(app.sound).toHaveBeenCalledTimes(1);

  await end('usage_limit', { error: 'limit reached', limitType: 'five_hour' });
  expect(sent('ai:error')).toEqual([{ sessionId: 's1', message: 'limit reached', isAuthError: false, isUsageLimit: true }]);
  expect(app.push.mock.calls).toEqual([['s1', 'Worker', 'Error occurred', { force: true, reason: 'agent_error' }]]);

  await end('stopped');
  expect(app.state.interruptSession).toHaveBeenCalledTimes(1);
  expect(app.state.endSession).toHaveBeenCalledTimes(2);
  expect(app.sound).toHaveBeenCalledTimes(1);
  expect(deps.turnEnded.mock.calls.map(([, , { outcome }]) => outcome)).toEqual(['completed', 'usage_limit', 'stopped']);
});
