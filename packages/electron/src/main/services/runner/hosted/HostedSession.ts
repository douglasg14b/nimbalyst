/**
 * One session that its runner's turn host drives (packages/runner/src/protocol/host.ts),
 * as this computer follows it:
 *
 * - the import: everything the runner wrote down goes into the transcript, in order, once.
 *   It is the only source of what the user sees of a turn, whether it ran while this
 *   computer was connected or not;
 * - the outbox: the prompts of the session are rows of the prompt queue until the runner
 *   runs them. They go to the runner as soon as it can be reached;
 * - the saved commands: whatever else the user asks of the session, until the runner has it.
 */
import { randomUUID } from 'crypto';
import { ControlClientError } from '@nimbalyst/runner/client';
import type {
  Ask, AskAnswer, AskKind, DesktopTask, HostedSession as HostedSessionState, HostedStatus, HostMethods, HostedSummary, LogEntry, QueuedPrompt, SessionPatch, TurnEnd, TurnUsage, Wakeup,
} from '@nimbalyst/runner/protocol';
import type { RunnerLog } from '../RunnerService';
import type { HostedLogStore, StampedMessage } from './hostedLogStore';
import type { RunnerLink } from './RunnerLink';
import type { CommandStore, SavedCommand } from './savedCommands';

/** The outcome text of a prompt the user stopped before the runner had it. */
const STOPPED_BEFORE_START = 'Stopped before the runner had it.';

/** A prompt that waits here. */
export interface OutboxRow {
  id: string;
}

export interface Outbox<Row extends OutboxRow = OutboxRow> {
  /** The prompts that no turn has started with, oldest first. */
  waiting(sessionId: string): Promise<Row[]>;
  /** The runner is being prepared for this one: it leaves the list of waiting prompts that the user sees. */
  take(sessionId: string, row: Row): Promise<void>;
  /** It waits again. */
  release(row: Row): Promise<void>;
  /** Turns started with these. */
  started(sessionId: string, promptIds: string[]): Promise<void>;
  failed(row: Row, message: string): Promise<void>;
}

/** What the user sees. Every call is for one session, and they come one after the other. */
export interface HostedScreen<Row extends OutboxRow = OutboxRow> {
  /** Puts the prompt into the transcript before the runner has it. */
  promptShown(sessionId: string, row: Row): Promise<void>;
  /** The prompt never became a turn. */
  promptFailed(sessionId: string, message: string): Promise<void>;
  /** The runner cannot be reached; what waits is sent when it is back. */
  unreachable(sessionId: string, problem: string | null): Promise<void>;
  /** These rows are in the transcript now. */
  messages(sessionId: string, added: StampedMessage[]): Promise<void>;
  /** The runner changed the session. May come twice. */
  patched(sessionId: string, patch: SessionPatch): Promise<void>;
  /** What the runner will start by itself, and when. May come twice. */
  wakeup(sessionId: string, wakeup: Wakeup | null): Promise<void>;
  /** Something the agent wants of this computer. May come twice, with the same id. */
  task(sessionId: string, task: DesktopTask, taskId: string): Promise<void>;
  /** A turn begins on the runner, which may have to wait for room there first. */
  starting(sessionId: string): void;
  /** What one turn used. */
  used(sessionId: string, usage: TurnUsage): Promise<void>;
  /** end: of the last turn since the previous call, when one ended. */
  status(sessionId: string, status: HostedStatus, end: TurnEnd | null): Promise<void>;
  asked(sessionId: string, ask: Ask): Promise<void>;
  /** answer: null when there was none. */
  answered(sessionId: string, ask: Ask, answer: AskAnswer | null): Promise<void>;
}

/** The session is up on its runner. */
export interface HostedPlace {
  cwd: string;
  plugins: string[];
  notices: string[];
}

export interface HostedSessionDeps<Row extends OutboxRow = OutboxRow> {
  link: RunnerLink;
  store: Pick<HostedLogStore, 'position' | 'append' | 'isPromptShown'>;
  outbox: Outbox<Row>;
  commands: CommandStore;
  screen: HostedScreen<Row>;
  /** Brings the session up on its runner, and gives the host the settings a turn needs. */
  prepare(sessionId: string, signal: AbortSignal): Promise<HostedPlace>;
  /** The session as the host has to know it. */
  describe(sessionId: string): Promise<Omit<HostedSessionState, 'logId' | 'cwd' | 'plugins'>>;
  /** The prompt as the host takes it, with its files uploaded. */
  compose(sessionId: string, row: Row): Promise<QueuedPrompt>;
  /** The answer goes to the runner. Comes again when it has to be sent again. */
  onAnswer(sessionId: string, ask: Ask, answer: AskAnswer): void;
  log: RunnerLog;
}

/** What a write to the session's record here changed. */
export type SessionChange = SessionPatch & Record<string, unknown>;

export class HostedSession<Row extends OutboxRow = OutboxRow> {
  /** The host has said once what it has of the session. Before that nothing below is known. */
  private attached = false;
  /** Null while the host does not have the session. */
  private logId: string | null = null;
  /** The last entry that is in the transcript; null until it was looked up. */
  private position: number | null = null;
  /** The last entry there is, and the last one the fields below include. */
  private last = 0;
  private noted = 0;
  private status: HostedStatus = 'idle';
  private asks = new Map<string, Ask>();
  /** The prompts from here that wait on the runner, in order. */
  private queue: string[] = [];
  private wakeup: Wakeup | null = null;
  /** Prompts that turns started with. */
  private readonly begun = new Set<string>();
  private readonly answers = new Map<string, AskAnswer | null>();
  /** Entries that arrived and are not in the transcript yet. */
  private readonly arrived = new Map<number, LogEntry>();
  /** What the user asked for and the runner has not confirmed, oldest first. */
  private unconfirmed: SavedCommand[];
  /** The ids of those that are on their way, and of the changes that the copied part of the log includes. */
  private readonly underway = new Set<string>();
  private readonly applied = new Set<string>();
  /** The runner's change that is being written to the session's record here. */
  private writing: SessionPatch = {};
  private changing: Promise<void> = Promise.resolve();
  /** A prompt is on its way to the runner. preparing: the session is brought up for it. */
  private handing: { controller: AbortController; preparing: boolean } | null = null;
  private toldUnreachable = false;
  /** What the user was last told. */
  private readonly shown = { status: 'idle' as HostedStatus, asks: new Map<string, Ask>() };
  /** The end of the last turn, until the user is told that the session rests. */
  private ended: TurnEnd | null = null;
  private showing: Promise<void> = Promise.resolve();
  private importing: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  private closed = false;

  constructor(readonly sessionId: string, readonly runnerId: string, private readonly deps: HostedSessionDeps<Row>) {
    this.unconfirmed = deps.commands.load(sessionId);
  }

  /** The runner or this computer has something to do for it. */
  get isBusy(): boolean {
    return this.current() !== 'idle';
  }

  // ---------- from the host ----------

  /** On every connection, before anything else of the session arrives. Null: the host does not have it. */
  attach(summary: HostedSummary | null): void {
    this.attached = true;
    this.toldUnreachable = false;
    this.arrived.clear(); // read again, or sent again
    if (this.logId !== (summary?.logId ?? null)) this.position = null;
    this.logId = summary?.logId ?? null;
    this.last = this.noted = summary?.lastSeq ?? 0;
    this.status = summary?.status ?? 'idle';
    this.asks = new Map(summary?.asks.map((ask) => [ask.askId, ask]));
    this.queue = summary?.queue ?? [];
    this.wakeup = summary?.wakeup ?? null;
    if (summary?.promptId) this.begun.add(summary.promptId);
    if (this.status === 'running') this.deps.screen.starting(this.sessionId);
    if (summary) this.sendCommands();
    else this.keep([]); // it is made there as it is here by then
    // The end of a turn is told with its messages; that one runs or waits need not wait for them.
    if (this.status !== 'idle' || !summary) this.show();
  }

  receive(logId: string, entry: LogEntry): void {
    if (this.closed || logId !== this.logId || entry.seq <= (this.position ?? 0)) return;
    this.arrived.set(entry.seq, entry);
    this.last = Math.max(this.last, entry.seq);
    this.note(entry);
    if (entry.body.kind === 'status' && entry.body.promptId) this.deps.screen.starting(this.sessionId);
    void this.catchUp();
  }

  /** Resolves when everything there is of the log is in the transcript, or could not be read now. */
  catchUp(): Promise<void> {
    return this.importing ??= (async () => {
      try {
        do await this.import(); while (this.isBehind());
      } catch (error) {
        this.position = null; // the database knows
        this.deps.log.warn(`[runner] session ${this.sessionId}: its log could not be copied from runner ${this.runnerId}: ${(error as Error).message}`);
      } finally {
        this.importing = null;
      }
    })();
  }

  private isBehind(): boolean {
    return !this.closed && this.logId !== null && (this.position === null || this.position < this.last);
  }

  private async import(): Promise<void> {
    const { sessionId, logId, deps: { link, store } } = this;
    if (!logId || this.closed) return;
    this.position ??= await store.position(sessionId, logId);
    const ends: TurnEnd[] = [];
    const before = this.position;
    while (this.logId === logId && this.isBehind()) {
      const entries = this.next();
      if (entries.length === 0) entries.push(...(await link.request('log.read', { sessionId, after: this.position })).entries);
      if (entries.length === 0) throw new Error(`the log ends before entry ${this.last}`);
      if (this.logId !== logId) return;
      ends.push(...await this.add(logId, entries));
    }
    await this.show(ends);
    if (this.position > before) link.request('log.confirm', { sessionId, seq: this.position }).catch(() => {}); // the next one covers it
  }

  /** The entries that arrived and follow what is in the transcript. */
  private next(): LogEntry[] {
    const entries: LogEntry[] = [];
    for (let seq = this.position! + 1; this.arrived.has(seq); seq++) entries.push(this.arrived.get(seq)!);
    return entries;
  }

  /** Everything the user or another part of the app must not miss goes first: it may run twice, the rows may not. */
  private async add(logId: string, entries: LogEntry[]): Promise<TurnEnd[]> {
    const { sessionId, deps: { store, outbox, screen } } = this;
    const messages: StampedMessage[] = [];
    const started: string[] = [];
    const ends: TurnEnd[] = [];
    let patch: SessionPatch | null = null;
    let wakeup: Wakeup | null | undefined;
    const tasks: Array<{ task: DesktopTask; seq: number }> = [];
    for (const entry of entries) {
      this.note(entry);
      const { body } = entry;
      switch (body.kind) {
        case 'message':
          messages.push({ ...body.message, at: entry.at });
          break;
        case 'session':
          if (body.commandId) this.applied.add(body.commandId);
          else patch = merge(patch ?? {}, this.withoutUsers(body.patch));
          break;
        case 'wakeup':
          wakeup = body.wakeup;
          break;
        case 'desktop':
          tasks.push({ task: body.task, seq: entry.seq });
          break;
        case 'status':
          if (body.promptId) started.push(body.promptId, ...body.others ?? []);
          if (body.end) ends.push(body.end);
          break;
        case 'ask':
        case 'answered':
        case 'queue':
          break; // noted above
        default:
          body satisfies never;
      }
    }
    if (patch) {
      this.writing = patch;
      await screen.patched(sessionId, patch).finally(() => { this.writing = {}; });
    }
    if (wakeup !== undefined) await screen.wakeup(sessionId, wakeup);
    for (const { task, seq } of tasks) await screen.task(sessionId, task, `${logId}:${seq}`);
    if (started.length > 0) await outbox.started(sessionId, started);
    const to = entries.at(-1)!.seq;
    const added = await store.append(sessionId, logId, this.position!, to, messages);
    this.position = to;
    for (const { seq } of entries) this.arrived.delete(seq);
    if (added.length > 0) await screen.messages(sessionId, added);
    return ends;
  }

  /** What an entry says about where the session stands. */
  private note({ seq, body }: LogEntry): void {
    if (body.kind === 'status' && body.promptId) for (const id of [body.promptId, ...body.others ?? []]) this.begun.add(id);
    if (body.kind === 'answered') this.answers.set(body.askId, body.answer);
    if (seq <= this.noted) return; // older than the host's summary
    this.noted = seq;
    switch (body.kind) {
      case 'status':
        this.status = body.status;
        return;
      case 'queue':
        this.queue = body.prompts.flatMap(({ promptId, own }) => (own ? [] : [promptId]));
        return;
      case 'wakeup':
        this.wakeup = body.wakeup;
        return;
      case 'ask':
        this.asks.set(body.ask.askId, body.ask);
        return;
      case 'answered':
        this.asks.delete(body.askId);
        return;
      case 'message':
      case 'session':
      case 'desktop':
        return;
      default:
        body satisfies never;
    }
  }

  // ---------- what the user sees ----------

  private current(): HostedStatus {
    if (this.status !== 'idle') return this.status;
    const starts = this.queue.length > 0 && this.wakeup?.kind !== 'usage_limit'; // that holds the queue
    return this.handing?.preparing || starts ? 'running' : 'idle';
  }

  /** Tells what is different from the last time. After an absence that is one change, however many turns ran. */
  private show(ends: TurnEnd[] = []): Promise<void> {
    const { sessionId, shown, deps: { screen, log } } = this;
    const steps: Array<() => Promise<void>> = [];
    for (const { usage } of ends) if (usage) steps.push(() => screen.used(sessionId, usage));
    for (const ask of shown.asks.values()) {
      if (this.asks.has(ask.askId)) continue;
      shown.asks.delete(ask.askId);
      const answer = this.answers.get(ask.askId) ?? null;
      steps.push(() => screen.answered(sessionId, ask, answer));
    }
    this.answers.clear();
    const status = this.current();
    this.ended = ends.at(-1) ?? this.ended;
    if (status !== shown.status || (status === 'idle' && this.ended)) {
      shown.status = status;
      const end = status === 'idle' ? this.ended : null;
      if (end) this.ended = null;
      steps.push(() => screen.status(sessionId, status, end));
    }
    for (const ask of this.asks.values()) {
      if (shown.asks.has(ask.askId)) continue;
      shown.asks.set(ask.askId, ask);
      steps.push(() => screen.asked(sessionId, ask));
    }
    if (steps.length === 0) return this.showing;
    return this.showing = this.showing.then(async () => {
      for (const step of steps) {
        await step().catch((error: Error) => log.error(`[runner] session ${sessionId}: ${error.message}`));
      }
    });
  }

  // ---------- to the host ----------

  /** Brings the runner's queue in line with the one here, and starts what can start. */
  flush(): Promise<void> {
    this.flushAgain = true;
    return this.flushing ??= (async () => {
      try {
        while (this.flushAgain && !this.closed) {
          this.flushAgain = false;
          await this.sendWaiting();
        }
      } catch (error) {
        this.deps.log.error(`[runner] session ${this.sessionId}: its prompts could not be sent: ${(error as Error).message}`);
      } finally {
        this.flushing = null;
      }
    })();
  }

  private async sendWaiting(): Promise<void> {
    while (!this.closed) {
      const rows = await this.deps.outbox.waiting(this.sessionId);
      this.matchQueue(rows);
      const next = rows.find(({ id }) => !this.isOnRunner(id));
      if (!next || !await this.hand(next)) return;
    }
  }

  private isOnRunner(promptId: string): boolean {
    return this.begun.has(promptId) || this.queue.includes(promptId);
  }

  /** A prompt that was removed here is not run there. */
  private matchQueue(rows: Row[]): void {
    const { sessionId, queue, deps: { link, log } } = this;
    const promptIds = rows.map(({ id }) => id).filter((id) => queue.includes(id));
    if (!link.isConnected || !this.logId || promptIds.join() === queue.join()) return;
    this.queue = promptIds;
    link.command('session.queue', { sessionId, promptIds }).catch((error: Error) => {
      if (!this.closed) log.warn(`[runner] session ${sessionId}: runner ${this.runnerId} did not take its queue: ${error.message}`);
    });
  }

  /** False when it has to wait for the runner. */
  private async hand(row: Row): Promise<boolean> {
    const { sessionId, deps: { link, outbox, screen } } = this;
    if (!await link.ready()) {
      if (!this.toldUnreachable) await screen.unreachable(sessionId, link.problem);
      this.toldUnreachable = true;
      return false;
    }
    await this.catchUp();
    if (this.isOnRunner(row.id)) return true;
    if (!(await outbox.waiting(sessionId)).some(({ id }) => id === row.id)) return true; // stopped or removed meanwhile

    const controller = new AbortController();
    const { signal } = controller;
    const handing = { controller, preparing: false };
    this.handing = handing;
    const ends: TurnEnd[] = [];
    try {
      let notices: string[] = [];
      if (!this.logId || this.current() === 'idle') {
        await outbox.take(sessionId, row);
        if (!await this.deps.store.isPromptShown(sessionId, row.id)) await screen.promptShown(sessionId, row);
        signal.throwIfAborted();
        handing.preparing = true;
        void this.show();
        notices = await this.begin(signal);
      }
      await this.give(row, notices, signal);
      return true;
    } catch (error) {
      if (signal.aborted) {
        await outbox.failed(row, STOPPED_BEFORE_START);
        ends.push({ outcome: 'stopped' });
        return true;
      }
      // The connection broke: the prompt goes out with the next one.
      if (!link.isConnected) {
        await outbox.release(row);
        return false;
      }
      const message = (error as Error).message;
      await outbox.failed(row, message);
      await screen.promptFailed(sessionId, message);
      ends.push({ outcome: 'failed', error: message });
      return true;
    } finally {
      this.handing = null;
      void this.show(ends);
    }
  }

  /** The session is up, and the host has it as it is now. Problems that do not stop the turn. */
  private async begin(signal: AbortSignal): Promise<string[]> {
    const { sessionId, deps: { link, prepare, describe } } = this;
    const { cwd, plugins, notices } = await unlessAborted(prepare(sessionId, signal), signal);
    const session = await describe(sessionId);
    if (this.logId) {
      const patch = changeable(session);
      await unlessAborted(link.command('session.update', { sessionId, patch, cwd, plugins }), signal);
    } else {
      const { logId } = await unlessAborted(link.command('session.create', { session: { ...session, cwd, plugins } }), signal);
      if (!this.attached) this.keep([]);
      this.attached = true;
      this.logId = logId;
      this.position = null;
      this.last = this.noted = 0;
    }
    return notices;
  }

  private async give(row: Row, notices: string[], signal: AbortSignal): Promise<void> {
    const { sessionId, deps: { link, compose } } = this;
    const send = async (): Promise<void> => {
      const prompt = await unlessAborted(compose(sessionId, row), signal);
      // The id of the prompt is the command's too: the runner takes it once, however often it is sent.
      await unlessAborted(link.command('session.prompt', { commandId: row.id, sessionId, prompt: { ...prompt, ...(notices.length > 0 ? { notices } : {}) } }), signal);
    };
    // not_found: the runner has dropped a file of it since it was uploaded.
    await send().catch((error: Error & { code?: string }) => {
      if (error.code !== 'not_found') throw error;
      return send();
    });
    if (!this.isOnRunner(row.id)) this.queue.push(row.id);
  }

  /**
   * The user's Stop. keepQueue: only the turn ends, and the next prompt runs. False when nothing
   * was there to stop. One that reaches the runner late stops what the session does by then.
   */
  stop(keepQueue = false): boolean {
    const { sessionId } = this;
    const busy = this.isBusy;
    if (!keepQueue) this.handing?.controller.abort();
    const stoppable = this.status !== 'idle' || (!keepQueue && (this.queue.length > 0 || this.wakeup || this.handing));
    if (!this.attached || (this.logId && stoppable)) this.command({ method: 'session.stop', params: { commandId: randomUUID(), sessionId, keepQueue } });
    return busy;
  }

  /** False when the runner no longer waits for it. It closes the question when it has the answer. */
  answer(askId: string, kind: AskKind, answer: AskAnswer): boolean {
    if (this.attached && this.asks.get(askId)?.kind !== kind) return false;
    this.command({ method: 'session.answer', params: { commandId: randomUUID(), sessionId: this.sessionId, askId, answer } });
    return true;
  }

  /** Fails without a connection: the wakeup may be carried out before the runner hears of it. */
  async changeWakeup(action: HostMethods['session.wakeup']['params']['action']): Promise<void> {
    const { link } = this.deps;
    if (!await link.ready()) throw new Error(`The runner of this session cannot be reached now${link.problem ? ` (${link.problem})` : ''}.`);
    await link.command('session.wakeup', { sessionId: this.sessionId, action });
  }

  /** The session's record here was changed, by the user or by what the runner sent. */
  changed(change: SessionChange): Promise<void> {
    if (isPartOf(change, this.writing)) return Promise.resolve();
    return this.changing = this.changing.then(async () => {
      if (this.closed || (this.attached && !this.logId)) return;
      const { sessionId, deps: { describe, log } } = this;
      try {
        const patch = parts(change, changeable(await describe(sessionId)));
        if (Object.keys(patch).length > 0) this.command({ method: 'session.update', params: { commandId: randomUUID(), sessionId, patch } });
      } catch (error) {
        log.warn(`[runner] session ${sessionId}: a change could not be read for its runner: ${(error as Error).message}`);
      }
    });
  }

  private command(command: SavedCommand): void {
    this.keep([...this.unconfirmed, command]);
    this.sendCommands();
  }

  private keep(commands: SavedCommand[]): void {
    if (commands.length === 0 && this.unconfirmed.length === 0) return;
    this.unconfirmed = commands;
    this.deps.commands.save(this.sessionId, commands);
  }

  /** The runner carries each out once, however often it is sent. */
  private sendCommands(): void {
    if (!this.attached || this.closed) return;
    const { sessionId, underway, deps: { link, log, onAnswer } } = this;
    for (const { method, params } of this.unconfirmed) {
      const { commandId } = params;
      if (underway.has(commandId)) continue;
      underway.add(commandId);
      if (method === 'session.answer') {
        const ask = this.asks.get(params.askId);
        if (ask) onAnswer(sessionId, ask, params.answer);
      }
      const drop = (): void => this.keep(this.unconfirmed.filter((command) => command.params.commandId !== commandId));
      (link.command(method, params as never) as Promise<unknown>)
        // A change stays the user's until the log is copied up to it: what the runner changed before must not undo it here.
        .then(() => (method === 'session.update' ? this.catchUp() : undefined))
        .then(drop, (error: Error) => {
          if (!isRefusal(error)) return; // sent again on the next connection
          log.warn(`[runner] session ${sessionId}: runner ${this.runnerId} did not take ${method}: ${error.message}`);
          drop();
        })
        .finally(() => {
          underway.delete(commandId);
          this.applied.delete(commandId);
        });
    }
  }

  /** The runner's change without what the user has changed since. */
  private withoutUsers(patch: SessionPatch): SessionPatch {
    let rest = patch;
    for (const command of this.unconfirmed) {
      if (command.method === 'session.update' && !this.applied.has(command.params.commandId)) rest = without(rest, command.params.patch);
    }
    return rest;
  }

  /** Nothing more is sent, and what there is of the log is copied. False when the runner cannot be reached. */
  async finish(): Promise<boolean> {
    this.handing?.controller.abort();
    if (!await this.deps.link.ready()) return false;
    await this.copyAll();
    return true;
  }

  /** Copies the log to its end, which is asked for: the last entries may have been sent before this session was followed, or are still on their way. */
  async copyAll(): Promise<void> {
    const { sessionId, deps: { link } } = this;
    if (this.logId) this.position ??= await this.deps.store.position(sessionId, this.logId);
    for (let behind = true; behind && this.logId && !this.closed;) {
      await this.catchUp();
      if (this.position === null) throw new Error('the end of its log could not be copied');
      const { logId, entries } = await link.request('log.read', { sessionId, after: this.position });
      behind = entries.length > 0;
      for (const entry of entries) this.receive(logId, entry);
    }
  }

  close(): void {
    this.closed = true;
    this.handing?.controller.abort();
  }

  /** The session is not this runner's any more, or not here. */
  discard(): void {
    this.close();
    this.keep([]);
  }
}

/** The host answered, and will not do it. Any other failure is the connection's. */
function isRefusal(error: Error): boolean {
  return error instanceof ControlClientError && error.code !== 'closed' && error.code !== 'disconnected';
}

/** Resolves with the work, or fails as soon as the signal does; the work then ends on its own. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('stopped'));
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function changeable({ title, hasBeenNamed, model, mode, effortLevel, thinkingMode, metadata }: Omit<HostedSessionState, 'logId' | 'cwd' | 'plugins'>): SessionPatch {
  return { title, hasBeenNamed, model, mode, effortLevel, thinkingMode, metadata };
}

function merge(into: SessionPatch, patch: SessionPatch): SessionPatch {
  return { ...into, ...patch, ...(into.metadata || patch.metadata ? { metadata: { ...into.metadata, ...patch.metadata } } : {}) };
}

/** The parts of the session that a change is about, as they are now. The model decides what effort and thinking mean. */
function parts(change: SessionChange, { metadata: nowMetadata = {}, model, effortLevel, thinkingMode, ...now }: SessionPatch): SessionPatch {
  const { metadata: changedMetadata = {} } = change;
  const patch: SessionPatch = Object.fromEntries(Object.entries(now).filter(([key]) => key in change));
  if ('model' in change || 'effortLevel' in changedMetadata || 'thinkingMode' in changedMetadata) Object.assign(patch, { model, effortLevel, thinkingMode });
  const metadata = Object.fromEntries(Object.entries(nowMetadata).filter(([key]) => key in changedMetadata));
  return Object.keys(metadata).length > 0 ? { ...patch, metadata } : patch;
}

function without({ metadata, ...fields }: SessionPatch, other: SessionPatch): SessionPatch {
  const rest: SessionPatch = Object.fromEntries(Object.entries(fields).filter(([key]) => other[key as keyof SessionPatch] === undefined));
  return metadata ? { ...rest, metadata: Object.fromEntries(Object.entries(metadata).filter(([key]) => !(key in (other.metadata ?? {})))) } : rest;
}

/** Whether every value of the change is the patch's. `effortLevel` and `thinkingMode` are kept as metadata here. */
function isPartOf({ metadata, ...fields }: SessionChange, patch: SessionPatch): boolean {
  const same = (values: Record<string, unknown>, others: Record<string, unknown>): boolean =>
    Object.entries(values).every(([key, value]) => value === undefined || (key in others && JSON.stringify(value) === JSON.stringify(others[key])));
  return same(fields, patch as Record<string, unknown>) && same(metadata ?? {}, { ...patch, ...patch.metadata });
}
