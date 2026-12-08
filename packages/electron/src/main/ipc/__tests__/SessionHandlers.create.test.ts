// @vitest-environment node
import { beforeAll, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ handlers: new Map<string, Function>(), create: vi.fn(), get: vi.fn(), updateMetadata: vi.fn(), purge: vi.fn(async () => {}) }));
vi.mock('../../services/runner/runnerRegistration', () => ({
  getRunnerService: () => ({ purgeSessions: h.purge, purgeSessionIds: h.purge, onState: vi.fn(), refreshState: vi.fn(), retryPendingPurges: vi.fn() }),
  getRunnerSettingsStore: () => ({ isConfigured: () => false, view: vi.fn(), update: vi.fn() }),
  getRunnerPorts: () => ({ onChange: vi.fn() }),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', on: vi.fn(), getName: () => 'x', getVersion: () => '1' }, ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (k: string, f: Function) => h.handlers.set(k, f), safeOn: vi.fn(), removeHandler: vi.fn() }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { create: h.create, get: h.get, updateMetadata: h.updateMetadata } }));

// SessionHandlers pulls in most of main; import and register once for the file.
beforeAll(async () => {
  const { registerSessionHandlers } = await import('../SessionHandlers');
  await registerSessionHandlers();
}, 60_000);

it('creates a workstream container row and never lets the renderer type any other session', async () => {
  const create = (session: Record<string, unknown>) =>
    h.handlers.get('sessions:create')!({}, { session: { provider: 'claude-code', ...session }, workspaceId: '/p' });
  await create({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  await create({ id: 'other', sessionType: 'blitz' });
  expect(h.create.mock.calls[0][0]).toMatchObject({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  expect(h.create.mock.calls[1][0].sessionType).toBeUndefined();
});

it('locks the runner once the session has a conversation, and never takes runner sync state from the renderer', async () => {
  const update = h.handlers.get('sessions:update-metadata')!;
  const rows: Record<string, any> = {
    fresh: { id: 'fresh', provider: 'claude-code', messages: [], metadata: {}, providerSessionId: null },
    started: { id: 'started', provider: 'claude-code', messages: [{}], metadata: { runner: { runnerId: 'r1' } }, providerSessionId: 'conv-1' },
  };
  h.get.mockImplementation(async (id: string) => rows[id] ?? null);
  h.updateMetadata.mockClear();

  expect(await update({}, 'fresh', { metadata: { runner: { runnerId: 'r1' }, runnerSync: { kitSeq: 9 } } })).toEqual({ success: true });
  expect(h.updateMetadata.mock.calls[0][1].metadata).toEqual({ runner: { runnerId: 'r1' } });

  const refused = await update({}, 'started', { metadata: { runner: null } });
  expect(refused.success).toBe(false);
  expect(refused.error).toMatch(/cannot change after its first turn/);
  expect(h.updateMetadata).toHaveBeenCalledTimes(1);

  const extended = await h.handlers.get('sessions:update-session-metadata')!({}, 'started', { runner: { runnerId: 'r2' } });
  expect(extended.success).toBe(false);
  expect(h.updateMetadata).toHaveBeenCalledTimes(1);
});

it('drops the runner binding when a session moves to a provider that cannot run on a runner', async () => {
  const row = { id: 'switch', provider: 'claude-code', messages: [], metadata: { runner: { runnerId: 'r1' } }, providerSessionId: null };
  h.get.mockImplementation(async (id: string) => (id === 'switch' ? row : null));
  h.updateMetadata.mockClear();
  expect(await h.handlers.get('sessions:update-metadata')!({}, 'switch', { model: 'openai-codex:gpt-5.5' })).toEqual({ success: true });
  expect(h.updateMetadata.mock.calls[0][1]).toMatchObject({ provider: 'openai-codex', metadata: { runner: null } });
  h.updateMetadata.mockClear();
});

it('asks the runner service to purge an archived session without waiting on it', async () => {
  const row = { id: 'arch', provider: 'claude-code', messages: [], metadata: { runner: { runnerId: 'r1' } } };
  h.get.mockImplementation(async (id: string) => (id === 'arch' ? row : null));
  h.purge.mockClear();
  expect(await h.handlers.get('sessions:update-metadata')!({}, 'arch', { isArchived: true })).toEqual({ success: true });
  await vi.waitFor(() => expect(h.purge).toHaveBeenCalledWith(['arch'], 'archived'));
  h.updateMetadata.mockClear();
});

it('moves a session without naming its new parent as manager; only an undo restores a manager', async () => {
  const rows: Record<string, any> = {
    s: { id: 's', workspacePath: '/p', parentSessionId: null, createdBySessionId: 'spawner' },
    ws: { id: 'ws', workspacePath: '/p', sessionType: 'workstream' },
    spawner: { id: 'spawner', workspacePath: '/p' },
  };
  h.get.mockImplementation(async (id: string) => rows[id] ?? null);
  const setParent = h.handlers.get('sessions:set-parent')!;
  expect(await setParent({}, { sessionId: 's', newParentId: 'ws', workspacePath: '/p' })).toMatchObject({ success: true });
  // Absent, so the store keeps or drops the existing manager by the move rule.
  expect(h.updateMetadata.mock.calls[0][1]).not.toHaveProperty('createdBySessionId');
  expect(h.updateMetadata.mock.calls[0][1]).toMatchObject({ parentSessionId: 'ws' });
  await setParent({}, { sessionId: 's', newParentId: null, workspacePath: '/p', restoreManagerId: 'spawner' });
  expect(h.updateMetadata.mock.calls[1][1]).toMatchObject({ parentSessionId: null, createdBySessionId: 'spawner' });
});
