/**
 * All sessions of this computer that the turn host of a runner drives, and the
 * connections to those hosts. The rest of the app talks to it by session id.
 */
import type { HostedSummary, HostHello, LiveUpdate, MadeSession } from '@nimbalyst/runner/protocol';
import type { ControlClient } from '@nimbalyst/runner/client';
import { HostedSession, type HostedSessionDeps, type OutboxRow, type SessionChange } from './HostedSession';
import { HostSettings, type HostConfiguration } from './HostSettings';
import { RunnerLink } from './RunnerLink';

/** For changes of settings that nobody reports, such as an edited settings file. */
const SETTINGS_CHECK_MS = 5 * 60_000;

export interface HostedSessionsDeps<Row extends OutboxRow = OutboxRow> extends Omit<HostedSessionDeps<Row>, 'link' | 'prepare' | 'compose'> {
  /** The connection to the control server that has this runner. */
  connect(runnerId: string): Promise<ControlClient>;
  /** The runner whose host drives the session, or null. A new session of a runner is given to its host here, for good. */
  adopt(sessionId: string): Promise<string | null>;
  /**
   * Adds a session that another one started on the runner to this computer's. False when it is not
   * to be here: this computer had it before, or does not have the one that started it.
   */
  create(sessionId: string, runnerId: string, made: MadeSession): Promise<boolean>;
  /** Every session that is driven by a host and not archived. */
  all(): Promise<Array<{ sessionId: string; runnerId: string }>>;
  /** What the runner's host has to know to run turns of these sessions by itself. */
  configuration(sessionIds: string[]): Promise<HostConfiguration>;
  /** See HostedSessionDeps. `configure` hands the host the settings for the turn. */
  prepare(sessionId: string, signal: AbortSignal, configure: (configuration: HostConfiguration) => Promise<unknown>): ReturnType<HostedSessionDeps<Row>['prepare']>;
  compose(sessionId: string, row: Row, runnerId: string): ReturnType<HostedSessionDeps<Row>['compose']>;
  onLive(sessionId: string, live: LiveUpdate): void;
  readyTimeoutMs?: number;
  retryMs?: number;
}

export class HostedSessions<Row extends OutboxRow = OutboxRow> {
  private readonly sessions = new Map<string, HostedSession<Row>>();
  private readonly links = new Map<string, RunnerLink>();
  /** By runner, like the links. */
  private readonly settings = new Map<string, HostSettings>();
  private settingsCheck: ReturnType<typeof setInterval> | null = null;
  /** Sessions that runners made are added one after the other. */
  private adding: Promise<void> = Promise.resolve();

  constructor(private readonly deps: HostedSessionsDeps<Row>) {}

  /** At the app's start: copies what happened meanwhile, and sends what waits. */
  async start(): Promise<void> {
    for (const { sessionId, runnerId } of await this.deps.all()) this.add(sessionId, runnerId);
    this.settingsCheck = setInterval(() => void this.configure(), SETTINGS_CHECK_MS);
    this.settingsCheck.unref?.();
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

  /** The session's record here was changed. */
  changed(sessionId: string, change: SessionChange): void {
    void this.sessions.get(sessionId)?.changed(change);
  }

  /** Settings that the runners work with may have changed. One that is away gets them when it is back. */
  async configure(): Promise<void> {
    for (const [runnerId, link] of this.links) {
      if (!link.isConnected) continue;
      await this.bringSettings(runnerId).catch((error: Error) =>
        this.deps.log.warn(`[runner] runner ${runnerId} did not get the changed settings, and gets them when it connects again: ${error.message}`));
    }
  }

  private bringSettings(runnerId: string): Promise<void> {
    return this.settings.get(runnerId)!.bring(() => this.deps.configuration(this.of(runnerId).map(({ sessionId }) => sessionId)));
  }

  private of(runnerId: string): Array<HostedSession<Row>> {
    return [...this.sessions.values()].filter((session) => session.runnerId === runnerId);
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
    this.sessions.get(sessionId)?.discard();
    this.sessions.delete(sessionId);
  }

  close(): void {
    if (this.settingsCheck) clearInterval(this.settingsCheck);
    for (const session of this.sessions.values()) session.close();
    for (const link of this.links.values()) link.close();
  }

  private add(sessionId: string, runnerId: string): HostedSession<Row> {
    const { deps } = this;
    const link = this.link(runnerId);
    const session = new HostedSession<Row>(sessionId, runnerId, {
      ...deps,
      link,
      prepare: (id, signal) => deps.prepare(id, signal, (configuration) => this.settings.get(runnerId)!.bring(async () => configuration)),
      compose: (id, row) => deps.compose(id, row, runnerId),
    });
    this.sessions.set(sessionId, session);
    if (link.isConnected) session.attach(null); // the host would have named it
    return session;
  }

  private link(runnerId: string): RunnerLink {
    const known = this.links.get(runnerId);
    if (known) return known;
    const link: RunnerLink = new RunnerLink({
      runnerId,
      connect: () => this.deps.connect(runnerId),
      onHello: (hello) => this.greet(runnerId, hello),
      onEntry: (sessionId, logId, entry) => this.sessions.get(sessionId)?.receive(logId, entry),
      onLive: (sessionId, live) => {
        if (this.sessions.has(sessionId)) this.deps.onLive(sessionId, live);
      },
      // A connection that breaks here brings a hello when it is back.
      onMade: () => void link.request('hello', {}).then((hello) => this.addMade(runnerId, hello.sessions), () => {}),
      log: this.deps.log,
      readyTimeoutMs: this.deps.readyTimeoutMs,
      retryMs: this.deps.retryMs,
    });
    this.links.set(runnerId, link);
    this.settings.set(runnerId, new HostSettings((changes) => link.request('configure', changes)));
    return link;
  }

  private async greet(runnerId: string, hello: HostHello): Promise<void> {
    const summaries = new Map(hello.sessions.map((summary) => [summary.sessionId, summary]));
    const sessions = this.of(runnerId);
    // Before anything is awaited: entries follow the hello.
    for (const session of sessions) session.attach(summaries.get(session.sessionId) ?? null);
    this.settings.get(runnerId)!.reset();
    await this.bringSettings(runnerId);
    void this.addMade(runnerId, hello.sessions);
    void this.catchUp(sessions.sort((a, b) => Number(b.isBusy) - Number(a.isBusy)));
  }

  /** Sessions that others started on the runner become sessions of this computer. */
  private addMade(runnerId: string, summaries: HostedSummary[]): Promise<void> {
    return this.adding = this.adding.then(async () => {
      const added: Array<HostedSession<Row>> = [];
      // Again for as long as there are new ones: the one that started a session has to be here first.
      for (let before = -1; before < added.length;) {
        before = added.length;
        for (const summary of summaries) {
          const { sessionId, made } = summary;
          if (!made || this.sessions.has(sessionId) || !await this.deps.create(sessionId, runnerId, made)) continue;
          const session = this.add(sessionId, runnerId);
          session.attach(summary);
          added.push(session);
        }
      }
      void this.copyAdded(added);
    }).catch((error: Error) => this.deps.log.error(`[runner] sessions that runner ${runnerId} started could not be added here: ${error.message}`));
  }

  private async copyAdded(sessions: Array<HostedSession<Row>>): Promise<void> {
    for (const session of sessions) {
      await session.copyAll().catch((error: Error) =>
        this.deps.log.warn(`[runner] session ${session.sessionId}: the rest of its log is copied when runner ${session.runnerId} is connected again: ${error.message}`));
      void session.flush();
    }
  }

  /** One after the other: the link may be slow, and what runs or waits matters first. */
  private async catchUp(sessions: Array<HostedSession<Row>>): Promise<void> {
    for (const session of sessions) {
      await session.catchUp();
      void session.flush();
    }
  }
}
