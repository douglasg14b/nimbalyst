// The control server's persistent record (README "Revision 3"): runners,
// sessions, environments and bases (rev 4), an append-only event log, and the
// operations record (duration and outcome of every lifecycle step) in
// SQLite (`node:sqlite`). The store
// only reads and writes rows; the lifecycle module decides what to write.
/// <reference path="./nodeSqlite.d.ts" />
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ControlBaseRecord,
  ControlBaseState,
  ControlEnvironmentRecord,
  ControlEvent,
  ControlOperationRecord,
  ControlRunnerRecord,
  ControlSessionRecord,
  ControlSessionState,
  SaveInfo,
  SessionMemoryRun,
} from '../protocol/messages.ts';

/** A session as stored: `work` is computed when a record leaves the control server (policy.ts workState), and `memory` has its own table. */
export type StoredSession = Omit<ControlSessionRecord, 'work' | 'memory'> & {
  /** The save the desktop last said it holds: the only one the runner may be told to delete. */
  copiedSaveId?: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runners (
  runner_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT,
  online INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  capacity_json TEXT,
  disk_total INTEGER,
  disk_free INTEGER,
  nim_bytes INTEGER NOT NULL DEFAULT 0,
  budget_bytes INTEGER NOT NULL,
  store_total INTEGER,
  store_free INTEGER,
  store_used INTEGER,
  store_reflink INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL,
  state TEXT NOT NULL,
  repo_id TEXT,
  base_sha TEXT,
  branch TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  stopped_at TEXT,
  slimmed_at TEXT,
  evicted_at TEXT,
  purged_at TEXT,
  turn INTEGER NOT NULL DEFAULT 1,
  saved_turn INTEGER,
  save_json TEXT,
  save_error TEXT,
  copied_turn INTEGER,
  copied_save_id TEXT,
  checkpoint_sha TEXT,
  bytes_ws INTEGER NOT NULL DEFAULT 0,
  bytes_home INTEGER NOT NULL DEFAULT 0,
  bytes_docker INTEGER NOT NULL DEFAULT 0,
  home_in_store INTEGER NOT NULL DEFAULT 0,
  processes INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  kit_import_pending INTEGER NOT NULL DEFAULT 0,
  env_key TEXT,
  base_id TEXT,
  completed INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  completed_turn INTEGER,
  interrupted_turn INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_runner ON sessions (runner_id, state);
CREATE TABLE IF NOT EXISTS environments (
  repo_id TEXT NOT NULL,
  env_key TEXT NOT NULL,
  last_commit TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, env_key)
);
CREATE TABLE IF NOT EXISTS bases (
  base_id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  env_key TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ready_at TEXT,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  exclusive_bytes INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  failed_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS bases_env ON bases (runner_id, repo_id, env_key, state);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  runner_id TEXT,
  session_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS events_session ON events (session_id, id);
CREATE TABLE IF NOT EXISTS operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  runner_id TEXT NOT NULL,
  session_id TEXT,
  base_id TEXT,
  env_key TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  source TEXT,
  reason TEXT,
  phases_json TEXT,
  bytes INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS operations_kind ON operations (kind, started_at);
CREATE INDEX IF NOT EXISTS operations_started ON operations (started_at);
CREATE TABLE IF NOT EXISTS session_memory (
  session_id TEXT NOT NULL,
  since TEXT NOT NULL,
  runner_id TEXT NOT NULL,
  repo_id TEXT,
  env_key TEXT,
  last_at TEXT NOT NULL,
  ended INTEGER NOT NULL,
  readings INTEGER NOT NULL,
  limit_bytes INTEGER NOT NULL,
  held_bytes INTEGER NOT NULL,
  held_peak_bytes INTEGER NOT NULL,
  held_avg_bytes INTEGER NOT NULL,
  used_bytes INTEGER,
  used_peak_bytes INTEGER,
  used_avg_bytes INTEGER,
  PRIMARY KEY (session_id, since)
);
CREATE INDEX IF NOT EXISTS session_memory_repo ON session_memory (repo_id, since);
`;

type Row = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0);
const optNum = (v: unknown): number | undefined => (v === null || v === undefined ? undefined : num(v));

function sessionFromRow(r: Row): StoredSession {
  const rec: StoredSession = {
    sessionId: r.session_id as string,
    runnerId: r.runner_id as string,
    state: r.state as ControlSessionState,
    createdAt: r.created_at as string,
    lastActiveAt: r.last_active_at as string,
    turn: num(r.turn),
    bytes: { ws: num(r.bytes_ws), home: num(r.bytes_home), docker: num(r.bytes_docker) },
    homeInStore: num(r.home_in_store) === 1,
    processes: num(r.processes),
    completed: num(r.completed) === 1,
  };
  const optional: [keyof StoredSession, unknown][] = [
    ['repoId', str(r.repo_id)], ['baseSha', str(r.base_sha)], ['branch', str(r.branch)],
    ['stoppedAt', str(r.stopped_at)], ['slimmedAt', str(r.slimmed_at)], ['evictedAt', str(r.evicted_at)], ['purgedAt', str(r.purged_at)],
    ['savedTurn', optNum(r.saved_turn)], ['save', typeof r.save_json === 'string' ? JSON.parse(r.save_json) as SaveInfo : undefined], ['saveError', str(r.save_error)],
    ['copiedTurn', optNum(r.copied_turn)], ['copiedSaveId', str(r.copied_save_id)], ['checkpointSha', str(r.checkpoint_sha)],
    ['lastError', str(r.last_error)], ['envKey', str(r.env_key)], ['baseId', str(r.base_id)],
    ['completedAt', str(r.completed_at)], ['completedTurn', optNum(r.completed_turn)], ['interruptedTurn', optNum(r.interrupted_turn)],
  ];
  for (const [key, value] of optional) if (value !== undefined) (rec as unknown as Record<string, unknown>)[key] = value;
  return rec;
}

function baseFromRow(r: Row): ControlBaseRecord {
  const rec: ControlBaseRecord = {
    baseId: r.base_id as string,
    runnerId: r.runner_id as string,
    repoId: r.repo_id as string,
    envKey: r.env_key as string,
    commit: r.commit_sha as string,
    state: r.state as ControlBaseState,
    createdAt: r.created_at as string,
    useCount: num(r.use_count),
    bytes: num(r.bytes),
    exclusiveBytes: num(r.exclusive_bytes),
  };
  const optional: [keyof ControlBaseRecord, string | undefined][] = [
    ['readyAt', str(r.ready_at)], ['lastUsedAt', str(r.last_used_at)], ['lastError', str(r.last_error)],
    ['failedAt', str(r.failed_at)], ['deletedAt', str(r.deleted_at)],
  ];
  for (const [key, value] of optional) if (value !== undefined) (rec as unknown as Record<string, unknown>)[key] = value;
  return rec;
}

function environmentFromRow(r: Row): ControlEnvironmentRecord {
  return {
    repoId: r.repo_id as string,
    envKey: r.env_key as string,
    lastCommit: r.last_commit as string,
    firstSeenAt: r.first_seen_at as string,
    lastSeenAt: r.last_seen_at as string,
  };
}

function runnerFromRow(r: Row): ControlRunnerRecord {
  const rec: ControlRunnerRecord = {
    runnerId: r.runner_id as string,
    name: r.name as string,
    online: num(r.online) === 1,
    lastSeenAt: r.last_seen_at as string,
    nimBytes: num(r.nim_bytes),
    budgetBytes: num(r.budget_bytes),
  };
  if (typeof r.version === 'string') rec.daemonVersion = r.version;
  if (typeof r.capacity_json === 'string') rec.capacity = JSON.parse(r.capacity_json) as Record<string, number>;
  if (r.disk_total !== null && r.disk_total !== undefined) rec.disk = { total: num(r.disk_total), free: num(r.disk_free) };
  if (r.store_total !== null && r.store_total !== undefined) {
    rec.store = { total: num(r.store_total), free: num(r.store_free), used: num(r.store_used), reflink: num(r.store_reflink) === 1 };
  }
  return rec;
}

const orNull = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

export class ControlStore {
  private readonly db: DatabaseSync;

  /** `path` may be ':memory:'. The parent directory is created if missing. */
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this.addColumns();
  }

  /** Additive columns for state files created by an earlier build, all or none of them. */
  private addColumns(): void {
    const added: [table: string, column: string, type: string][] = [
      ['sessions', 'kit_import_pending', 'INTEGER NOT NULL DEFAULT 0'],
      ['sessions', 'env_key', 'TEXT'],
      ['sessions', 'base_id', 'TEXT'],
      ['sessions', 'completed', 'INTEGER NOT NULL DEFAULT 0'],
      ['runners', 'store_total', 'INTEGER'],
      ['runners', 'store_free', 'INTEGER'],
      ['runners', 'store_used', 'INTEGER'],
      ['runners', 'store_reflink', 'INTEGER'],
      ['sessions', 'turn', 'INTEGER NOT NULL DEFAULT 1'],
      ['sessions', 'saved_turn', 'INTEGER'],
      ['sessions', 'save_json', 'TEXT'],
      ['sessions', 'save_error', 'TEXT'],
      ['sessions', 'copied_turn', 'INTEGER'],
      ['sessions', 'copied_save_id', 'TEXT'],
      ['sessions', 'home_in_store', 'INTEGER NOT NULL DEFAULT 0'],
      ['sessions', 'completed_at', 'TEXT'],
      ['sessions', 'completed_turn', 'INTEGER'],
      ['sessions', 'interrupted_turn', 'INTEGER'],
    ];
    const columnsOf = (table: string): Set<string> => new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name as string));
    const columns: Record<string, Set<string>> = { sessions: columnsOf('sessions'), runners: columnsOf('runners') };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [table, column, type] of added) {
        if (!columns[table].has(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      // A session from before turns is at turn 1. It is copied only if the desktop confirmed its state after the
      // last activity, and not while its VM may be up: Claude may have worked on while no control server ran.
      if (!columns.sessions.has('turn')) {
        this.db.exec(`UPDATE sessions SET copied_turn = 1 WHERE kit_confirmed_at >= last_active_at AND state NOT IN ('running', 'creating')`);
      }
      // For a session marked complete before this was recorded, its last use stands for the time of the mark.
      if (!columns.sessions.has('completed_at')) {
        this.db.exec('UPDATE sessions SET completed_at = last_active_at, completed_turn = turn WHERE completed = 1');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------- runners ----------

  putRunner(r: ControlRunnerRecord): void {
    this.db.prepare(`INSERT INTO runners (runner_id, name, version, online, last_seen_at, capacity_json, disk_total, disk_free, nim_bytes, budget_bytes,
        store_total, store_free, store_used, store_reflink)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (runner_id) DO UPDATE SET name = excluded.name, version = excluded.version, online = excluded.online,
        last_seen_at = excluded.last_seen_at, capacity_json = excluded.capacity_json, disk_total = excluded.disk_total,
        disk_free = excluded.disk_free, nim_bytes = excluded.nim_bytes, budget_bytes = excluded.budget_bytes,
        store_total = excluded.store_total, store_free = excluded.store_free, store_used = excluded.store_used, store_reflink = excluded.store_reflink`).run(
      r.runnerId, r.name, orNull(r.daemonVersion), r.online ? 1 : 0, r.lastSeenAt,
      r.capacity ? JSON.stringify(r.capacity) : null, orNull(r.disk?.total), orNull(r.disk?.free), r.nimBytes, r.budgetBytes,
      orNull(r.store?.total), orNull(r.store?.free), orNull(r.store?.used), r.store ? (r.store.reflink ? 1 : 0) : null,
    );
  }

  getRunner(runnerId: string): ControlRunnerRecord | null {
    const row = this.db.prepare('SELECT * FROM runners WHERE runner_id = ?').get(runnerId);
    return row ? runnerFromRow(row) : null;
  }

  listRunners(): ControlRunnerRecord[] {
    return this.db.prepare('SELECT * FROM runners ORDER BY runner_id').all().map(runnerFromRow);
  }

  // ---------- sessions ----------

  putSession(s: StoredSession): void {
    this.db.prepare(`INSERT INTO sessions (session_id, runner_id, state, repo_id, base_sha, branch, created_at, last_active_at,
        stopped_at, slimmed_at, evicted_at, purged_at, turn, saved_turn, save_json, save_error, copied_turn, copied_save_id, checkpoint_sha,
        bytes_ws, bytes_home, bytes_docker, home_in_store, processes, last_error, env_key, base_id, completed, completed_at, completed_turn, interrupted_turn)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET runner_id = excluded.runner_id, state = excluded.state, repo_id = excluded.repo_id,
        base_sha = excluded.base_sha, branch = excluded.branch, created_at = excluded.created_at, last_active_at = excluded.last_active_at,
        stopped_at = excluded.stopped_at, slimmed_at = excluded.slimmed_at, evicted_at = excluded.evicted_at, purged_at = excluded.purged_at,
        turn = excluded.turn, saved_turn = excluded.saved_turn, save_json = excluded.save_json, save_error = excluded.save_error,
        copied_turn = excluded.copied_turn, copied_save_id = excluded.copied_save_id, checkpoint_sha = excluded.checkpoint_sha,
        bytes_ws = excluded.bytes_ws, bytes_home = excluded.bytes_home, bytes_docker = excluded.bytes_docker, home_in_store = excluded.home_in_store,
        processes = excluded.processes, last_error = excluded.last_error, env_key = excluded.env_key, base_id = excluded.base_id,
        completed = excluded.completed, completed_at = excluded.completed_at, completed_turn = excluded.completed_turn,
        interrupted_turn = excluded.interrupted_turn`).run(
      s.sessionId, s.runnerId, s.state, orNull(s.repoId), orNull(s.baseSha), orNull(s.branch), s.createdAt, s.lastActiveAt,
      orNull(s.stoppedAt), orNull(s.slimmedAt), orNull(s.evictedAt), orNull(s.purgedAt),
      s.turn, orNull(s.savedTurn), s.save ? JSON.stringify(s.save) : null, orNull(s.saveError), orNull(s.copiedTurn), orNull(s.copiedSaveId), orNull(s.checkpointSha),
      s.bytes.ws, s.bytes.home, s.bytes.docker, s.homeInStore ? 1 : 0, s.processes, orNull(s.lastError), orNull(s.envKey), orNull(s.baseId),
      s.completed ? 1 : 0, orNull(s.completedAt), orNull(s.completedTurn), orNull(s.interruptedTurn),
    );
  }

  /**
   * Internal to the control server (not part of ControlSessionRecord): the session
   * came back with fresh volumes and the desktop has not yet run a conversation.restore
   * that exited 0, nor has the turn host started a turn in it. session.ensure keeps
   * reporting `rebuilt: true` while it is set.
   */
  setRestorePending(sessionId: string, pending: boolean): void {
    this.db.prepare('UPDATE sessions SET kit_import_pending = ? WHERE session_id = ?').run(pending ? 1 : 0, sessionId);
  }

  isRestorePending(sessionId: string): boolean {
    const row = this.db.prepare('SELECT kit_import_pending FROM sessions WHERE session_id = ?').get(sessionId);
    return num(row?.kit_import_pending) === 1;
  }

  /** Activity is written often; this touches one column. */
  setLastActive(sessionId: string, at: string): void {
    this.db.prepare('UPDATE sessions SET last_active_at = ? WHERE session_id = ?').run(at, sessionId);
  }

  getSession(sessionId: string): StoredSession | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    return row ? sessionFromRow(row) : null;
  }

  listSessions(filter: { runnerId?: string; state?: ControlSessionState } = {}): StoredSession[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.runnerId !== undefined) (where.push('runner_id = ?'), params.push(filter.runnerId));
    if (filter.state !== undefined) (where.push('state = ?'), params.push(filter.state));
    const sql = `SELECT * FROM sessions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY last_active_at DESC`;
    return this.db.prepare(sql).all(...params).map(sessionFromRow);
  }

  // ---------- memory of session VMs ----------

  /** One row per VM run (memory.ts). */
  putSessionMemory(m: SessionMemoryRun): void {
    this.db.prepare(`INSERT OR REPLACE INTO session_memory (session_id, since, runner_id, repo_id, env_key, last_at, ended, readings, limit_bytes,
        held_bytes, held_peak_bytes, held_avg_bytes, used_bytes, used_peak_bytes, used_avg_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      m.sessionId, m.since, m.runnerId, orNull(m.repoId), orNull(m.envKey), m.at, m.ended ? 1 : 0, m.readings, m.limitBytes,
      m.heldBytes, m.peakHeldBytes, m.avgHeldBytes, orNull(m.usedBytes), orNull(m.peakUsedBytes), orNull(m.avgUsedBytes),
    );
  }

  /** Newest first. */
  listSessionMemory(filter: { runnerId?: string; repoId?: string; sessionId?: string } = {}): SessionMemoryRun[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.runnerId !== undefined) (where.push('runner_id = ?'), params.push(filter.runnerId));
    if (filter.repoId !== undefined) (where.push('repo_id = ?'), params.push(filter.repoId));
    if (filter.sessionId !== undefined) (where.push('session_id = ?'), params.push(filter.sessionId));
    const sql = `SELECT * FROM session_memory${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY since DESC`;
    return this.db.prepare(sql).all(...params).map((r) => ({
      sessionId: r.session_id as string,
      runnerId: r.runner_id as string,
      ...(typeof r.repo_id === 'string' ? { repoId: r.repo_id } : {}),
      ...(typeof r.env_key === 'string' ? { envKey: r.env_key } : {}),
      since: r.since as string,
      at: r.last_at as string,
      ended: num(r.ended) === 1,
      readings: num(r.readings),
      limitBytes: num(r.limit_bytes),
      heldBytes: num(r.held_bytes),
      peakHeldBytes: num(r.held_peak_bytes),
      avgHeldBytes: num(r.held_avg_bytes),
      ...(r.used_bytes === null ? {} : { usedBytes: num(r.used_bytes), peakUsedBytes: num(r.used_peak_bytes), avgUsedBytes: num(r.used_avg_bytes) }),
    }));
  }

  // ---------- environments and bases (rev 4) ----------

  putEnvironment(e: ControlEnvironmentRecord): void {
    this.db.prepare(`INSERT INTO environments (repo_id, env_key, last_commit, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (repo_id, env_key) DO UPDATE SET last_commit = excluded.last_commit, first_seen_at = excluded.first_seen_at, last_seen_at = excluded.last_seen_at`).run(
      e.repoId, e.envKey, e.lastCommit, e.firstSeenAt, e.lastSeenAt,
    );
  }

  getEnvironment(repoId: string, envKey: string): ControlEnvironmentRecord | null {
    const row = this.db.prepare('SELECT * FROM environments WHERE repo_id = ? AND env_key = ?').get(repoId, envKey);
    return row ? environmentFromRow(row) : null;
  }

  listEnvironments(filter: { repoId?: string } = {}): ControlEnvironmentRecord[] {
    const rows = filter.repoId !== undefined
      ? this.db.prepare('SELECT * FROM environments WHERE repo_id = ? ORDER BY last_seen_at DESC').all(filter.repoId)
      : this.db.prepare('SELECT * FROM environments ORDER BY last_seen_at DESC').all();
    return rows.map(environmentFromRow);
  }

  putBase(b: ControlBaseRecord): void {
    this.db.prepare(`INSERT INTO bases (base_id, runner_id, repo_id, env_key, commit_sha, state, created_at, ready_at, last_used_at, use_count,
        bytes, exclusive_bytes, last_error, failed_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (base_id) DO UPDATE SET runner_id = excluded.runner_id, repo_id = excluded.repo_id, env_key = excluded.env_key,
        commit_sha = excluded.commit_sha, state = excluded.state, created_at = excluded.created_at, ready_at = excluded.ready_at,
        last_used_at = excluded.last_used_at, use_count = excluded.use_count, bytes = excluded.bytes, exclusive_bytes = excluded.exclusive_bytes,
        last_error = excluded.last_error, failed_at = excluded.failed_at, deleted_at = excluded.deleted_at`).run(
      b.baseId, b.runnerId, b.repoId, b.envKey, b.commit, b.state, b.createdAt, orNull(b.readyAt), orNull(b.lastUsedAt), b.useCount,
      b.bytes, b.exclusiveBytes, orNull(b.lastError), orNull(b.failedAt), orNull(b.deletedAt),
    );
  }

  getBase(baseId: string): ControlBaseRecord | null {
    const row = this.db.prepare('SELECT * FROM bases WHERE base_id = ?').get(baseId);
    return row ? baseFromRow(row) : null;
  }

  /** Newest first. Deleted bases only with includeDeleted. */
  listBases(filter: { runnerId?: string; repoId?: string; envKey?: string; includeDeleted?: boolean } = {}): ControlBaseRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.runnerId !== undefined) (where.push('runner_id = ?'), params.push(filter.runnerId));
    if (filter.repoId !== undefined) (where.push('repo_id = ?'), params.push(filter.repoId));
    if (filter.envKey !== undefined) (where.push('env_key = ?'), params.push(filter.envKey));
    if (!filter.includeDeleted) where.push(`state != 'deleted'`);
    const sql = `SELECT * FROM bases${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, base_id`;
    return this.db.prepare(sql).all(...params).map(baseFromRow);
  }

  // ---------- events ----------

  appendEvent(e: { at: string; kind: string; runnerId?: string; sessionId?: string; detail?: Record<string, unknown> }): ControlEvent {
    const result = this.db.prepare('INSERT INTO events (at, runner_id, session_id, kind, detail_json) VALUES (?, ?, ?, ?, ?)').run(
      e.at, orNull(e.runnerId), orNull(e.sessionId), e.kind, e.detail ? JSON.stringify(e.detail) : null,
    );
    return { id: Number(result.lastInsertRowid), ...e };
  }

  /** Newest first. */
  listEvents(filter: { sessionId?: string; limit?: number } = {}): ControlEvent[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 10_000));
    const rows = filter.sessionId !== undefined
      ? this.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(filter.sessionId, limit)
      : this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => {
      const event: ControlEvent = { id: num(r.id), at: r.at as string, kind: r.kind as string };
      if (typeof r.runner_id === 'string') event.runnerId = r.runner_id;
      if (typeof r.session_id === 'string') event.sessionId = r.session_id;
      if (typeof r.detail_json === 'string') event.detail = JSON.parse(r.detail_json) as Record<string, unknown>;
      return event;
    });
  }

  // ---------- operations ----------

  appendOperation(op: Omit<ControlOperationRecord, 'id'>): ControlOperationRecord {
    const result = this.db.prepare(`INSERT INTO operations (kind, runner_id, session_id, base_id, env_key, started_at, ended_at, duration_ms, outcome,
        source, reason, phases_json, bytes, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      op.kind, op.runnerId, orNull(op.sessionId), orNull(op.baseId), orNull(op.envKey), op.startedAt, op.endedAt, op.durationMs, op.outcome,
      orNull(op.source), orNull(op.reason), op.phases ? JSON.stringify(op.phases) : null, orNull(op.bytes), orNull(op.error),
    );
    return { id: Number(result.lastInsertRowid), ...op };
  }

  /** Newest first. `since` is an ISO time compared with started_at. */
  listOperations(filter: { kind?: string; runnerId?: string; outcome?: string; since?: string; limit?: number } = {}): ControlOperationRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.kind !== undefined) (where.push('kind = ?'), params.push(filter.kind));
    if (filter.runnerId !== undefined) (where.push('runner_id = ?'), params.push(filter.runnerId));
    if (filter.outcome !== undefined) (where.push('outcome = ?'), params.push(filter.outcome));
    if (filter.since !== undefined) (where.push('started_at >= ?'), params.push(filter.since));
    const limit = filter.limit === undefined ? -1 : Math.max(1, Math.min(Math.floor(filter.limit), 100_000));
    params.push(limit);
    const sql = `SELECT * FROM operations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params).map((r) => {
      const op: ControlOperationRecord = {
        id: num(r.id),
        kind: r.kind as ControlOperationRecord['kind'],
        runnerId: r.runner_id as string,
        startedAt: r.started_at as string,
        endedAt: r.ended_at as string,
        durationMs: num(r.duration_ms),
        outcome: r.outcome as ControlOperationRecord['outcome'],
      };
      if (typeof r.session_id === 'string') op.sessionId = r.session_id;
      if (typeof r.base_id === 'string') op.baseId = r.base_id;
      if (typeof r.env_key === 'string') op.envKey = r.env_key;
      if (typeof r.source === 'string') op.source = r.source as ControlOperationRecord['source'];
      if (typeof r.reason === 'string') op.reason = r.reason;
      if (typeof r.phases_json === 'string') op.phases = JSON.parse(r.phases_json) as Record<string, number>;
      if (r.bytes !== null && r.bytes !== undefined) op.bytes = num(r.bytes);
      if (typeof r.error === 'string') op.error = r.error;
      return op;
    });
  }

  /** Event totals by kind, for purge and eviction counts. */
  eventCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db.prepare('SELECT kind, COUNT(*) AS n FROM events GROUP BY kind').all()) out[r.kind as string] = num(r.n);
    return out;
  }
}
