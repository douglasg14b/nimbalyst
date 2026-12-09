// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeUsageData } from '../../../../shared/claudeUsage';
import { RunnerUsageGate, usageLimitFromReading } from '../runnerUsageGate';

const reading = (fiveHour: number | null, sevenDay: number): ClaudeUsageData => ({
  fiveHour: fiveHour === null ? null : { utilization: fiveHour, resetsAt: '2026-12-08T22:00:00Z' },
  sevenDay: { utilization: sevenDay, resetsAt: '2026-12-12T08:00:00Z' },
  lastUpdated: 0,
});

describe('usageLimitFromReading', () => {
  it('blocks at 100% of the 5-hour or weekly window, with the later reset when both are reached', () => {
    expect(usageLimitFromReading(reading(99, 99))).toBeNull();
    expect(usageLimitFromReading(reading(null, 40))).toBeNull();
    expect(usageLimitFromReading(reading(100, 40))).toEqual({ limitType: 'five_hour', resetsAtMs: Date.parse('2026-12-08T22:00:00Z') });
    expect(usageLimitFromReading(reading(null, 100))).toEqual({ limitType: 'seven_day', resetsAtMs: Date.parse('2026-12-12T08:00:00Z') });
    expect(usageLimitFromReading(reading(100, 100))?.limitType).toBe('seven_day');
  });
});

describe('RunnerUsageGate', () => {
  const make = (fetchUsage: (token: string) => Promise<ClaudeUsageData>) => {
    let now = 1_000;
    const gate = new RunnerUsageGate({ fetchUsage: vi.fn(fetchUsage), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, now: () => now });
    return { gate, advance: (ms: number) => { now += ms; } };
  };

  it('reads the runner token\'s usage, reusing a reading for a minute', async () => {
    const fetchUsage = vi.fn(async () => reading(100, 10));
    const { gate, advance } = make(fetchUsage);
    expect((await gate.check('runner-token'))?.limitType).toBe('five_hour');
    await gate.check('runner-token');
    expect(fetchUsage).toHaveBeenCalledTimes(1);
    expect(fetchUsage).toHaveBeenCalledWith('runner-token');
    advance(60_000);
    await gate.check('runner-token');
    expect(fetchUsage).toHaveBeenCalledTimes(2);
  });

  it('without a reading, blocks on the limit a runner turn hit until its reset, then starts', async () => {
    const { gate, advance } = make(async () => { throw new Error('Usage API access forbidden (403).'); });
    await expect(gate.check('runner-token')).resolves.toBeNull();
    gate.remember('runner-token', { limitType: 'five_hour', resetsAtMs: 5_000 });
    await expect(gate.check('runner-token')).resolves.toEqual({ limitType: 'five_hour', resetsAtMs: 5_000 });
    await expect(gate.check('other-token')).resolves.toBeNull();
    advance(4_000);
    await expect(gate.check('runner-token')).resolves.toBeNull();
  });

  it('keeps a remembered limit across app restarts, until its reset', async () => {
    let saved: Record<string, unknown> = {};
    const store = { load: () => saved as never, save: (limits: Record<string, unknown>) => { saved = JSON.parse(JSON.stringify(limits)); } };
    const failing = async (): Promise<ClaudeUsageData> => { throw new Error('Usage API access forbidden (403).'); };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    new RunnerUsageGate({ fetchUsage: failing, log, now: () => 1_000, store }).remember('runner-token', { limitType: 'seven_day', resetsAtMs: 9_000 });

    await expect(new RunnerUsageGate({ fetchUsage: failing, log, now: () => 2_000, store }).check('runner-token'))
      .resolves.toEqual({ limitType: 'seven_day', resetsAtMs: 9_000 });
    expect(JSON.stringify(saved)).not.toContain('runner-token');
    await expect(new RunnerUsageGate({ fetchUsage: failing, log, now: () => 9_500, store }).check('runner-token')).resolves.toBeNull();
  });

  it('trusts a fresh reading over a remembered limit', async () => {
    const { gate } = make(async () => reading(20, 10));
    gate.remember('runner-token', { limitType: 'five_hour', resetsAtMs: 99_000 });
    await expect(gate.check('runner-token')).resolves.toBeNull();
  });
});
