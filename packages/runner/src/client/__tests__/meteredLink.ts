// A TCP relay between a desktop client and the control server that counts the
// bytes on the wire, and can carry uploads at a slow link's pace.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

export interface MeteredLink {
  port: number;
  /** Bytes from the desktop to the control server. */
  up(): number;
  /** Bytes from the control server to the desktop. */
  down(): number;
  close(): Promise<void>;
}

export async function meteredLink(targetPort: number, options: { upBytesPerSecond?: number } = {}): Promise<MeteredLink> {
  let up = 0;
  let down = 0;
  const sockets = new Set<Socket>();
  const server = createServer((desktop) => {
    const control = connect(targetPort, '127.0.0.1');
    for (const [socket, other] of [[desktop, control], [control, desktop]] as const) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        other.destroy();
      });
    }
    control.on('data', (chunk: Buffer) => {
      down += chunk.length;
      desktop.write(chunk);
    });
    desktop.on('data', (chunk: Buffer) => {
      up += chunk.length;
      control.write(chunk);
      if (!options.upBytesPerSecond) return;
      desktop.pause();
      setTimeout(() => desktop.resume(), (chunk.length / options.upBytesPerSecond) * 1000);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    up: () => up,
    down: () => down,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
