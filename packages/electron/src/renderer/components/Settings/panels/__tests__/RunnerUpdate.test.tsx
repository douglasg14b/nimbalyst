// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string }) => true));
vi.mock('../../../../dialogs/requestConfirmation', () => ({ requestConfirmation: confirm }));

import type { RunnerRecord } from '../../../../store/atoms/runners';
import { RunnerUpdate } from '../RunnerUpdate';

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const runner = (over: Partial<RunnerRecord> = {}) => ({
  runnerId: 'r1', name: 'proxmox-1', online: true, lastSeenAt: '', nimBytes: 0, budgetBytes: 0,
  update: { state: 'current', message: 'Version 1.2.0 is the newest.', at: '2026-12-25T10:00:00.000Z' }, ...over,
} as RunnerRecord);

function show(first: RunnerRecord, answer: unknown) {
  const invoke = vi.fn(async () => answer);
  (window as any).electronAPI = { invoke };
  const { rerender } = render(<RunnerUpdate runner={first} sessions={[]} />);
  return { invoke, update: (next: RunnerRecord) => rerender(<RunnerUpdate runner={next} sessions={[]} />) };
}

afterEach(() => {
  cleanup();
  confirm.mockClear();
  delete (window as any).electronAPI;
});

it('asks an outdated runner for its update, and shows the result once it is newer than the request', async () => {
  const { invoke, update } = show(runner({ outdated: true }), { success: true });
  fireEvent.click(button('Update'));
  await screen.findByText(/Looking for a newer version/);
  expect(invoke).toHaveBeenCalledWith('runner:update', { runnerId: 'r1', force: false });
  expect(confirm).not.toHaveBeenCalled();

  update(runner({ update: { state: 'waiting', message: 'Version 1.3.0 is ready.', at: '2026-12-25T10:05:00.000Z' } }));
  expect(screen.getByTestId('runner-update').textContent).toContain('Version 1.3.0 is ready.');

  // The run that waits goes on, so what it waits for stays on screen.
  fireEvent.click(button('Update'));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(button('Update').disabled).toBe(false));
  expect(screen.getByTestId('runner-update').textContent).toContain('Version 1.3.0 is ready.');
});

it('forces an update only after a confirmation, and shows why it was refused', async () => {
  const { invoke } = show(runner(), { success: false, error: 'this runner cannot update itself' });
  confirm.mockResolvedValueOnce(false);
  fireEvent.click(button('Force update'));
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(invoke).not.toHaveBeenCalled();

  fireEvent.click(button('Force update'));
  expect((await screen.findByRole('alert')).textContent).toBe('this runner cannot update itself');
  expect(invoke).toHaveBeenCalledWith('runner:update', { runnerId: 'r1', force: true });
});

it('offers nothing while the runner restarts', () => {
  show(runner({ restarting: true }), { success: true });
  expect([button('Update').disabled, button('Force update').disabled]).toEqual([true, true]);
});
