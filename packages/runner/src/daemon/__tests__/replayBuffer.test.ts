// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { ReplayBuffer } from '../replayBuffer.ts';

const b = (s: string) => Buffer.from(s, 'utf8');

describe('ReplayBuffer', () => {
  it('counts offsets from the process start and evicts whole lines from the front within the cap', () => {
    const buf = new ReplayBuffer(20);
    buf.append(b('{"n":1}\n{"n":2}\n'));
    buf.append(b('{"n":3}\n'));
    expect(buf.endOffset).toBe(24);
    expect(buf.size).toBeLessThanOrEqual(20);
    expect(buf.startOffset).toBe(8);
    expect(buf.firstLineStart()).toBe(8);
    expect(buf.readFrom(buf.startOffset).toString()).toBe('{"n":2}\n{"n":3}\n');
  });

  it('reassembles lines split across chunks', () => {
    const buf = new ReplayBuffer(64);
    for (const piece of ['{"a":', '1}\n{"bb', '":2}\n{"c']) buf.append(b(piece));
    expect(buf.readFrom(0).toString()).toBe('{"a":1}\n{"bb":2}\n{"c');
    expect(buf.lineStartAtOrBefore(10)).toBe(8);
    expect(buf.lineStartAtOrBefore(18)).toBe(17);
  });

  it('reads exactly from a retained offset, even mid-line and inside the partial line', () => {
    const buf = new ReplayBuffer(64);
    buf.append(b('{"done":true}\n{"half":'));
    expect(buf.readFrom(3).toString()).toBe('one":true}\n{"half":');
    expect(buf.readFrom(17).toString()).toBe('alf":');
    expect(buf.readFrom(buf.endOffset).length).toBe(0);
    buf.append(b('1}\n'));
    expect(buf.readFrom(22).toString()).toBe('1}\n');
  });

  it('stays bounded for a line that never ends, keeping its most recent bytes resumable', () => {
    const cap = 1600; // sealed in 100-byte continuation chunks
    const buf = new ReplayBuffer(cap);
    buf.append(b('{"first":1}\n'));
    for (let i = 0; i < 500; i++) buf.append(b('x'.repeat(37)));
    expect(buf.endOffset).toBe(12 + 500 * 37);
    expect(buf.size).toBeLessThanOrEqual(cap);
    expect(buf.size).toBeGreaterThan(cap - 200);
    // An exact resume a little way back still works, mid-line.
    expect(buf.readFrom(buf.endOffset - 50).toString()).toBe('x'.repeat(50));
    // Only the tail of the long line is retained, so there is no line start to replay a gap from.
    expect(buf.firstLineStart()).toBeNull();
    expect(buf.lineStartAtOrBefore(buf.endOffset - 50)).toBeNull();

    buf.append(b('x\n{"next":2}\n'));
    expect(buf.firstLineStart()).toBe(12 + 500 * 37 + 2);
    expect(buf.readFrom(buf.firstLineStart()!).toString()).toBe('{"next":2}\n');
  });

  it('finds the start of a long line across its continuation chunks while that start is retained', () => {
    const buf = new ReplayBuffer(160); // 10-byte chunks
    buf.append(b('ok\n'));
    buf.append(b('y'.repeat(45)));
    expect(buf.lineStartAtOrBefore(40)).toBe(3);
    expect(buf.lineStartAtOrBefore(buf.endOffset)).toBe(3);
    expect(buf.lineStartAtOrBefore(1)).toBe(0);
  });

  it('handles many tiny lines and keeps exactly the newest ones', () => {
    const buf = new ReplayBuffer(100);
    for (let i = 0; i < 50_000; i++) buf.append(b(`${i % 10}\n`));
    expect(buf.endOffset).toBe(100_000);
    expect(buf.size).toBe(100);
    expect(buf.startOffset).toBe(99_900);
    expect(buf.readFrom(99_996).toString()).toBe('8\n9\n');
  });
});
