// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  createLogger,
  fanOutSink,
  formatPrettyLine,
  jsonLineSink,
  OtlpLogShipper,
  prettySink,
  type LogRecord,
  type LogSink,
} from '../logger.ts';

function capture(): { sink: LogSink; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { sink: { write: r => records.push(r) }, records };
}

function rec(msg: string, fields: Record<string, unknown> = {}, level: LogRecord['level'] = 'info'): LogRecord {
  return { time: new Date('2026-12-06T20:30:39.439Z'), level, msg, fields };
}

interface Call { url: string; headers: Record<string, string>; body: any }

/** A fetch that records each POST and answers with the next status (default 200). */
function fakeFetch(statuses: (number | Error)[] = []) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    const next = statuses.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response('{}', { status: next });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

function shipper(fetch: typeof globalThis.fetch, extra: Partial<ConstructorParameters<typeof OtlpLogShipper>[0]> = {}) {
  const errors: { msg: string; fields: Record<string, unknown> }[] = [];
  const s = new OtlpLogShipper({
    url: 'https://logs.example/api/default/v1/logs',
    authorization: 'Basic dXNlcjp0b2tlbg==',
    stream: 'nimbalyst_runner',
    resource: { 'service.name': 'nimbalyst-runner', 'host.name': 'vm-1', 'runner.name': 'proxmox-1' },
    scopeName: 'nimbalyst-runner',
    onError: (msg, fields) => errors.push({ msg, fields }),
    fetch,
    ...extra,
  });
  return { s, errors };
}

const bodiesOf = (call: Call): string[] => call.body.resourceLogs[0].scopeLogs[0].logRecords.map((r: any) => r.body.stringValue);

describe('logger', () => {
  it('writes one JSON object per line with level, service, msg and fields; core keys win', () => {
    const lines: string[] = [];
    const log = createLogger({ sink: jsonLineSink({ service: 'nimbalyst-control', write: l => lines.push(l) }) });
    log.warn('runner r1 disconnected\nreally', { runnerId: 'r1', bytes: 12, level: 'spoof', err: new Error('boom') });
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(lines[0].slice(0, -1)).not.toContain('\n');
    const obj = JSON.parse(lines[0]);
    expect(obj).toMatchObject({ level: 'warn', service: 'nimbalyst-control', msg: 'runner r1 disconnected\nreally', runnerId: 'r1', bytes: 12, _level: 'spoof', err: 'boom' });
    expect(new Date(obj.time).toISOString()).toBe(obj.time);
  });

  it('survives a field JSON cannot represent', () => {
    const lines: string[] = [];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const log = createLogger({ sink: jsonLineSink({ service: 's', write: l => lines.push(l) }) });
    log.info('cyclic', { cyclic, n: 1 });
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'info', msg: 'cyclic', n: 1 });
  });

  it('formats pretty lines with an ISO time, a padded level and key=value fields', () => {
    expect(formatPrettyLine(rec('connected to control server as proxmox-1', { runnerId: 'proxmox-1' })))
      .toBe('2026-12-06T20:30:39.439Z INFO  connected to control server as proxmox-1 runnerId=proxmox-1');
    expect(formatPrettyLine(rec('rpc failed', { err: 'no such session', code: 2, gap: false }, 'error')))
      .toBe('2026-12-06T20:30:39.439Z ERROR rpc failed err="no such session" code=2 gap=false');
    const lines: string[] = [];
    createLogger({ sink: prettySink({ write: l => lines.push(l) }) }).debug('hidden');
    expect(lines).toEqual([]);
  });

  it('drops records below the level and merges child fields', () => {
    const { sink, records } = capture();
    const log = createLogger({ sink, level: 'warn' }).child({ component: 'containers' });
    log.debug('d');
    log.info('i');
    log.warn('w', { sessionId: 's1' });
    log.child({ sessionId: 's2' }).error('e');
    expect(records.map(r => [r.level, r.msg, r.fields])).toEqual([
      ['warn', 'w', { component: 'containers', sessionId: 's1' }],
      ['error', 'e', { component: 'containers', sessionId: 's2' }],
    ]);
  });

  it('fans out to every sink even if one throws', () => {
    const { sink, records } = capture();
    const log = createLogger({ sink: fanOutSink({ write: () => { throw new Error('broken'); } }, sink) });
    expect(() => log.info('still here')).not.toThrow();
    expect(records).toHaveLength(1);
  });
});

describe('OtlpLogShipper', () => {
  it('posts an OTLP/HTTP JSON payload with resource, severity, level attribute and headers', async () => {
    const { fetch, calls } = fakeFetch();
    const { s } = shipper(fetch);
    s.write(rec('connected', { runnerId: 'proxmox-1', bytes: 42, ratio: 0.5, gap: true }));
    s.write(rec('d', {}, 'debug'));
    s.write(rec('w', {}, 'warn'));
    s.write(rec('e', {}, 'error'));
    await s.flush();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe('https://logs.example/api/default/v1/logs');
    expect(call.headers).toMatchObject({ authorization: 'Basic dXNlcjp0b2tlbg==', 'stream-name': 'nimbalyst_runner', 'content-type': 'application/json' });
    const rl = call.body.resourceLogs[0];
    expect(rl.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'nimbalyst-runner' } },
      { key: 'host.name', value: { stringValue: 'vm-1' } },
      { key: 'runner.name', value: { stringValue: 'proxmox-1' } },
    ]);
    expect(rl.scopeLogs[0].scope).toEqual({ name: 'nimbalyst-runner' });
    const [first, ...rest] = rl.scopeLogs[0].logRecords;
    expect(first).toEqual({
      timeUnixNano: '1796589039439000000',
      observedTimeUnixNano: expect.stringMatching(/^\d{19}$/),
      severityNumber: 9,
      severityText: 'INFO',
      body: { stringValue: 'connected' },
      attributes: [
        { key: 'level', value: { stringValue: 'info' } },
        { key: 'runnerId', value: { stringValue: 'proxmox-1' } },
        { key: 'bytes', value: { intValue: '42' } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
        { key: 'gap', value: { boolValue: true } },
      ],
    });
    expect(rest.map((r: any) => [r.severityNumber, r.severityText, r.attributes[0].value.stringValue])).toEqual([
      [5, 'DEBUG', 'debug'],
      [13, 'WARN', 'warn'],
      [17, 'ERROR', 'error'],
    ]);
  });

  it('flushes by itself at the batch size and sends a backlog in batches', async () => {
    const { fetch, calls } = fakeFetch();
    const { s } = shipper(fetch, { batchSize: 3 });
    s.write(rec('1'));
    s.write(rec('2'));
    expect(calls).toHaveLength(0);
    s.write(rec('3'));
    // The size-triggered flush is in flight; writes meanwhile wait for the next batch.
    for (const m of ['4', '5', '6', '7']) s.write(rec(m));
    await s.flush();
    await s.flush();
    expect(calls.map(bodiesOf)).toEqual([['1', '2', '3'], ['4', '5', '6'], ['7']]);
    expect(s.pending).toBe(0);
  });

  it('keeps records after a failed POST and sends them on the next flush', async () => {
    const { fetch, calls } = fakeFetch([503, new Error('ECONNREFUSED')]);
    const { s, errors } = shipper(fetch);
    s.write(rec('a'));
    await s.flush();
    expect(s.pending).toBe(1);
    s.write(rec('b'));
    await s.flush();
    expect(s.pending).toBe(2);
    await s.flush();
    expect(calls.map(bodiesOf)).toEqual([['a'], ['a', 'b'], ['a', 'b']]);
    expect(s.pending).toBe(0);
    // The second failure fell inside the rate limit; recovery is reported once.
    expect(errors.map(e => e.msg)).toEqual(['log shipping failed: HTTP 503', 'log shipping recovered']);
    expect(errors[1].fields).toEqual({ failures: 2 });
    expect(JSON.stringify(errors)).not.toContain('dXNlcjp0b2tlbg');
  });

  it('does not POST on every write while the endpoint is failing', async () => {
    const { fetch, calls } = fakeFetch([503, 503, 503, 503, 503, 503, 503, 503]);
    const { s } = shipper(fetch, { batchSize: 3 });
    for (const m of ['1', '2', '3']) s.write(rec(m));
    await s.flush();
    expect(calls).toHaveLength(1);
    for (const m of ['4', '5', '6', '7', '8']) s.write(rec(m));
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(s.pending).toBe(8);
  });

  it('bounds the buffer, drops the oldest and reports the count in the next batch as a warn', async () => {
    const { fetch, calls } = fakeFetch([500]);
    const { s } = shipper(fetch, { batchSize: 100, maxBuffer: 3 });
    for (const m of ['1', '2', '3', '4', '5']) s.write(rec(m));
    expect(s.pending).toBe(3);
    await s.flush(); // fails: the dropped count must survive for the next try
    await s.flush();
    expect(bodiesOf(calls[1])).toEqual(['log shipper dropped 2 record(s): buffer full', '3', '4', '5']);
    const warn = calls[1].body.resourceLogs[0].scopeLogs[0].logRecords[0];
    expect(warn.severityText).toBe('WARN');
    expect(warn.attributes).toContainEqual({ key: 'dropped', value: { intValue: '2' } });
    await s.flush();
    expect(calls).toHaveLength(2);
  });

  it('flushes on close and ignores records written after it', async () => {
    const { fetch, calls } = fakeFetch();
    const { s } = shipper(fetch, { flushIntervalMs: 60_000 });
    s.start();
    s.write(rec('last words'));
    await s.close(1000);
    expect(calls.map(bodiesOf)).toEqual([['last words']]);
    s.write(rec('too late'));
    await s.flush();
    expect(calls).toHaveLength(1);
  });

  it('gives up on close after the deadline when the endpoint hangs', async () => {
    const fetch = (() => new Promise<Response>(() => {})) as unknown as typeof globalThis.fetch;
    const { s } = shipper(fetch);
    s.write(rec('stuck'));
    const started = Date.now();
    await s.close(50);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
