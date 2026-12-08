// The port mux (README "Ports"): many TCP connections over the stdin and stdout
// of one `port.forward` channel. The runner end is the `nim-mux` mode of
// PORT_HELPER_SCRIPT (src/daemon/ports.ts), plain JS with these same constants.
//
// Frame: [u8 type][u32 streamId][u32 length][payload], big-endian. The desktop
// opens streams (it allocates the ids); either side may send DATA up to
// MUX_WINDOW bytes per stream before CREDIT comes back, and credit is returned
// only once the bytes reached the far socket, so a slow reader can never make
// the relays in between buffer more than a window per stream.

export const MUX_OPEN = 1;
export const MUX_OPENED = 2;
export const MUX_DATA = 3;
export const MUX_CREDIT = 4;
export const MUX_RESET = 5;
export const MUX_FIN = 6;

export const MUX_HEADER_BYTES = 9;
export const MUX_WINDOW = 256 * 1024;
export const MUX_MAX_FRAME = 64 * 1024;
/** The runner end refuses more open streams than this per channel. */
export const MUX_MAX_STREAMS = 256;

export interface MuxFrame {
  type: number;
  streamId: number;
  payload: Buffer;
}

export function encodeMuxFrame(type: number, streamId: number, payload?: Buffer): Buffer {
  const head = Buffer.alloc(MUX_HEADER_BYTES);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(streamId >>> 0, 1);
  head.writeUInt32BE(payload?.length ?? 0, 5);
  return payload && payload.length > 0 ? Buffer.concat([head, payload]) : head;
}

export function u32Payload(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

export function u16Payload(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

/** Splits a byte stream into frames. Throws on a frame longer than MUX_MAX_FRAME (a broken peer). */
export class MuxDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): MuxFrame[] {
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: MuxFrame[] = [];
    while (this.buf.length >= MUX_HEADER_BYTES) {
      const length = this.buf.readUInt32BE(5);
      if (length > MUX_MAX_FRAME) throw new Error(`port mux: a frame of ${length} bytes`);
      if (this.buf.length < MUX_HEADER_BYTES + length) break;
      frames.push({
        type: this.buf.readUInt8(0),
        streamId: this.buf.readUInt32BE(1),
        payload: Buffer.from(this.buf.subarray(MUX_HEADER_BYTES, MUX_HEADER_BYTES + length)),
      });
      this.buf = this.buf.subarray(MUX_HEADER_BYTES + length);
    }
    return frames;
  }
}
