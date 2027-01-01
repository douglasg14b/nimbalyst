// A TCP relay between a desktop client and the control server that counts the
// bytes on the wire, and can carry uploads at a slow link's pace.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

export interface MeteredLink {
  port: number;
  /** Bytes from the desktop to the control server. */
  up(): number;
  /** Bytes from the control server to the desktop. */
  down(): number;
  /** Drops the connections and refuses new ones, as a sleeping computer does, until the returned function runs. */
  cut(): () => void;
  /** Nothing crosses any more, and nobody is told: a computer that just went to sleep. The returned function wakes it. */
  freeze(): () => void;
  close(): Promise<void>;
}

export async function meteredLink(targetPort: number, options: { upBytesPerSecond?: number } = {}): Promise<MeteredLink> {
  let up = 0;
  let down = 0;
  let isCut = false;
  const sockets = new Set<Socket>();
  const server = createServer((desktop) => {
    if (isCut) {
      desktop.destroy();
      return;
    }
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
    cut: () => {
      isCut = true;
      for (const socket of sockets) socket.destroy();
      return () => { isCut = false; };
    },
    freeze: () => {
      const frozen = [...sockets];
      for (const socket of frozen) socket.pause();
      return () => {
        for (const socket of frozen) socket.resume();
      };
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
