// Test doubles for the daemon: an in-memory exec backend, a backend that runs
// real local `node -e` processes, and an in-memory session store.
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

import type { ListeningPort, PrebuildConfig, SessionCreateParams } from '../../protocol/messages.ts';
import type { SessionRecord, SessionStore } from '../containers.ts';
import { DaemonError } from '../errors.ts';
import { buildDockerExec, handleFromChild, type ExecBackend, type ExecHandle, type ExecSpec, type ExecTarget, type ExitStatus, type KillSignal } from '../exec.ts';
import type { OpRequest, OpRunner } from '../ops.ts';
import type { ProcessSink } from '../processManager.ts';
import type { RunnerToControl, StreamTag } from '../../protocol/messages.ts';

export class FakeHandle implements ExecHandle {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly closed: Promise<ExitStatus>;
  stdinText = '';
  stdinEnded = false;
  localKilled = false;
  readonly spec: ExecSpec;
  private resolveClosed!: (s: ExitStatus) => void;

  constructor(spec: ExecSpec) {
    this.spec = spec;
    this.closed = new Promise(resolve => {
      this.resolveClosed = resolve;
    });
    this.stdin.on('data', (d: Buffer) => {
      this.stdinText += d.toString('utf8');
    });
    this.stdin.on('end', () => {
      this.stdinEnded = true;
    });
  }

  /** Ends stdout/stderr, then settles `closed` once both have drained, like a child's `close`. */
  exit(code: number | null, signal: string | null = null): void {
    let open = 2;
    const done = () => {
      if (--open === 0) this.resolveClosed({ code, signal });
    };
    this.stdout.once('end', done);
    this.stderr.once('end', done);
    this.stdout.end();
    this.stderr.end();
  }

  killLocal(): void {
    this.localKilled = true;
  }
}

/** In-memory backend. SIGTERM ends the process with 143 unless `ignoreTerm`; SIGKILL with 137. */
export class FakeBackend implements ExecBackend {
  readonly handles: FakeHandle[] = [];
  readonly signals: { processId: string; signal: KillSignal }[] = [];
  readonly cleaned: string[] = [];
  ignoreTerm = false;
  /** Plays the process. */
  onSpawn: (handle: FakeHandle) => void = () => {};

  spawn(spec: ExecSpec): ExecHandle {
    buildDockerExec(spec, {}); // same validation as the docker backend
    const handle = new FakeHandle(spec);
    this.handles.push(handle);
    this.onSpawn(handle);
    return handle;
  }

  async signal(_target: ExecTarget, processId: string, signal: KillSignal): Promise<void> {
    this.signals.push({ processId, signal });
    const handle = this.handles.find(h => h.spec.processId === processId);
    if (!handle) return;
    if (signal === 'SIGKILL') handle.exit(137);
    else if (!this.ignoreTerm) handle.exit(143);
  }

  cleanup(_target: ExecTarget, processId: string): void {
    this.cleaned.push(processId);
  }

  handle(processId: string): FakeHandle {
    const h = this.handles.find(x => x.spec.processId === processId);
    if (!h) throw new Error(`no fake process ${processId}`);
    return h;
  }
}

/** Runs `node -e <script>` locally with real stdio; signal kills the local child. */
export class NodeBackend implements ExecBackend {
  private readonly children = new Map<string, ReturnType<typeof spawn>>();
  private readonly script: string;
  constructor(script: string) {
    this.script = script;
  }

  spawn(spec: ExecSpec): ExecHandle {
    buildDockerExec(spec, {});
    const child = spawn(process.execPath, ['-e', this.script, ...spec.args], {
      env: { ...spec.env, PATH: process.env.PATH ?? '' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.children.set(spec.processId, child);
    return handleFromChild(child);
  }

  async signal(_target: ExecTarget, processId: string, signal: KillSignal): Promise<void> {
    this.children.get(processId)?.kill(signal);
  }

  cleanup(): void {}
}

export interface SentData {
  channelId: number;
  stream: StreamTag;
  text: string;
}

/** Records everything the process manager emits, in one ordered log. */
export class RecordingSink implements ProcessSink {
  readonly events: ({ kind: 'msg'; msg: RunnerToControl } | ({ kind: 'data' } & SentData))[] = [];

  send(msg: RunnerToControl): void {
    this.events.push({ kind: 'msg', msg });
  }

  sendData(channelId: number, stream: StreamTag, payload: Buffer): void {
    this.events.push({ kind: 'data', channelId, stream, text: payload.toString('utf8') });
  }

  messages(type?: RunnerToControl['type']): RunnerToControl[] {
    return this.events.flatMap(e => (e.kind === 'msg' && (!type || e.msg.type === type) ? [e.msg] : []));
  }

  data(channelId?: number): SentData[] {
    return this.events.flatMap(e =>
      e.kind === 'data' && (channelId === undefined || e.channelId === channelId) ? [{ channelId: e.channelId, stream: e.stream, text: e.text }] : [],
    );
  }
}

export const TARGET: ExecTarget = { hostId: 'host-1', containerId: 'ctr-1', user: 'node', workspaceDir: '/workspaces/s1' };

export class FakeStore implements SessionStore {
  readonly records = new Map<string, SessionRecord>();
  readonly destroyed: string[] = [];
  createCalls = 0;

  async create(params: SessionCreateParams): Promise<SessionRecord> {
    this.createCalls++;
    const existing = this.records.get(params.sessionId);
    if (existing) return existing;
    const rec: SessionRecord = {
      sessionId: params.sessionId,
      containerId: `ctr-${params.sessionId}`,
      devId: `dev-${params.sessionId}`,
      workspaceDir: `/workspaces/${params.sessionId}`,
      state: 'running',
      user: 'node',
    };
    this.records.set(params.sessionId, rec);
    return rec;
  }

  async get(sessionId: string): Promise<SessionRecord | null> {
    return this.records.get(sessionId) ?? null;
  }

  async list(): Promise<SessionRecord[]> {
    return [...this.records.values()];
  }

  async destroy(sessionId: string): Promise<boolean> {
    this.destroyed.push(sessionId);
    return this.records.delete(sessionId);
  }

  /** Slimmed sessions: their work is still on the runner, their host is not. */
  private readonly slimmed = new Map<string, SessionRecord>();
  /** Lifecycle calls in order, e.g. "stop:s1". */
  readonly lifecycle: string[] = [];
  /** Volume sizes the fake reports and frees: sessionId -> bytes. */
  readonly volumes = new Map<string, { ws: number; home: number; docker: number }>();

  async stop(sessionId: string): Promise<boolean> {
    this.lifecycle.push(`stop:${sessionId}`);
    const rec = this.records.get(sessionId);
    if (!rec) return false;
    rec.state = 'stopped';
    return true;
  }

  async slim(sessionId: string): Promise<number> {
    this.lifecycle.push(`slim:${sessionId}`);
    const rec = this.records.get(sessionId);
    if (rec) this.slimmed.set(sessionId, rec);
    this.records.delete(sessionId);
    const v = this.volumes.get(sessionId);
    const freed = v?.docker ?? 0;
    if (v) v.docker = 0;
    return freed;
  }

  async purge(sessionId: string): Promise<number> {
    this.lifecycle.push(`purge:${sessionId}`);
    this.records.delete(sessionId);
    const v = this.volumes.get(sessionId);
    this.volumes.delete(sessionId);
    return v ? v.ws + v.home + v.docker : 0;
  }

  /** Bases the fake holds: baseId -> bytes. */
  readonly bases = new Map<string, number>();

  async snapshot(sessionId: string, baseId: string): Promise<{ bytes: number }> {
    this.lifecycle.push(`snapshot:${sessionId}:${baseId}`);
    if (this.records.get(sessionId)?.state === 'running') throw new DaemonError('bad_request', `session ${sessionId} is running`);
    const v = this.volumes.get(sessionId);
    const bytes = v ? v.ws + v.docker : 0;
    this.bases.set(baseId, bytes);
    return { bytes };
  }

  async deleteBase(baseId: string): Promise<number> {
    this.lifecycle.push(`deleteBase:${baseId}`);
    const bytes = this.bases.get(baseId) ?? 0;
    this.bases.delete(baseId);
    return bytes;
  }

  async inventory() {
    const ids = new Set([...this.records.keys(), ...this.volumes.keys()]);
    return {
      disk: { total: 1000, free: 400 },
      sessions: [...ids].sort().map((sessionId) => ({
        sessionId,
        hostState: (this.records.get(sessionId)?.state === 'stopped' ? 'stopped' : this.records.has(sessionId) ? 'running' : 'absent') as 'running' | 'stopped' | 'absent',
        bytes: { ...(this.volumes.get(sessionId) ?? { ws: 0, home: 0, docker: 0 }) },
      })),
      store: { total: 2000, free: 1500, used: 500, reflink: true },
      bases: [...this.bases].map(([baseId, bytes]) => ({ baseId, createdAt: '2026-12-06T00:00:00.000Z', bytes })),
      system: { storeFile: 5, dockerImages: 4, imageCache: 3, projectHistory: 2, sessionHomes: 1 },
    };
  }

  async start(sessionId: string): Promise<boolean> {
    this.lifecycle.push(`start:${sessionId}`);
    const slimmed = this.slimmed.get(sessionId);
    if (slimmed && !this.records.has(sessionId)) this.records.set(sessionId, { ...slimmed, devId: '', forSave: true });
    const rec = this.records.get(sessionId);
    if (!rec) return false;
    Object.assign(rec, { state: 'running', paused: false });
    return true;
  }

  async endSaveHost(sessionId: string): Promise<void> {
    if (!this.records.get(sessionId)?.forSave) return;
    this.lifecycle.push(`endSaveHost:${sessionId}`);
    this.records.delete(sessionId);
  }

  async restart(sessionId: string): Promise<boolean> {
    this.lifecycle.push(`restart:${sessionId}`);
    return this.host(sessionId) !== null;
  }

  host(sessionId: string): SessionRecord | null {
    const rec = this.records.get(sessionId);
    return rec?.state === 'running' && !rec.paused ? rec : null;
  }

  paused(): string[] {
    return [...this.records.values()].filter((rec) => rec.paused).map((rec) => rec.sessionId);
  }

  async pauseRunning(skip: (sessionId: string) => boolean): Promise<void> {
    for (const rec of this.records.values()) {
      if (rec.state !== 'running' || rec.paused || skip(rec.sessionId)) continue;
      this.lifecycle.push(`pause:${rec.sessionId}`);
      rec.paused = true;
    }
  }

  async resumePaused(): Promise<void> {
    for (const rec of this.records.values()) {
      if (rec.paused) this.lifecycle.push(`resume:${rec.sessionId}`);
      rec.paused = false;
    }
  }

  execTarget(sessionId: string): ExecTarget | null {
    const rec = this.host(sessionId);
    return rec ? { hostId: rec.containerId, containerId: rec.devId, user: rec.user, workspaceDir: rec.workspaceDir } : null;
  }
}

/** Channel ops as in-memory handles; the mirror is a set of shas. */
export class FakeOps implements OpRunner {
  readonly started: { req: OpRequest; handle: FakeHandle }[] = [];
  readonly mirror = new Set<string>();

  start(req: OpRequest): ExecHandle {
    if (req.op !== 'git.push' && !req.target) throw new DaemonError('not_found', `no running session ${req.sessionId}`);
    const handle = new FakeHandle({ target: TARGET, processId: `op-${this.started.length}`, args: [], env: {}, cwd: '/' });
    this.started.push({ req, handle });
    return handle;
  }

  async mirrorHas(_repoId: string, shas: string[]): Promise<string[]> {
    return shas.filter((s) => !this.mirror.has(s));
  }

  async blobHas(): Promise<number> {
    return 7;
  }

  /** What listPorts answers; the targets it was asked about. */
  ports: ListeningPort[] = [];
  readonly portTargets: ExecTarget[] = [];
  async listPorts(target: ExecTarget): Promise<ListeningPort[]> {
    this.portTargets.push(target);
    return this.ports;
  }

  /** The configs put into builders. */
  readonly prebuilt: { target: ExecTarget; config: PrebuildConfig; installSeconds: number }[] = [];
  async prebuildConfig(target: ExecTarget, config: PrebuildConfig, installSeconds: number): Promise<string[]> {
    this.prebuilt.push({ target, config, installSeconds });
    return [];
  }

  async applyStoredConfig(): Promise<void> {}

  readonly commits: OpRunner['commits'] = {
    put: async () => ({ commit: 'c'.repeat(40), uncommitted: 0 }),
    fetch: async () => {},
  };
}

/** Lets stream and promise callbacks run. */
export function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

export async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise(resolve => setImmediate(resolve));
  }
}
