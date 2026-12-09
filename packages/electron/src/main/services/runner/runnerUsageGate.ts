/**
 * Whether the runner sessions' Claude account is at its usage limit, checked
 * before a new runner session starts (decided 2026-12-08), so a session the
 * limit would stop at once never pushes the repo or boots its VM.
 *
 * - A fresh reading of the usage API with the runner's own token: blocked when
 *   the 5-hour or the weekly window is at 100%.
 * - When that token gives no reading (the API refuses it, the network fails),
 *   the limit a runner turn last hit with that token, until its reset.
 * - With neither, the start goes ahead, as before.
 */

import { createHash } from 'crypto';
import type { BlockingUsageLimit } from '@nimbalyst/runtime/ai/server/providers/claudeCode/usageLimit';
import type { ClaudeUsageData, ClaudeUsageWindow } from '../../../shared/claudeUsage';
import type { RunnerLog } from './RunnerService';

/** Readings are reused this long, so a burst of spawned sessions makes one request. */
const READING_TTL_MS = 60_000;

/** Remembered limits by token hash; kept across restarts, since a weekly limit outlives the app run. */
export type RememberedUsageLimits = Record<string, BlockingUsageLimit>;

export interface RunnerUsageGateDeps {
  fetchUsage(token: string): Promise<ClaudeUsageData>;
  log: RunnerLog;
  now?: () => number;
  store?: { load(): RememberedUsageLimits; save(limits: RememberedUsageLimits): void };
}

/**
 * The limit a reading shows as reached, or null. The 5-hour and weekly windows
 * only; with both reached, the later reset is when starts work again.
 */
export function usageLimitFromReading(data: ClaudeUsageData): BlockingUsageLimit | null {
  const reached = (
    [['five_hour', data.fiveHour], ['seven_day', data.sevenDay]] as Array<[string, ClaudeUsageWindow | null]>
  ).flatMap(([limitType, window]) => {
    if (!window || !(window.utilization >= 100)) return [];
    const parsed = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return [{ limitType, resetsAtMs: Number.isFinite(parsed) ? parsed : null }];
  });
  if (reached.length === 0) return null;
  return reached.reduce((a, b) => ((b.resetsAtMs ?? 0) > (a.resetsAtMs ?? 0) ? b : a));
}

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class RunnerUsageGate {
  private readonly readings = new Map<string, { at: number; limit: BlockingUsageLimit | null }>();
  private remembered: Map<string, BlockingUsageLimit> | null = null;

  constructor(private readonly deps: RunnerUsageGateDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Loaded on first use, keeping only well-formed limits with a reset still ahead. */
  private rememberedLimits(): Map<string, BlockingUsageLimit> {
    if (!this.remembered) {
      const now = this.now();
      let stored: unknown = {};
      try {
        stored = this.deps.store?.load() ?? {};
      } catch (error) {
        this.deps.log.warn(`[runner] cannot load remembered usage limits: ${(error as Error)?.message ?? String(error)}`);
      }
      this.remembered = new Map(Object.entries(stored && typeof stored === 'object' ? stored : {}).filter(
        (entry): entry is [string, BlockingUsageLimit] =>
          typeof entry[1]?.limitType === 'string' && typeof entry[1]?.resetsAtMs === 'number' && entry[1].resetsAtMs > now,
      ));
    }
    return this.remembered;
  }

  private setRemembered(key: string, limit: BlockingUsageLimit | null): void {
    const limits = this.rememberedLimits();
    if (limit) limits.set(key, limit);
    else if (!limits.delete(key)) return;
    try {
      this.deps.store?.save(Object.fromEntries(limits));
    } catch (error) {
      this.deps.log.warn(`[runner] cannot save remembered usage limits: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  /** A runner turn with this token was stopped by the usage limit. */
  remember(token: string, limit: BlockingUsageLimit): void {
    this.setRemembered(tokenKey(token), limit);
    this.readings.delete(tokenKey(token));
  }

  /** The limit that blocks a new runner session on this token, or null to start it. Never throws. */
  async check(token: string): Promise<BlockingUsageLimit | null> {
    const key = tokenKey(token);
    const now = this.now();
    const cached = this.readings.get(key);
    if (cached && now - cached.at < READING_TTL_MS) return cached.limit;
    try {
      const limit = usageLimitFromReading(await this.deps.fetchUsage(token));
      this.readings.set(key, { at: now, limit });
      // A fresh reading is the account's state; a remembered limit is older.
      this.setRemembered(key, null);
      return limit;
    } catch (error) {
      const remembered = this.rememberedLimits().get(key);
      const active = remembered && remembered.resetsAtMs != null && remembered.resetsAtMs > now ? remembered : null;
      this.deps.log.warn(
        `[runner] cannot read Claude usage for the runner token (${(error as Error)?.message ?? String(error)}); `
        + (active ? `a runner turn hit the ${active.limitType} limit, which resets ${new Date(active.resetsAtMs!).toISOString()}` : 'starting without a usage check'),
      );
      if (!active) this.setRemembered(key, null);
      return active;
    }
  }
}
