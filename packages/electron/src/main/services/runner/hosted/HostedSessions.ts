/**
 * All sessions of this computer that the turn host of a runner drives, and the
 * connections to those hosts. The rest of the app talks to it by session id.
 */
import type { HostHello, HostMethods, LiveUpdate } from '@nimbalyst/runner/protocol';
import type { ControlClient } from '@nimbalyst/runner/client';
import { HostedSession, type HostedSessionDeps, type OutboxRow } from './HostedSession';
import { RunnerLink } from './RunnerLink';

export interface HostedSessionsDeps<Row extends OutboxRow = OutboxRow> extends Omit<HostedSessionDeps<Row>, 'link' | 'prepare' | 'compose'> {
  /** The connection to the control server that has this runner. */
  connect(runnerId: string): Promise<ControlClient>;
  /** The runner whose host drives the session, or null. A new session of a runner is given to its host here, for good. */
  adopt(sessionId: string): Promise<string | null>;
  /** Every session that is driven by a host and not archived. */
  all(): Promise<Array<{ sessionId: string; runnerId: string }>>;
  /** What the runner's host has to know to run turns of these sessions by itself. */
  configuration(sessionIds: string[]): Promise<HostMethods['configure']['params']>;
  /** See HostedSessionDeps. `configure` hands the host the settings for the turn. */
  prepare(sessionId: string, signal: AbortSignal, configure: (configuration: HostMethods['configure']['params']) => Promise<unknown>): ReturnType<HostedSessionDeps<Row>['prepare']>;
  compose(sessionId: string, row: Row, runnerId: string): ReturnType<HostedSessionDeps<Row>['compose']>;
  onLive(sessionId: string, live: LiveUpdate): void;
  readyTimeoutMs?: number;
  retryMs?: number;
}

export class HostedSessions<Row extends OutboxRow = OutboxRow> {
  private readonly sessions = new Map<string, HostedSession<Row>>();
  private readonly links = new Map<string, RunnerLink>();

  constructor(private readonly deps: HostedSessionsDeps<Row>) {}

  /** At the app's start: copies what happened meanwhile, and sends what waits. */
  async start(): Promise<void> {
    for (const { sessionId, runnerId } of await this.deps.all()) this.add(sessionId, runnerId);
    await Promise.all([...this.links.values()].map((link) => link.open()));
  }

  /** For a session that has a prompt: a new one of a runner is driven by the host from here on. Null when no host drives it. */
  async adopt(sessionId: string): Promise<HostedSession<Row> | null> {
    const session = this.sessions.get(sessionId);
    if (session) return session;
    const runnerId = await this.deps.adopt(sessionId);
    return runnerId ? this.sessions.get(sessionId) ?? this.add(sessionId, runnerId) : null;
  }

  /** The session when a host drives it and this app knows it already. */
  get(sessionId: string): HostedSession<Row> | null {
    return this.sessions.get(sessionId) ?? null;
  }

  /** The session's waiting prompts changed. False when no host drives it. */
  async flush(sessionId: string): Promise<boolean> {
    const session = await this.adopt(sessionId);
    void session?.flush();
    return session !== null;
  }

  /** The user, or anything else here, changed the session. */
  changed(sessionId: string): void {
    this.sessions.get(sessionId)?.changed().catch((error: Error) =>
      this.deps.log.warn(`[runner] session ${sessionId}: a change was not sent to its runner: ${error.message}`));
  }

  /** The user changed a setting that the runners work with. One that is away gets it when it is back. */
  async configure(): Promise<void> {
    const configuration = await this.deps.configuration([]);
    for (const [runnerId, link] of this.links) {
      if (!link.isConnected) continue;
      await link.request('configure', configuration).catch((error: Error) =>
        this.deps.log.warn(`[runner] runner ${runnerId} did not get the changed settings, and gets them when it connects again: ${error.message}`));
    }
  }

  /**
   * Archived: the rest of its log is copied before the runner purges it. When the runner
   * cannot be reached the session stays, since the purge is tried again as well.
   */
  async finish(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && await session.finish()) this.forget(sessionId);
  }

  /** Deleted, moved or finished. The runner forgets it when it is purged there. */
  forget(sessionId: string): void {
    this.sessions.get(sessionId)?.close();
    this.sessions.delete(sessionId);
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    for (const link of this.links.values()) link.close();
  }

  private add(sessionId: string, runnerId: string): HostedSession<Row> {
    const { deps } = this;
    const link = this.link(runnerId);
    const session = new HostedSession<Row>(sessionId, runnerId, {
      ...deps,
      link,
      prepare: (id, signal) => deps.prepare(id, signal, (configuration) => link.request('configure', configuration)),
      compose: (id, row) => deps.compose(id, row, runnerId),
    });
    this.sessions.set(sessionId, session);
    return session;
  }

  private link(runnerId: string): RunnerLink {
    const known = this.links.get(runnerId);
    if (known) return known;
    const link: RunnerLink = new RunnerLink({
      runnerId,
      connect: () => this.deps.connect(runnerId),
      onHello: (hello) => this.greet(link, runnerId, hello),
      onEntry: (sessionId, logId, entry) => this.sessions.get(sessionId)?.receive(logId, entry),
      onLive: (sessionId, live) => {
        if (this.sessions.has(sessionId)) this.deps.onLive(sessionId, live);
      },
      log: this.deps.log,
      readyTimeoutMs: this.deps.readyTimeoutMs,
      retryMs: this.deps.retryMs,
    });
    this.links.set(runnerId, link);
    return link;
  }

  private async greet(link: RunnerLink, runnerId: string, hello: HostHello): Promise<void> {
    const summaries = new Map(hello.sessions.map((summary) => [summary.sessionId, summary]));
    const sessions = [...this.sessions.values()].filter((session) => session.runnerId === runnerId);
    // Before anything is awaited: entries follow the hello.
    for (const session of sessions) session.attach(summaries.get(session.sessionId) ?? null);
    await link.request('configure', await this.deps.configuration(sessions.map(({ sessionId }) => sessionId)));
    void this.catchUp(sessions.sort((a, b) => Number(b.isBusy) - Number(a.isBusy)));
  }

  /** One after the other: the link may be slow, and what runs or waits matters first. */
  private async catchUp(sessions: Array<HostedSession<Row>>): Promise<void> {
    for (const session of sessions) {
      await session.catchUp();
      void session.flush();
    }
  }
}
