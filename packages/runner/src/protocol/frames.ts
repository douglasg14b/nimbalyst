// Binary data frames: [u32 channelId big-endian][u8 stream tag][payload bytes].
// The control server forwards them verbatim between the two legs of a channel; it reads
// only the channel id.
import { STREAM_STDERR, STREAM_STDIN, STREAM_STDOUT, type StreamTag } from './messages.ts';

export const DATA_HEADER_BYTES = 5;

export interface DataFrame {
  channelId: number;
  stream: StreamTag;
  payload: Buffer;
}

export function encodeDataFrame(channelId: number, stream: StreamTag, payload: Uint8Array): Buffer {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > 0xffffffff) {
    throw new RangeError(`channelId out of range: ${channelId}`);
  }
  const frame = Buffer.allocUnsafe(DATA_HEADER_BYTES + payload.length);
  frame.writeUInt32BE(channelId, 0);
  frame.writeUInt8(stream, 4);
  frame.set(payload, DATA_HEADER_BYTES);
  return frame;
}

/** Returns null for a frame too short to carry a header or with an unknown stream tag. */
export function decodeDataFrame(frame: Buffer): DataFrame | null {
  if (frame.length < DATA_HEADER_BYTES) return null;
  const stream = frame.readUInt8(4);
  if (stream !== STREAM_STDIN && stream !== STREAM_STDOUT && stream !== STREAM_STDERR) return null;
  return { channelId: frame.readUInt32BE(0), stream, payload: frame.subarray(DATA_HEADER_BYTES) };
}

/** Reads only the channel id, for routing without copying. */
export function peekChannelId(frame: Buffer): number | null {
  return frame.length < DATA_HEADER_BYTES ? null : frame.readUInt32BE(0);
}

/** Parses a text frame into an object with a string `type`, or null. */
export function parseControl<T extends { type: string }>(text: string): T | null {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
      return value as T;
    }
  } catch {
    // fall through
  }
  return null;
}

/** ws delivers binary payloads as Buffer, ArrayBuffer or Buffer[]; normalize to one Buffer. */
export function toBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
