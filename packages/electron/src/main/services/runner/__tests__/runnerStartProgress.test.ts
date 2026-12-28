// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlEvent } from '@nimbalyst/runner/protocol';
import { RunnerStartProgress, SETUP_PROGRESS_EVENT } from '../runnerStartProgress';

afterEach(() => vi.useRealTimers());

describe('RunnerStartProgress', () => {
  it('passes on why a session waits for memory in the runner\'s own words, and names the dev container for its setup steps', async () => {
    vi.useFakeTimers();
    const LOW = 'The runner is low on memory: 4 GB of its 56.5 GB is left.';
    const events: ControlEvent[] = [];
    const add = (detail: Record<string, unknown>) => events.unshift({ id: events.length + 1, at: '', kind: SETUP_PROGRESS_EVENT, detail });
    const said: string[] = [];
    const progress = new RunnerStartProgress('s1', { events: async () => events, report: (text) => said.push(text), onError: (error) => { throw error; }, firstPollMs: 1, pollMs: 1 });
    add({ text: LOW, waiting: true });
    await vi.advanceTimersByTimeAsync(5);
    add({ text: 'pnpm install' });
    await vi.advanceTimersByTimeAsync(5);
    progress.stop();
    expect(said).toEqual([`Queued. ${LOW} It starts by itself.`, 'Dev container: pnpm install']);
  });

  it('says nothing about the wait of an earlier start that was stopped', async () => {
    vi.useFakeTimers();
    const events: ControlEvent[] = [
      { id: 2, at: '', kind: 'session.waited_for_memory', detail: { admitted: false } },
      { id: 1, at: '', kind: SETUP_PROGRESS_EVENT, detail: { text: 'low on memory', waiting: true } },
    ];
    const report = vi.fn();
    const progress = new RunnerStartProgress('s1', { events: async () => events, report, onError: (error) => { throw error; }, firstPollMs: 1, pollMs: 1 });
    await vi.advanceTimersByTimeAsync(5);
    progress.stop();
    expect(report).not.toHaveBeenCalled();
  });
});
