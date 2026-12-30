/**
 * One session that its runner's turn host drives (packages/runner/src/protocol/host.ts),
 * as this computer follows it:
 *
 * - the import: everything the runner wrote down goes into the transcript, in order, once.
 *   It is the only source of what the user sees of a turn, whether it ran while this
 *   computer was connected or not;
 * - the outbox: the prompts of the session are rows of the prompt queue until the runner
 *   runs them. They go to the runner as soon as it can be reached.
 */
import type {
  Ask, AskAnswer, DesktopTask, HostedSession as HostedSessionState, HostedStatus, HostMethods, HostedSummary, LogEntry, QueuedPrompt, SessionPatch, TurnEnd, TurnUsage, Wakeup,
} from '@nimbalyst/runner/protocol';
import type { RunnerLog } from '../RunnerService';
import type { HostedLogStore, StampedMessage } from './hostedLogStore';
import type { RunnerLink } from './RunnerLink';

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
  screen: HostedScreen<Row>;
  /** Brings the session up on its runner, and gives the host the settings a turn needs. */
  prepare(sessionId: string, signal: AbortSignal): Promise<HostedPlace>;
  /** The session as the host has to know it. */
  describe(sessionId: string): Promise<Omit<HostedSessionState, 'logId' | 'cwd' | 'plugins'>>;
  /** The prompt as the host takes it, with its files uploaded. */
  compose(sessionId: string, row: Row): Promise<QueuedPrompt>;
  log: RunnerLog;
}

export class HostedSession<Row extends OutboxRow = OutboxRow> {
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
  private hasWakeup = false;
  /** Prompts that turns started with. */
  private readonly begun = new Set<string>();
  private readonly answers = new Map<string, AskAnswer | null>();
  /** Entries that arrived and are not in the transcript yet. */
  private readonly arrived = new Map<number, LogEntry>();
  /** The host's copy of what the user can change of the session. */
  private known: SessionPatch = {};
  /** A prompt is on its way to the runner. preparing: the session is brought up for it. */
  private handing: { controller: AbortController; preparing: boolean } | null = null;
  private toldUnreachable = false;
  /** What the user was last told. */
  private readonly shown = { status: 'idle' as HostedStatus, asks: new Map<string, Ask>() };
  private showing: Promise<void> = Promise.resolve();
  private importing: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  private closed = false;

  constructor(readonly sessionId: string, readonly runnerId: string, private readonly deps: HostedSessionDeps<Row>) {}

  /** The runner or this computer has something to do for it. */
  get isBusy(): boolean {
    return this.current() !== 'idle';
  }

  // ---------- from the host ----------

  /** On every connection, before anything else of the session arrives. Null: the host does not have it. */
  attach(summary: HostedSummary | null): void {
    this.toldUnreachable = false;
    this.arrived.clear(); // read again, or sent again
    if (this.logId !== (summary?.logId ?? null)) this.position = null;
    this.logId = summary?.logId ?? null;
    this.last = this.noted = summary?.lastSeq ?? 0;
    this.status = summary?.status ?? 'idle';
    this.asks = new Map(summary?.asks.map((ask) => [ask.askId, ask]));
    this.queue = summary?.queue ?? [];
    this.hasWakeup = !!summary?.wakeup;
    if (summary?.promptId) this.begun.add(summary.promptId);
    if (this.status === 'running') this.deps.screen.starting(this.sessionId);
    this.known = {};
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
      if (body.kind === 'message') messages.push({ ...body.message, at: entry.at });
      else if (body.kind === 'session' && !body.commandId) patch = merge(patch ?? {}, body.patch);
      else if (body.kind === 'wakeup') wakeup = body.wakeup;
      else if (body.kind === 'desktop') tasks.push({ task: body.task, seq: entry.seq });
      else if (body.kind === 'status') {
        if (body.promptId) started.push(body.promptId);
        if (body.end) ends.push(body.end);
      }
    }
    if (patch) {
      this.known = merge(this.known, patch);
      await screen.patched(sessionId, patch);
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
    if (body.kind === 'status' && body.promptId) this.begun.add(body.promptId);
    if (body.kind === 'answered') this.answers.set(body.askId, body.answer);
    if (seq <= this.noted) return; // older than the host's summary
    this.noted = seq;
    if (body.kind === 'status') this.status = body.status;
    else if (body.kind === 'queue') this.queue = body.prompts.flatMap(({ promptId, own }) => (own ? [] : [promptId]));
    else if (body.kind === 'wakeup') this.hasWakeup = body.wakeup !== null;
    else if (body.kind === 'ask') this.asks.set(body.ask.askId, body.ask);
    else if (body.kind === 'answered') this.asks.delete(body.askId);
  }

  // ---------- what the user sees ----------

  private current(): HostedStatus {
    if (this.status !== 'idle') return this.status;
    return this.handing?.preparing || this.queue.length > 0 ? 'running' : 'idle';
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
    if (status !== shown.status || (status === 'idle' && ends.length > 0)) {
      shown.status = status;
      steps.push(() => screen.status(sessionId, status, ends.at(-1) ?? null));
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
    const { sessionId, queue, deps: { link } } = this;
    const promptIds = rows.map(({ id }) => id).filter((id) => queue.includes(id));
    if (!link.isConnected || !this.logId || promptIds.join() === queue.join()) return;
    this.queue = promptIds;
    this.tell(link.command('session.queue', { sessionId, promptIds }), 'its queue');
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
      this.known = patch;
    } else {
      const { logId } = await unlessAborted(link.command('session.create', { session: { ...session, cwd, plugins } }), signal);
      this.logId = logId;
      this.position = null;
      this.last = this.noted = 0;
      this.known = changeable(session);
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

  /** The user's Stop. keepQueue: only the turn ends, and the next prompt runs. False when nothing was there to stop. */
  stop(keepQueue = false): boolean {
    const { sessionId, deps: { link } } = this;
    const busy = this.isBusy;
    if (!keepQueue) this.handing?.controller.abort();
    if (this.logId && (this.status !== 'idle' || (!keepQueue && (this.queue.length > 0 || this.hasWakeup || this.handing)))) {
      this.tell(link.command('session.stop', { sessionId, keepQueue }), 'the stop');
    }
    return busy;
  }

  /** The runner closes the question when it has the answer. */
  answer(askId: string, answer: AskAnswer): void {
    this.tell(this.deps.link.command('session.answer', { sessionId: this.sessionId, askId, answer }), 'an answer');
  }

  /** Fails without a connection: the wakeup may be carried out before the runner hears of it. */
  async changeWakeup(action: HostMethods['session.wakeup']['params']['action']): Promise<void> {
    const { link } = this.deps;
    if (!await link.ready()) throw new Error(`The runner of this session cannot be reached now${link.problem ? ` (${link.problem})` : ''}.`);
    await link.command('session.wakeup', { sessionId: this.sessionId, action });
  }

  openAsk(askId: string): Ask | undefined {
    return this.asks.get(askId);
  }

  /** The user may have changed the session. A turn that starts later takes the change along. */
  async changed(): Promise<void> {
    if (!this.logId || this.status === 'idle' || this.closed) return;
    const { sessionId, deps: { link, describe } } = this;
    const patch = difference(this.known, changeable(await describe(sessionId)));
    if (Object.keys(patch).length === 0) return;
    this.known = merge(this.known, patch);
    this.tell(link.command('session.update', { sessionId, patch }), 'a change');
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

  private tell(command: Promise<unknown>, what: string): void {
    command.catch((error: Error) => {
      if (!this.closed) this.deps.log.warn(`[runner] session ${this.sessionId}: runner ${this.runnerId} did not take ${what}: ${error.message}`);
    });
  }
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

/** The parts of `now` that differ. */
function difference(known: SessionPatch, now: SessionPatch): SessionPatch {
  const { metadata, ...fields } = now;
  const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
  const patch: SessionPatch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value !== undefined && differs(value, known[key as keyof SessionPatch])));
  const changed = Object.entries(metadata ?? {}).filter(([key, value]) => differs(value, known.metadata?.[key]));
  return changed.length > 0 ? { ...patch, metadata: Object.fromEntries(changed) } : patch;
}
