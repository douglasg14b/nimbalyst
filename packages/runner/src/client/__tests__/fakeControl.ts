// A minimal in-test control server: accepts client sockets, sends `welcome`, records what
// the client sends and lets the test answer by hand. Not the real control server.
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { decodeDataFrame, encodeDataFrame, parseControl, toBuffer, type DataFrame } from '../../protocol/frames.ts';
import { PROTOCOL_VERSION, type ClientToControl, type ControlToClient, type ReplayInfo, type StreamTag } from '../../protocol/messages.ts';

type Waiter<T> = { match: (item: T) => boolean; resolve: (item: T) => void };

class Inbox<T> {
  readonly all: T[] = [];
  private readonly unread: T[] = [];
  private readonly waiters: Waiter<T>[] = [];

  push(item: T): void {
    this.all.push(item);
    const index = this.waiters.findIndex((w) => w.match(item));
    if (index >= 0) this.waiters.splice(index, 1)[0].resolve(item);
    else this.unread.push(item);
  }

  take(match: (item: T) => boolean, label: string, timeoutMs = 2000): Promise<T> {
    const index = this.unread.findIndex(match);
    if (index >= 0) return Promise.resolve(this.unread.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter: Waiter<T> = { match, resolve: (item) => (clearTimeout(timer), resolve(item)) };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`fake control server: timed out waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

export class FakeConnection {
  readonly ws: WebSocket;
  readonly authorization: string | undefined;
  readonly controls = new Inbox<ClientToControl>();
  readonly data = new Inbox<DataFrame>();

  constructor(ws: WebSocket, authorization: string | undefined) {
    this.ws = ws;
    this.authorization = authorization;
    ws.on('message', (raw, isBinary) => {
      const buffer = toBuffer(raw as Buffer);
      if (isBinary) {
        const frame = decodeDataFrame(buffer);
        if (frame) this.data.push({ ...frame, payload: Buffer.from(frame.payload) });
      } else {
        const message = parseControl<ClientToControl>(buffer.toString('utf8'));
        if (message) this.controls.push(message);
      }
    });
  }

  send(message: ControlToClient): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Answers an `open`. By default an exact resume from the requested offset (0 for a spawn) with nothing replayed. */
  opened(open: Extract<ClientToControl, { type: 'open' }>, channelId: number, processId: string, replay: Partial<ReplayInfo> = {}): void {
    this.send({
      type: 'opened',
      id: open.id,
      channelId,
      processId,
      replayFromOffset: replay.replayFromOffset ?? open.resumeFromOffset ?? 0,
      replayedBytes: replay.replayedBytes ?? 0,
      gap: replay.gap ?? false,
    });
  }

  sendData(channelId: number, stream: StreamTag, text: string): void {
    this.ws.send(encodeDataFrame(channelId, stream, Buffer.from(text)));
  }

  take<T extends ClientToControl['type']>(type: T): Promise<Extract<ClientToControl, { type: T }>> {
    return this.controls.take((m) => m.type === type, type) as Promise<Extract<ClientToControl, { type: T }>>;
  }

  takeData(channelId?: number): Promise<DataFrame> {
    return this.data.take((f) => channelId === undefined || f.channelId === channelId, `data on channel ${channelId}`);
  }

  /** Every control message of a type received so far. */
  sent<T extends ClientToControl['type']>(type: T): Extract<ClientToControl, { type: T }>[] {
    return this.controls.all.filter((m) => m.type === type) as Extract<ClientToControl, { type: T }>[];
  }

  /** Answers the next list_runners. Used as a sync point: everything the client sent before it has arrived. */
  async roundTrip(): Promise<void> {
    const request = await this.take('list_runners');
    this.send({ type: 'runners', id: request.id, runners: [] });
  }

  /** Drop the socket without a close handshake, as a network failure would. */
  drop(): void {
    this.ws.terminate();
  }
}

export class FakeControl {
  readonly url: string;
  /** What the next connections are welcomed with. */
  protocolVersion = PROTOCOL_VERSION;
  private readonly server: WebSocketServer;
  private readonly connectionInbox = new Inbox<FakeConnection>();

  private constructor(server: WebSocketServer) {
    this.server = server;
    this.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  static async start(token = 'good-token'): Promise<FakeControl> {
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      path: '/v1/connect',
      verifyClient: (info, done) => done(info.req.headers.authorization === `Bearer ${token}`, 401),
    });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const control = new FakeControl(server);
    server.on('connection', (ws, req) => {
      const connection = new FakeConnection(ws, req.headers.authorization);
      ws.send(JSON.stringify({ type: 'welcome', protocolVersion: control.protocolVersion, role: 'client' } satisfies ControlToClient));
      control.connectionInbox.push(connection);
    });
    return control;
  }

  /** Connections in arrival order; each is returned once. */
  nextConnection(): Promise<FakeConnection> {
    return this.connectionInbox.take(() => true, 'a client connection');
  }

  get connectionCount(): number {
    return this.connectionInbox.all.length;
  }

  async stop(): Promise<void> {
    for (const client of this.server.clients) client.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
