// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string }) => true));
vi.mock('../../../../dialogs/requestConfirmation', () => ({ requestConfirmation: confirm }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));

import { runnerSessionTitlesAtom, type RunnerRecord, type RunnerSessionRecord } from '../../../../store/atoms/runners';
import { RunnerSessions } from '../RunnerSessions';

const runner = { runnerId: 'r1', name: 'proxmox-1', online: true, lastSeenAt: '', nimBytes: 0, budgetBytes: 0 } as RunnerRecord;

function session(sessionId: string, over: Partial<RunnerSessionRecord> = {}): RunnerSessionRecord {
  return {
    sessionId, runnerId: 'r1', state: 'stopped', createdAt: '', lastActiveAt: '', turn: 1, work: 'copied',
    bytes: { ws: 1e9, docker: 0, home: 0 }, processes: 0, ...over,
  };
}

function show(sessions: RunnerSessionRecord[], invoke: (channel: string, params: unknown) => Promise<unknown>) {
  const spy = vi.fn(invoke);
  (window as any).electronAPI = { invoke: spy };
  const store = createStore();
  store.set(runnerSessionTitlesAtom, { known: 'Fix the parser' });
  render(<Provider store={store}><RunnerSessions runner={runner} sessions={sessions} /></Provider>);
  return spy;
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('RunnerSessions', () => {
  afterEach(() => {
    cleanup();
    confirm.mockClear();
    delete (window as any).electronAPI;
  });

  it('lists a session this computer does not have, and deletes it only after a confirmation that says what is lost', async () => {
    const invoke = show([session('left-over', { branch: 'runner/old', work: 'unsaved' })], async (channel) => (
      channel === 'runner:session:delete' ? { success: false, error: 'runner r1 is not connected' } : { success: true, usage: null }
    ));
    const row = screen.getByTestId('runner-session-row');
    expect(row.textContent).toContain('runner/old');
    expect(row.textContent).toContain('Not on this computer');

    fireEvent.click(within(row).getByRole('button'));
    expect(button('Free its space').disabled).toBe(true);
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(button('Delete from runner'));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('only copy') })));
    expect(invoke).not.toHaveBeenCalledWith('runner:session:delete', expect.anything());

    fireEvent.click(button('Delete from runner'));
    expect((await screen.findByRole('alert')).textContent).toBe('runner r1 is not connected');
    expect(invoke).toHaveBeenCalledWith('runner:session:delete', { runnerId: 'r1', sessionId: 'left-over' });
  });

  it('frees space without a confirmation, and blocks the other actions meanwhile', async () => {
    let finish!: (answer: unknown) => void;
    const invoke = show([session('known')], (channel) => (
      channel === 'runner:session:free' ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ success: true, usage: null })
    ));
    fireEvent.click(screen.getByText('Fix the parser'));
    fireEvent.click(button('Free its space'));
    expect(invoke).toHaveBeenCalledWith('runner:session:free', { runnerId: 'r1', sessionId: 'known' });
    expect(button('Freeing…').disabled).toBe(true);
    expect(button('Delete from runner').disabled).toBe(true);
    finish({ success: true });
    await waitFor(() => expect(button('Free its space').disabled).toBe(false));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('reads the largest folders only when a session is opened, and again after a failure', async () => {
    const answers: unknown[] = [
      { success: false, error: 'timeout' },
      { success: true, usage: { at: '2026-12-24T16:00:00.000Z', folders: [{ part: 'docker', path: 'image postgres:16', bytes: 4e8 }] } },
    ];
    const invoke = show([session('known')], async () => answers.shift());
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Fix the parser'));
    await screen.findByText(/timeout/);
    fireEvent.click(button('Try again'));
    await screen.findByText('Docker image postgres:16');
    expect(invoke.mock.calls).toEqual(Array(2).fill(['runner:session:usage', { runnerId: 'r1', sessionId: 'known' }]));
  });
});
