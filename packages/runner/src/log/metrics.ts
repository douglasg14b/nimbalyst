// OpenTelemetry metrics over OTLP/HTTP with JSON encoding, without an SDK
// (README "Metrics"). Shared by the control server and the runner daemon.
//
// - MetricsRegistry holds counters and histograms (cumulative since the
//   process started) and gauges (a callback read at each export).
// - metricsPayload() builds the ExportMetricsServiceRequest JSON body.
// - OtlpMetricsExporter posts the whole cumulative snapshot every interval. A
//   failed POST needs no queue: the next one carries the same totals.
//
// Labels are low cardinality by construction: every instrument declares its
// label keys from MetricLabel, and a value must be a short string. Session,
// base, branch and repo ids are never labels.
import { errorMessage, otlpAttributes, unixNano, type LogFields, type OtlpKeyValue } from './logger.ts';

/** The only label keys an instrument may declare. */
export type MetricLabel = 'runner' | 'kind' | 'outcome' | 'source' | 'phase' | 'state' | 'direction';
export type MetricAttributes = Partial<Record<MetricLabel, string>>;

export interface InstrumentInfo {
  name: string;
  description: string;
  /** UCUM unit: s, By, 1, {session}, ... */
  unit: string;
  labels: readonly MetricLabel[];
}

export interface GaugePoint {
  attributes: MetricAttributes;
  value: number;
}

/** Buckets in seconds from half a second to an hour: session starts, prebuilds, stops. */
export const DURATION_BUCKETS_SECONDS: readonly number[] = [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 2700, 3600];

const MAX_LABEL_VALUE = 64;

/** Throws for a label the instrument did not declare or a value that is not a short string. */
function labelKey(info: InstrumentInfo, attributes: MetricAttributes): string {
  const keys = Object.keys(attributes).sort() as MetricLabel[];
  for (const key of keys) {
    if (!info.labels.includes(key)) throw new Error(`metric ${info.name} has no label ${key}`);
    const value = attributes[key];
    if (typeof value !== 'string' || value.length > MAX_LABEL_VALUE) throw new Error(`metric ${info.name}: label ${key} must be a string of at most ${MAX_LABEL_VALUE} characters`);
  }
  return keys.map((k) => `${k}=${attributes[k]}`).join('\n');
}

function attrs(attributes: MetricAttributes): OtlpKeyValue[] {
  return otlpAttributes(Object.fromEntries(Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b))));
}

export class Counter {
  readonly info: InstrumentInfo;
  readonly series = new Map<string, { attributes: MetricAttributes; value: number }>();

  constructor(info: InstrumentInfo) {
    this.info = info;
  }

  add(value: number, attributes: MetricAttributes = {}): void {
    if (!Number.isFinite(value) || value < 0) return;
    const key = labelKey(this.info, attributes);
    const s = this.series.get(key);
    if (s) s.value += value;
    else this.series.set(key, { attributes: { ...attributes }, value });
  }
}

interface HistogramSeries {
  attributes: MetricAttributes;
  counts: number[];
  count: number;
  sum: number;
  min: number;
  max: number;
}

export class Histogram {
  readonly info: InstrumentInfo;
  readonly bounds: readonly number[];
  readonly series = new Map<string, HistogramSeries>();

  constructor(info: InstrumentInfo, bounds: readonly number[]) {
    this.info = info;
    this.bounds = bounds;
  }

  record(value: number, attributes: MetricAttributes = {}): void {
    if (!Number.isFinite(value) || value < 0) return;
    const key = labelKey(this.info, attributes);
    let s = this.series.get(key);
    if (!s) {
      s = { attributes: { ...attributes }, counts: new Array<number>(this.bounds.length + 1).fill(0), count: 0, sum: 0, min: value, max: value };
      this.series.set(key, s);
    }
    // Bucket i holds (bounds[i-1], bounds[i]]; the last one everything above the last bound.
    let i = this.bounds.findIndex((b) => value <= b);
    if (i < 0) i = this.bounds.length;
    s.counts[i]++;
    s.count++;
    s.sum += value;
    s.min = Math.min(s.min, value);
    s.max = Math.max(s.max, value);
  }
}

interface Gauge {
  info: InstrumentInfo;
  int: boolean;
  collect: () => GaugePoint[];
}

/** One OTLP Metric in the JSON encoding. */
export type OtlpMetric = Record<string, unknown> & { name: string };

export class MetricsRegistry {
  /** Start of every cumulative series: this process's start. */
  readonly startMs: number;
  private readonly now: () => number;
  private readonly counters: Counter[] = [];
  private readonly histograms: Histogram[] = [];
  private readonly gauges: Gauge[] = [];
  private readonly names = new Set<string>();

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.startMs = this.now();
  }

  private claim(name: string): void {
    if (this.names.has(name)) throw new Error(`metric ${name} is registered twice`);
    this.names.add(name);
  }

  counter(info: InstrumentInfo): Counter {
    this.claim(info.name);
    const c = new Counter(info);
    this.counters.push(c);
    return c;
  }

  histogram(info: InstrumentInfo, bounds: readonly number[] = DURATION_BUCKETS_SECONDS): Histogram {
    this.claim(info.name);
    const h = new Histogram(info, bounds);
    this.histograms.push(h);
    return h;
  }

  /** A gauge read at every export. `int` exports asInt (counts, bytes), else asDouble. */
  gauge(info: InstrumentInfo & { int?: boolean }, collect: () => GaugePoint[]): void {
    this.claim(info.name);
    this.gauges.push({ info, int: info.int === true, collect });
  }

  /** Every metric with at least one data point, as OTLP JSON. A gauge callback that throws is skipped. */
  collect(onGaugeError?: (name: string, err: unknown) => void): OtlpMetric[] {
    const time = unixNano(this.now());
    const start = unixNano(this.startMs);
    const head = (info: InstrumentInfo) => ({ name: info.name, description: info.description, unit: info.unit });
    const out: OtlpMetric[] = [];
    for (const c of this.counters) {
      if (!c.series.size) continue;
      out.push({
        ...head(c.info),
        sum: {
          aggregationTemporality: 2,
          isMonotonic: true,
          dataPoints: [...c.series.values()].map((s) => ({
            attributes: attrs(s.attributes),
            startTimeUnixNano: start,
            timeUnixNano: time,
            ...(Number.isSafeInteger(s.value) ? { asInt: String(s.value) } : { asDouble: s.value }),
          })),
        },
      });
    }
    for (const h of this.histograms) {
      if (!h.series.size) continue;
      out.push({
        ...head(h.info),
        histogram: {
          aggregationTemporality: 2,
          dataPoints: [...h.series.values()].map((s) => ({
            attributes: attrs(s.attributes),
            startTimeUnixNano: start,
            timeUnixNano: time,
            count: String(s.count),
            sum: s.sum,
            min: s.min,
            max: s.max,
            bucketCounts: s.counts.map(String),
            explicitBounds: [...h.bounds],
          })),
        },
      });
    }
    for (const g of this.gauges) {
      let points: GaugePoint[];
      try {
        points = g.collect();
        for (const p of points) labelKey(g.info, p.attributes);
      } catch (err) {
        onGaugeError?.(g.info.name, err);
        continue;
      }
      const dataPoints = points.filter((p) => Number.isFinite(p.value)).map((p) => ({
        attributes: attrs(p.attributes),
        timeUnixNano: time,
        ...(g.int ? { asInt: String(Math.round(p.value)) } : { asDouble: p.value }),
      }));
      if (dataPoints.length) out.push({ ...head(g.info), gauge: { dataPoints } });
    }
    return out;
  }
}

/** The OTLP ExportMetricsServiceRequest body. */
export function metricsPayload(resource: LogFields, scopeName: string, metrics: OtlpMetric[]): Record<string, unknown> {
  return {
    resourceMetrics: [{
      resource: { attributes: otlpAttributes(resource) },
      scopeMetrics: [{ scope: { name: scopeName }, metrics }],
    }],
  };
}

export interface OtlpMetricsExporterOptions {
  /** Full metrics endpoint, e.g. https://logs.example/api/default/v1/metrics. */
  url: string;
  /** Full Authorization header value; never logged. */
  authorization?: string;
  resource: LogFields;
  scopeName: string;
  registry: MetricsRegistry;
  /** Export interval. Default 60 s. */
  intervalMs?: number;
  /** Runs before each export, e.g. to sample host counters for the gauges. */
  beforeExport?: () => Promise<void> | void;
  /** The exporter's own problems, at most one per errorIntervalMs. */
  onError: (msg: string, fields: LogFields) => void;
  fetch?: typeof fetch;
  timeoutMs?: number;
  errorIntervalMs?: number;
  now?: () => number;
}

/**
 * Posts the registry's cumulative snapshot every interval. Never throws and
 * never blocks the caller; one export runs at a time. A failure is reported
 * once a minute at most (with the count suppressed since), then once more
 * when exporting works again.
 */
export class OtlpMetricsExporter {
  private readonly opts: OtlpMetricsExporterOptions & Required<Pick<OtlpMetricsExporterOptions, 'intervalMs' | 'fetch' | 'timeoutMs' | 'errorIntervalMs' | 'now'>>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  private suppressed = 0;
  private lastErrorAt = -Infinity;
  private lastReadErrorAt = -Infinity;

  constructor(opts: OtlpMetricsExporterOptions) {
    this.opts = { intervalMs: 60_000, fetch: globalThis.fetch, timeoutMs: 10_000, errorIntervalMs: 60_000, now: Date.now, ...opts };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.exportNow(), this.opts.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One export now (or the one in progress). True when it was accepted or there was nothing to send. */
  exportNow(): Promise<boolean> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<boolean> {
    try {
      await this.opts.beforeExport?.();
    } catch (err) {
      this.reportRead('metrics sampling failed', { err: errorMessage(err) });
    }
    const metrics = this.opts.registry.collect((name, err) => this.reportRead(`metric ${name} could not be read`, { metric: name, err: errorMessage(err) }));
    if (!metrics.length) return true;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.opts.authorization) headers.authorization = this.opts.authorization;
    try {
      const res = await this.opts.fetch(this.opts.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(metricsPayload(this.opts.resource, this.opts.scopeName, metrics)),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        this.report(`metrics export failed: HTTP ${res.status}`, { status: res.status, body: text.slice(0, 200) });
        return false;
      }
    } catch (err) {
      this.report('metrics export failed', { err: errorMessage(err) });
      return false;
    }
    if (this.failures) {
      const failures = this.failures;
      this.failures = 0;
      this.suppressed = 0;
      this.lastErrorAt = -Infinity;
      this.safeOnError('metrics export recovered', { failures });
    }
    return true;
  }

  /** A gauge or the sampler failed: its own throttle, never counted as an export failure or a recovery. */
  private reportRead(msg: string, fields: LogFields): void {
    const now = this.opts.now();
    if (now - this.lastReadErrorAt < this.opts.errorIntervalMs) return;
    this.lastReadErrorAt = now;
    this.safeOnError(msg, fields);
  }

  private report(msg: string, fields: LogFields): void {
    this.failures++;
    const now = this.opts.now();
    if (now - this.lastErrorAt < this.opts.errorIntervalMs) {
      this.suppressed++;
      return;
    }
    this.lastErrorAt = now;
    const suppressed = this.suppressed;
    this.suppressed = 0;
    this.safeOnError(msg, suppressed ? { ...fields, suppressed } : fields);
  }

  private safeOnError(msg: string, fields: LogFields): void {
    try {
      this.opts.onError(msg, fields);
    } catch {
      // Nowhere left to report to.
    }
  }
}
