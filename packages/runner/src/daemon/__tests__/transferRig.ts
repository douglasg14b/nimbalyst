// A runner without Docker or VMs, for tests of whole transfers: the real control
// server and daemon behind a metered link, and a stand-in `docker`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { meteredLink, type MeteredLink } from '../../client/__tests__/meteredLink.ts';
import { startControlServer } from '../../control/server.ts';
import { encodeDataFrame } from '../../protocol/frames.ts';
import type { ProcessInfo, RunnerToControl, SessionCreateParams } from '../../protocol/messages.ts';
import type { Logger } from '../../log/logger.ts';
import { runCommand } from '../command.ts';
import type { SessionRecord } from '../containers.ts';
import { ControlConnection } from '../controlConnection.ts';
import { RunnerDaemon } from '../daemon.ts';
import { DockerOps } from '../ops.ts';
import { ProcessManager } from '../processManager.ts';
import { TurnHost } from '../turnHost.ts';
import { SessionSaver } from '../sessionSaver.ts';
import { BlobStore } from '../transfer/blobs.ts';
import { SaveFiles } from '../transfer/saveFiles.ts';
import { FakeBackend, FakeStore } from './fakes.ts';
import { writeLocalDocker } from './localDocker.ts';
import { ScriptedClaude, type ClaudeScript } from './scriptedClaude.ts';

/** Sessions whose workspace is a clone of the runner's store, as nim-session-setup makes it. */
class CloningStore extends FakeStore {
  private readonly dir: string;

  constructor(dir: string) {
    super();
    this.dir = dir;
  }

  override async create(params: SessionCreateParams): Promise<SessionRecord> {
    const fresh = !this.records.has(params.sessionId);
    const rec = await super.create(params);
    rec.state = 'running'; // a stopped host is started again
    if (!fresh) return rec;
    const repo = params.setup?.repo;
    const ws = join(this.dir, `ws-${params.sessionId}`);
    if (repo) {
      const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
      git(this.dir, 'clone', '-q', '--no-checkout', join(this.dir, 'nim-mirrors', `${repo.repoId}.git`), ws);
      git(ws, 'fetch', '-q', 'origin', '+refs/*:refs/mirror/*');
      git(ws, 'checkout', '-q', '-B', repo.branch, git(ws, 'for-each-ref', '--format=%(objectname)', `refs/mirror/heads/${repo.branch}`) || repo.baseSha);
      git(ws, 'config', 'nimbalyst.branch', repo.branch);
      git(ws, 'config', 'user.name', 'Agent');
      git(ws, 'config', 'user.email', 'agent@example.invalid');
    }
    return { ...rec, freshWorkspace: true } as SessionRecord;
  }

  override async purge(sessionId: string): Promise<number> {
    rmSync(join(this.dir, `ws-${sessionId}`), { recursive: true, force: true });
    for (const part of ['home', 'host']) rmSync(join(this.dir, `${part}-ctr-${sessionId}`), { recursive: true, force: true });
    return super.purge(sessionId);
  }
}

export interface TransferRig {
  link: MeteredLink;
  /** What the desktop connects to: the control server through the metered link. */
  url: string;
  clientToken: string;
  runnerId: string;
  /** The session's Claude home on the runner. */
  home(sessionId: string): string;
  workspace(sessionId: string): string;
  /** The daemon is told to stop, as an update does: it ends and saves the running turns, and is gone. */
  stopDaemon(): Promise<void>;
  /** A new daemon takes over what the last one left, and is connected. */
  startDaemon(): Promise<void>;
  /** Claude ends by itself in the session. Resolves once the turn is saved, or the save failed. */
  endTurn(sessionId: string): Promise<void>;
  /** Ends the session's CLI, waits for its save and stops its VM, as the runner does with a session nobody came back to. */
  stopSession(sessionId: string): Promise<void>;
  /** With `hostFile`: the turn ends if it waits for a person, as when others need the VM. */
  parkSession(sessionId: string): Promise<boolean>;
  /** The runner no longer has the session or its volumes. A save that was not fetched stays, as after an eviction. */
  forgetSession(sessionId: string): Promise<void>;
  /** With `claude`: every Claude process so far. */
  claudes: ScriptedClaude[];
  /** The Claude processes that run, as the runner reports them. */
  processes(): ProcessInfo[];
  /** The daemon's folder on the runner's own disk. */
  dataDir: string;
  /** A Docker volume as a folder. */
  volume(name: string): string;
  /** Every docker run and exec so far. */
  dockerCalls(): Array<{ args: string[]; env: Record<string, string> }>;
  /** From now on, `url` means this bare repository to the runner's git. */
  serveGithub(url: string, repository: string): void;
  close(): Promise<void>;
}

export interface TransferRigOptions {
  /** Changes what the runner reports, e.g. to stand in for an older one. */
  hello?: (hello: RunnerToControl) => RunnerToControl;
  /** What Claude does in every turn. Without it a Claude process does nothing until the test ends it. */
  claude?: ClaudeScript;
  /** The built turn host (packages/runner-host/build.mjs), run as a process of its own like on a runner. */
  hostFile?: string;
  /** The control server drops a desktop that is silent this long. */
  deadPeerMs?: number;
  logger?: Logger;
}

export async function startTransferRig(dir: string, options: TransferRigOptions = {}): Promise<TransferRig> {
  mkdirSync(dir, { recursive: true });
  const docker = writeLocalDocker(dir);

  const control = await startControlServer({
    clientTokens: ['c'], runnerTokens: { r: { runnerId: 'runner-1' } }, tickIntervalMs: 0,
    ...(options.deadPeerMs ? { deadPeerMs: options.deadPeerMs, pingIntervalMs: Math.ceil(options.deadPeerMs / 3) } : {}),
  });
  const link = await meteredLink(control.port);
  // The session VMs outlive the daemon.
  const store = new CloningStore(dir);
  const claudes: ScriptedClaude[] = [];

  /** A daemon on the runner's folders, connected. */
  const startDaemon = async () => {
    let connection: ControlConnection | null = null;
    const send = (m: RunnerToControl): boolean => connection?.send(m) ?? false;
    const changed = options.hostFile ? (): void => void daemon.inventory().then(send) : undefined;
    const backend = new FakeBackend();
    const { claude } = options;
    if (claude) backend.onSpawn = (handle) => void claudes.push(new ScriptedClaude(handle, claude));
    const processes = new ProcessManager({
      backend,
      sink: {
        send,
        sendData: (ch, stream, payload) => void connection?.sendFrame(encodeDataFrame(ch, stream, payload)),
        congested: () => connection?.congested ?? false,
      },
      replayBufferBytes: 8 * 1024 * 1024,
      detachedTtlMs: 60_000,
      onClaudeExit: (sessionId) => saver.ended(sessionId),
    });
    const saves = new SaveFiles({ dir: join(dir, 'data', 'saves') });
    saves.init();
    const blobs = new BlobStore({ dir: join(dir, 'data', 'blobs') });
    await blobs.init();
    const ops = new DockerOps({ run: runCommand, docker, helperImage: async () => 'host-image', saves, blobs, onConversationRestored: (sessionId, commit) => saver.restored(sessionId, commit), onConfigApplied: (sessionId, commit) => saver.configured(sessionId, commit) });
    const saver = new SessionSaver({ run: runCommand, docker, files: saves, store, hasClaude: (sessionId) => processes.hasClaude(sessionId), repos: ops.repos, send, ...(changed ? { changed } : {}) });
    saver.init();
    const host = options.hostFile ? new TurnHost({
      file: options.hostFile,
      env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'data', 'host'), HOST_DIR: join(dir, 'data', 'host'), UPLOADS_DIR: join(dir, 'data', 'blobs') },
      docker,
      processes,
      sessions: () => daemon.hosted,
      restartMs: 50,
      logger: options.logger,
    }) : undefined;
    const daemon: RunnerDaemon = new RunnerDaemon({ store, processes, saver, saves, ops, send, name: 'runner', daemonVersion: '1', ...(host ? { host } : {}), logger: options.logger });
    host?.start();
    await new Promise<void>((resolve) => {
      connection = new ControlConnection({
        url: `ws://127.0.0.1:${control.port}`,
        token: 'r',
        hello: () => (options.hello ?? ((h) => h))(daemon.hello()),
        onMessage: (m) => daemon.handleMessage(m),
        onBinary: (f) => daemon.handleBinary(f),
        onDisconnect: () => daemon.handleDisconnect(),
        onReady: resolve,
      });
      connection.start();
    });
    const exit = async (): Promise<void> => {
      blobs.stop();
      connection?.stop();
      await host?.exit();
    };
    return { backend, processes, saver, daemon, host, send, exit };
  };
  let runner = await startDaemon();

  return {
    link,
    url: `ws://127.0.0.1:${link.port}`,
    clientToken: 'c',
    runnerId: 'runner-1',
    home: (sessionId) => join(dir, `home-ctr-${sessionId}`),
    workspace: (sessionId) => join(dir, `ws-${sessionId}`),
    stopDaemon: async () => {
      await runner.daemon.stop();
      await runner.exit();
    },
    startDaemon: async () => {
      runner = await startDaemon();
      runner.send(await runner.daemon.inventory());
    },
    endTurn: async (sessionId) => {
      const { backend, processes, saver } = runner;
      for (const { processId } of processes.list(sessionId)) backend.handles.find((h) => h.spec.processId === processId)?.exit(0);
      while (processes.hasClaude(sessionId)) await new Promise((resolve) => setTimeout(resolve, 5));
      await saver.settled(sessionId);
    },
    stopSession: async (sessionId) => {
      await runner.processes.killSession(sessionId);
      await runner.saver.settled(sessionId);
      await store.stop(sessionId);
      runner.send(await runner.daemon.inventory());
    },
    parkSession: async (sessionId) => await runner.host!.park(sessionId),
    forgetSession: async (sessionId) => { await store.purge(sessionId); },
    claudes,
    processes: () => runner.processes.list(),
    dataDir: join(dir, 'data'),
    volume: (name) => join(dir, name),
    dockerCalls: () => {
      const log = join(dir, 'docker.log');
      return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    },
    serveGithub: (url, repository) => {
      writeFileSync(join(dir, '.gitconfig'), `[url "${repository}"]\n\tinsteadOf = ${url}\n`);
      // GitHub serves any commit it has by its id.
      execFileSync('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: repository });
    },
    close: async () => {
      await runner.exit();
      await link.close();
      await control.close();
    },
  };
}
