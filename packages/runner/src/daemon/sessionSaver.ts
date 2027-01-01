// Saves a session's work on the runner when a turn ends, so it is safe before any
// desktop asks for it, and the VM may stop (packages/runner/docs/TRANSFER.md).
//
// A turn starts with a Claude process. When the session's last one ends, however
// it does, the commits, uncommitted files and conversation that the desktop does
// not hold yet are written to the session's one save file (transfer/saveFiles.ts).
// "Does not hold" counts from the last save the desktop confirmed, so a save
// contains everything in the ones before it that were never fetched. A save that
// fails is reported; the control server asks again (session.save).
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import type { RunnerInventorySession, RunnerToControl, SaveInfo, SessionRepoSpec } from '../protocol/messages.ts';
import type { CommandRunner } from './command.ts';
import type { SessionStore } from './containers.ts';
import { DaemonError } from './errors.ts';
import { inHost } from './exec.ts';
import { collectSave } from './transfer/collect.ts';
import { saveInfo, type SaveFiles, type SessionState, type StoredSave } from './transfer/saveFiles.ts';
import { validateShas, type ConfigCommit, type RepoStore } from './transfer/store.ts';
import { SAVE_TIMEOUT_S } from './transfer/workspace.ts';

export interface SessionSaverOptions {
  run: CommandRunner;
  docker?: string;
  files: SaveFiles;
  store: Pick<SessionStore, 'host' | 'start' | 'endSaveHost'>;
  /** Whether a Claude process of the session is alive. */
  hasClaude: (sessionId: string) => boolean;
  /** The runner's own git stores: a rebuilt session finds the commits there. */
  repos?: Pick<RepoStore, 'keep'>;
  send: (msg: RunnerToControl) => void;
  /** What the inventory or the status file reports of saves changed. */
  changed?: () => void;
  /** A save of the session was written. */
  onSaved?: (sessionId: string) => void;
  /** How long a stop waits for a save. Default 3 minutes. */
  settleMs?: number;
  logger?: Logger;
}

interface SaveJob {
  turn: number;
  abort: AbortController;
  promise: Promise<StoredSave>;
}

/** Longer than the scripts may take: they end by themselves unless the VM is gone. */
const JOB_TIMEOUT_MS = (SAVE_TIMEOUT_S + 60) * 1000;
const FEED_TIMEOUT_MS = 10 * 60_000;
/** The runner's store has the last checkpoint once its feed is done; without it the next save is only larger. */
const FEED_WAIT_MS = 60_000;

/** Prints "alive" when a CLI the daemon started runs in the dev container, e.g. one from before a daemon restart. */
const CLAUDE_ALIVE_SCRIPT = 'for f in /tmp/nim-claude-*.pid; do p="$(cat "$f" 2>/dev/null)" || continue; if tr "\\0" " " < "/proc/$p/cmdline" 2>/dev/null | grep -q claude; then echo alive; exit; fi; done';

export class SessionSaver {
  private readonly opts: SessionSaverOptions;
  private readonly docker: string;
  private readonly log: Logger;
  private readonly files: SaveFiles;
  /** The newest save job per session; it runs after the one before it. */
  private readonly jobs = new Map<string, SaveJob>();
  private readonly feeds = new Map<string, Promise<void>>();
  /** Sessions whose VM is being started for a save. */
  private readonly waking = new Set<string>();
  /** Sessions being removed with their save. */
  private readonly abandoned = new Set<string>();

  constructor(opts: SessionSaverOptions) {
    this.opts = opts;
    this.docker = opts.docker ?? 'docker';
    this.log = opts.logger ?? noopLogger;
    this.files = opts.files;
  }

  /** On daemon start: turns that were running or being saved when it stopped are not saved. */
  init(): void {
    for (const state of this.files.all()) {
      if (!state.unsaved || state.error?.turn === state.turn) continue;
      this.files.update(state.sessionId, (s) => (s.error = { turn: s.turn, message: 'the runner restarted before this turn was saved' }));
    }
  }

  /** The session exists (again), made from commits the desktop holds, unless the turn host made it: made() says what the desktop holds then. */
  created(sessionId: string, repo: Partial<SessionRepoSpec> | undefined, turn = 0): void {
    const known = this.files.get(sessionId);
    if (!repo && !known?.purged && turn <= (known?.turn ?? 0)) return;
    this.files.update(sessionId, (s) => {
      s.purged = undefined;
      s.turn = Math.max(s.turn, turn);
      if (typeof repo?.repoId === 'string') s.repoId = repo.repoId;
      if (!s.from || turn > 0) s.have.unshift(...[repo?.checkpointSha, repo?.baseSha].filter((sha) => typeof sha === 'string'));
    });
  }

  /** From now on the turn host drives the session. */
  claim(sessionId: string): void {
    if (!this.isHosted(sessionId)) this.files.update(sessionId, (s) => (s.hosted = true));
  }

  /** The turn host made the session itself, for another one. */
  made(sessionId: string, from: { sessionId: string; branch: string }): void {
    const { config, have = [] } = this.files.get(from.sessionId) ?? {};
    this.files.update(sessionId, (s) => Object.assign(s, { hosted: true, from, have: [...have], ...(config ? { config } : {}) }));
  }

  /** The desktop gave the session this version of Claude's config. */
  configured(sessionId: string, config: ConfigCommit): void {
    this.files.update(sessionId, (s) => (s.config = config));
  }

  /** What is known of a session's work. */
  state(sessionId: string): SessionState | undefined {
    return this.files.get(sessionId);
  }

  isHosted(sessionId: string): boolean {
    return this.files.get(sessionId)?.hosted === true;
  }

  /** What the turn host has ahead with a session it drives. Kept: the control server asks before a restarted host has said it again. */
  planned(sessionId: string, ahead: boolean, waitingSince: number | undefined): void {
    if (!this.isHosted(sessionId)) return;
    this.files.update(sessionId, (s) => Object.assign(s, { ahead, waitingSince }));
    this.opts.changed?.();
  }

  /** A Claude process started. Written at once: after a crash the turn must count as not saved. Without `turn` the runner counts. */
  started(sessionId: string, turn: number | undefined, have: string[]): number {
    return this.files.update(sessionId, (s) => {
      s.turn = turn ?? s.turn + 1;
      s.unsaved = true;
      s.have.unshift(...have);
      s.error = undefined;
      s.interruptedTurn = undefined;
    }).turn;
  }

  /** The daemon stops and is about to end the session's running turn. The turn host continues its own turns by itself. */
  interrupted(sessionId: string): void {
    if (this.isHosted(sessionId)) return;
    this.files.update(sessionId, (s) => (s.interruptedTurn = s.turn));
  }

  /** The desktop gave a rebuilt session its conversation back, so it holds this commit. */
  restored(sessionId: string, commit: string): void {
    this.files.update(sessionId, (s) => s.have.unshift(commit));
  }

  /** A Claude process ended. The save is registered before this returns, so a stop right after it waits for it. */
  ended(sessionId: string): void {
    const state = this.files.get(sessionId);
    if (!state?.unsaved || this.abandoned.has(sessionId) || this.opts.hasClaude(sessionId)) return;
    this.start(sessionId, state.turn);
  }

  /** session.save: the work of `turn`, from the existing save when that holds it. */
  async save(sessionId: string, turn: unknown, rawHave: unknown, full = false): Promise<SaveInfo> {
    if (!Number.isSafeInteger(turn) || (turn as number) < 0) throw new DaemonError('bad_request', 'turn must be a non-negative integer');
    const have = validateShas(rawHave, 'have');
    this.assertNoClaude(sessionId);
    const before = this.files.get(sessionId);
    if (!full && before?.save && !before.unsaved && before.save.turn >= (turn as number)) return saveInfo(before.save);
    try {
      if (!this.opts.store.host(sessionId)) {
        this.waking.add(sessionId);
        try {
          if (!(await this.opts.store.start(sessionId))) throw new DaemonError('not_found', `no session ${sessionId} on this runner`);
        } finally {
          this.waking.delete(sessionId);
        }
        this.assertNoClaude(sessionId);
      }
      const state = this.files.update(sessionId, (s) => {
        s.turn = Math.max(s.turn, turn as number);
        s.unsaved = true;
        s.have = full ? have : [...have, ...s.have];
      });
      return saveInfo(await this.start(sessionId, state.turn, full));
    } finally {
      // Another save of the session may be using the host; it ends it then.
      if (!this.isSaving(sessionId)) {
        await this.opts.store.endSaveHost(sessionId).catch((err) => this.log.warn(`session ${sessionId}: removing the VM it was saved in: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) }));
      }
    }
  }

  /** session.saveCopied: the desktop holds the save. False for one that a newer save replaced, whose file stays. */
  copied(sessionId: string, saveId: unknown): boolean {
    const dropped = this.files.confirm(sessionId, saveId);
    if (dropped) this.opts.changed?.();
    return dropped;
  }

  /** A save runs, or starts the session's VM first. */
  isSaving(sessionId: string): boolean {
    return this.jobs.has(sessionId) || this.waking.has(sessionId);
  }

  /** The sessions with a save in progress; the updater waits for them. */
  get saving(): string[] {
    return [...this.jobs.keys()];
  }

  /** Waits for the session's save in progress, but not for ever. */
  async settled(sessionId: string): Promise<void> {
    const job = this.jobs.get(sessionId);
    if (!job) return;
    if (!(await within(job.promise.catch(() => undefined), this.opts.settleMs ?? 3 * 60_000))) {
      this.log.warn(`session ${sessionId}: its save takes too long; going on without it`, { sessionId, turn: job.turn });
    }
  }

  /** Ends the saves of sessions whose VM is gone. */
  endLost(isRunning: (sessionId: string) => boolean): void {
    for (const [sessionId, job] of this.jobs) {
      if (!isRunning(sessionId)) job.abort.abort(new Error("the session's VM stopped during the save"));
    }
  }

  /**
   * Removes a session with `remove`. With keepSave its save file stays, and the
   * removal is refused while the last turn is neither in it nor on the desktop:
   * the disks are then the only place that has it.
   */
  async purge<T>(sessionId: string, keepSave: boolean, killProcesses: () => Promise<void>, remove: () => Promise<T>): Promise<T> {
    if (!keepSave) {
      this.abandoned.add(sessionId);
      this.jobs.get(sessionId)?.abort.abort(new Error('the session is being removed'));
    }
    try {
      await killProcesses();
      await this.settled(sessionId);
      const state = this.files.get(sessionId);
      if (keepSave && state?.unsaved) {
        throw new DaemonError('bad_request', `turn ${state.turn} of session ${sessionId} is not saved${state.error ? `: ${state.error.message}` : ''}`);
      }
      const out = await remove();
      if (keepSave && this.files.get(sessionId)?.save) this.files.update(sessionId, (s) => (s.purged = true));
      else this.files.remove(sessionId);
      return out;
    } finally {
      this.abandoned.delete(sessionId);
    }
  }

  /** Adds saves, save errors and interrupted turns to the store's sessions, and the sessions of which only that is left. */
  inventory(sessions: RunnerInventorySession[]): RunnerInventorySession[] {
    const report = (state: SessionState | undefined): Pick<RunnerInventorySession, 'save' | 'saveError' | 'interruptedTurn' | 'hosted'> => ({
      ...(state?.hosted ? { hosted: {
        turn: state.turn,
        ...(state.ahead ? { ahead: true as const } : {}),
        ...(state.waitingSince !== undefined ? { waitingMs: Math.max(0, Date.now() - state.waitingSince) } : {}),
      } } : {}),
      ...(state?.save ? { save: saveInfo(state.save) } : {}),
      ...(state?.error ? { saveError: state.error } : {}),
      ...(state?.interruptedTurn !== undefined ? { interruptedTurn: state.interruptedTurn } : {}),
    });
    const known = new Set(sessions.map((s) => s.sessionId));
    const gone = this.files.all()
      .filter((state) => !known.has(state.sessionId) && (state.save || state.error || state.interruptedTurn !== undefined))
      .map((state): RunnerInventorySession => ({ sessionId: state.sessionId, hostState: 'absent', bytes: { ws: 0, home: 0, docker: 0 }, processes: 0 }));
    return [...sessions, ...gone].map((s) => ({ ...s, ...report(this.files.get(s.sessionId)) }));
  }

  private assertNoClaude(sessionId: string): void {
    if (this.opts.hasClaude(sessionId)) throw new DaemonError('bad_request', `Claude is running in session ${sessionId}`);
  }

  private start(sessionId: string, turn: number, full = false): Promise<StoredSave> {
    const before = this.jobs.get(sessionId);
    // A save in progress may leave out what a full one has to contain.
    if (before?.turn === turn && !full) return before.promise;
    const abort = new AbortController();
    const promise = (async () => {
      await before?.promise.catch(() => undefined);
      return this.attempt(sessionId, turn, abort);
    })();
    const job: SaveJob = { turn, abort, promise: promise.finally(() => {
      if (this.jobs.get(sessionId) === job) this.jobs.delete(sessionId);
      this.opts.changed?.();
    }) };
    job.promise.catch(() => undefined); // reported by attempt()
    this.jobs.set(sessionId, job);
    this.opts.changed?.();
    return job.promise;
  }

  private async attempt(sessionId: string, turn: number, abort: AbortController): Promise<StoredSave> {
    const started = Date.now();
    const timer = setTimeout(() => abort.abort(new Error('the save took too long')), JOB_TIMEOUT_MS);
    try {
      const save = await this.write(sessionId, turn, abort.signal);
      this.log.info(`session ${sessionId}: saved turn ${turn} (${save.bytes} bytes)`, { sessionId, turn, bytes: save.bytes, durationMs: Date.now() - started });
      this.opts.send({ type: 'save', sessionId, turn, save: saveInfo(save) });
      this.opts.onSaved?.(sessionId);
      return save;
    } catch (err) {
      const message = errorMessage(err);
      // When the next turn already runs, its save will hold this one's work too.
      const superseded = this.files.get(sessionId)?.turn !== turn;
      if (!superseded && !this.abandoned.has(sessionId)) {
        this.log.error(`session ${sessionId}: saving turn ${turn} failed: ${message}`, { sessionId, turn, err: message });
        this.files.update(sessionId, (s) => (s.error = { turn, message }));
        this.opts.send({ type: 'save', sessionId, turn, error: message });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      abort.abort(); // when one of the two scripts failed, the other one still waits to be read
    }
  }

  private async write(sessionId: string, turn: number, signal: AbortSignal): Promise<StoredSave> {
    const host = this.opts.store.host(sessionId);
    if (!host) throw new Error("the session's VM stopped before this turn was saved");
    const feed = this.feeds.get(sessionId);
    if (feed) await within(feed, FEED_WAIT_MS);
    if (host.devId) {
      const r = await this.opts.run(this.docker, inHost(host.containerId, ['exec', '-u', 'root', host.devId, 'sh', '-c', CLAUDE_ALIVE_SCRIPT]), { timeoutMs: 30_000 });
      if (r.stdout.trim() === 'alive') throw new DaemonError('bad_request', `Claude is still running in session ${sessionId}`);
    }
    signal.throwIfAborted();
    const { repoId, have = [] } = this.files.get(sessionId) ?? {};
    const source = await collectSave(this.docker, this.opts.run, { host: { hostId: host.containerId, workspaceDir: host.workspaceDir }, sessionId, turn, repoId, have, signal });
    const save = await this.files.store(sessionId, source);
    if (repoId && source.manifest.workspaceBytes > 0 && this.opts.repos) {
      const fed = this.opts.repos.keep(repoId, sessionId, this.files.workspaceBundle(sessionId, save.saveId, source.manifest), AbortSignal.timeout(FEED_TIMEOUT_MS));
      this.feeds.set(sessionId, fed);
      void fed.finally(() => {
        if (this.feeds.get(sessionId) === fed) this.feeds.delete(sessionId);
      });
    }
    return save;
  }
}

/** Whether `promise` settled within `ms`. */
export async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}
