// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: () => null,
}));

vi.mock('../../../hooks/useFloatingMenu', () => ({
  FloatingPortal: ({ children }: { children: React.ReactNode }) => children,
  useFloatingMenu: () => ({
    isOpen: true,
    setIsOpen: vi.fn(),
    refs: { setReference: vi.fn(), setFloating: vi.fn() },
    floatingStyles: {},
    getReferenceProps: () => ({}),
    getFloatingProps: () => ({}),
  }),
}));

import { RunnerSelector } from '../RunnerSelector';
import { runnerStateAtom } from '../../../store/atoms/runners';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';

function renderSelector(onRunnerChange = vi.fn()) {
  const store = createStore();
  store.set(runnerStateAtom, {
    configured: true,
    runners: [{ runnerId: 'runner-1', name: 'Build box', online: true } as any],
    sessions: [],
    bases: [],
    at: '2026-12-06T00:00:00.000Z',
  });
  store.set(activeWorkspacePathAtom, '/projects/app');
  render(
    <Provider store={store}>
      <RunnerSelector runnerId={null} onRunnerChange={onRunnerChange} />
    </Provider>
  );
  return onRunnerChange;
}

describe('RunnerSelector', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  it('asks main to prepare the project environment when a runner is picked, and not for Local', () => {
    const invoke = vi.fn().mockResolvedValue({ status: 'observed' });
    (window as any).electronAPI = { invoke };
    const onRunnerChange = renderSelector();

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Local/ }));
    expect(onRunnerChange).toHaveBeenLastCalledWith(null);
    expect(invoke).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Build box/ }));
    expect(onRunnerChange).toHaveBeenLastCalledWith('runner-1');
    expect(invoke).toHaveBeenCalledWith('runner:prepare', { workspacePath: '/projects/app', runnerId: 'runner-1' });
  });
});
