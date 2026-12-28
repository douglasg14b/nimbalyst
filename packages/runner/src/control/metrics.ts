// The control server's OpenTelemetry metrics (README "Metrics"): operation
// durations and counts from every recorded operation, and gauges read from the
// state it already holds. Labels: runner (the runner id) plus small fixed sets
// (kind, outcome, source, phase, state). Never a session, base, repo or branch.
import type { MetricsRegistry, GaugePoint, Counter, Histogram } from '../log/metrics.ts';
import type { ControlBaseRecord, ControlOperationRecord, ControlRunnerRecord, ControlSessionRecord, ControlSessionState, SessionMemoryRun } from '../protocol/messages.ts';
import { KNOWN_PHASES, OPERATION_KINDS, OPERATION_OUTCOMES, START_SOURCES } from './operations.ts';

const SESSION_STATES: ControlSessionState[] = ['creating', 'running', 'stopped', 'slim', 'evicted', 'purged', 'failed'];
/** Deleted bases are history, not inventory. */
const BASE_STATES = ['building', 'ready', 'failed'] as const;
const MEMORY_BUCKETS_BYTES = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 24, 32].map((gib) => gib * 1024 ** 3);
const RATIO_BUCKETS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1];

/** What the gauges read, at each export. */
export interface ControlMetricsSource {
  runners(): ControlRunnerRecord[];
  sessions(): ControlSessionRecord[];
  bases(): ControlBaseRecord[];
  clients(): number;
  channels(): number;
}

export class ControlMetrics {
  private readonly operationDuration: Histogram;
  private readonly startDuration: Histogram;
  private readonly phaseDuration: Histogram;
  private readonly baseBuildDuration: Histogram;
  private readonly operations: Counter;
  private readonly refusals: Counter;
  private readonly memoryPeak: Histogram;
  private readonly memoryPeakRatio: Histogram;

  constructor(registry: MetricsRegistry, source: ControlMetricsSource) {
    this.operationDuration = registry.histogram({ name: 'nimbalyst_runner_operation_duration_seconds', description: 'Duration of each lifecycle operation the control server ran on a runner.', unit: 's', labels: ['kind', 'outcome', 'runner'] });
    this.startDuration = registry.histogram({ name: 'nimbalyst_runner_session_start_duration_seconds', description: 'Duration of session.ensure by where the VM came from.', unit: 's', labels: ['source', 'outcome', 'runner'] });
    this.phaseDuration = registry.histogram({ name: 'nimbalyst_runner_phase_duration_seconds', description: 'Duration of each phase of a session start or base build.', unit: 's', labels: ['kind', 'phase', 'runner'] });
    this.baseBuildDuration = registry.histogram({ name: 'nimbalyst_runner_base_build_duration_seconds', description: 'Duration of a prebuild (builder session, stop, snapshot, cleanup).', unit: 's', labels: ['outcome', 'runner'] });
    this.operations = registry.counter({ name: 'nimbalyst_runner_operations_total', description: 'Lifecycle operations by kind and outcome.', unit: '{operation}', labels: ['kind', 'outcome', 'runner'] });
    this.refusals = registry.counter({ name: 'nimbalyst_runner_admission_refusals_total', description: 'session.ensure calls refused because the runner was full.', unit: '{refusal}', labels: ['runner'] });
    this.memoryPeak = registry.histogram({ name: 'nimbalyst_runner_session_memory_peak_bytes', description: 'Highest memory of each session VM, recorded when it ends: used by its programs, or held of the runner\'s memory.', unit: 'By', labels: ['kind', 'runner'] }, MEMORY_BUCKETS_BYTES);
    this.memoryPeakRatio = registry.histogram({ name: 'nimbalyst_runner_session_memory_peak_ratio', description: 'The same as a share of the VM\'s full size (0..1).', unit: '1', labels: ['kind', 'runner'] }, RATIO_BUCKETS);

    const perRunner = <T extends string>(states: readonly T[], rows: { runnerId: string; state: string }[], value: (row: { runnerId: string; state: string }) => number): GaugePoint[] => {
      const totals = new Map<string, Map<string, number>>();
      for (const r of source.runners()) totals.set(r.runnerId, new Map(states.map((s) => [s, 0])));
      for (const row of rows) {
        const byState = totals.get(row.runnerId);
        if (!byState || !byState.has(row.state)) continue;
        byState.set(row.state, byState.get(row.state)! + value(row));
      }
      // Explicit zeros, so a state that emptied does not keep its last value in a dashboard.
      return [...totals].flatMap(([runner, byState]) => [...byState].map(([state, v]) => ({ attributes: { runner, state }, value: v })));
    };
    registry.gauge({ name: 'nimbalyst_runner_sessions', description: 'Sessions the control server records, by state.', unit: '{session}', labels: ['runner', 'state'], int: true },
      () => perRunner(SESSION_STATES, source.sessions(), () => 1));
    registry.gauge({ name: 'nimbalyst_runner_session_bytes', description: 'Bytes held by sessions (workspace, home and docker disks), by state.', unit: 'By', labels: ['runner', 'state'], int: true },
      () => perRunner(SESSION_STATES, source.sessions(), (s) => {
        const b = (s as ControlSessionRecord).bytes;
        return b.ws + b.home + b.docker;
      }));
    registry.gauge({ name: 'nimbalyst_runner_bases', description: 'Prebuilt environments (bases), by state.', unit: '{base}', labels: ['runner', 'state'], int: true },
      () => perRunner(BASE_STATES, source.bases(), () => 1));
    registry.gauge({ name: 'nimbalyst_runner_online', description: '1 while the runner is connected.', unit: '1', labels: ['runner'], int: true },
      () => source.runners().map((r) => ({ attributes: { runner: r.runnerId }, value: r.online ? 1 : 0 })));
    registry.gauge({ name: 'nimbalyst_runner_usage_bytes', description: 'Bytes counted against the runner\'s budget (store used plus home volumes outside it).', unit: 'By', labels: ['runner'], int: true },
      () => source.runners().map((r) => ({ attributes: { runner: r.runnerId }, value: r.nimBytes })));
    registry.gauge({ name: 'nimbalyst_runner_budget_bytes', description: 'The runner\'s disk budget.', unit: 'By', labels: ['runner'], int: true },
      () => source.runners().map((r) => ({ attributes: { runner: r.runnerId }, value: r.budgetBytes })));
    registry.gauge({ name: 'nimbalyst_runner_store_bytes', description: 'The runner\'s disk store as of its last inventory.', unit: 'By', labels: ['runner', 'state'], int: true },
      () => source.runners().flatMap((r) => (r.store
        ? (['used', 'free', 'total'] as const).map((state) => ({ attributes: { runner: r.runnerId, state }, value: r.store![state] }))
        : [])));
    registry.gauge({ name: 'nimbalyst_runner_clients_connected', description: 'Desktop clients connected to the control server.', unit: '{client}', labels: [], int: true },
      () => [{ attributes: {}, value: source.clients() }]);
    registry.gauge({ name: 'nimbalyst_runner_channels_open', description: 'Byte channels open through the control server.', unit: '{channel}', labels: [], int: true },
      () => [{ attributes: {}, value: source.channels() }]);
  }

  /** A session VM that ended. Which repo it was for is in SQLite and in the log line. */
  recordMemoryRun(run: SessionMemoryRun): void {
    for (const [kind, peak] of [['used', run.peakUsedBytes], ['held', run.peakHeldBytes]] as const) {
      if (peak === undefined) continue;
      this.memoryPeak.record(peak, { kind, runner: run.runnerId });
      this.memoryPeakRatio.record(peak / run.limitBytes, { kind, runner: run.runnerId });
    }
  }

  /** One recorded operation. Values outside the fixed sets are not exported (they stay in SQLite). */
  recordOperation(op: ControlOperationRecord): void {
    if (!OPERATION_KINDS.includes(op.kind) || !OPERATION_OUTCOMES.includes(op.outcome)) return;
    const runner = op.runnerId;
    const seconds = op.durationMs / 1000;
    this.operations.add(1, { kind: op.kind, outcome: op.outcome, runner });
    this.operationDuration.record(seconds, { kind: op.kind, outcome: op.outcome, runner });
    if (op.kind === 'session.start') {
      if (op.outcome === 'refused') this.refusals.add(1, { runner });
      if (op.source && START_SOURCES.includes(op.source)) this.startDuration.record(seconds, { source: op.source, outcome: op.outcome, runner });
    }
    if (op.kind === 'base.build') this.baseBuildDuration.record(seconds, { outcome: op.outcome, runner });
    if (op.kind === 'session.start' || op.kind === 'base.build') {
      for (const [phase, ms] of Object.entries(op.phases ?? {})) {
        if (KNOWN_PHASES.has(phase)) this.phaseDuration.record(ms / 1000, { kind: op.kind, phase, runner });
      }
    }
  }
}
