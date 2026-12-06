// @vitest-environment node
import { expect, it } from 'vitest';
import { sessionListMetadata } from '../sessionListMetadata';

it('retains external source and activity without changing provider or workspace ownership', () => {
  expect(sessionListMetadata({ id: 'external', createdAt: 1, updatedAt: 2, provider: 'openai-codex', externalSource: 'openai-codex', externalLastActivityAt: 3 }, '/parent')).toMatchObject({
    id: 'external', provider: 'openai-codex', workspaceId: '/parent', externalSource: 'openai-codex', externalLastActivityAt: 3,
  });
  expect(sessionListMetadata({ id: 'local', createdAt: 1, updatedAt: 2 }, '/parent').externalSource).toBeUndefined();
});

vi.mock('../../index', async () => {
  const { createStore } = await import('jotai'); return { store: createStore() };
});
vi.mock('../sessions', async () => {
  const { atom } = await import('jotai');
  const stores = new Map<string, any>();
  const sessionStoreAtom = (id: string) => { if (!stores.has(id)) stores.set(id, atom<any>(null)); return stores.get(id); };
  return { sessionRegistryAtom: atom(new Map()), sessionListWorkspaceAtom: atom('/parent'), refreshSessionListAtom: atom(null, () => {}), sessionChildrenAtom: () => atom([]), sessionParentIdAtom: () => atom(null), sessionStoreAtom };
});
vi.mock('../workstreamState', async () => {
  const { atom } = await import('jotai'); return { workstreamStateAtom: () => atom({}) };
});
import { vi } from 'vitest';
import { store } from '../../index';
import { sessionRegistryAtom } from '../sessions';
import { initSessionListListeners } from '../../listeners/sessionListListeners';
it('routes targeted external metadata updates into the registry without changing sibling entries', () => {
  const handlers = new Map<string, (...args: any[]) => void>();
  vi.stubGlobal('window', { electronAPI: { on: (channel: string, handler: any) => { handlers.set(channel, handler); return () => {}; } } });
  const own = sessionListMetadata({ id: 'own', createdAt: 1, updatedAt: 2 }, '/parent');
  const sibling = sessionListMetadata({ id: 'sibling', createdAt: 1, updatedAt: 2 }, '/parent');
  store.set(sessionRegistryAtom, new Map([['own', own], ['sibling', sibling]]));
  const dispose = initSessionListListeners();
  try {
    handlers.get('sessions:session-updated')!('own', { externalSource: 'claude-code', externalLastActivityAt: 42 });
    expect(store.get(sessionRegistryAtom).get('own')).toMatchObject({ externalSource: 'claude-code', externalLastActivityAt: 42 });
    expect(store.get(sessionRegistryAtom).get('sibling')).toBe(sibling);
  } finally { dispose(); vi.unstubAllGlobals(); }
});

import { sessionStoreAtom } from '../sessions';
it('merges runner sync state into the loaded session without rewriting the registry', () => {
  const handlers = new Map<string, (...args: any[]) => void>();
  vi.stubGlobal('window', { electronAPI: { on: (channel: string, handler: any) => { handlers.set(channel, handler); return () => {}; } } });
  const registry = new Map([['own', sessionListMetadata({ id: 'own', createdAt: 1, updatedAt: 2 }, '/parent')]]);
  store.set(sessionRegistryAtom, registry);
  store.set(sessionStoreAtom('own'), { id: 'own', provider: 'claude-code', createdAt: 1, updatedAt: 2, messages: [], metadata: { runner: { runnerId: 'r1' } } } as any);
  const dispose = initSessionListListeners();
  try {
    handlers.get('sessions:session-updated')!('own', { runnerSync: { branch: 'runner/x', uncommitted: true } });
    expect(store.get(sessionStoreAtom('own'))?.metadata).toEqual({ runner: { runnerId: 'r1' }, runnerSync: { branch: 'runner/x', uncommitted: true } });
    expect(store.get(sessionRegistryAtom)).toBe(registry);
  } finally { dispose(); vi.unstubAllGlobals(); }
});

import { sessionBackgroundTasksAtom, describeBackgroundWait } from '../sessionBackgroundTasks';
it('keeps background-wait updates out of the registry and clears them on an empty list', () => {
  const handlers = new Map<string, (...args: any[]) => void>();
  vi.stubGlobal('window', { electronAPI: { on: (channel: string, handler: any) => { handlers.set(channel, handler); return () => {}; } } });
  const registry = new Map([['own', sessionListMetadata({ id: 'own', createdAt: 1, updatedAt: 2 }, '/parent')]]);
  store.set(sessionRegistryAtom, registry);
  const dispose = initSessionListListeners();
  try {
    const tasks = [{ taskId: 't1', description: 'Run the gates', taskType: 'local_bash', startedAt: 0 }];
    handlers.get('sessions:session-updated')!('own', { backgroundTasks: tasks });
    expect(store.get(sessionBackgroundTasksAtom('own'))).toEqual(tasks);
    // No registry rewrite, so list subscribers do not re-render on every task change.
    expect(store.get(sessionRegistryAtom)).toBe(registry);
    expect(describeBackgroundWait(tasks, 12 * 60_000)).toBe('Waiting on background task: Run the gates (12m)');
    handlers.get('sessions:session-updated')!('own', { backgroundTasks: [] });
    expect(store.get(sessionBackgroundTasksAtom('own'))).toEqual([]);
  } finally { dispose(); vi.unstubAllGlobals(); }
});
