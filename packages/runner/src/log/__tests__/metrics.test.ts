// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { MetricsRegistry, OtlpMetricsExporter, metricsPayload } from '../metrics.ts';
import { checkMetricsPayload, startReceiver } from './otlpReceiver.ts';

const T0 = Date.parse('2026-12-07T10:00:00.000Z');

function registry() {
  let now = T0;
  const r = new MetricsRegistry({ now: () => now });
  return { r, advance: (ms: number) => { now += ms; } };
}

describe('OTLP metrics encoding', () => {
  it('encodes counters as cumulative monotonic sums with int64 strings and a start time fixed at process start', () => {
    const { r, advance } = registry();
    const ops = r.counter({ name: 'x_operations_total', description: 'd', unit: '{operation}', labels: ['kind', 'runner'] });
    ops.add(1, { kind: 'session.start', runner: 'r1' });
    ops.add(2, { runner: 'r1', kind: 'session.start' }); // label order does not split a series
    advance(60_000);
    const first = checkMetricsPayload(metricsPayload({ 'service.name': 's' }, 'scope', r.collect()));
    expect(first.points).toEqual([expect.objectContaining({ metric: 'x_operations_total', type: 'sum', attributes: { kind: 'session.start', runner: 'r1' } })]);
    expect(first.points[0].point).toMatchObject({ asInt: '3', startTimeUnixNano: `${T0}000000`, timeUnixNano: `${T0 + 60_000}000000` });
    ops.add(1, { kind: 'session.start', runner: 'r1' });
    advance(60_000);
    const second = checkMetricsPayload(metricsPayload({}, 'scope', r.collect()));
    expect(second.points[0].point).toMatchObject({ asInt: '4', startTimeUnixNano: `${T0}000000` });
  });

  it('encodes histograms with explicit bounds, string bucket counts that add up, sum, min and max', () => {
    const { r } = registry();
    const h = r.histogram({ name: 'x_duration_seconds', description: 'd', unit: 's', labels: ['outcome'] }, [1, 10]);
    for (const v of [0.5, 1, 3, 10, 50]) h.record(v, { outcome: 'ok' });
    const { points } = checkMetricsPayload(metricsPayload({}, 'scope', r.collect()));
    // (-inf, 1], (1, 10], (10, +inf)
    expect(points[0].point).toMatchObject({ count: '5', bucketCounts: ['2', '2', '1'], explicitBounds: [1, 10], sum: 64.5, min: 0.5, max: 50 });
    expect(points[0].type).toBe('histogram');
  });

  it('reads gauges at collection: integers as asInt strings, ratios as asDouble, and a throwing gauge is skipped', () => {
    const { r } = registry();
    let used = 5;
    r.gauge({ name: 'x_bytes', description: 'd', unit: 'By', labels: ['state'], int: true }, () => [{ attributes: { state: 'used' }, value: used }]);
    r.gauge({ name: 'x_ratio', description: 'd', unit: '1', labels: [] }, () => [{ attributes: {}, value: 0.25 }]);
    r.gauge({ name: 'x_broken', description: 'd', unit: '1', labels: [] }, () => { throw new Error('no /proc'); });
    used = 7_000_000_000;
    const errors: string[] = [];
    const { points } = checkMetricsPayload(metricsPayload({}, 'scope', r.collect((name) => errors.push(name))));
    expect(points.map((p) => [p.metric, p.type, p.point.asInt ?? p.point.asDouble])).toEqual([['x_bytes', 'gauge', '7000000000'], ['x_ratio', 'gauge', 0.25]]);
    expect(errors).toEqual(['x_broken']);
  });

  it('refuses a label the instrument did not declare, so no id can become a label by accident', () => {
    const { r } = registry();
    const c = r.counter({ name: 'x_total', description: 'd', unit: '1', labels: ['runner'] });
    expect(() => c.add(1, { runner: 'r1', ...({ sessionId: 's1' } as object) })).toThrow(/no label sessionId/);
    r.gauge({ name: 'x_gauge', description: 'd', unit: '1', labels: ['runner'] }, () => [{ attributes: { state: 'x' }, value: 1 }]);
    const errors: string[] = [];
    expect(r.collect((name) => errors.push(name))).toEqual([]);
    expect(errors).toEqual(['x_gauge']);
    expect(() => r.counter({ name: 'x_total', description: 'd', unit: '1', labels: [] })).toThrow(/twice/);
  });
});

describe('OtlpMetricsExporter', () => {
  it('posts well-formed OTLP JSON with the Authorization header to a receiver, sampling first', async () => {
    const receiver = await startReceiver();
    try {
      const { r } = registry();
      let sampled = 0;
      r.gauge({ name: 'x_up', description: 'd', unit: '1', labels: ['runner'], int: true }, () => [{ attributes: { runner: 'r1' }, value: sampled }]);
      const exporter = new OtlpMetricsExporter({
        url: receiver.url, authorization: 'Basic abc', resource: { 'service.name': 'svc', 'host.name': 'h' }, scopeName: 'scope', registry: r,
        beforeExport: () => { sampled++; }, onError: () => {},
      });
      expect(await exporter.exportNow()).toBe(true);
      expect(receiver.requests).toHaveLength(1);
      const req = receiver.requests[0];
      expect(req.path).toBe('/api/default/v1/metrics');
      expect(req.headers['content-type']).toBe('application/json');
      expect(req.headers.authorization).toBe('Basic abc');
      expect(req.headers['stream-name']).toBeUndefined();
      const { resource, points } = checkMetricsPayload(req.body);
      expect(resource).toEqual({ 'service.name': 'svc', 'host.name': 'h' });
      expect(points[0]).toMatchObject({ metric: 'x_up', attributes: { runner: 'r1' }, point: { asInt: '1' } });
    } finally {
      await receiver.close();
    }
  });

  it('reports failures at most once a minute with a suppressed count, then once when it recovers, and sends nothing when there is nothing', async () => {
    let now = T0;
    const statuses = [500, 503, 200];
    const fetch = (async () => new Response('nope', { status: statuses.shift() ?? 200 })) as unknown as typeof globalThis.fetch;
    const { r } = registry();
    const errors: { msg: string; fields: Record<string, unknown> }[] = [];
    const exporter = new OtlpMetricsExporter({ url: 'http://x/v1/metrics', resource: {}, scopeName: 's', registry: r, fetch, now: () => now, onError: (msg, fields) => errors.push({ msg, fields }) });
    expect(await exporter.exportNow()).toBe(true); // empty registry: no POST
    expect(statuses).toHaveLength(3);
    r.counter({ name: 'x_total', description: 'd', unit: '1', labels: [] }).add(1);
    expect(await exporter.exportNow()).toBe(false);
    now += 30_000;
    expect(await exporter.exportNow()).toBe(false);
    now += 30_000;
    expect(await exporter.exportNow()).toBe(true);
    expect(errors.map((e) => e.msg)).toEqual(['metrics export failed: HTTP 500', 'metrics export recovered']);
    expect(errors[1].fields).toEqual({ failures: 2 });
  });

  it('reports a gauge that keeps failing once a minute, apart from export failures, and never as a recovery', async () => {
    let now = T0;
    const fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof globalThis.fetch;
    const { r } = registry();
    r.gauge({ name: 'x_ok', description: 'd', unit: '1', labels: [] }, () => [{ attributes: {}, value: 1 }]);
    r.gauge({ name: 'x_broken', description: 'd', unit: '1', labels: [] }, () => { throw new Error('no /proc'); });
    const errors: string[] = [];
    const exporter = new OtlpMetricsExporter({
      url: 'http://x/v1/metrics', resource: {}, scopeName: 's', registry: r, fetch, now: () => now,
      beforeExport: () => { throw new Error('sampler down'); }, onError: (msg) => errors.push(msg),
    });
    for (let i = 0; i < 4; i++) {
      expect(await exporter.exportNow()).toBe(true);
      now += 30_000;
    }
    // Two read problems per minute at most one line, and no "recovered" from the successful POSTs.
    expect(errors).toEqual(['metrics sampling failed', 'metrics sampling failed']);
  });
});
