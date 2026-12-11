/**
 * Port forwards for runner sessions: a dev server the agent started inside a
 * session's dev container, reachable at http://localhost:<port>/ on this
 * machine.
 *
 * One `SessionPortTunnel` per session (packages/runner, README "Ports"): local
 * listeners on loopback whose connections ride one `port.forward` channel
 * through the control server, the same authenticated connection the session's
 * Claude Code process uses. Nothing listens anywhere but this machine's
 * loopback, and the runner side can only reach loopback inside that session's
 * dev container.
 *
 * Forwards live as long as this app runs (they are not restored after a
 * restart) and end when the session is archived or deleted, when the runner
 * settings change, or when the user stops them. The tunnel closes its channel
 * when idle, so an open forward never keeps a session's VM running by itself.
 */

import { SessionPortTunnel, type LocalForward } from '@nimbalyst/runner/client';
import type { ListeningPort } from '@nimbalyst/runner/protocol';
import type { RunnerControlPort, RunnerLog, RunnerSessionPort } from './RunnerService';
import { readRunnerIdFromMetadata } from './runnerMetadata';

export interface SessionForward extends LocalForward {
  sessionId: string;
}

export interface RunnerPortsSnapshot {
  forwards: SessionForward[];
  /** The last problem per session (a port nobody listens on, a channel that failed), for the UI. */
  problems: Record<string, { message: string; remotePort?: number; at: string }>;
}

export interface RunnerSessionPorts {
  /** False when the session's VM is not running (nothing to list until the next turn starts it). */
  running: boolean;
  ports: ListeningPort[];
}

export interface RunnerPortsDeps {
  /** The connected client of the control server a runner is reached through (RunnerService.connectedClient). */
  client: (runnerId: string) => Promise<RunnerControlPort>;
  sessions: Pick<RunnerSessionPort, 'get'>;
  log: RunnerLog;
  /** Options for each tunnel; tests shorten the timers. */
  tunnelOptions?: { idleMs?: number; emptyMs?: number; retryAfterMs?: number; hosts?: string[] };
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

export class RunnerPorts {
  private readonly tunnels = new Map<string, { runnerId: string; tunnel: SessionPortTunnel }>();
  private readonly problems: RunnerPortsSnapshot['problems'] = {};
  private readonly listeners = new Set<(snapshot: RunnerPortsSnapshot) => void>();
  /** The client each runner's tunnels open channels on; refreshed on every call that awaits one. */
  private readonly clients = new Map<string, RunnerControlPort>();

  constructor(private readonly deps: RunnerPortsDeps) {}

  /** The TCP ports listening in a runner session's dev container. Throws for a session that is not a runner session. */
  async listPorts(sessionId: string): Promise<RunnerSessionPorts> {
    const runnerId = await this.runnerIdOf(sessionId);
    const client = await this.refreshClient(runnerId);
    try {
      const { ports } = await client.rpc(runnerId, 'session.ports', { sessionId });
      return { running: true, ports };
    } catch (error) {
      if ((error as { code?: string })?.code === 'not_found') return { running: false, ports: [] };
      throw error;
    }
  }

  /** Forwards `port` of the session's dev container to localhost: `localPort` when given (0: any), else the same number when free. */
  async forward(sessionId: string, port: number, localPort?: number): Promise<SessionForward> {
    const runnerId = await this.runnerIdOf(sessionId);
    await this.refreshClient(runnerId);
    let entry = this.tunnels.get(sessionId);
    if (!entry || entry.runnerId !== runnerId) {
      entry?.tunnel.dispose();
      entry = { runnerId, tunnel: this.createTunnel(sessionId, runnerId) };
      this.tunnels.set(sessionId, entry);
    }
    let forward;
    try {
      forward = await entry.tunnel.forward(port, localPort);
    } catch (error) {
      // A failed first forward must not leave an empty tunnel (and its timer) behind.
      if (entry.tunnel.list().length === 0 && this.tunnels.get(sessionId) === entry) this.closeSession(sessionId);
      throw error;
    }
    delete this.problems[sessionId];
    this.notify();
    return { sessionId, ...forward };
  }

  stop(sessionId: string, port: number): boolean {
    const entry = this.tunnels.get(sessionId);
    if (!entry) return false;
    const stopped = entry.tunnel.unforward(port);
    if (entry.tunnel.list().length === 0) this.closeSession(sessionId);
    else this.notify();
    return stopped;
  }

  /** Stops every forward of a session (archive, delete). */
  closeSession(sessionId: string): void {
    const entry = this.tunnels.get(sessionId);
    if (!entry) return;
    this.tunnels.delete(sessionId);
    entry.tunnel.dispose();
    delete this.problems[sessionId];
    this.notify();
  }

  /** Stops every forward (runner settings changed: a forward must not outlive the connection it was made on). */
  closeAll(): void {
    if (this.tunnels.size === 0) return;
    for (const sessionId of [...this.tunnels.keys()]) {
      const entry = this.tunnels.get(sessionId)!;
      this.tunnels.delete(sessionId);
      entry.tunnel.dispose();
    }
    this.clients.clear();
    this.notify();
  }

  snapshot(): RunnerPortsSnapshot {
    const forwards: SessionForward[] = [];
    for (const [sessionId, { tunnel }] of this.tunnels) {
      for (const f of tunnel.list()) forwards.push({ sessionId, ...f });
    }
    return { forwards, problems: { ...this.problems } };
  }

  onChange(listener: (snapshot: RunnerPortsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private createTunnel(sessionId: string, runnerId: string): SessionPortTunnel {
    const { log } = this.deps;
    const tunnel = new SessionPortTunnel({
      ...this.deps.tunnelOptions,
      openChannel: () => {
        const client = this.clients.get(runnerId);
        if (!client) throw new Error('not connected to the control server');
        return client.openProcess({ runnerId, sessionId, op: 'port.forward', args: [], env: {} });
      },
      logger: {
        debug: () => {},
        info: (msg) => log.info(`[runner] session ${sessionId} ports: ${msg}`),
        warn: (msg) => log.warn(`[runner] session ${sessionId} ports: ${msg}`),
        error: (msg) => log.error(`[runner] session ${sessionId} ports: ${msg}`),
        child() { return this; },
      },
    });
    tunnel.on('changed', () => this.notify());
    tunnel.on('problem', (problem) => {
      this.problems[sessionId] = { ...problem, at: new Date().toISOString() };
      this.notify();
      // The client may have been replaced (settings saved, reconnect); the next connection uses a fresh one.
      void this.refreshClient(runnerId).catch(() => {});
    });
    return tunnel;
  }

  private async refreshClient(runnerId: string): Promise<RunnerControlPort> {
    const client = await this.deps.client(runnerId);
    this.clients.set(runnerId, client);
    return client;
  }

  private async runnerIdOf(sessionId: string): Promise<string> {
    if (!sessionId) throw new Error('A session id is required.');
    const session = await this.deps.sessions.get(sessionId);
    const runnerId = readRunnerIdFromMetadata(session?.metadata);
    if (!session) throw new Error(`Session ${sessionId} was not found.`);
    if (!runnerId) throw new Error('This session runs on this machine, not on a runner: its ports are already local.');
    return runnerId;
  }

  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private notify(): void {
    if (this.listeners.size === 0 || this.notifyTimer) return;
    // Connection counts change on every request; coalesce.
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      const snapshot = this.snapshot();
      for (const listener of this.listeners) {
        try {
          listener(snapshot);
        } catch (error) {
          this.deps.log.warn(`[runner] port forward listener failed: ${message(error)}`);
        }
      }
    }, 250);
  }
}
