// @vitest-environment node
// The desktop's link to the runner: real client, real control server, a stand-in
// runner, and a metered TCP relay where the desktop's slow connection would be.
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { startControlServer, type ControlServerConfig } from '../../control/server.ts';
import { decodeDataFrame, encodeDataFrame } from '../../protocol/frames.ts';
import { PROTOCOL_VERSION, STREAM_STDOUT, type ChannelOp } from '../../protocol/messages.ts';
import { ControlClient, type ControlClientOptions } from '../controlClient.ts';
import type { RunnerProcess } from '../runnerProcess.ts';
import { meteredLink, type MeteredLink } from './meteredLink.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Setup {
  client: ControlClient;
  link: MeteredLink;
  /** The runner's end of the next channel the desktop opens. */
  open(op: ChannelOp): Promise<{ proc: RunnerProcess; send(data: Buffer): void; received(): number; exit(): void }>;
  runnerExtensions: string;
}

async function setup(
  options: { control?: Partial<ControlServerConfig>; client?: ControlClientOptions; upBytesPerSecond?: number } = {},
): Promise<Setup> {
  const control = await startControlServer({ clientTokens: ['c'], runnerTokens: { r: { runnerId: 'runner-1' } }, tickIntervalMs: 0, ...options.control });
  cleanups.push(() => control.close());
  const link = await meteredLink(control.port, options.upBytesPerSecond ? { upBytesPerSecond: options.upBytesPerSecond } : {});
  cleanups.push(() => link.close());

  const runner = new WebSocket(`ws://127.0.0.1:${control.port}/v1/connect`, { headers: { authorization: 'Bearer r' } });
  cleanups.push(() => runner.terminate());
  const received = new Map<number, number>();
  let onOpen: (channelId: number) => void = () => {};
  runner.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const frame = decodeDataFrame(data);
      if (frame) received.set(frame.channelId, (received.get(frame.channelId) ?? 0) + frame.payload.length);
      return;
    }
    const message = JSON.parse(data.toString());
    if (message.type !== 'open') return;
    runner.send(JSON.stringify({ type: 'opened', channelId: message.channelId, processId: `p${message.channelId}`, replayFromOffset: 0, replayedBytes: 0, gap: false }));
    onOpen(message.channelId);
  });
  await new Promise((resolve) => runner.once('open', resolve));
  runner.send(JSON.stringify({ type: 'hello', name: 'Runner One', daemonVersion: '1', protocolVersion: PROTOCOL_VERSION, processes: [] }));

  const client = new ControlClient(options.client);
  cleanups.push(() => client.close());
  await client.connect(`ws://127.0.0.1:${link.port}`, 'c');
  await expect.poll(async () => (await client.listRunners()).length).toBe(1);

  return {
    client,
    link,
    runnerExtensions: runner.extensions,
    open: async (op) => {
      const opened = new Promise<number>((resolve) => (onOpen = resolve));
      const proc = client.openProcess({ runnerId: 'runner-1', sessionId: 's1', op, args: [], env: {} });
      const channelId = await opened;
      return {
        proc,
        send: (data) => runner.send(encodeDataFrame(channelId, STREAM_STDOUT, data)),
        received: () => received.get(channelId) ?? 0,
        exit: () => runner.send(JSON.stringify({ type: 'exit', channelId, processId: `p${channelId}`, code: 0, signal: null })),
      };
    },
  };
}

/** Reads `bytes` of a process's stdout. */
async function read(proc: RunnerProcess, bytes: number): Promise<void> {
  let got = 0;
  for await (const chunk of proc.stdout) {
    got += (chunk as Buffer).length;
    if (got >= bytes) return;
  }
}

/** Lines like the CLI's: the same keys every time, with values that differ. */
const lines = (count: number): Buffer[] =>
  Array.from({ length: count }, (_, i) => Buffer.from(`${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `step ${i} of the work` }] }, session_id: 'b5b2c1f0-0000-4000-8000-000000000000', uuid: randomBytes(16).toString('hex') })}\n`));

describe('bytes on the desktop link', () => {
  it('compresses live output to the desktop, small messages included, and leaves the runner side alone', async () => {
    const { open, link, runnerExtensions } = await setup();
    const { proc, send } = await open('claude');
    const output = lines(2000);
    const size = output.reduce((n, line) => n + line.length, 0);
    const before = link.down();
    for (const line of output) send(line);
    await read(proc, size);
    expect(link.down() - before).toBeLessThan(size * 0.4);
    expect(runnerExtensions).toBe('');
  });

  it('compresses an upload, but not a git bundle, which git has already compressed', async () => {
    const { open, link } = await setup();
    const data = Buffer.concat(lines(4000));
    const sent = async (op: ChannelOp): Promise<number> => {
      const { proc, received } = await open(op);
      const before = link.up();
      proc.stdin.write(data);
      await expect.poll(received).toBe(data.length);
      return link.up() - before;
    };
    expect(await sent('port.forward')).toBeLessThan(data.length * 0.4);
    expect(await sent('blob.put')).toBeGreaterThanOrEqual(data.length);
  });

  it('keeps the desktop connected through a large upload on a slow link', async () => {
    const { client, open } = await setup({
      control: { pingIntervalMs: 100, deadPeerMs: 1000 },
      client: { pingIntervalMs: 100, pongTimeoutMs: 6000 },
      upBytesPerSecond: 3_000_000,
    });
    const drops: string[] = [];
    client.on('disconnected', () => drops.push('disconnected'));
    const { proc, received } = await open('blob.put');
    // Random bytes stay the same size compressed, so the link is busy throughout.
    const upload = randomBytes(8 * 1024 * 1024);
    proc.stdin.write(upload);
    await expect.poll(received, { timeout: 15_000, interval: 100 }).toBe(upload.length);
    expect(drops).toEqual([]);
  }, 20_000);
});
