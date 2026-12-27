// Pure helpers for the operations record (README "Operations"): what a
// session.start's source was, how an RPC error maps to an outcome, which runner
// timings are kept, and the summary math behind /v1/state/operations/summary.
import type {
  ControlOperationKind,
  ControlOperationOutcome,
  ControlOperationSummaryRow,
  ControlSessionState,
  ControlStartSource,
  RpcError,
} from '../protocol/messages.ts';

export const OPERATION_KINDS: readonly ControlOperationKind[] = ['session.start', 'session.save', 'session.stop', 'session.slim', 'session.evict', 'session.purge', 'base.build', 'base.delete'];
export const OPERATION_OUTCOMES: readonly ControlOperationOutcome[] = ['ok', 'failed', 'refused', 'timeout'];
export const START_SOURCES: readonly ControlStartSource[] = ['existing', 'stopped', 'slim', 'retry', 'rebuilt', 'base', 'cold', 'fresh'];

/**
 * Phase names that may become a metric label. Control server phases: lock_wait,
 * restart_wait, space_wait, memory_wait, base_wait, queue_wait, runner_create, runner_stop, base_snapshot,
 * builder_purge. Runner phases (SessionInfo.timings): the rest. Other names a
 * runner reports are stored in SQLite but never exported as a label.
 */
export const KNOWN_PHASES: ReadonlySet<string> = new Set([
  'lock_wait', 'restart_wait', 'space_wait', 'memory_wait', 'base_wait', 'queue_wait', 'runner_create', 'runner_stop', 'base_snapshot', 'builder_purge',
  'host_image_build', 'disk_create', 'disk_clone', 'host_start', 'setup',
  'setup.clone', 'setup.retarget', 'setup.devcontainer_up', 'setup.default_container', 'setup.prepare', 'claude_config',
]);

const PHASE_NAME = /^[a-z][a-z0-9_.]{0,47}$/;
const MAX_PHASES = 32;
export const MAX_ERROR_CHARS = 2000;

/** A runner's `timings`: only well-formed names with finite, non-negative millisecond values, rounded. */
export function sanitizeTimings(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  let n = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_PHASES) break;
    if (!PHASE_NAME.test(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
    out[key] = Math.round(value);
    n++;
  }
  return n ? out : undefined;
}

export function outcomeOf(code: RpcError['code']): ControlOperationOutcome {
  if (code === 'runner_full') return 'refused';
  if (code === 'timeout') return 'timeout';
  return 'failed';
}

export function errorText(code: string, message: string): string {
  const text = `${code}: ${message}`;
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 3)}...` : text;
}

/**
 * Where a session.start's VM came from, in this precedence:
 * 1. a session that keeps its disks (not new): existing (running), stopped,
 *    slim, else retry (creating or failed with disks left);
 * 2. a new session that had existed before (evicted, purged, lost): rebuilt,
 *    whether or not its disks were cloned from a base (operations.base_id says);
 * 3. a new session cloned from a base: base;
 * 4. a new session that waited for a prebuild which did not become ready: cold;
 * 5. otherwise: fresh.
 */
export function startSource(f: { priorState: ControlSessionState | null; isNew: boolean; everRan: boolean; cloned: boolean; waitedForBase: boolean }): ControlStartSource {
  if (!f.isNew && f.priorState) {
    if (f.priorState === 'running') return 'existing';
    if (f.priorState === 'stopped') return 'stopped';
    if (f.priorState === 'slim') return 'slim';
    return 'retry';
  }
  if (f.everRan) return 'rebuilt';
  if (f.cloned) return 'base';
  if (f.waitedForBase) return 'cold';
  return 'fresh';
}

/** Nearest-rank percentile of sorted values. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/** Per kind (and per source for session.start): counts by outcome and duration percentiles over everything not refused. */
export function summarizeOperations(rows: { kind: ControlOperationKind; source?: ControlStartSource; outcome: ControlOperationOutcome; durationMs: number }[]): ControlOperationSummaryRow[] {
  const groups = new Map<string, { row: ControlOperationSummaryRow; durations: number[] }>();
  for (const r of rows) {
    const source = r.kind === 'session.start' ? (r.source ?? null) : null;
    const key = `${r.kind}\n${source ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { row: { kind: r.kind, source, count: 0, ok: 0, failures: 0, refused: 0, p50Ms: null, p95Ms: null, maxMs: null }, durations: [] };
      groups.set(key, g);
    }
    g.row.count++;
    if (r.outcome === 'ok') g.row.ok++;
    else if (r.outcome === 'refused') g.row.refused++;
    else g.row.failures++;
    if (r.outcome !== 'refused') g.durations.push(r.durationMs);
  }
  const out: ControlOperationSummaryRow[] = [];
  for (const { row, durations } of groups.values()) {
    durations.sort((a, b) => a - b);
    out.push({ ...row, p50Ms: percentile(durations, 50), p95Ms: percentile(durations, 95), maxMs: durations.length ? durations[durations.length - 1] : null });
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind) || (a.source ?? '').localeCompare(b.source ?? ''));
}

/** `since` as an ISO time, or a window back from now: 30m, 24h, 7d. Undefined when absent; throws when unreadable. */
export function parseSince(raw: string | null | undefined, now: number): string | undefined {
  if (!raw) return undefined;
  const rel = /^(\d+)(s|m|h|d)$/.exec(raw);
  if (rel) {
    const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as 's' | 'm' | 'h' | 'd'];
    return new Date(now - Number(rel[1]) * unit).toISOString();
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) throw new Error(`since must be an ISO time or a window like 24h, got ${raw}`);
  return new Date(at).toISOString();
}
