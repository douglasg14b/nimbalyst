// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: () => null,
}));

import { RunnerPortsPanel } from '../RunnerPortsPanel';
import { runnerPortsAtom } from '../../../store/atoms/runners';

function renderPanel(invoke: ReturnType<typeof vi.fn>, forwards: Array<{ remotePort: number; localPort: number }> = []) {
  (window as any).electronAPI = { invoke };
  const store = createStore();
  store.set(runnerPortsAtom, {
    forwards: forwards.map((f) => ({ sessionId: 's1', ...f, url: `http://localhost:${f.localPort}/`, connections: 0, createdAt: '2026-12-07T00:00:00.000Z' })),
    problems: {},
  });
  render(<Provider store={store}><RunnerPortsPanel sessionId="s1" /></Provider>);
}

describe('RunnerPortsPanel', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  it('offers the listening ports that are not forwarded yet, and forwards and opens one on request', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'runner:ports:list') {
        return { success: true, running: true, ports: [{ port: 5173, address: '::1', process: 'node vite' }, { port: 3000, address: '0.0.0.0' }] };
      }
      return { success: true };
    });
    renderPanel(invoke, [{ remotePort: 3000, localPort: 3000 }]);

    await waitFor(() => expect(screen.getAllByTestId('runner-ports-listening')).toHaveLength(1));
    expect(screen.getByTestId('runner-ports-listening').textContent).toContain('5173');
    fireEvent.click(screen.getByRole('button', { name: 'Forward and open' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('runner:ports:forward', { sessionId: 's1', port: 5173, open: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('runner:ports:stop', { sessionId: 's1', port: 3000 }));
  });

  it('says the VM is not running instead of listing nothing, and forwards a typed port without opening it', async () => {
    const invoke = vi.fn(async (channel: string) => (channel === 'runner:ports:list'
      ? { success: true, running: false, ports: [] }
      : { success: false, error: 'Could not listen on 127.0.0.1 and ::1' }));
    renderPanel(invoke);

    await screen.findByText(/VM is not running/);
    fireEvent.change(screen.getByLabelText('Port to forward'), { target: { value: '8080' } });
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('runner:ports:forward', { sessionId: 's1', port: 8080, open: false }));
    await screen.findByText('Could not listen on 127.0.0.1 and ::1');
  });
});
