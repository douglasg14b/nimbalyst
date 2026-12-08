// Desktop end of the port mux (src/protocol/portMux.ts): local TCP sockets
// carried as streams over one `port.forward` channel.
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';

import {
  MUX_CREDIT, MUX_DATA, MUX_FIN, MUX_MAX_FRAME, MUX_OPEN, MUX_OPENED, MUX_RESET, MUX_WINDOW,
  MuxDecoder, encodeMuxFrame, u16Payload, u32Payload, type MuxFrame,
} from '../protocol/portMux.ts';

export interface MuxTransport {
  stdin: Writable;
  stdout: Readable;
}

interface Stream {
  id: number;
  port: number;
  socket: Socket;
  opened: boolean;
  /** Bytes we may still send to the runner on this stream. */
  credit: number;
  pending: Buffer[];
  localEnded: boolean;
  finSent: boolean;
  finRecv: boolean;
  gone: boolean;
}

export interface PortMuxEvents {
  /** The far end refused or dropped a stream: nothing listens on the port, or the connection failed there. */
  stream_failed: [{ port: number; reason: string }];
  /** The mux is finished (closed, its channel ended, or a protocol error); every stream was dropped. */
  closed: [{ reason: string }];
}

/** Destroys a socket with a TCP reset when node supports it, so the browser sees a failed connection, not an empty reply. */
function abort(socket: Socket): void {
  const s = socket as Socket & { resetAndDestroy?: () => void };
  if (socket.destroyed) return;
  if (typeof s.resetAndDestroy === 'function' && !socket.connecting) s.resetAndDestroy();
  else socket.destroy();
}

export class PortMux extends EventEmitter<PortMuxEvents> {
  private readonly streams = new Map<number, Stream>();
  private readonly decoder = new MuxDecoder();
  private nextId = 1;
  private done = false;
  /** Time of the last DATA either way, or of the mux's start. */
  lastActivityAt: number;

  private readonly transport: MuxTransport;
  private readonly now: () => number;

  constructor(transport: MuxTransport, now: () => number = Date.now) {
    super();
    this.transport = transport;
    this.now = now;
    this.lastActivityAt = now();
    transport.stdout.on('data', (chunk: Buffer) => {
      if (this.done) return;
      let frames: MuxFrame[];
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        this.terminate((err as Error).message);
        return;
      }
      for (const frame of frames) this.onFrame(frame);
    });
    transport.stdout.once('end', () => this.terminate('the port forward channel ended'));
    transport.stdin.on('error', () => {});
  }

  get streamCount(): number {
    return this.streams.size;
  }

  get closed(): boolean {
    return this.done;
  }

  /**
   * Carries `socket` (from a server made with `allowHalfOpen: true`) to loopback
   * `port` in the dev container. The socket is paused until the far end connected;
   * it is reset when the far end cannot connect.
   */
  connect(port: number, socket: Socket): void {
    if (this.done) {
      abort(socket);
      return;
    }
    const id = this.nextId;
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1;
    const st: Stream = { id, port, socket, opened: false, credit: 0, pending: [], localEnded: false, finSent: false, finRecv: false, gone: false };
    this.streams.set(id, st);
    socket.setNoDelay(true);
    socket.pause();
    socket.on('data', (d: Buffer) => {
      st.pending.push(d);
      this.flush(st);
      if (st.pending.length > 0) socket.pause();
    });
    socket.on('end', () => {
      st.localEnded = true;
      this.flush(st);
    });
    socket.on('error', () => this.reset(st, 'local connection error'));
    socket.on('close', (hadError) => {
      if (!hadError && st.localEnded && st.finRecv) this.settle(st);
      else this.reset(st, 'local connection closed');
    });
    this.send(MUX_OPEN, id, u16Payload(port));
  }

  /** Ends the channel's stdin (the runner end then closes every stream and exits) and drops every stream here. */
  close(reason = 'closed'): void {
    this.terminate(reason);
  }

  /** Every way the mux ends, including a broken peer: stdin is ended too, so the runner end never outlives it. */
  private terminate(reason: string): void {
    if (this.done) return;
    this.done = true;
    if (!this.transport.stdin.writableEnded) this.transport.stdin.end();
    for (const st of this.streams.values()) {
      st.gone = true;
      abort(st.socket);
    }
    this.streams.clear();
    this.emit('closed', { reason });
  }

  private send(type: number, id: number, payload?: Buffer): void {
    if (this.done) return;
    this.transport.stdin.write(encodeMuxFrame(type, id, payload));
  }

  private flush(st: Stream): void {
    if (st.gone || !st.opened) return;
    while (st.pending.length > 0 && st.credit > 0) {
      const buf = st.pending[0];
      const n = Math.min(buf.length, st.credit, MUX_MAX_FRAME);
      this.send(MUX_DATA, st.id, buf.subarray(0, n));
      this.lastActivityAt = this.now();
      st.credit -= n;
      if (n === buf.length) st.pending.shift();
      else st.pending[0] = buf.subarray(n);
    }
    if (st.pending.length > 0) return;
    if (st.localEnded && !st.finSent) {
      st.finSent = true;
      this.send(MUX_FIN, st.id);
      this.settle(st);
    }
    if (st.socket.isPaused() && !st.socket.destroyed) st.socket.resume();
  }

  private settle(st: Stream): void {
    if (!st.gone && st.finSent && st.finRecv && st.socket.destroyed) {
      st.gone = true;
      this.streams.delete(st.id);
    }
  }

  private reset(st: Stream, reason: string): void {
    if (st.gone) return;
    st.gone = true;
    this.streams.delete(st.id);
    this.send(MUX_RESET, st.id, Buffer.from(reason));
    abort(st.socket);
  }

  private onFrame(frame: MuxFrame): void {
    const st = this.streams.get(frame.streamId);
    if (!st) return; // a stream we already dropped
    switch (frame.type) {
      case MUX_OPENED:
        st.opened = true;
        st.credit = MUX_WINDOW;
        this.flush(st);
        if (!st.socket.destroyed && st.pending.length === 0) st.socket.resume();
        return;
      case MUX_DATA: {
        this.lastActivityAt = this.now();
        const n = frame.payload.length;
        if (st.socket.destroyed || st.socket.writableEnded) return;
        st.socket.write(frame.payload, () => {
          if (!st.gone) this.send(MUX_CREDIT, st.id, u32Payload(n));
        });
        return;
      }
      case MUX_CREDIT:
        if (frame.payload.length === 4) {
          st.credit += frame.payload.readUInt32BE(0);
          this.flush(st);
        }
        return;
      case MUX_FIN:
        st.finRecv = true;
        if (!st.socket.destroyed) st.socket.end();
        this.settle(st);
        return;
      case MUX_RESET: {
        st.gone = true;
        this.streams.delete(st.id);
        const reason = frame.payload.toString('utf8');
        if (!st.opened) this.emit('stream_failed', { port: st.port, reason });
        abort(st.socket);
        return;
      }
      default:
        return;
    }
  }
}
