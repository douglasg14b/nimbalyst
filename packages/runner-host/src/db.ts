// The host's memory: its sessions, their logs, the commands it carried out, and the last
// configuration it was given, tokens included. One SQLite file only this user can read.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { knownToolGroups, type Ask, type AskAnswer, type HostConfig, type HostedSession, type HostedStatus, type LogBody, type LogEntry, type ProjectConfig, type QueuedPrompt, type SessionOrigin, type ToolGroupId, type TurnEnd, type Wakeup } from '@nimbalyst/runner/protocol';

/** A session as the host keeps it: what the desktop knows of it, and what it has to do. */
export interface SessionState extends HostedSession {
  status: HostedStatus;
  /**
   * The turn that runs. Still here when a new host starts: that turn was cut off. stopped: by the user, while it ran.
   * merged: the prompt is several that waited, so its text is not the row that a desktop may show for the first of them.
   */
  turn: { prompt: QueuedPrompt; merged?: boolean; startedAt: number; promptLogged?: boolean; stopped?: boolean } | null;
  asks: Ask[];
  /** Epoch ms: since when it has open asks. */
  waitingSince?: number;
  queue: QueuedPrompt[];
  wakeup: Wakeup | null;
  /** The groups of tools it started with. */
  toolGroups: ToolGroupId[];
  /** What the answers that came after their turn was over say; the next turn starts with them when no ask is left. */
  answers?: string[];
  /** The decisions among them, by permissionKey: for when Claude makes the call again. */
  decisions?: Record<string, AskAnswer>;
  /** Another session started it. */
  origin?: SessionOrigin;
  /** What that one has to be told of it still; see childReports.ts. */
  report?: ChildReport;
  /** Branches of sessions it started that its checkout does not have yet. */
  incoming?: string[];
}

export type ChildEvent = 'session:completed' | 'session:error' | 'session:waiting' | 'session:interrupted';

export interface ChildReport {
  reportId: string;
  event: ChildEvent;
  error?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, state TEXT NOT NULL, last_seq INTEGER NOT NULL, confirmed_seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS log (session_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session_id, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS commands (command_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS commands_of_session ON commands (session_id);
`;

export class HostDb {
  readonly hostId: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  /** Every session; the database has the same. */
  private readonly states = new Map<string, SessionState>();
  private depth = 0;
  private after: Array<() => void> = [];

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'host.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    // FULL: a desktop must never hold an entry that the runner forgot in a crash.
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ${SCHEMA}`);
    this.loadStates();
    this.hostId = this.setting<string>('hostId') ?? this.setSetting('hostId', randomUUID());
  }

  close(): void {
    this.db.close();
  }

  /** All of it or nothing. `afterCommit` work runs once it is on disk. */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.depth++;
    this.db.exec('BEGIN IMMEDIATE');
    let out: T;
    try {
      out = work();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.after = [];
      this.loadStates(); // without what the failed work changed
      throw err;
    } finally {
      this.depth--;
    }
    for (const run of this.after.splice(0)) run();
    return out;
  }

  afterCommit(run: () => void): void {
    if (this.depth > 0) this.after.push(run);
    else run();
  }

  // ---------- configuration ----------

  config(): HostConfig {
    return this.setting<HostConfig>('config') ?? {
      claudeToken: null,
      githubToken: null,
      settingsEnv: {},
      claudeCode: { projectCommandsEnabled: true, userCommandsEnabled: true, promptSuggestions: false },
      resumeAfterUsageLimit: false,
      toolGroups: [],
      childSessions: { concurrent: 0, lifetime: 0, reports: true },
      app: { overview: {}, tools: [] },
    };
  }

  setConfig(config: HostConfig): void {
    this.setSetting('config', config);
  }

  project(projectPath: string): ProjectConfig {
    return this.setting<ProjectConfig>(`project:${projectPath}`)
      ?? { projectPath, trust: { trusted: false, mode: null }, allowRules: [], localAllowRules: [], cliEnv: {}, mcpServers: {} };
  }

  setProject(project: ProjectConfig): void {
    this.setSetting(`project:${project.projectPath}`, project);
  }

  private setting<T>(key: string): T | undefined {
    const row = this.statement('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value as string) as T : undefined;
  }

  private setSetting<T>(key: string, value: T): T {
    this.statement('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
    return value;
  }

  // ---------- sessions ----------

  sessions(): SessionState[] {
    return [...this.states.values()];
  }

  /** Read it, do not change it: update() does. */
  session(sessionId: string): SessionState | undefined {
    return this.states.get(sessionId);
  }

  createSession(session: Omit<HostedSession, 'logId'>, extra: Partial<Pick<SessionState, 'origin' | 'toolGroups'>> = {}): SessionState {
    const state: SessionState = {
      ...session, logId: randomUUID(), status: 'idle', turn: null, asks: [], queue: [], wakeup: null, toolGroups: knownToolGroups(this.config().toolGroups), ...extra,
    };
    this.statement('INSERT INTO sessions (session_id, state, last_seq, confirmed_seq) VALUES (?, ?, 0, 0)').run(state.sessionId, JSON.stringify(state));
    this.states.set(state.sessionId, state);
    return state;
  }

  update(sessionId: string, change: (state: SessionState) => void): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    change(state);
    this.statement('UPDATE sessions SET state = ? WHERE session_id = ?').run(JSON.stringify(state), sessionId);
  }

  removeSession(sessionId: string): boolean {
    return this.transaction(() => {
      for (const table of ['log', 'commands', 'sessions']) this.statement(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
      return this.states.delete(sessionId);
    });
  }

  // ---------- the log ----------

  lastSeq(sessionId: string): number {
    return Number(this.statement('SELECT last_seq FROM sessions WHERE session_id = ?').get(sessionId)?.last_seq ?? 0);
  }

  append(sessionId: string, bodies: LogBody[], at = Date.now()): LogEntry[] {
    return this.transaction(() => {
      let seq = this.lastSeq(sessionId);
      const entries = bodies.map((body): LogEntry => ({ seq: ++seq, at, body }));
      const insert = this.statement('INSERT INTO log (session_id, seq, at, kind, body) VALUES (?, ?, ?, ?, ?)');
      for (const entry of entries) insert.run(sessionId, entry.seq, entry.at, entry.body.kind, JSON.stringify(entry.body));
      this.statement('UPDATE sessions SET last_seq = ? WHERE session_id = ?').run(seq, sessionId);
      return entries;
    });
  }

  read(sessionId: string, after: number, limit: number): LogEntry[] {
    return this.entries('SELECT seq, at, body FROM log WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?', sessionId, after, limit);
  }

  messages(sessionId: string, limit = -1, offset = 0): LogEntry[] {
    return this.entries("SELECT seq, at, body FROM log WHERE session_id = ? AND kind = 'message' ORDER BY seq LIMIT ? OFFSET ?", sessionId, limit, offset);
  }

  lastMessages(sessionId: string, count: number): LogEntry[] {
    return this.entries("SELECT seq, at, body FROM log WHERE session_id = ? AND kind = 'message' ORDER BY seq DESC LIMIT ?", sessionId, count).reverse();
  }

  /** How the last turn that is over ended. */
  lastEnd(sessionId: string): TurnEnd | undefined {
    const [entry] = this.entries("SELECT seq, at, body FROM log WHERE session_id = ? AND kind = 'status' AND body LIKE '%\"end\":%' ORDER BY seq DESC LIMIT 1", sessionId);
    return entry?.body.kind === 'status' ? entry.body.end : undefined;
  }

  /** When something last happened in it, epoch ms. */
  lastActivity(sessionId: string): number | null {
    return Number(this.statement('SELECT max(at) AS at FROM log WHERE session_id = ?').get(sessionId)?.at ?? 0) || null;
  }

  confirm(sessionId: string, seq: number): void {
    this.statement('UPDATE sessions SET confirmed_seq = max(confirmed_seq, min(?, last_seq)) WHERE session_id = ?').run(seq, sessionId);
  }

  /** Drops what a desktop has and nobody needs here any more. */
  prune(olderThan: number): void {
    this.statement('DELETE FROM log WHERE at < ? AND seq <= (SELECT confirmed_seq FROM sessions WHERE sessions.session_id = log.session_id)').run(olderThan);
  }

  // ---------- commands ----------

  /** Carries a command out once: asked again with the same id, it gives the first answer. */
  once<T>(commandId: string, sessionId: string, work: () => T): T {
    const done = this.answered<T>(commandId);
    if (done) return done.result;
    return this.transaction(() => {
      const result = work();
      this.statement('INSERT INTO commands (command_id, session_id, result) VALUES (?, ?, ?)').run(commandId, sessionId, JSON.stringify(result));
      return result;
    });
  }

  answered<T>(commandId: string): { result: T } | undefined {
    const row = this.statement('SELECT result FROM commands WHERE command_id = ?').get(commandId);
    return row ? { result: JSON.parse(row.result as string) as T } : undefined;
  }

  private loadStates(): void {
    this.states.clear();
    for (const row of this.all('SELECT state FROM sessions')) {
      const state = JSON.parse(row.state as string) as SessionState;
      this.states.set(state.sessionId, state);
    }
  }

  private entries(sql: string, ...params: Array<string | number>): LogEntry[] {
    return this.all(sql, ...params).map((row) => ({ seq: row.seq as number, at: row.at as number, body: JSON.parse(row.body as string) as LogBody }));
  }

  private all(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
    return this.statement(sql).all(...params) as Array<Record<string, unknown>>;
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }
}
