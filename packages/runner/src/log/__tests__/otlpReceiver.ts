// A fake OTLP/HTTP receiver for tests: a real HTTP server that keeps every
// request, and a strict check of the ExportMetricsServiceRequest JSON shape.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: any;
}

export async function startReceiver(status = 200): Promise<{ url: string; requests: ReceivedRequest[]; close: () => Promise<void> }> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/default/v1/metrics`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const NANOS = /^\d{16,20}$/;
const INT64 = /^-?\d+$/;

function fail(path: string, msg: string): never {
  throw new Error(`${path}: ${msg}`);
}

function checkAttributes(path: string, attrs: unknown): Record<string, string> {
  if (!Array.isArray(attrs)) fail(path, 'attributes must be an array');
  const out: Record<string, string> = {};
  for (const [i, kv] of (attrs as any[]).entries()) {
    if (typeof kv?.key !== 'string') fail(`${path}[${i}]`, 'key must be a string');
    const v = kv.value;
    const kinds = ['stringValue', 'intValue', 'doubleValue', 'boolValue'].filter((k) => v && k in v);
    if (kinds.length !== 1) fail(`${path}[${i}]`, 'value must have exactly one of stringValue, intValue, doubleValue, boolValue');
    if ('intValue' in v && !(typeof v.intValue === 'string' && INT64.test(v.intValue))) fail(`${path}[${i}]`, 'intValue must be a decimal string');
    out[kv.key] = String(Object.values(v)[0]);
  }
  return out;
}

export interface FlatPoint {
  metric: string;
  type: 'gauge' | 'sum' | 'histogram';
  attributes: Record<string, string>;
  point: any;
}

/**
 * Validates an OTLP JSON ExportMetricsServiceRequest exactly as the spec
 * encodes it (int64 and fixed64 as decimal strings, cumulative temporality for
 * sums and histograms) and returns every data point, flattened.
 */
export function checkMetricsPayload(body: any): { resource: Record<string, string>; points: FlatPoint[] } {
  if (!Array.isArray(body?.resourceMetrics) || body.resourceMetrics.length !== 1) fail('body', 'resourceMetrics must hold one entry');
  const rm = body.resourceMetrics[0];
  const resource = checkAttributes('resource.attributes', rm.resource?.attributes);
  if (!Array.isArray(rm.scopeMetrics) || rm.scopeMetrics.length !== 1) fail('scopeMetrics', 'must hold one entry');
  const sm = rm.scopeMetrics[0];
  if (typeof sm.scope?.name !== 'string') fail('scope', 'needs a name');
  const points: FlatPoint[] = [];
  for (const m of sm.metrics as any[]) {
    const at = `metric ${m.name}`;
    if (typeof m.name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(m.name)) fail(at, 'name must be lower_snake_case');
    if (typeof m.unit !== 'string' || typeof m.description !== 'string') fail(at, 'needs unit and description');
    const types = (['gauge', 'sum', 'histogram'] as const).filter((t) => t in m);
    if (types.length !== 1) fail(at, 'must have exactly one of gauge, sum, histogram');
    const type = types[0];
    const data = m[type];
    if (type !== 'gauge' && data.aggregationTemporality !== 2) fail(at, 'aggregationTemporality must be 2 (cumulative)');
    if (type === 'sum' && data.isMonotonic !== true) fail(at, 'a counter sum must be monotonic');
    if (!Array.isArray(data.dataPoints) || !data.dataPoints.length) fail(at, 'needs data points');
    for (const p of data.dataPoints) {
      if (!NANOS.test(p.timeUnixNano)) fail(at, 'timeUnixNano must be a nanosecond string');
      if (type !== 'gauge' && !NANOS.test(p.startTimeUnixNano)) fail(at, 'startTimeUnixNano must be a nanosecond string');
      if (type === 'histogram') {
        if (!INT64.test(p.count)) fail(at, 'count must be a decimal string');
        if (!Array.isArray(p.explicitBounds) || !Array.isArray(p.bucketCounts) || p.bucketCounts.length !== p.explicitBounds.length + 1) fail(at, 'bucketCounts must have one more entry than explicitBounds');
        if (!p.bucketCounts.every((c: unknown) => typeof c === 'string' && INT64.test(c))) fail(at, 'bucketCounts must be decimal strings');
        if (p.bucketCounts.reduce((n: number, c: string) => n + Number(c), 0) !== Number(p.count)) fail(at, 'bucketCounts must add up to count');
        if (typeof p.sum !== 'number') fail(at, 'sum must be a number');
      } else {
        const has = ['asInt', 'asDouble'].filter((k) => k in p);
        if (has.length !== 1) fail(at, 'needs exactly one of asInt, asDouble');
        if ('asInt' in p && !(typeof p.asInt === 'string' && INT64.test(p.asInt))) fail(at, 'asInt must be a decimal string');
        if ('asDouble' in p && typeof p.asDouble !== 'number') fail(at, 'asDouble must be a number');
      }
      points.push({ metric: m.name, type, attributes: checkAttributes(`${at} attributes`, p.attributes), point: p });
    }
  }
  return { resource, points };
}
