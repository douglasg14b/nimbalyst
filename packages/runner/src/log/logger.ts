// Structured logging shared by the control server and the runner daemon.
//
// A Logger turns `log.info(msg, fields)` into a LogRecord and hands it to a sink:
// - jsonLineSink: one JSON object per line (control server; Coolify's log drain parses it),
// - prettySink: `<ISO time> LEVEL msg key=value ...` (daemon stdout, journald),
// - OtlpLogShipper: batches records to an OTLP/HTTP logs endpoint with JSON encoding (daemon remote),
// - fanOutSink: several sinks at once.
// noopLogger is the default for components and tests.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface LogRecord {
  time: Date;
  level: LogLevel;
  msg: string;
  fields: LogFields;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every record. */
  child(fields: LogFields): Logger;
}

export interface LogSink {
  write(record: LogRecord): void;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && Object.hasOwn(LEVEL_RANK, value);
}

/** Message of an unknown thrown value, for the `err` field. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Fields made safe to serialize: Errors become their message, bigints strings, undefined is dropped. */
function normalizeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value instanceof Error) out[key] = value.message;
    else if (typeof value === 'bigint') out[key] = value.toString();
    else out[key] = value;
  }
  return out;
}

export function createLogger(opts: { sink: LogSink; level?: LogLevel; fields?: LogFields }): Logger {
  const min = LEVEL_RANK[opts.level ?? 'info'];
  const base = opts.fields ?? {};
  const emit = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVEL_RANK[level] < min) return;
    try {
      opts.sink.write({ time: new Date(), level, msg, fields: normalizeFields(fields ? { ...base, ...fields } : base) });
    } catch {
      // Logging never takes the caller down.
    }
  };
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: fields => createLogger({ ...opts, fields: { ...base, ...fields } }),
  };
}

export const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => noopLogger,
};

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const writeStdout = (line: string): void => {
  process.stdout.write(line);
};

const JSON_CORE_KEYS = new Set(['time', 'level', 'service', 'msg']);

/** The JSON line for a record: core keys first; a field named like a core key is kept as `_<key>`. */
export function formatJsonLine(record: LogRecord, service: string): string {
  const obj: Record<string, unknown> = { time: record.time.toISOString(), level: record.level, service, msg: record.msg };
  for (const [key, value] of Object.entries(record.fields)) {
    obj[JSON_CORE_KEYS.has(key) ? `_${key}` : key] = value;
  }
  try {
    return JSON.stringify(obj);
  } catch {
    // A field JSON cannot represent (a cycle): stringify field by field instead.
    const flat: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) flat[key] = typeof value === 'object' && value !== null ? safeJson(value) : value;
    return JSON.stringify(flat);
  }
}

/** One JSON object per line, all levels on stdout. */
export function jsonLineSink(opts: { service: string; write?: (line: string) => void }): LogSink {
  const write = opts.write ?? writeStdout;
  return { write: record => write(`${formatJsonLine(record, opts.service)}\n`) };
}

function prettyValue(value: unknown): string {
  if (typeof value === 'string') return value !== '' && !/[\s"=]/.test(value) ? value : JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return safeJson(value);
}

/** `2026-12-06T20:30:39.439Z INFO  msg key=value ...` */
export function formatPrettyLine(record: LogRecord): string {
  let line = `${record.time.toISOString()} ${record.level.toUpperCase().padEnd(5)} ${record.msg}`;
  for (const [key, value] of Object.entries(record.fields)) line += ` ${key}=${prettyValue(value)}`;
  return line;
}

/** Human-readable lines for journald and `docker logs`. */
export function prettySink(opts: { write?: (line: string) => void } = {}): LogSink {
  const write = opts.write ?? writeStdout;
  return { write: record => write(`${formatPrettyLine(record)}\n`) };
}

export function fanOutSink(...sinks: LogSink[]): LogSink {
  return {
    write: record => {
      for (const sink of sinks) {
        try {
          sink.write(record);
        } catch {
          // One broken sink must not starve the others.
        }
      }
    },
  };
}

// ---------- OTLP/HTTP (JSON) ----------

export const OTLP_SEVERITY: Record<LogLevel, number> = { debug: 5, info: 9, warn: 13, error: 17 };

export type OtlpAnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
export interface OtlpKeyValue { key: string; value: OtlpAnyValue }

function otlpValue(value: unknown): OtlpAnyValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  // int64 is a decimal string in the OTLP JSON encoding.
  if (typeof value === 'number') return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: safeJson(value) };
}

/** OTLP KeyValue list (shared with the metrics encoder in metrics.ts). */
export function otlpAttributes(fields: LogFields): OtlpKeyValue[] {
  return Object.entries(fields).map(([key, value]) => ({ key, value: otlpValue(value) }));
}

/** Milliseconds since the epoch as the OTLP JSON fixed64 nanosecond string. */
export function unixNano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

export function otlpLogRecord(record: LogRecord, observedMs: number = record.time.getTime()): Record<string, unknown> {
  const attributes = otlpAttributes(record.fields).filter(a => a.key !== 'level');
  return {
    timeUnixNano: unixNano(record.time.getTime()),
    observedTimeUnixNano: unixNano(observedMs),
    severityNumber: OTLP_SEVERITY[record.level],
    severityText: record.level.toUpperCase(),
    body: { stringValue: record.msg },
    attributes: [{ key: 'level', value: { stringValue: record.level } }, ...attributes],
  };
}

/** The OTLP ExportLogsServiceRequest body for one batch. */
export function otlpPayload(resource: LogFields, scopeName: string, records: { record: LogRecord; observedMs: number }[]): Record<string, unknown> {
  return {
    resourceLogs: [{
      resource: { attributes: otlpAttributes(resource) },
      scopeLogs: [{
        scope: { name: scopeName },
        logRecords: records.map(r => otlpLogRecord(r.record, r.observedMs)),
      }],
    }],
  };
}

export interface OtlpShipperOptions {
  /** Full logs endpoint, e.g. https://logs.example/api/default/v1/logs. */
  url: string;
  /** Full Authorization header value (`Basic ...`); never logged. */
  authorization?: string;
  /** OpenObserve stream, sent as the `stream-name` header. */
  stream?: string;
  /** Resource attributes, e.g. service.name, host.name. */
  resource: LogFields;
  scopeName: string;
  /** Shipper's own problems; must not feed back into this shipper. */
  onError: (msg: string, fields: LogFields) => void;
  fetch?: typeof fetch;
  flushIntervalMs?: number;
  batchSize?: number;
  maxBuffer?: number;
  timeoutMs?: number;
  /** Minimum gap between two onError reports. */
  errorIntervalMs?: number;
  now?: () => number;
}

interface Pending { record: LogRecord; observedMs: number }

/**
 * Batches records to an OTLP/HTTP logs endpoint. Never throws and never blocks
 * the caller: records wait in a bounded buffer (oldest dropped when full, the
 * count reported later as a warn record), a failed POST keeps its records for
 * the next flush, and one flush runs at a time.
 */
export class OtlpLogShipper implements LogSink {
  private readonly opts: Required<Omit<OtlpShipperOptions, 'authorization' | 'stream'>> & Pick<OtlpShipperOptions, 'authorization' | 'stream'>;
  private buffer: Pending[] = [];
  private dropped = 0;
  private inflight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** The last POST failed. */
  private failing = false;
  private failures = 0;
  private lastErrorAt = -Infinity;
  private suppressed = 0;

  constructor(opts: OtlpShipperOptions) {
    this.opts = {
      fetch: globalThis.fetch,
      flushIntervalMs: 5000,
      batchSize: 200,
      maxBuffer: 5000,
      timeoutMs: 10_000,
      errorIntervalMs: 60_000,
      now: Date.now,
      ...opts,
    };
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.flush(), this.opts.flushIntervalMs);
    this.timer.unref();
  }

  /** Records waiting to be sent. */
  get pending(): number {
    return this.buffer.length;
  }

  write(record: LogRecord): void {
    if (this.closed) return;
    this.buffer.push({ record, observedMs: this.opts.now() });
    this.trim();
    // After a failed POST only the timer (and close) retries; otherwise every write would.
    if (this.buffer.length >= this.opts.batchSize && !this.inflight && !this.failing) void this.flush();
  }

  /** Sends everything buffered, one batch at a time, stopping at the first failure. */
  flush(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.drain().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Stops the timer and makes a last flush, giving up after `deadlineMs`. */
  async close(deadlineMs = 2000): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timeout = setTimeout(resolve, deadlineMs);
    });
    // Records written while the last flush is running still go out with it.
    const last = (async () => {
      await this.flush();
      if (this.buffer.length) await this.flush();
    })();
    await Promise.race([last, deadline]);
    clearTimeout(timeout);
    this.closed = true;
  }

  private trim(): void {
    const excess = this.buffer.length - this.opts.maxBuffer;
    if (excess > 0) {
      this.buffer.splice(0, excess);
      this.dropped += excess;
    }
  }

  private async drain(): Promise<void> {
    while (this.buffer.length || this.dropped) {
      const batch = this.buffer.splice(0, this.opts.batchSize);
      const dropped = this.dropped;
      this.dropped = 0;
      const send = [...batch];
      if (dropped) {
        const now = this.opts.now();
        send.unshift({
          record: { time: new Date(now), level: 'warn', msg: `log shipper dropped ${dropped} record(s): buffer full`, fields: { dropped } },
          observedMs: now,
        });
      }
      const ok = await this.post(send);
      this.failing = !ok;
      if (!ok) {
        // Put the batch back in front of anything written meanwhile; drop the oldest if that overflows.
        this.buffer = [...batch, ...this.buffer];
        this.dropped += dropped;
        this.trim();
        return;
      }
    }
  }

  private async post(records: Pending[]): Promise<boolean> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.opts.authorization) headers.authorization = this.opts.authorization;
    if (this.opts.stream) headers['stream-name'] = this.opts.stream;
    try {
      const res = await this.opts.fetch(this.opts.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(otlpPayload(this.opts.resource, this.opts.scopeName, records)),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        this.report(`log shipping failed: HTTP ${res.status}`, { status: res.status, body: text.slice(0, 200), pending: this.buffer.length + records.length });
        return false;
      }
    } catch (err) {
      this.report('log shipping failed', { err: errorMessage(err), pending: this.buffer.length + records.length });
      return false;
    }
    if (this.failures) {
      const failures = this.failures;
      this.failures = 0;
      this.suppressed = 0;
      this.lastErrorAt = -Infinity;
      this.safeOnError('log shipping recovered', { failures });
    }
    return true;
  }

  /** At most one report per errorIntervalMs; the rest are counted and mentioned in the next one. */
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
