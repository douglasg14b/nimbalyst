// Dispatches control server messages to the session store (RPCs), the process
// manager (channels) and the session saver, in the order a session's work needs:
// its processes end, its work is saved, then its VM may go.
import { randomUUID } from 'node:crypto';

import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { decodeDataFrame } from '../protocol/frames.ts';
import {
  PROTOCOL_VERSION,
  STREAM_STDIN,
  type ControlToRunner,
  type PrebuildConfig,
  type RpcError,
  type RunnerRpcMethod,
  type RunnerToControl,
  type SessionCreateParams,
  type SessionInfo,
  type SessionUsage,
} from '../protocol/messages.ts';
import type { PutHeadResult } from '../protocol/hostIpc.ts';
import { takesEnv } from '../protocol/transfer.ts';
import { validateBaseId, validateSessionId, type SessionRecord, type SessionStore } from './containers.ts';
import { DaemonError, toRpcError } from './errors.ts';
import type { Inventory } from './inventory.ts';
import { DATA_OPS, runsInSession, type DataOp, type OpRunner } from './ops.ts';
import type { ExecTarget } from './exec.ts';
import type { LocalClient, ProcessManager } from './processManager.ts';
import type { TurnHost } from './turnHost.ts';
import { within, type SessionSaver } from './sessionSaver.ts';
import type { SaveFiles } from './transfer/saveFiles.ts';
import { validateRepoId, validateShas } from './transfer/store.ts';
import type { Updater } from './updater.ts';
import type { VmMemory } from './vmMemory.ts';

export interface RunnerDaemonOptions {
  store: SessionStore;
  processes: ProcessManager;
  saver: SessionSaver;
  saves: SaveFiles;
  /** Bytes of uploaded files, reported with the saves. */
  uploadBytes?: () => Promise<number>;
  /** Reads a running session's largest folders; without it session.usage has no answer. */
  readUsage?: (host: SessionRecord) => Promise<SessionUsage>;
  /** Repairs a session's read-only disks, if it has any and that is possible now. */
  repair?: (sessionId: string) => Promise<void>;
  /** The running sessions are paused because the storage is almost full. */
  pausedForSpace?: () => boolean;
  /** The session VMs' memory, one by one and together. */
  memory?: Pick<VmMemory, 'session' | 'total'>;
  /** The updater beside this daemon; without it runner.update is refused. */
  updater?: Pick<Updater, 'start' | 'status'>;
  /** Channel ops and the mirror; without it every non-claude op is refused. */
  ops?: OpRunner;
  /** Drives the hosted sessions; without it a desktop drives them all. */
  host?: Pick<TurnHost, 'openClient' | 'gone' | 'park' | 'stopTurns' | 'exit'>;
  /** false: it was dropped, the control server is not connected. */
  send: (msg: RunnerToControl) => boolean | void;
  name: string;
  daemonVersion: string;
  capacity?: () => Record<string, number>;
  /** A lifecycle step changed what the inventory would report. */
  changed?: () => void;
  /** An RPC started or finished (`activeRpcs` changed). */
  onActivity?: () => void;
  /** Limits of stop(), see STOP_REPORT_MS and STOP_END_MS. */
  stopReportMs?: number;
  stopEndMs?: number;
  logger?: Logger;
}

/** How long a stop waits for the inventory that names the interrupted turns. */
const STOP_REPORT_MS = 10_000;
/** How long a stop then waits for the turns to end and be saved. Together less than TimeoutStopSec in install-runner.sh. */
const STOP_END_MS = 3 * 60_000;
/** What is still answered while the daemon stops: it starts nothing that the exit would cut off. */
const ANSWERED_WHILE_STOPPING: readonly RunnerRpcMethod[] = [
  'session.get', 'session.list', 'session.usage', 'session.ports', 'session.saveCopied', 'blob.have', 'git.mirrorHas', 'process.kill', 'runner.update',
];

/** For the skill dependencies of a prebuild: nobody waits for it, and every clone would otherwise install them itself. */
const PREBUILD_INSTALL_SECONDS = 10 * 60;
/** When a prebuild's session.create stops installing: the control server gives the whole call 30 minutes. */
const PREBUILD_CREATE_MS = 25 * 60_000;

/** How long a VM that was brought up for a turn of the host waits for that turn. */
const TURN_EXPECTED_MS = 60_000;
const CONTROL_AWAY: RpcError = { code: 'runner_offline', message: 'the runner has no connection to its control server' };

type OpenMessage = Extract<ControlToRunner, { type: 'open' }>;

/** A channel id that fits the u32 of a binary data frame. */
export function isChannelId(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;
}

export class RunnerDaemon {
  private readonly opts: RunnerDaemonOptions;
  private readonly log: Logger;
  private inflight = 0;
  /** Sessions in which everything is being ended; see beforeVmEnds(). */
  private readonly ending = new Set<string>();
  /** The control server's answers to `ensure` that are awaited. */
  private readonly ensures = new Map<string, { sessionId: string; settle: (error?: RpcError) => void }>();
  /** Sessions whose VM the turn host was promised for a turn -> until when it has to start. */
  private readonly expected = new Map<string, number>();
  private stopping = false;

  constructor(opts: RunnerDaemonOptions) {
    this.opts = opts;
    this.log = opts.logger ?? noopLogger;
  }

  /** RPCs being handled right now; the updater waits for them, unless it was asked not to. */
  get activeRpcs(): number {
    return this.inflight;
  }

  /**
   * Ends the daemon's work before it exits. Nothing new starts from here on. The turns
   * that run are written down and reported first, so the desktop knows the reason when
   * they end; then they are ended and saved. The session VMs keep running.
   */
  async stop(): Promise<void> {
    const { processes, saver, stopReportMs = STOP_REPORT_MS, stopEndMs = STOP_END_MS } = this.opts;
    this.stopping = true;
    // First of all: a turn that ends while its host does not know why would look like a failed one.
    await this.opts.host?.stopTurns();
    for (const sessionId of processes.midTurn()) saver.interrupted(sessionId);
    const reported = this.inventory(true).then(this.opts.send).catch((err) => this.log.error(`the last inventory failed: ${errorMessage(err)}`, { err: errorMessage(err) }));
    if (!(await within(reported, stopReportMs))) this.log.warn('stopping without the last inventory: it takes too long');
    const sessions = new Set([...processes.list().map((p) => p.sessionId), ...saver.saving]);
    const ended = Promise.all([...sessions].map((sessionId) => this.beforeVmEnds(sessionId, async () => {
      await processes.killSession(sessionId);
      await saver.settled(sessionId);
    })));
    if (!(await within(ended, stopEndMs))) this.log.warn(`stopping before every turn was saved: ${saver.saving.join(', ')}`);
    await this.opts.host?.exit();
  }

  hello(): RunnerToControl {
    return {
      type: 'hello',
      name: this.opts.name,
      daemonVersion: this.opts.daemonVersion,
      protocolVersion: PROTOCOL_VERSION,
      capacity: this.opts.capacity?.(),
      processes: this.opts.processes.list(),
    };
  }

  handleMessage(msg: ControlToRunner): void {
    switch (msg.type) {
      case 'rpc':
        void this.handleRpc(msg.id, msg.method, msg.params);
        return;
      case 'open':
        this.handleOpen(msg);
        return;
      case 'eof':
      case 'detach':
        // No reply type exists for these, so an invalid channel id is dropped.
        if (!isChannelId(msg.channelId)) {
          this.log.warn(`dropped ${msg.type} with invalid channelId ${String(msg.channelId)}`, { type: msg.type, channelId: String(msg.channelId) });
          return;
        }
        if (msg.type === 'eof') this.opts.processes.eof(msg.channelId);
        else this.opts.processes.detach(msg.channelId);
        return;
      case 'ensured':
        this.ensures.get(msg.id)?.settle(msg.error);
        return;
      case 'welcome':
        return;
      default:
        this.log.warn(`ignored control server message type ${(msg as { type: string }).type}`, { type: (msg as { type: string }).type });
    }
  }

  /** A session that must not be paused now: it has to run to its end, or for its save. */
  mustRun(sessionId: string): boolean {
    return this.ending.has(sessionId) || this.opts.saver.isSaving(sessionId);
  }

  /**
   * What the control server is told on connect, every 60 s and after changes.
   * It also finds the VMs that ended by themselves, and ends their processes.
   * quick: with the sizes as last measured.
   */
  async inventory(quick = false): Promise<Inventory> {
    const { processes, saver, saves } = this.opts;
    const asOf = Date.now();
    const { disk, sessions, store, bases, system } = await this.opts.store.inventory(quick);
    const uploads = (await this.opts.uploadBytes?.()) ?? 0;
    const update = this.opts.updater?.status();
    const memory = this.opts.memory?.total();
    // No await from here on: an inventory that says `restarting` also names the interrupted turns.
    const running = new Set(sessions.filter((s) => s.hostState === 'running').map((s) => s.sessionId));
    processes.endLost((sessionId) => running.has(sessionId), asOf);
    saver.endLost((sessionId) => running.has(sessionId) || this.opts.store.host(sessionId) !== null);
    return {
      type: 'inventory',
      disk,
      sessions: saver.inventory(sessions.map((s) => {
        const leftovers = processes.leftovers(s.sessionId);
        const vm = this.opts.memory?.session(s.sessionId);
        return { ...s, processes: processes.list(s.sessionId).length, ...(leftovers.length ? { leftovers } : {}), ...(vm ? { memory: vm } : {}) };
      })),
      ...(store ? { store } : {}),
      ...(bases ? { bases } : {}),
      ...(system ? { system: { ...system, saves: saves.bytes() + uploads } } : {}),
      ...(this.opts.pausedForSpace?.() ? { pausedForSpace: true } : {}),
      ...(update ? { update } : {}),
      ...(memory ? { memory } : {}),
      ...(this.stopping ? { restarting: true } : {}),
    };
  }

  /** Binary frames from the control server carry client stdin; anything else is dropped. */
  handleBinary(frame: Buffer): void {
    const decoded = decodeDataFrame(frame);
    if (!decoded || decoded.stream !== STREAM_STDIN) return;
    this.opts.processes.stdin(decoded.channelId, decoded.payload);
  }

  /** The control server connection is gone: keep every process, buffer its output. */
  handleDisconnect(): void {
    this.opts.processes.detachAll();
    for (const { settle } of [...this.ensures.values()]) settle(CONTROL_AWAY);
  }

  private handleOpen(msg: OpenMessage): void {
    const { channelId } = msg;
    try {
      // A channel id that cannot be framed would throw later, inside a stdout listener.
      if (!isChannelId(channelId)) throw new DaemonError('bad_request', 'channelId must be an integer in 0..0xffffffff');
      const sessionId = validateSessionId(msg.sessionId);
      if (msg.attachProcessId !== undefined) {
        if (typeof msg.attachProcessId !== 'string') throw new DaemonError('bad_request', 'invalid attachProcessId');
        this.opts.processes.attach(channelId, msg.attachProcessId, sessionId, msg.resumeFromOffset);
        return;
      }
      this.assertNotStopping();
      const op = msg.op ?? 'claude';
      if (op === 'host') {
        if (!this.opts.host) throw new DaemonError('bad_request', 'this runner has no turn host');
        this.opts.processes.spawnOp({ channelId, sessionId, op, handle: this.opts.host.openClient() });
        return;
      }
      if (runsInSession(op)) this.assertNotPaused(sessionId);
      if (op !== 'claude') {
        if (!DATA_OPS.includes(op as DataOp)) throw new DaemonError('bad_request', `unknown op ${String(op)}`);
        if (!this.opts.ops) throw new DaemonError('bad_request', `this runner does not support ${op}`);
        const opArgs = msg.opArgs && typeof msg.opArgs === 'object' ? msg.opArgs : {};
        const env = takesEnv(op) && msg.env && typeof msg.env === 'object' ? msg.env : {};
        const handle = this.opts.ops.start({ op: op as DataOp, sessionId, opArgs, env, target: this.opts.store.execTarget(sessionId) });
        this.opts.processes.spawnOp({ channelId, sessionId, op: op as DataOp, handle });
        return;
      }
      if (this.opts.saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is driven by the runner's turn host`);
      if (msg.turn !== undefined && !Number.isSafeInteger(msg.turn)) throw new DaemonError('bad_request', 'turn must be an integer');
      const have = validateShas(msg.have, 'have');
      this.opts.processes.spawn({ channelId, ...this.claudeSpec(sessionId, msg) });
      this.opts.saver.started(sessionId, msg.turn, have);
    } catch (err) {
      const error = toRpcError(err);
      this.log.warn(`open on channel ${channelId} failed: ${error.code} ${error.message}`, { channelId, sessionId: msg.sessionId, code: error.code, err: error.message });
      this.opts.send({ type: 'open_failed', channelId, error });
    }
  }

  private claudeSpec(sessionId: string, { args = [], env = {}, cwd }: { args?: unknown; env?: unknown; cwd?: unknown }): { sessionId: string; target: ExecTarget; args: string[]; env: Record<string, string>; cwd: string } {
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) throw new DaemonError('bad_request', 'args must be strings');
    if (typeof env !== 'object' || env === null || Array.isArray(env)) throw new DaemonError('bad_request', 'env must be an object');
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.startsWith('/'))) throw new DaemonError('bad_request', 'cwd must be an absolute path');
    const target = this.opts.store.execTarget(sessionId);
    if (!target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.create first`);
    return { sessionId, target, args: args as string[], env: env as Record<string, string>, cwd: (cwd as string | undefined) ?? target.workspaceDir };
  }

  /** The turn host starts Claude in a session it drives. The runner counts the turn, and says so before the inventory does. */
  startHosted(request: { processId: string; sessionId: string; args: string[]; env: Record<string, string>; cwd?: string }, client: LocalClient): void {
    this.assertNotStopping();
    const { saver, processes, send } = this.opts;
    const sessionId = validateSessionId(request.sessionId);
    if (!saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    if (processes.hasClaude(sessionId)) throw new DaemonError('bad_request', `Claude is running in session ${sessionId}`);
    this.assertNotPaused(sessionId);
    const spec = this.claudeSpec(sessionId, request);
    this.expected.delete(sessionId);
    let turn = 0;
    processes.spawnLocal({
      ...spec,
      processId: request.processId,
      client: {
        stdout: client.stdout,
        stderr: client.stderr,
        exit: (status) => {
          send({ type: 'turn', sessionId, turn, state: 'ended' });
          client.exit(status);
        },
      },
    });
    turn = saver.started(sessionId, undefined, []);
    send({ type: 'turn', sessionId, turn, state: 'started' });
  }

  /**
   * The VM of a session the turn host drives is up for its next turn, and is not stopped as
   * idle before that turn starts. One that is not up is the control server's to start: it
   * knows what else needs the runner's memory. `runner_offline` when it cannot be asked now.
   * Resolves with the folder of the checkout.
   */
  async ensureHosted(rawSessionId: string, waitingSince: string): Promise<string> {
    this.assertNotStopping();
    const sessionId = validateSessionId(rawSessionId);
    if (!this.opts.saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    this.assertNotPaused(sessionId);
    const { from, turn, config } = this.opts.saver.state(sessionId)!;
    if (!this.opts.store.execTarget(sessionId) || this.ending.has(sessionId)) {
      const error = await new Promise<RpcError | undefined>((resolve) => {
        const id = randomUUID();
        this.ensures.set(id, { sessionId, settle: (failed) => {
          this.ensures.delete(id);
          resolve(failed);
        } });
        if (this.opts.send({ type: 'ensure', id, sessionId, waitingSince, ...(from ? { from } : {}) }) === false) this.ensures.get(id)!.settle(CONTROL_AWAY);
      });
      if (error) throw new DaemonError(error.code, error.message);
    }
    this.expected.set(sessionId, Date.now() + TURN_EXPECTED_MS);
    const target = this.hostedTarget(sessionId);
    // A desktop gives a session its config with every start; nobody has given this one any.
    if (from && turn === 0 && config && this.opts.ops) {
      await this.opts.ops.applyStoredConfig(target, sessionId, config);
      this.expected.set(sessionId, Date.now() + TURN_EXPECTED_MS);
    }
    return target.workspaceDir;
  }

  /** The turn host makes a session of its own, for another one it drives. Its VM comes with its first turn. */
  makeHosted(rawSessionId: string, from: { sessionId: string; branch: string }): void {
    this.opts.saver.made(validateSessionId(rawSessionId), { sessionId: validateSessionId(from.sessionId), branch: from.branch });
  }

  /** Puts the commit the session's checkout is at into the runner's store, as `branch`. */
  putHead(rawSessionId: string, branch: string): Promise<PutHeadResult> {
    const { commits, host, sessionId, repoId } = this.checkout(rawSessionId);
    return commits.put(host, sessionId, repoId, branch);
  }

  /** Gets a branch out of the runner's store into the session's checkout. */
  fetchBranch(rawSessionId: string, branch: string): Promise<void> {
    const { commits, host, repoId } = this.checkout(rawSessionId);
    return commits.fetch(host, repoId, branch);
  }

  private checkout(rawSessionId: string) {
    const { hostId, workspaceDir } = this.hostedTarget(rawSessionId);
    const sessionId = validateSessionId(rawSessionId);
    const repoId = this.opts.saver.state(sessionId)?.repoId;
    if (!repoId || !this.opts.ops) throw new DaemonError('bad_request', 'the session has no repository');
    return { commits: this.opts.ops.commits, host: { hostId, workspaceDir }, sessionId, repoId };
  }

  /** The turn that waits for the VM was stopped. */
  cancelEnsure(sessionId: string): void {
    this.expected.delete(sessionId);
    if ([...this.ensures.values()].some((ensure) => ensure.sessionId === sessionId)) this.opts.send({ type: 'cancel_ensure', sessionId });
  }

  /** What the turn host has ahead with a session; the inventory tells the control server. */
  planned(sessionId: string, ahead: boolean, waitingSince: number | undefined): void {
    this.opts.saver.planned(sessionId, ahead, waitingSince);
  }

  /** Where a command of the turn host runs in a session it drives. */
  hostedTarget(rawSessionId: string): ExecTarget {
    this.assertNotStopping();
    const sessionId = validateSessionId(rawSessionId);
    if (!this.opts.saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    this.assertNotPaused(sessionId);
    return this.claudeSpec(sessionId, {}).target;
  }

  /** The turn host takes the session over, once no desktop runs Claude in it. */
  claim(rawSessionId: string): void {
    const sessionId = validateSessionId(rawSessionId);
    const { saver, processes } = this.opts;
    if (!saver.isHosted(sessionId) && processes.hasClaude(sessionId)) throw new DaemonError('bad_request', `Claude is running in session ${sessionId}`);
    saver.claim(sessionId);
    this.opts.changed?.();
  }

  private assertNotPaused(sessionId: string): void {
    if (this.opts.store.paused().includes(sessionId)) {
      throw new DaemonError('runner_full', "the runner's session storage is almost full; its sessions are paused until there is space");
    }
  }

  private async handleRpc(id: string, method: RunnerRpcMethod, params: unknown): Promise<void> {
    this.inflight++;
    this.opts.onActivity?.();
    try {
      const result = await this.dispatch(method, (params ?? {}) as Record<string, unknown>);
      this.opts.send({ type: 'rpc_result', id, ok: true, result });
    } catch (err) {
      const error = toRpcError(err);
      if (error.code === 'internal') this.log.error(`rpc ${method} failed: ${error.message}`, { method, err: error.message });
      this.opts.send({ type: 'rpc_result', id, ok: false, error });
    } finally {
      this.inflight--;
      this.opts.onActivity?.();
    }
  }

  private assertNotStopping(): void {
    if (this.stopping) throw new DaemonError('restarting', 'the runner is restarting; try again in a moment');
  }

  /**
   * Runs `end`, which ends everything in the session's VM, and mostly the VM too. A paused
   * VM resumes for it: its processes cannot be told to end, nor its work be saved, while it is frozen.
   */
  private async beforeVmEnds<T>(sessionId: string, end: () => Promise<T>): Promise<T> {
    const { store, processes } = this.opts;
    this.ending.add(sessionId);
    try {
      if (store.paused().includes(sessionId)) await store.start(sessionId).catch((err) => this.log.warn(`resuming session ${sessionId}: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) }));
      const out = await end();
      processes.endLost((id) => id !== sessionId);
      return out;
    } finally {
      this.ending.delete(sessionId);
    }
  }

  /** Reads the session's largest folders and remembers them for when it is stopped. */
  private async usage(sessionId: string): Promise<SessionUsage | undefined> {
    const { store, saves, readUsage } = this.opts;
    const host = store.host(sessionId);
    if (host && readUsage) {
      try {
        const usage = await readUsage(host);
        saves.update(sessionId, (state) => (state.usage = usage));
      } catch (err) {
        this.log.warn(`reading the folder sizes of session ${sessionId}: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
      }
    }
    return saves.get(sessionId)?.usage;
  }

  /**
   * Puts the Claude config into a prebuild's builder; resolves with the milliseconds
   * it took. A base is worth having without it, so a failure is only logged.
   */
  private async prebuildConfig(sessionId: string, config: PrebuildConfig, createStarted: number): Promise<number> {
    const started = Date.now();
    try {
      const target = this.opts.store.execTarget(sessionId);
      if (!target || !this.opts.ops) throw new Error('the session is not running');
      const left = Math.floor((createStarted + PREBUILD_CREATE_MS - started) / 1000);
      const problems = await this.opts.ops.prebuildConfig(target, config, Math.min(PREBUILD_INSTALL_SECONDS, Math.max(0, left)));
      if (problems.length > 0) this.log.warn(`prebuild ${sessionId}: parts of the Claude config are left to its clones: ${problems.join('; ')}`, { sessionId });
    } catch (err) {
      this.log.warn(`prebuild ${sessionId} goes on without the Claude config: ${errorMessage(err)}`, { sessionId, err: errorMessage(err) });
    }
    return Date.now() - started;
  }

  private async dispatch(method: RunnerRpcMethod, params: Record<string, unknown>): Promise<unknown> {
    const { store, processes, saver } = this.opts;
    const changed = this.opts.changed ?? (() => {});
    if (!ANSWERED_WHILE_STOPPING.includes(method)) this.assertNotStopping();
    switch (method) {
      case 'session.create': {
        const create = params as unknown as SessionCreateParams;
        const started = Date.now();
        await this.opts.repair?.(validateSessionId(create.sessionId));
        const rec = await store.create(create);
        saver.created(rec.sessionId, create.setup?.repo, Number.isSafeInteger(create.turn) ? create.turn : 0);
        const timings = { ...rec.timings };
        if (create.config) timings.claude_config = await this.prebuildConfig(rec.sessionId, create.config, started);
        changed();
        return {
          ...this.info(rec),
          ...(rec.freshWorkspace !== undefined ? { freshWorkspace: rec.freshWorkspace } : {}),
          ...(rec.fromBase ? { fromBase: rec.fromBase } : {}),
          ...(Object.keys(timings).length ? { timings } : {}),
          ...(rec.featuresMissing?.length ? { featuresMissing: rec.featuresMissing } : {}),
          ...(rec.featuresFailed ? { featuresFailed: rec.featuresFailed } : {}),
        };
      }
      case 'base.snapshot': {
        const sessionId = validateSessionId(params.sessionId);
        const baseId = validateBaseId(params.baseId);
        if (processes.list(sessionId).length > 0) throw new DaemonError('bad_request', `session ${sessionId} has live processes; stop it first`);
        const out = await store.snapshot(sessionId, baseId);
        changed();
        return out;
      }
      case 'base.delete': {
        const freedBytes = await store.deleteBase(validateBaseId(params.baseId));
        changed();
        return { freedBytes };
      }
      case 'session.stop': {
        const sessionId = validateSessionId(params.sessionId);
        if ((this.expected.get(sessionId) ?? 0) > Date.now()) throw new DaemonError('bad_request', `a turn is about to start in session ${sessionId}`);
        const stopped = await this.beforeVmEnds(sessionId, async () => {
          await processes.killSession(sessionId);
          await Promise.all([saver.settled(sessionId), this.usage(sessionId)]);
          return store.stop(sessionId);
        });
        changed();
        return { stopped };
      }
      case 'session.slim': {
        const sessionId = validateSessionId(params.sessionId);
        if (processes.list(sessionId).length > 0) throw new DaemonError('bad_request', `session ${sessionId} has live processes; stop it first`);
        await saver.settled(sessionId);
        const freedBytes = await store.slim(sessionId);
        changed();
        return { freedBytes };
      }
      case 'session.purge': {
        const sessionId = validateSessionId(params.sessionId);
        const evicted = params.keepSave === true;
        const freedBytes = await this.beforeVmEnds(sessionId, () =>
          saver.purge(sessionId, evicted, () => processes.killSession(sessionId), () => store.purge(sessionId)));
        if (!evicted) this.opts.host?.gone(sessionId);
        changed();
        return { freedBytes };
      }
      case 'session.park': {
        const sessionId = validateSessionId(params.sessionId);
        const parked = await this.opts.host?.park(sessionId) ?? false;
        if (parked) {
          await saver.settled(sessionId);
          // Before the reply: the control server decides with it whether the VM can stop.
          this.opts.send(await this.inventory(true));
        }
        return { parked };
      }
      case 'session.save':
        return { save: await saver.save(validateSessionId(params.sessionId), params.turn, params.have, params.full === true) };
      case 'session.saveCopied':
        return { dropped: saver.copied(validateSessionId(params.sessionId), params.saveId) };
      case 'session.usage': {
        const sessionId = validateSessionId(params.sessionId);
        const usage = await this.usage(sessionId);
        if (!usage) throw new DaemonError('not_found', `the folder sizes of session ${sessionId} were never read`);
        return usage;
      }
      case 'blob.have': {
        if (!this.opts.ops) throw new DaemonError('bad_request', 'this runner does not support blob.have');
        return { bytes: await this.opts.ops.blobHas(params.blobId) };
      }
      case 'git.mirrorHas': {
        if (!this.opts.ops) throw new DaemonError('bad_request', 'this runner has no repo mirrors');
        const repoId = validateRepoId(params.repoId);
        return { missing: await this.opts.ops.mirrorHas(repoId, validateShas(params.shas, 'shas')) };
      }
      case 'session.ports': {
        const sessionId = validateSessionId(params.sessionId);
        if (!this.opts.ops) throw new DaemonError('bad_request', 'this runner does not support session.ports');
        const target = store.execTarget(sessionId);
        if (!target) throw new DaemonError('not_found', `no running session ${sessionId}`);
        return { ports: await this.opts.ops.listPorts(target) };
      }
      case 'session.get': {
        const rec = await store.get(validateSessionId(params.sessionId));
        return rec ? this.info(rec) : null;
      }
      case 'session.list':
        return (await store.list()).map(rec => this.info(rec));
      case 'session.destroy': {
        const sessionId = validateSessionId(params.sessionId);
        const destroyed = await this.beforeVmEnds(sessionId, async () => {
          await processes.killSession(sessionId);
          await saver.settled(sessionId);
          return store.destroy(sessionId);
        });
        changed();
        return { destroyed };
      }
      case 'process.kill': {
        const { processId, signal, graceMs, ifUnattachedMs } = params;
        if (typeof processId !== 'string') throw new DaemonError('bad_request', 'processId is required');
        if (signal !== undefined && signal !== 'SIGTERM' && signal !== 'SIGKILL') throw new DaemonError('bad_request', 'signal must be SIGTERM or SIGKILL');
        if (graceMs !== undefined && (typeof graceMs !== 'number' || !(graceMs >= 0))) throw new DaemonError('bad_request', 'graceMs must be a non-negative number');
        if (ifUnattachedMs !== undefined) {
          if (typeof ifUnattachedMs !== 'number') throw new DaemonError('bad_request', 'ifUnattachedMs must be a number');
          // Someone may have come back to it since the inventory that asked for this.
          const unattachedMs = processes.leftovers().find((p) => p.processId === processId)?.unattachedMs;
          if (unattachedMs === undefined || unattachedMs < ifUnattachedMs) return { killed: false };
        }
        return { killed: processes.kill(processId, signal, graceMs) };
      }
      case 'runner.update':
        if (!this.opts.updater) throw new DaemonError('bad_request', 'this runner has no updater');
        await this.opts.updater.start(params.force === true);
        return { started: true };
      default:
        throw new DaemonError('bad_request', `unknown method ${String(method)}`);
    }
  }

  private info(rec: SessionRecord): SessionInfo {
    return {
      sessionId: rec.sessionId,
      containerId: rec.containerId,
      workspaceDir: rec.workspaceDir,
      state: rec.state,
      processes: this.opts.processes.list(rec.sessionId),
    };
  }
}
