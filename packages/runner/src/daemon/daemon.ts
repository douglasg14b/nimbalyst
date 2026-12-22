// Dispatches control server messages to the session store (RPCs) and the process
// manager (channels). Holds no state of its own.
import { noopLogger, type Logger } from '../log/logger.ts';
import { decodeDataFrame } from '../protocol/frames.ts';
import {
  STREAM_STDIN,
  type ControlToRunner,
  type RunnerRpcMethod,
  type RunnerToControl,
  type SessionCreateParams,
  type SessionInfo,
} from '../protocol/messages.ts';
import { takesEnv, TRANSFER_VERSION } from '../protocol/transfer.ts';
import { validateBaseId, validateSessionId, type SessionRecord, type SessionStore } from './containers.ts';
import { DaemonError, toRpcError } from './errors.ts';
import type { Inventory } from './inventory.ts';
import { DATA_OPS, type DataOp, type OpRunner } from './ops.ts';
import type { ProcessManager } from './processManager.ts';
import { validateRepoId, validateShas } from './transfer/store.ts';

export interface RunnerDaemonOptions {
  store: SessionStore;
  processes: ProcessManager;
  /** Channel ops and the mirror; without it every non-claude op is refused. */
  ops?: OpRunner;
  send: (msg: RunnerToControl) => void;
  name: string;
  daemonVersion: string;
  capacity?: () => Record<string, number>;
  /** A lifecycle step changed what the inventory would report. */
  changed?: () => void;
  /** An RPC started or finished (`activeRpcs` changed). */
  onActivity?: () => void;
  logger?: Logger;
}

type OpenMessage = Extract<ControlToRunner, { type: 'open' }>;

/** A channel id that fits the u32 of a binary data frame. */
export function isChannelId(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;
}

export class RunnerDaemon {
  private readonly opts: RunnerDaemonOptions;
  private readonly log: Logger;
  private inflight = 0;

  constructor(opts: RunnerDaemonOptions) {
    this.opts = opts;
    this.log = opts.logger ?? noopLogger;
  }

  /** RPCs being handled right now; the updater never restarts the daemon under one. */
  get activeRpcs(): number {
    return this.inflight;
  }

  hello(): RunnerToControl {
    return {
      type: 'hello',
      name: this.opts.name,
      daemonVersion: this.opts.daemonVersion,
      transferVersion: TRANSFER_VERSION,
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
      case 'welcome':
        return;
      default:
        this.log.warn(`ignored control server message type ${(msg as { type: string }).type}`, { type: (msg as { type: string }).type });
    }
  }

  /** What the control server is told on connect, every 60 s and after changes. */
  async inventory(): Promise<Inventory> {
    const { disk, sessions, store, bases } = await this.opts.store.inventory((sessionId) => this.opts.processes.list(sessionId).length);
    return { type: 'inventory', disk, sessions, ...(store ? { store } : {}), ...(bases ? { bases } : {}) };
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
      const op = msg.op ?? 'claude';
      if (op !== 'claude') {
        if (!DATA_OPS.includes(op as DataOp)) throw new DaemonError('bad_request', `unknown op ${String(op)}`);
        if (!this.opts.ops) throw new DaemonError('bad_request', `this runner does not support ${op}`);
        const opArgs = msg.opArgs && typeof msg.opArgs === 'object' ? msg.opArgs : {};
        const env = takesEnv(op) && msg.env && typeof msg.env === 'object' ? msg.env : {};
        const handle = this.opts.ops.start({ op: op as DataOp, sessionId, opArgs, env, target: this.opts.store.execTarget(sessionId) });
        this.opts.processes.spawnOp({ channelId, sessionId, op: op as DataOp, handle });
        return;
      }
      const args = msg.args ?? [];
      if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) throw new DaemonError('bad_request', 'args must be strings');
      const env = msg.env ?? {};
      if (typeof env !== 'object' || Array.isArray(env)) throw new DaemonError('bad_request', 'env must be an object');
      if (msg.cwd !== undefined && (typeof msg.cwd !== 'string' || !msg.cwd.startsWith('/'))) {
        throw new DaemonError('bad_request', 'cwd must be an absolute path');
      }
      const target = this.opts.store.execTarget(sessionId);
      if (!target) throw new DaemonError('not_found', `no running session ${sessionId}; call session.create first`);
      this.opts.processes.spawn({ channelId, sessionId, target, args, env, cwd: msg.cwd ?? target.workspaceDir });
    } catch (err) {
      const error = toRpcError(err);
      this.log.warn(`open on channel ${channelId} failed: ${error.code} ${error.message}`, { channelId, sessionId: msg.sessionId, code: error.code, err: error.message });
      this.opts.send({ type: 'open_failed', channelId, error });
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

  private async dispatch(method: RunnerRpcMethod, params: Record<string, unknown>): Promise<unknown> {
    const { store, processes } = this.opts;
    const changed = this.opts.changed ?? (() => {});
    switch (method) {
      case 'session.create': {
        const rec = await store.create(params as unknown as SessionCreateParams);
        changed();
        return {
          ...this.info(rec),
          ...(rec.freshWorkspace !== undefined ? { freshWorkspace: rec.freshWorkspace } : {}),
          ...(rec.fromBase ? { fromBase: rec.fromBase } : {}),
          ...(rec.timings && Object.keys(rec.timings).length ? { timings: rec.timings } : {}),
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
        await processes.killSession(sessionId);
        const stopped = await store.stop(sessionId);
        changed();
        return { stopped };
      }
      case 'session.slim': {
        const sessionId = validateSessionId(params.sessionId);
        if (processes.list(sessionId).length > 0) throw new DaemonError('bad_request', `session ${sessionId} has live processes; stop it first`);
        const freedBytes = await store.slim(sessionId);
        changed();
        return { freedBytes };
      }
      case 'session.purge': {
        const sessionId = validateSessionId(params.sessionId);
        await processes.killSession(sessionId);
        const freedBytes = await store.purge(sessionId);
        changed();
        return { freedBytes };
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
        await processes.killSession(sessionId);
        const destroyed = await store.destroy(sessionId);
        changed();
        return { destroyed };
      }
      case 'process.kill': {
        const { processId, signal, graceMs } = params;
        if (typeof processId !== 'string') throw new DaemonError('bad_request', 'processId is required');
        if (signal !== undefined && signal !== 'SIGTERM' && signal !== 'SIGKILL') throw new DaemonError('bad_request', 'signal must be SIGTERM or SIGKILL');
        if (graceMs !== undefined && (typeof graceMs !== 'number' || !(graceMs >= 0))) throw new DaemonError('bad_request', 'graceMs must be a non-negative number');
        return { killed: processes.kill(processId, signal, graceMs) };
      }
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
