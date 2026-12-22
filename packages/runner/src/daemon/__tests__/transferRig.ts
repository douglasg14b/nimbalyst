// A runner without Docker or VMs, for tests of whole transfers: the real control
// server and daemon behind a metered link, and a stand-in `docker` that runs the
// real helper and session-host scripts on folders in place of volumes.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { meteredLink, type MeteredLink } from '../../client/__tests__/meteredLink.ts';
import { startControlServer } from '../../control/server.ts';
import { encodeDataFrame } from '../../protocol/frames.ts';
import type { RunnerToControl, SessionCreateParams } from '../../protocol/messages.ts';
import { runCommand } from '../command.ts';
import { HOST_CLAUDE_HOME, type SessionRecord } from '../containers.ts';
import { ControlConnection } from '../controlConnection.ts';
import { RunnerDaemon } from '../daemon.ts';
import { DockerOps } from '../ops.ts';
import { ProcessManager } from '../processManager.ts';
import { FakeBackend, FakeStore } from './fakes.ts';

/**
 * `docker run` and `docker exec` as a local process: container paths in the
 * command become folders under this script's own, and only declared variables
 * reach it. Every argv is logged, with the variables. HOME is this script's
 * folder, so a .gitconfig there can stand in for GitHub.
 */
const LOCAL_DOCKER = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const { spawn } = require('child_process');
const args = process.argv.slice(2);
if (args[0] !== 'run' && args[0] !== 'exec') process.exit(0);
const declared = {}, folders = {};
let i = 1, entrypoint = [];
for (; args[i].startsWith('-'); i++) {
  const flag = args[i];
  if (flag === '-i' || flag === '--rm') continue;
  const value = args[++i];
  if (flag === '--entrypoint') entrypoint = [value];
  if (flag === '-e') { const at = value.indexOf('='); if (at < 0) declared[value] = process.env[value] ?? ''; else declared[value.slice(0, at)] = value.slice(at + 1); }
  if (flag === '--mount') { const m = /src=([^,]+),dst=([^,]+)/.exec(value); folders[m[2]] = path.join(__dirname, m[1]); }
}
const name = args[i++];
fs.appendFileSync(path.join(__dirname, 'docker.log'), JSON.stringify({ args, env: declared }) + '\\n');
const env = { PATH: __dirname + path.delimiter + process.env.PATH, HOME: __dirname, ...declared };
if (args[0] === 'exec') { folders['${HOST_CLAUDE_HOME}'] = path.join(__dirname, 'home-' + name); folders['/workspaces/'] = path.join(__dirname, 'ws-'); }
for (const dir of Object.values(folders)) if (!dir.endsWith('ws-')) fs.mkdirSync(dir, { recursive: true });
const local = (s) => Object.entries(folders).reduce((out, [from, to]) => out.split(from).join(to), s);
const [cmd, ...rest] = [...entrypoint, ...args.slice(i)].map(local);
const child = spawn(cmd, rest, { stdio: 'inherit', env });
child.on('close', (code) => process.exit(code ?? 1));
child.on('error', () => process.exit(127));
`;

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
    rmSync(join(this.dir, `home-ctr-${sessionId}`), { recursive: true, force: true });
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
  /** Ends the session's CLI and stops its VM, as the runner does with a session nobody came back to. */
  stopSession(sessionId: string): Promise<void>;
  /** The runner no longer has the session or its volumes. */
  forgetSession(sessionId: string): Promise<void>;
  /** A Docker volume as a folder. */
  volume(name: string): string;
  /** Every docker run and exec so far. */
  dockerCalls(): Array<{ args: string[]; env: Record<string, string> }>;
  /** From now on, `url` means this bare repository to the runner's git. */
  serveGithub(url: string, repository: string): void;
  close(): Promise<void>;
}

/** `hello` changes what the runner reports, e.g. to stand in for an older one. */
export async function startTransferRig(dir: string, options: { hello?: (hello: RunnerToControl) => RunnerToControl } = {}): Promise<TransferRig> {
  mkdirSync(dir, { recursive: true });
  const docker = join(dir, 'docker');
  writeFileSync(docker, LOCAL_DOCKER);
  chmodSync(docker, 0o755);

  const control = await startControlServer({ clientTokens: ['c'], runnerTokens: { r: { runnerId: 'runner-1' } }, tickIntervalMs: 0 });
  const link = await meteredLink(control.port);
  const store = new CloningStore(dir);
  let connection: ControlConnection | null = null;
  const processes = new ProcessManager({
    backend: new FakeBackend(),
    sink: { send: (m) => void connection?.send(m), sendData: (ch, stream, payload) => void connection?.sendFrame(encodeDataFrame(ch, stream, payload)) },
    replayBufferBytes: 8 * 1024 * 1024,
    detachedTtlMs: 60_000,
  });
  const ops = new DockerOps({ run: runCommand, docker, helperImage: async () => 'host-image' });
  const daemon = new RunnerDaemon({ store, processes, ops, send: (m) => connection?.send(m), name: 'runner', daemonVersion: '1' });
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

  return {
    link,
    url: `ws://127.0.0.1:${link.port}`,
    clientToken: 'c',
    runnerId: 'runner-1',
    home: (sessionId) => join(dir, `home-ctr-${sessionId}`),
    workspace: (sessionId) => join(dir, `ws-${sessionId}`),
    stopSession: async (sessionId) => {
      await processes.killSession(sessionId);
      await store.stop(sessionId);
    },
    forgetSession: async (sessionId) => { await store.purge(sessionId); },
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
      connection?.stop();
      await link.close();
      await control.close();
    },
  };
}
