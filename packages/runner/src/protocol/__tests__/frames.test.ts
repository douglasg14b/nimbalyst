// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { decodeDataFrame, encodeDataFrame, parseControl, peekChannelId } from '../frames.ts';
import { STREAM_STDERR, STREAM_STDOUT } from '../messages.ts';

describe('data frames', () => {
  it('round-trips channel id, stream tag and payload', () => {
    const frame = encodeDataFrame(0xfffffffe, STREAM_STDERR, Buffer.from('{"type":"x"}\n'));
    expect(peekChannelId(frame)).toBe(0xfffffffe);
    const decoded = decodeDataFrame(frame);
    expect(decoded?.channelId).toBe(0xfffffffe);
    expect(decoded?.stream).toBe(STREAM_STDERR);
    expect(decoded?.payload.toString()).toBe('{"type":"x"}\n');
  });

  it('rejects truncated frames and unknown stream tags', () => {
    expect(decodeDataFrame(Buffer.from([0, 0, 0, 1]))).toBeNull();
    const bad = encodeDataFrame(1, STREAM_STDOUT, Buffer.alloc(0));
    bad.writeUInt8(9, 4);
    expect(decodeDataFrame(bad)).toBeNull();
  });

  it('refuses channel ids outside u32', () => {
    expect(() => encodeDataFrame(-1, STREAM_STDOUT, Buffer.alloc(0))).toThrow(RangeError);
  });
});

describe('parseControl', () => {
  it('accepts only objects with a string type', () => {
    expect(parseControl('{"type":"hello","name":"runner"}')).toEqual({ type: 'hello', name: 'runner' });
    expect(parseControl('{"name":"runner"}')).toBeNull();
    expect(parseControl('not json')).toBeNull();
    expect(parseControl('[1]')).toBeNull();
  });
});
