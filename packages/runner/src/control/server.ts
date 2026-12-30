// The control server: the only endpoint desktops and runner daemons connect to.
// It authenticates peers, keeps a registry of runners, forwards RPCs and forwards
// byte channels by channel id, buffering nothing beyond socket buffers. Since
// revision 3 it also holds the persistent record and decides session lifecycle
// (lifecycle.ts, policy.ts). Behavior: packages/runner/README.md.
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type PerMessageDeflateOptions, type RawData } from 'ws';
import { errorMessage, noopLogger, type Logger } from '../log/logger.ts';
import { MetricsRegistry, OtlpMetricsExporter } from '../log/metrics.ts';
import { parseControl, peekChannelId, toBuffer } from '../protocol/frames.ts';
import {
  CHANNEL_OPS,
  PROTOCOL_VERSION,
  type ChannelOp,
  type ClientToControl,
  type ControlSessionState,
  type ControlToClient,
  type ControlToRunner,
  type ProcessInfo,
  type RpcError,
  type RunnerInfo,
  type RunnerRpcMethod,
  type RunnerToControl,
} from '../protocol/messages.ts';
import { isPackedOp } from '../protocol/transfer.ts';
import { ControlError, Lifecycle, toControlError, type RunnerLink } from './lifecycle.ts';
import { ControlMetrics } from './metrics.ts';
import { OPERATION_KINDS, OPERATION_OUTCOMES, parseSince, summarizeOperations } from './operations.ts';
import { ControlStore } from './store.ts';

/**
 * Compression for desktop connections (docs/TRANSFER.md): a desktop may be on a
 * slow link, and what it sends and gets is mostly JSON. The context is kept between
 * messages, so even small ones shrink. Runner connections are not compressed.
 */
const DESKTOP_COMPRESSION: PerMessageDeflateOptions = { serverNoContextTakeover: false, clientNoContextTakeover: false };

export interface ControlServerConfig {
  /** 0 or omitted picks a free port. */
  port?: number;
  host?: string;
  /** PEM certificate and key: serve https/wss instead of http/ws (e.g. behind a proxy that skips verification). */
  tls?: { cert: string; key: string };
  clientTokens: string[];
  /** `budgetBytes` overrides `defaultBudgetBytes` for that runner. */
  runnerTokens: Record<string, { runnerId: string; budgetBytes?: number }>;
  /** SQLite file for runners, sessions and events. Omitted: in memory (lost on exit). */
  statePath?: string;
  /** Idle running sessions are stopped after this long. Default 15 min. */
  idleStopMs?: number;
  /** Stopped sessions idle this long lose their image storage (slim). Default 24 h; 0 disables. */
  slimAfterMs?: number;
  /** Policy tick interval. Default 30 s. 0 disables the timer (tests call tick themselves). */
  tickIntervalMs?: number;
  /** Eviction target as a fraction of the budget. Default 0.85. */
  lowWater?: number;
  /** Cleanup starts when more than this fraction of a runner's disk store is used. Default 0.8. */
  cleanupStart?: number;
  /** ...and stops once no more than this fraction is. Default 0.7. */
  cleanupStop?: number;
  /** How long session.ensure, or a prebuild, waits for cleanup to make room. Default 10 min. */
  spaceWaitMs?: number;
  /** Per-runner disk budget for session volumes. Default 48 GB. */
  defaultBudgetBytes?: number;
  /** session.create issued by session.ensure (and by prebuilds). Default 30 min. */
  createTimeoutMs?: number;
  /** Rev 4: a superseded base (a newer one of its repo is ready, and nothing used it since) not used for this long is deleted. Default 24 h. */
  baseUnusedTtlMs?: number;
  /** Rev 4: any base not used for this long, or not since it was built, is deleted. Default 7 days. */
  baseIdleTtlMs?: number;
  /** Rev 4: fraction of a runner's disk store kept free (admission and budget). Default 0.1. */
  storeFloor?: number;
  /** WebSocket ping interval. Default 15 s. */
  pingIntervalMs?: number;
  /** A peer that sent nothing (no pong, no message) for this long is dropped. Default 45 s. */
  deadPeerMs?: number;
  /** An unanswered RPC fails with `timeout` after this long. Default 120 s. */
  rpcTimeoutMs?: number;
  /** OTLP/HTTP metrics export (README "Metrics"); omitted: no metrics. */
  metrics?: ControlMetricsConfig;
  logger?: Logger;
}

export interface ControlMetricsConfig {
  /** Full OTLP/HTTP metrics endpoint, e.g. https://logs.example.com/api/default/v1/metrics. */
  url: string;
  /** Full Authorization header value; never logged. */
  authorization?: string;
  /** Export interval. Default 60 s. */
  intervalMs?: number;
  /** Resource attributes besides service.name (service.version, host.name). */
  resource?: Record<string, string>;
  /** Tests substitute a fetch. */
  fetch?: typeof fetch;
}

export interface ControlServerHandle {
  port: number;
  /** The lifecycle authority; tests drive `tick()` directly. */
  lifecycle: Lifecycle;
  /** The metrics exporter, or null when metrics are off; tests call exportNow(). */
  metrics: OtlpMetricsExporter | null;
  close(): Promise<void>;
}

interface ClientPeer {
  role: 'client';
  ws: WebSocket;
  /** The connection under `ws`, for its byte counts. */
  socket: Socket;
  /** Last pong or inbound message. */
  lastHeardAt: number;
  closed: boolean;
  channels: Set<number>;
  rpcs: Set<string>;
}

interface RunnerPeer {
  role: 'runner';
  ws: WebSocket;
  runnerId: string;
  /** Last pong or inbound message. */
  lastHeardAt: number;
  closed: boolean;
  channels: Set<number>;
  rpcs: Set<string>;
}

type Peer = ClientPeer | RunnerPeer;

interface Channel {
  channelId: number;
  client: ClientPeer;
  runner: RunnerPeer;
  /** The client's `open` id; `opened` and `open_failed` are answered with it. */
  openId: string;
  /** Known once the runner answers `opened`. */
  processId: string | null;
  sessionId: string;
  op: ChannelOp;
  /** Payload bytes before compression, from the desktop and to it. */
  bytesUp: number;
  bytesDown: number;
}

type RpcReply = { ok: true; result: unknown } | { ok: false; error: RpcError };

interface PendingRpc {
  /** The client that asked, or none for an RPC the control server issued itself. */
  client: ClientPeer | null;
  runner: RunnerPeer;
  timer: NodeJS.Timeout;
  settle(reply: RpcReply): void;
}

interface RunnerRecord {
  info: RunnerInfo;
  /** Live processes as of the runner's last hello. */
  processes: ProcessInfo[];
}

type Identity = { role: 'client' } | { role: 'runner'; runnerId: string };

const MAX_CHANNEL_ID = 0xffffffff;

export async function startControlServer(config: ControlServerConfig): Promise<ControlServerHandle> {
  const pingIntervalMs = config.pingIntervalMs ?? 15_000;
  const deadPeerMs = config.deadPeerMs ?? 45_000;
  const rpcTimeoutMs = config.rpcTimeoutMs ?? 120_000;
  const log = config.logger ?? noopLogger;

  const identities = new Map<string, Identity>();
  for (const token of config.clientTokens) identities.set(token, { role: 'client' });
  for (const [token, { runnerId }] of Object.entries(config.runnerTokens)) identities.set(token, { role: 'runner', runnerId });

  const peers = new Set<Peer>();
  const clients = new Set<ClientPeer>();
  const runnerConns = new Map<string, RunnerPeer>();
  const registry = new Map<string, RunnerRecord>();
  const channels = new Map<number, Channel>();
  /** `${runnerId}\n${processId}` -> the channel currently attached to that process. */
  const processChannels = new Map<string, number>();
  const rpcs = new Map<string, PendingRpc>();
  let lastChannelId = 0;
  let lastRpcId = 0;

  const send = (ws: WebSocket, message: ControlToClient | ControlToRunner): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const processKey = (runnerId: string, processId: string): string => `${runnerId}\n${processId}`;

  const broadcastRunnerStatus = (runner: RunnerInfo): void => {
    for (const client of clients) send(client.ws, { type: 'runner_status', runner: { ...runner } });
  };

  const sendRpc = (runner: RunnerPeer, client: ClientPeer | null, method: RunnerRpcMethod, params: unknown, timeoutMs: number, settle: (reply: RpcReply) => void): void => {
    const controlId = `r${++lastRpcId}`;
    const timer = setTimeout(() => {
      const pending = finishRpc(controlId);
      pending?.settle({ ok: false, error: { code: 'timeout', message: `${method} timed out after ${timeoutMs} ms` } });
    }, timeoutMs);
    rpcs.set(controlId, { client, runner, timer, settle });
    client?.rpcs.add(controlId);
    runner.rpcs.add(controlId);
    send(runner.ws, { type: 'rpc', id: controlId, method, params });
  };

  const link: RunnerLink = {
    isOnline: (runnerId) => runnerConns.has(runnerId),
    call: (runnerId, method, params, timeoutMs) =>
      new Promise((resolve, reject) => {
        const runner = runnerConns.get(runnerId);
        if (!runner) {
          reject(new ControlError('runner_offline', `runner ${runnerId} is not connected`));
          return;
        }
        sendRpc(runner, null, method, params, timeoutMs, (reply) => {
          if (reply.ok) resolve(reply.result as never);
          else reject(new ControlError(reply.error.code, reply.error.message));
        });
      }),
    openChannels: (sessionId) => [...channels.values()].filter((channel) => channel.sessionId === sessionId).map((channel) => channel.op),
  };

  const budgets: Record<string, number> = {};
  for (const { runnerId, budgetBytes } of Object.values(config.runnerTokens)) {
    if (typeof budgetBytes === 'number' && budgetBytes > 0) budgets[runnerId] = budgetBytes;
  }
  const store = new ControlStore(config.statePath ?? ':memory:');
  let controlMetrics: ControlMetrics | null = null;
  const lifecycle = new Lifecycle({
    store,
    link,
    budgets,
    logger: log,
    onOperation: (op) => controlMetrics?.recordOperation(op),
    onMemoryRun: (run) => controlMetrics?.recordMemoryRun(run),
    onSaved: (session) => {
      for (const client of clients) send(client.ws, { type: 'session_saved', session });
    },
    onRestarting: (runnerId, restarting) => {
      const info = registry.get(runnerId)?.info;
      if (!info) return;
      info.restarting = restarting;
      broadcastRunnerStatus(info);
    },
    ...(config.idleStopMs !== undefined ? { idleStopMs: config.idleStopMs } : {}),
    ...(config.slimAfterMs !== undefined ? { slimAfterMs: config.slimAfterMs } : {}),
    ...(config.lowWater !== undefined ? { lowWater: config.lowWater } : {}),
    ...(config.defaultBudgetBytes !== undefined ? { defaultBudgetBytes: config.defaultBudgetBytes } : {}),
    ...(config.createTimeoutMs !== undefined ? { createTimeoutMs: config.createTimeoutMs } : {}),
    ...(config.baseUnusedTtlMs !== undefined ? { baseUnusedTtlMs: config.baseUnusedTtlMs } : {}),
    ...(config.baseIdleTtlMs !== undefined ? { baseIdleTtlMs: config.baseIdleTtlMs } : {}),
    ...(config.storeFloor !== undefined ? { storeFloor: config.storeFloor } : {}),
    ...(config.cleanupStart !== undefined ? { cleanupStart: config.cleanupStart } : {}),
    ...(config.cleanupStop !== undefined ? { cleanupStop: config.cleanupStop } : {}),
    ...(config.spaceWaitMs !== undefined ? { spaceWaitMs: config.spaceWaitMs } : {}),
  });
  lifecycle.start();

  let metricsExporter: OtlpMetricsExporter | null = null;
  if (config.metrics?.url) {
    const registry = new MetricsRegistry();
    controlMetrics = new ControlMetrics(registry, {
      runners: () => lifecycle.stateRunners(),
      sessions: () => lifecycle.stateSessions(),
      bases: () => lifecycle.stateBases(),
      clients: () => clients.size,
      channels: () => channels.size,
    });
    metricsExporter = new OtlpMetricsExporter({
      url: config.metrics.url,
      ...(config.metrics.authorization ? { authorization: config.metrics.authorization } : {}),
      resource: { ...config.metrics.resource, 'service.name': 'nimbalyst-control' },
      scopeName: 'nimbalyst-control',
      registry,
      intervalMs: config.metrics.intervalMs ?? 60_000,
      ...(config.metrics.fetch ? { fetch: config.metrics.fetch } : {}),
      onError: (msg, fields) => log.warn(msg, fields),
    });
    metricsExporter.start();
    log.info(`exporting metrics to ${config.metrics.url}`, { url: config.metrics.url, intervalMs: config.metrics.intervalMs ?? 60_000 });
  }

  /** `exitCode` is set when the runner reported the process's exit on this channel. */
  const removeChannel = (channel: Channel, exitCode?: number | null): void => {
    if (!channels.has(channel.channelId)) return;
    channels.delete(channel.channelId);
    channel.client.channels.delete(channel.channelId);
    channel.runner.channels.delete(channel.channelId);
    if (channel.processId !== null) {
      const key = processKey(channel.runner.runnerId, channel.processId);
      if (processChannels.get(key) === channel.channelId) processChannels.delete(key);
    }
    const { channelId, sessionId, op, bytesUp, bytesDown } = channel;
    log.info(`channel ${channelId} (${op}) closed: ${bytesUp} bytes from the desktop, ${bytesDown} to it`, { channelId, sessionId, op, bytesUp, bytesDown });
    lifecycle.channelClosed(sessionId, op, exitCode);
  };

  const finishRpc = (controlId: string): PendingRpc | undefined => {
    const pending = rpcs.get(controlId);
    if (!pending) return undefined;
    clearTimeout(pending.timer);
    rpcs.delete(controlId);
    pending.client?.rpcs.delete(controlId);
    pending.runner.rpcs.delete(controlId);
    return pending;
  };

  const failOpen = (client: ClientPeer, id: string, error: RpcError): void => {
    send(client.ws, { type: 'open_failed', id, error });
  };

  // ---------- client messages ----------

  const handleClientMessage = (client: ClientPeer, message: ClientToControl): void => {
    switch (message.type) {
      case 'list_runners': {
        if (typeof message.id !== 'string') return;
        const runners = [...registry.values()].map((record) => ({ ...record.info }));
        send(client.ws, { type: 'runners', id: message.id, runners });
        return;
      }
      case 'rpc': {
        if (typeof message.id !== 'string') return;
        if (typeof message.runnerId !== 'string' || typeof message.method !== 'string') {
          send(client.ws, { type: 'rpc_result', id: message.id, ok: false, error: { code: 'bad_request', message: 'rpc needs runnerId and method' } });
          return;
        }
        const runner = runnerConns.get(message.runnerId);
        if (!runner) {
          send(client.ws, { type: 'rpc_result', id: message.id, ok: false, error: { code: 'runner_offline', message: `runner ${message.runnerId} is not connected` } });
          return;
        }
        const clientId = message.id;
        sendRpc(runner, client, message.method, message.params, rpcTimeoutMs, (reply) => send(client.ws, { type: 'rpc_result', id: clientId, ...reply }));
        return;
      }
      case 'control_rpc': {
        if (typeof message.id !== 'string') return;
        const id = message.id;
        lifecycle.controlRpc(message.method, message.params).then(
          (result) => send(client.ws, { type: 'rpc_result', id, ok: true, result }),
          (err: unknown) => {
            const error = toControlError(err);
            if (error.code === 'internal') log.error(`${String(message.method)} failed: ${error.message}`, { method: String(message.method), err: error.message });
            send(client.ws, { type: 'rpc_result', id, ok: false, error: { code: error.code, message: error.message } });
          },
        );
        return;
      }
      case 'open': {
        if (typeof message.id !== 'string') return;
        if (
          typeof message.runnerId !== 'string' ||
          typeof message.sessionId !== 'string' ||
          !Array.isArray(message.args) ||
          !message.env ||
          typeof message.env !== 'object'
        ) {
          failOpen(client, message.id, { code: 'bad_request', message: 'open needs runnerId, sessionId, args and env' });
          return;
        }
        const op = message.op ?? 'claude';
        if (!CHANNEL_OPS.includes(op)) {
          failOpen(client, message.id, { code: 'bad_request', message: `unknown op ${String(op)}` });
          return;
        }
        const runner = runnerConns.get(message.runnerId);
        if (!runner) {
          failOpen(client, message.id, { code: 'runner_offline', message: `runner ${message.runnerId} is not connected` });
          return;
        }
        if (lastChannelId >= MAX_CHANNEL_ID) {
          failOpen(client, message.id, { code: 'internal', message: 'control server ran out of channel ids' });
          return;
        }
        const channelId = ++lastChannelId;
        // An attach carries no op; the channel is treated as claude traffic unless it said otherwise.
        channels.set(channelId, { channelId, client, runner, openId: message.id, processId: null, sessionId: message.sessionId, op, bytesUp: 0, bytesDown: 0 });
        client.channels.add(channelId);
        runner.channels.add(channelId);
        const open: Extract<ControlToRunner, { type: 'open' }> = {
          type: 'open',
          channelId,
          sessionId: message.sessionId,
          args: message.args,
          env: message.env,
        };
        if (message.op !== undefined) open.op = message.op;
        if (message.opArgs !== undefined) open.opArgs = message.opArgs;
        if (message.cwd !== undefined) open.cwd = message.cwd;
        if (message.attachProcessId !== undefined) open.attachProcessId = message.attachProcessId;
        if (message.resumeFromOffset !== undefined) open.resumeFromOffset = message.resumeFromOffset;
        // Reattaching goes on with the turn it was. turnAnswered() takes the new turn back when the runner refuses it.
        const started = op === 'claude' && message.attachProcessId === undefined ? lifecycle.turnStarting(channelId, runner.runnerId, message.sessionId) : null;
        if (started) {
          open.turn = started.turn;
          open.have = started.have;
        }
        send(runner.ws, open);
        return;
      }
      case 'eof': {
        const channel = channels.get(message.channelId);
        if (!channel || channel.client !== client) return;
        send(channel.runner.ws, { type: 'eof', channelId: channel.channelId });
        return;
      }
      case 'detach': {
        const channel = channels.get(message.channelId);
        if (!channel || channel.client !== client) return;
        send(channel.runner.ws, { type: 'detach', channelId: channel.channelId });
        removeChannel(channel);
        if (channel.processId !== null) {
          send(client.ws, { type: 'detached', channelId: channel.channelId, processId: channel.processId, reason: 'requested' });
        } else {
          failOpen(client, channel.openId, { code: 'bad_request', message: 'channel detached before it opened' });
        }
        return;
      }
      default:
        log.warn(`ignoring client message type ${(message as { type: string }).type}`, { type: (message as { type: string }).type });
    }
  };

  // ---------- runner messages ----------

  const handleRunnerMessage = (runner: RunnerPeer, message: RunnerToControl): void => {
    switch (message.type) {
      case 'hello': {
        const info: RunnerInfo = {
          runnerId: runner.runnerId,
          name: typeof message.name === 'string' ? message.name : runner.runnerId,
          online: true,
          lastSeenAt: new Date().toISOString(),
        };
        if (message.capacity) info.capacity = message.capacity;
        if (typeof message.daemonVersion === 'string') info.daemonVersion = message.daemonVersion;
        if (message.protocolVersion !== PROTOCOL_VERSION) info.outdated = true;
        registry.set(runner.runnerId, { info, processes: Array.isArray(message.processes) ? message.processes : [] });
        log.info(`runner ${runner.runnerId} hello (${info.name})`, { runnerId: runner.runnerId, runnerName: info.name, daemonVersion: info.daemonVersion, protocolVersion: message.protocolVersion });
        lifecycle.runnerOnline(runner.runnerId, info);
        broadcastRunnerStatus(info);
        return;
      }
      case 'inventory': {
        lifecycle.inventory(runner.runnerId, message);
        const info = registry.get(runner.runnerId)?.info;
        const paused = message.pausedForSpace === true;
        if (info && (info.pausedForSpace ?? false) !== paused) {
          info.pausedForSpace = paused;
          broadcastRunnerStatus(info);
        }
        return;
      }
      case 'save':
        lifecycle.saveReported(runner.runnerId, message);
        return;
      case 'turn':
        lifecycle.turnReported(runner.runnerId, message);
        return;
      case 'ensure': {
        const { id } = message;
        const reply = (error?: RpcError): void => send(runner.ws, { type: 'ensured', id, ...(error ? { error } : {}) });
        lifecycle.ensureForRunner(runner.runnerId, message.sessionId, message.waitingSince, message.from).then(() => reply(), (err: unknown) => {
          const { code, message: text } = toControlError(err);
          reply({ code, message: text });
        });
        return;
      }
      case 'cancel_ensure':
        lifecycle.cancelForRunner(runner.runnerId, message.sessionId);
        return;
      case 'event':
        lifecycle.runnerEvent(runner.runnerId, message);
        return;
      case 'rpc_result': {
        const pending = rpcs.get(message.id);
        if (!pending || pending.runner !== runner) return;
        finishRpc(message.id);
        pending.settle(message.ok ? { ok: true, result: message.result } : { ok: false, error: message.error });
        return;
      }
      case 'opened': {
        lifecycle.turnAnswered(runner.runnerId, message.channelId, true);
        const channel = channels.get(message.channelId);
        if (!channel || channel.runner !== runner || channel.processId !== null || typeof message.processId !== 'string') return;
        const key = processKey(runner.runnerId, message.processId);
        const previousId = processChannels.get(key);
        const previous = previousId === undefined ? undefined : channels.get(previousId);
        if (previous && previous !== channel) {
          // The runner has already rebound the process to the new channel; only the
          // previous client needs telling.
          removeChannel(previous);
          send(previous.client.ws, { type: 'detached', channelId: previous.channelId, processId: message.processId, reason: 'replaced' });
        }
        channel.processId = message.processId;
        processChannels.set(key, channel.channelId);
        lifecycle.channelTraffic(channel.sessionId, channel.op);
        send(channel.client.ws, {
          type: 'opened',
          id: channel.openId,
          channelId: channel.channelId,
          processId: message.processId,
          replayFromOffset: message.replayFromOffset,
          replayedBytes: message.replayedBytes,
          gap: message.gap,
        });
        return;
      }
      case 'open_failed': {
        // Also when the client is gone by now.
        lifecycle.turnAnswered(runner.runnerId, message.channelId, false);
        const channel = channels.get(message.channelId);
        if (!channel || channel.runner !== runner) return;
        removeChannel(channel);
        failOpen(channel.client, channel.openId, message.error);
        return;
      }
      case 'exit': {
        // A null channelId means no client was attached; there is no one to tell.
        if (message.channelId === null) return;
        const channel = channels.get(message.channelId);
        if (!channel || channel.runner !== runner) return;
        removeChannel(channel, typeof message.code === 'number' ? message.code : null);
        send(channel.client.ws, {
          type: 'exit',
          channelId: channel.channelId,
          processId: message.processId,
          code: message.code,
          signal: message.signal,
        });
        return;
      }
      default:
        log.warn(`ignoring runner ${runner.runnerId} message type ${(message as { type: string }).type}`, { runnerId: runner.runnerId, type: (message as { type: string }).type });
    }
  };

  // ---------- binary frames ----------

  const handleBinary = (peer: Peer, frame: Buffer): void => {
    const channelId = peekChannelId(frame);
    if (channelId === null) return;
    const channel = channels.get(channelId);
    if (!channel) return;
    const target = peer.role === 'client' ? (channel.client === peer ? channel.runner : null) : channel.runner === peer ? channel.client : null;
    if (!target) return;
    lifecycle.channelTraffic(channel.sessionId, channel.op);
    if (peer.role === 'client') channel.bytesUp += frame.length;
    else channel.bytesDown += frame.length;
    if (target.ws.readyState === WebSocket.OPEN) target.ws.send(frame, { binary: true, compress: !isPackedOp(channel.op) });
  };

  // ---------- disconnects ----------

  const dropClient = (client: ClientPeer): void => {
    if (client.closed) return;
    client.closed = true;
    peers.delete(client);
    clients.delete(client);
    for (const channelId of [...client.channels]) {
      const channel = channels.get(channelId);
      if (!channel) continue;
      removeChannel(channel);
      send(channel.runner.ws, { type: 'detach', channelId });
    }
    for (const controlId of [...client.rpcs]) finishRpc(controlId);
    const { bytesRead, bytesWritten } = client.socket;
    log.info(`client disconnected: ${bytesRead} bytes received from it on the wire, ${bytesWritten} sent`, { wireBytesUp: bytesRead, wireBytesDown: bytesWritten, compression: client.ws.extensions || 'none' });
  };

  const dropRunner = (runner: RunnerPeer): void => {
    if (runner.closed) return;
    runner.closed = true;
    peers.delete(runner);
    if (runnerConns.get(runner.runnerId) === runner) runnerConns.delete(runner.runnerId);
    for (const channelId of [...runner.channels]) {
      const channel = channels.get(channelId);
      if (!channel) continue;
      removeChannel(channel);
      if (channel.processId !== null) {
        send(channel.client.ws, { type: 'detached', channelId, processId: channel.processId, reason: 'runner_offline' });
      } else {
        failOpen(channel.client, channel.openId, { code: 'runner_offline', message: `runner ${runner.runnerId} disconnected` });
      }
    }
    for (const controlId of [...runner.rpcs]) {
      finishRpc(controlId)?.settle({ ok: false, error: { code: 'runner_offline', message: `runner ${runner.runnerId} disconnected` } });
    }
    const record = registry.get(runner.runnerId);
    if (record) {
      record.info.online = false;
      record.info.lastSeenAt = new Date().toISOString();
      broadcastRunnerStatus(record.info);
    }
    if (!runnerConns.has(runner.runnerId)) lifecycle.runnerOffline(runner.runnerId);
    log.info(`runner ${runner.runnerId} disconnected`, { runnerId: runner.runnerId });
  };

  const dropPeer = (peer: Peer): void => {
    if (peer.role === 'client') dropClient(peer);
    else dropRunner(peer);
  };

  // ---------- server ----------

  const clientTokens = new Set(config.clientTokens);
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body, null, 2));
  };
  /** Read-only introspection for a client token (README "Introspection"). */
  const handleState = (req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): void => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!match || !clientTokens.has(match[1])) return json(res, 401, { error: 'unauthorized' });
    try {
      if (path === '/v1/state') {
        const sessions = lifecycle.stateSessions();
        const byState: Record<string, number> = {};
        for (const s of sessions) byState[s.state] = (byState[s.state] ?? 0) + 1;
        const counts = store.eventCounts();
        const basesByState: Record<string, number> = {};
        for (const b of lifecycle.stateBases()) basesByState[b.state] = (basesByState[b.state] ?? 0) + 1;
        return json(res, 200, {
          runners: lifecycle.stateRunners(),
          // Per runner, what was running when it last connected.
          processes: Object.fromEntries([...registry].map(([runnerId, record]) => [runnerId, record.processes])),
          sessions: { byState, openChannels: channels.size, active: sessions.filter((s) => s.state === 'running' || s.state === 'creating').map((s) => s.sessionId) },
          bases: { byState: basesByState },
          totals: {
            purged: counts['session.purged'] ?? 0,
            evicted: counts['session.evicted'] ?? 0,
            slimmed: counts['session.slimmed'] ?? 0,
            stopped: counts['session.stopped'] ?? 0,
            admissionRefused: counts['admission.refused'] ?? 0,
            basesReady: counts['base.ready'] ?? 0,
            basesFailed: counts['base.failed'] ?? 0,
            basesDeleted: counts['base.deleted'] ?? 0,
          },
          recentEvents: store.listEvents({ limit: 20 }),
        });
      }
      if (path === '/v1/state/bases') {
        const runnerId = query.get('runnerId') ?? undefined;
        const includeDeleted = query.get('includeDeleted') === '1' || query.get('includeDeleted') === 'true';
        return json(res, 200, lifecycle.stateBases({ ...(runnerId ? { runnerId } : {}), includeDeleted }));
      }
      if (path === '/v1/state/environments') {
        const repoId = query.get('repoId') ?? undefined;
        return json(res, 200, lifecycle.stateEnvironments(repoId ? { repoId } : {}));
      }
      if (path === '/v1/state/memory') {
        const [runnerId, repoId, sessionId] = ['runnerId', 'repoId', 'sessionId'].map((key) => query.get(key) || undefined);
        return json(res, 200, lifecycle.stateMemory({ ...(runnerId ? { runnerId } : {}), ...(repoId ? { repoId } : {}), ...(sessionId ? { sessionId } : {}) }));
      }
      if (path === '/v1/state/operations' ||path === '/v1/state/operations/summary') {
        const kind = query.get('kind') ?? undefined;
        const outcome = query.get('outcome') ?? undefined;
        const runnerId = query.get('runnerId') ?? undefined;
        if (kind && !OPERATION_KINDS.includes(kind as never)) return json(res, 400, { error: `kind must be one of ${OPERATION_KINDS.join(', ')}` });
        if (outcome && !OPERATION_OUTCOMES.includes(outcome as never)) return json(res, 400, { error: `outcome must be one of ${OPERATION_OUTCOMES.join(', ')}` });
        let since: string | undefined;
        try {
          since = parseSince(query.get('since'), Date.now());
        } catch (err) {
          return json(res, 400, { error: errorMessage(err) });
        }
        const filter = { ...(kind ? { kind } : {}), ...(runnerId ? { runnerId } : {}), ...(since ? { since } : {}) };
        if (path === '/v1/state/operations/summary') {
          return json(res, 200, { since: since ?? null, ...(runnerId ? { runnerId } : {}), rows: summarizeOperations(store.listOperations(filter)) });
        }
        const limit = Number(query.get('limit') ?? 100);
        return json(res, 200, store.listOperations({ ...filter, ...(outcome ? { outcome } : {}), limit: Number.isFinite(limit) ? limit : 100 }));
      }
      if (path === '/v1/state/sessions') {
        const state = query.get('state') ?? undefined;
        const runnerId = query.get('runnerId') ?? undefined;
        const filter: { state?: ControlSessionState; runnerId?: string } = {};
        if (state) filter.state = state as ControlSessionState;
        if (runnerId) filter.runnerId = runnerId;
        return json(res, 200, lifecycle.stateSessions(filter));
      }
      if (path === '/v1/state/events') {
        const limit = Number(query.get('limit') ?? 100);
        const sessionId = query.get('sessionId') ?? undefined;
        return json(res, 200, store.listEvents({ limit: Number.isFinite(limit) ? limit : 100, ...(sessionId ? { sessionId } : {}) }));
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleRequest: RequestListener = (req, res) => {
    const [path, search = ''] = (req.url ?? '').split('?', 2);
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (req.method === 'GET' && (path === '/v1/state' || path.startsWith('/v1/state/'))) {
      handleState(req, res, path, new URLSearchParams(search));
      return;
    }
    res.writeHead(404).end();
  };
  const server = config.tls ? createTlsServer(config.tls, handleRequest) : createServer(handleRequest);
  const desktopSockets = new WebSocketServer({ noServer: true, perMessageDeflate: DESKTOP_COMPRESSION });
  const runnerSockets = new WebSocketServer({ noServer: true });

  const reject = (socket: Duplex, status: string): void => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Not `new URL()`: it throws on targets like `//`, and this runs before auth.
    if ((req.url ?? '').split('?')[0] !== '/v1/connect') {
      reject(socket, '404 Not Found');
      return;
    }
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const identity = match ? identities.get(match[1]) : undefined;
    if (!identity) {
      reject(socket, '401 Unauthorized');
      return;
    }
    const sockets = identity.role === 'client' ? desktopSockets : runnerSockets;
    sockets.handleUpgrade(req, socket, head, (ws) => onConnection(ws, identity, req.socket));
  });

  const onConnection = (ws: WebSocket, identity: Identity, socket: Socket): void => {
    let peer: Peer;
    if (identity.role === 'client') {
      const client: ClientPeer = { role: 'client', ws, socket, lastHeardAt: Date.now(), closed: false, channels: new Set(), rpcs: new Set() };
      clients.add(client);
      peer = client;
      send(ws, { type: 'welcome', protocolVersion: PROTOCOL_VERSION, role: 'client' });
    } else {
      const existing = runnerConns.get(identity.runnerId);
      if (existing) {
        log.info(`runner ${identity.runnerId} reconnected; dropping its previous connection`, { runnerId: identity.runnerId });
        dropRunner(existing);
        existing.ws.terminate();
      }
      const runner: RunnerPeer = { role: 'runner', ws, runnerId: identity.runnerId, lastHeardAt: Date.now(), closed: false, channels: new Set(), rpcs: new Set() };
      runnerConns.set(identity.runnerId, runner);
      peer = runner;
      send(ws, { type: 'welcome', protocolVersion: PROTOCOL_VERSION, role: 'runner', runnerId: identity.runnerId });
    }
    peers.add(peer);

    ws.on('pong', () => {
      peer.lastHeardAt = Date.now();
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (peer.closed) return;
      // A peer streaming a large upload is alive even while its pongs queue behind the data.
      peer.lastHeardAt = Date.now();
      const buffer = toBuffer(data);
      if (isBinary) {
        handleBinary(peer, buffer);
        return;
      }
      const message = parseControl<ClientToControl | RunnerToControl>(buffer.toString('utf8'));
      if (!message) return;
      if (peer.role === 'client') handleClientMessage(peer, message as ClientToControl);
      else handleRunnerMessage(peer, message as RunnerToControl);
    });
    ws.on('close', () => dropPeer(peer));
    ws.on('error', (error) => log.warn(`${peer.role} socket error: ${error.message}`, { role: peer.role, ...(peer.role === 'runner' ? { runnerId: peer.runnerId } : {}), err: error.message }));
  };

  const pingTimer = setInterval(() => {
    const now = Date.now();
    for (const peer of [...peers]) {
      if (now - peer.lastHeardAt > deadPeerMs) {
        log.warn(`dropping ${peer.role === 'runner' ? `runner ${peer.runnerId}` : 'client'}: nothing received for ${now - peer.lastHeardAt} ms`, {
          role: peer.role,
          ...(peer.role === 'runner' ? { runnerId: peer.runnerId } : {}),
          silentMs: now - peer.lastHeardAt,
        });
        dropPeer(peer);
        peer.ws.terminate();
      } else if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.ping();
      }
    }
  }, pingIntervalMs);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port ?? 0, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  log.info(`listening on ${port}${config.tls ? ' (tls)' : ''}`, { port, tls: Boolean(config.tls) });

  const tickIntervalMs = config.tickIntervalMs ?? 30_000;
  const tickTimer = tickIntervalMs > 0
    ? setInterval(() => {
        lifecycle.tick().catch((err: unknown) => log.error(`policy tick failed: ${errorMessage(err)}`, { err: errorMessage(err) }));
      }, tickIntervalMs)
    : null;
  tickTimer?.unref();

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      clearInterval(pingTimer);
      if (tickTimer) clearInterval(tickTimer);
      metricsExporter?.stop();
      for (const pending of rpcs.values()) clearTimeout(pending.timer);
      rpcs.clear();
      for (const peer of [...peers]) {
        peer.closed = true;
        peer.ws.terminate();
      }
      peers.clear();
      desktopSockets.close();
      runnerSockets.close();
      server.closeAllConnections();
      // No reply reaches a step any more, so nothing writes to the database once the server is closed.
      lifecycle.shutdown();
      server.close(() => {
        store.close();
        resolve();
      });
    });
    return closing;
  };

  return { port, lifecycle, metrics: metricsExporter, close };
}
