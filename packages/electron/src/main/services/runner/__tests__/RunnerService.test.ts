// @vitest-environment node
/**
 * RunnerService against real git repos in temp dirs and a fake control client
 * whose channel ops stream real bytes (git bundles and save files).
 */
import { EventEmitter } from 'events';
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Writable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunnerService, type PendingPurge, type RunnerServiceDeps, type RunnerSessionRecord } from '../RunnerService';
import { DEFAULT_ENV_KEY, RUNTIME_KEY, RunnerGit, githubHttpsUrl, runtimeKey } from '../runnerGit';
import {
  BAD_BLOB_EXIT, CONFIG_STORED_LINE, MISSING_SAVE_EXIT, NEWEST_REF, RUNNER_DEFAULT_DEV_DOCKERFILE, RUNNER_DEV_CONTAINER_FEATURES, RUNNER_NODE_VERSION,
  SESSION_STOPPED_EXIT, withGithubCredentialHelper, type SaveManifest,
} from '@nimbalyst/runner/protocol';
import { formatEnvKey } from '../../../../renderer/components/Runners/runnerFormat';
import { RunnerKitStore } from '../runnerKitStore';
import { RunnerRepoNames } from '../runnerRepoNames';
import { LOCAL_RUNNER_ID } from '../runnerMetadata';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function makeRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git(dir, 'commit', '-q', '-am', 'second');
}

class FakeProcess extends EventEmitter {
  readonly runnerId = 'runner-1';
  readonly stdout = new PassThrough();
  readonly received: Buffer[] = [];
  readonly stdin: Writable;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => true);
  /** With `cutAfter`, the link drops once that many bytes of input arrived; `onInput` gets those. */
  constructor(onInput: (data: Buffer) => void, cutAfter = Infinity) {
    super();
    let cut = false;
    this.stdin = new Writable({
      write: (chunk, _enc, cb) => {
        this.received.push(Buffer.from(chunk));
        const data = Buffer.concat(this.received);
        if (!cut && data.length >= cutAfter) {
          cut = true;
          onInput(data.subarray(0, cutAfter));
          this.lose('interrupted');
        }
        cb();
      },
      final: (cb) => { cb(); if (!cut) onInput(Buffer.concat(this.received)); },
    });
  }
  finish(code: number, output?: Buffer): void {
    this.stdout.end(output);
    setImmediate(() => { this.exitCode = code; this.emit('exit', code, null); });
  }
  /** The channel is lost after `output` arrived. */
  lose(code: string, output?: Buffer): void {
    this.stdout.end(output);
    setImmediate(() => this.emit('error', Object.assign(new Error(`channel lost (${code})`), { code })));
  }
}

class FakeClient extends EventEmitter {
  connect = vi.fn(async (_url: string, _token: string) => {});
  close = vi.fn(async () => {});
  listRunners = vi.fn(async (): Promise<any[]> => [{ runnerId: 'runner-1', name: 'VM', online: true, lastSeenAt: '' }]);
  rebuilt = false;
  mirror = new Set<string>();
  failOps = new Set<string>();
  purgeError: Error | null = null;
  /** Uploaded files, as far as they arrived, by blobId; an op that used one deletes it. */
  blobs = new Map<string, Buffer>();
  /** Per upload attempt, the bytes after which the link drops. */
  cutUploads: number[] = [];
  uploaded = 0;
  /** The save files this runner holds, by saveId. */
  saves = new Map<string, Buffer>();
  /** Per save.fetch attempt, the bytes after which the link drops. */
  cutFetches: number[] = [];
  /** Sessions whose saves never arrive. */
  noLink = new Set<string>();
  fetched = 0;
  /** Fetches wait for it. */
  fetchGate: Promise<void> | null = null;
  fetching = 0;
  mostFetching = 0;
  pushed: Buffer[] = [];
  /** Called after each successful git.push, e.g. to record what the mirror now has. */
  afterPush: (() => void) | null = null;
  imported: Buffer[] = [];
  /** The bundle of each config.apply; null for one the runner had already. */
  configs: Array<Buffer | null> = [];
  /** How many of the next config copies end because the session's VM stopped. */
  stopVmDuringCopy = 0;
  opened: Array<{ options: any; process: FakeProcess }> = [];
  /** Control RPCs and channel ops in call order. */
  timeline: string[] = [];
  bases: any[] = [];
  basesError: Error | null = null;
  runners: any[] = [];
  /** Session records the control server holds (state.sessions). */
  sessions: any[] = [];
  /** Extra SessionInfo fields session.ensure returns (e.g. featuresMissing). */
  sessionExtra: Record<string, unknown> = {};
  controlRpc = vi.fn(async (method: string, params: any, _options?: { timeoutMs?: number }) => {
    this.timeline.push(method);
    if (method === 'session.ensure') {
      return { session: { sessionId: params.sessionId, workspaceDir: `/workspaces/${params.sessionId}`, ...this.sessionExtra }, record: {}, rebuilt: this.rebuilt };
    }
    if (method === 'session.purge' && this.purgeError) throw this.purgeError;
    if (method === 'session.copied') {
      const record = this.sessions.find((r) => r.sessionId === params.sessionId);
      if (record) this.sessions[this.sessions.indexOf(record)] = { ...record, copiedTurn: params.turn, work: record.turn === params.turn ? 'copied' : record.work, save: undefined };
      this.saves.delete(params.saveId);
    }
    if (method === 'env.observe') return { base: { baseId: 'b-000000000001', state: 'building' } };
    if (method === 'state.runners') return this.runners;
    if (method === 'state.sessions') return this.sessions.filter((s) => !params.sessionId || s.sessionId === params.sessionId);
    if (method === 'state.bases') {
      if (this.basesError) throw this.basesError;
      return this.bases;
    }
    return { record: {} };
  });
  rpc = vi.fn(async (_runnerId: string, method: string, params: any) => {
    if (method === 'git.mirrorHas') return { missing: params.shas.filter((s: string) => !this.mirror.has(s)) };
    if (method === 'blob.have') return { bytes: this.blobs.get(params.blobId)?.length ?? 0 };
    throw new Error(`unexpected rpc ${method}`);
  });
  /** op -> process error code the next run of that op fails with (channel loss). */
  interruptOnce = new Map<string, string>();
  openProcess = vi.fn((options: any) => {
    const op = options.op ?? 'claude';
    this.timeline.push(op);
    const interrupt = this.interruptOnce.get(op);
    if (interrupt) {
      this.interruptOnce.delete(op);
      const lost = new FakeProcess(() => {});
      this.opened.push({ options, process: lost });
      lost.lose(interrupt);
      return lost;
    }
    const { blobId, offset, size, commit, saveId } = options.opArgs ?? {};
    const process: FakeProcess = new FakeProcess((data) => {
      if (op === 'claude' || op === 'save.fetch') return;
      if (op === 'blob.put') {
        this.uploaded += data.length;
        const held = this.blobs.get(blobId) ?? Buffer.alloc(0);
        if (held.length !== offset) return process.finish(1);
        const blob = Buffer.concat([held, data]);
        this.blobs.set(blobId, blob);
        if (blob.length === size) process.finish(sha256(blob) === blobId ? 0 : BAD_BLOB_EXIT);
        return;
      }
      const blob = blobId ? this.blobs.get(blobId) : null;
      if (blob === undefined || this.failOps.has(op)) return process.finish(1);
      if (op === 'git.push') {
        this.pushed.push(blob!);
        this.afterPush?.();
      }
      if (op === 'conversation.restore') this.imported.push(blob!);
      if (op === 'config.apply') {
        this.configs.push(blob);
        if (this.stopVmDuringCopy > 0) {
          this.stopVmDuringCopy -= 1;
          this.rebuilt = false; // the disks survive, so the next ensure only starts the VM
          return process.finish(SESSION_STOPPED_EXIT);
        }
      }
      if (blobId) this.blobs.delete(blobId);
      process.finish(0, op === 'config.apply' && commit ? Buffer.from(`${CONFIG_STORED_LINE}\n`) : undefined);
    }, op === 'blob.put' ? this.cutUploads.shift() : undefined);
    this.opened.push({ options, process });
    if (op === 'save.fetch') void this.serveSave(options.sessionId, saveId, offset, process);
    return process;
  });
  private async serveSave(sessionId: string, saveId: string, offset: number, process: FakeProcess): Promise<void> {
    this.fetching += 1;
    this.mostFetching = Math.max(this.mostFetching, this.fetching);
    process.once('exit', () => { this.fetching -= 1; });
    process.once('error', () => { this.fetching -= 1; });
    await this.fetchGate;
    if (this.noLink.has(sessionId)) return process.lose('interrupted');
    const rest = this.saves.get(saveId)?.subarray(offset);
    if (!rest) return process.finish(MISSING_SAVE_EXIT);
    const cut = this.cutFetches.shift();
    const sent = rest.subarray(0, cut);
    this.fetched += sent.length;
    if (cut === undefined) process.finish(0, sent);
    else process.lose('interrupted', sent);
  }
  opsOf(op: string) { return this.opened.filter((o) => (o.options.op ?? 'claude') === op); }
}

let root: string;
let project: string;
let client: FakeClient;
let sessions: Map<string, RunnerSessionRecord>;
let pending: PendingPurge[];
let settings: { controlUrl: string; clientToken: string | null; claudeToken: string | null; githubToken: string | null };
let service: RunnerService;
let kits: RunnerKitStore;
let clock: number;
let claudeSettingsEnv: Record<string, string>;
let claudeConfig: { configDir: string; memoryDir: string | null; pluginDirs: string[] } | null;
let usageGate: RunnerServiceDeps['usageGate'];
/** Lines added to transcripts. */
let notices: Array<[string, string]>;
/** Logs handed over to be counted. */
let counted: Array<[string, string[]]>;
let storedIds: Set<string>;
/** Sessions the app has a turn running in. */
let running: Set<string>;
/** Prompts queued to continue sessions. */
let sentPrompts: Array<[string, string]>;

beforeEach(() => {
  running = new Set();
  sentPrompts = [];
  notices = [];
  counted = [];
  storedIds = new Set();
  claudeSettingsEnv = {};
  claudeConfig = null;
  usageGate = undefined;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-service-'));
  project = path.join(root, 'project');
  makeRepo(project);
  client = new FakeClient();
  sessions = new Map();
  pending = [];
  settings = { controlUrl: 'ws://control:8787', clientToken: 'client-secret', claudeToken: 'oauth-secret', githubToken: 'github_pat_secret' };
  kits = new RunnerKitStore(() => path.join(root, 'kits'));
  clock = 1_000_000;
  service = new RunnerService(serviceDeps());
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** The deps every test service shares: the fake remote client, the sessions map, the temp repo. */
function serviceDeps(overrides: Partial<RunnerServiceDeps> = {}): RunnerServiceDeps {
  const mine = client;
  const mineCounted = counted;
  return {
    now: () => clock,
    // A service goes on fetching after its test: without a control server it leaves the next test's sessions alone.
    settings: { get: () => (client === mine ? settings : { ...settings, controlUrl: '' }) },
    createClient: () => client as any,
    sessions: {
      get: async (id) => sessions.get(id) ?? null,
      mergeMetadata: async (id, patch) => {
        const s = sessions.get(id)!;
        sessions.set(id, { ...s, metadata: { ...(s.metadata ?? {}), ...patch } });
      },
      countLogs: async (id, logs) => { mineCounted.push([id, logs]); },
      storedMessageIds: async () => storedIds,
      addNotice: async (id, text) => { notices.push([id, text]); },
      isRunning: (id) => running.has(id),
      sendPrompt: async (id, prompt) => { sentPrompts.push([id, prompt]); },
      phases: async (ids) => new Map(ids.filter((id) => sessions.has(id)).map((id) => [id, (sessions.get(id)!.metadata?.phase as string | undefined) ?? null])),
    },
    git: new RunnerGit(),
    kits,
    pendingPurges: { load: () => pending, save: (list) => { pending = list; } },
    configDir: () => path.join(root, 'config'),
    tempDir: () => path.join(root, 'tmp'),
    logsDir: () => path.join(root, 'logs'),
    claudeSettingsEnv: async () => claudeSettingsEnv,
    claudeConfig: async () => claudeConfig,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    exitWaitMs: 50,
    saveWait: { pollMs: 2, turnEndMs: 200, recoverMs: 200 },
    retryPauseMs: { first: 5, max: 20 },
    resumePausesMs: [1, 1],
    get usageGate() { return usageGate; },
    ...overrides,
  };
}

/**
 * A service with a local runner as well as the remote control server. Each
 * client binds on connect by URL: the local runner's URL goes to the returned
 * `client`, anything else to the shared remote `client`.
 */
function localRunnerService(initial: { setUp?: boolean; running?: boolean }) {
  const state = { setUp: initial.setUp ?? true, running: initial.running ?? false, starts: 0 };
  const localClient = new FakeClient();
  const pick = (url: string) => (url.includes('127.0.0.1:54321') ? localClient : client);
  /** A client bound to whichever fake its connect URL names; listeners added before connect are passed on. */
  const routedClient = () => {
    let bound: FakeClient | null = null;
    const early: Array<[string, (...args: unknown[]) => void]> = [];
    return new Proxy({} as FakeClient, {
      get(_target, prop) {
        if (prop === 'connect') {
          return async (url: string, token: string) => {
            bound = pick(url);
            for (const [event, listener] of early) bound.on(event, listener);
            return bound.connect(url, token);
          };
        }
        if (prop === 'on' && !bound) return (event: string, listener: (...args: unknown[]) => void) => { early.push([event, listener]); };
        const target = bound ?? client;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  const service = new RunnerService(serviceDeps({
    createClient: () => routedClient() as any,
    local: {
      isSetUp: async () => state.setUp,
      target: async ({ start }) => {
        if (!state.setUp) return null;
        if (!state.running && start) {
          state.running = true;
          state.starts += 1;
        }
        return state.running ? { url: 'ws://127.0.0.1:54321/v1/connect', token: 'local-secret' } : null;
      },
    },
  }));
  return { service, client: localClient, state };
}

function addSession(id: string, metadata: Record<string, unknown> = { runner: { runnerId: 'runner-1' } }, title = 'Fix the parser') {
  sessions.set(id, { id, title, metadata, providerSessionId: null, workspacePath: project, worktreePath: null });
}

const ctx = (sessionId: string, resumesConversation = false) => ({ sessionId, workspacePath: project, resumesConversation });

function bundleHeads(bundle: Buffer): string {
  const file = path.join(root, `check-${Math.random()}.bundle`);
  fs.writeFileSync(file, bundle);
  return git(project, 'bundle', 'list-heads', file);
}

const BRANCH = 'runner/fix-the-parser-s1';
const LOG = '-workspaces/conv.jsonl';

interface RunnerWork { bundle: Buffer; branch: string; branchSha: string; checkpointSha: string }

/**
 * The runner ends a turn of the session: its conversation is now `conversation`,
 * and one save file holds that with the workspace's commits.
 */
function runnerSaves(sessionId: string, options: { conversation?: string; work?: RunnerWork; turn?: number; state?: string; manifest?: Partial<SaveManifest> } = {}) {
  const { conversation, work, turn = 1, state = 'stopped' } = options;
  const home = path.join(root, `runner-home-${sessionId}`);
  let conversationBundle = Buffer.alloc(0);
  if (conversation !== undefined) {
    if (!fs.existsSync(home)) {
      fs.mkdirSync(home);
      git(home, 'init', '-q', '-b', 'newest');
      git(home, 'config', 'user.email', 'runner@example.invalid');
      git(home, 'config', 'user.name', 'Runner');
    }
    fs.mkdirSync(path.join(home, path.dirname(LOG)), { recursive: true });
    fs.writeFileSync(path.join(home, LOG), conversation);
    git(home, 'add', '.');
    git(home, 'commit', '-q', '-m', 'saved');
    const file = path.join(root, `${sessionId}-conversation.bundle`);
    git(home, 'bundle', 'create', '-q', file, NEWEST_REF);
    conversationBundle = fs.readFileSync(file);
  }
  const manifest: SaveManifest = {
    version: 1, sessionId, turn,
    ...(work ? { branch: work.branch, branchSha: work.branchSha, checkpointSha: work.checkpointSha } : {}),
    ...(conversation !== undefined ? { conversationSha: git(home, 'rev-parse', 'HEAD') } : {}),
    workspaceBytes: work?.bundle.length ?? 0, conversationBytes: conversationBundle.length,
    ...options.manifest,
  };
  const data = Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), work?.bundle ?? Buffer.alloc(0), conversationBundle]);
  const save = { saveId: sha256(data), turn, bytes: data.length, at: `2026-12-24T10:00:${String(client.saves.size).padStart(2, '0')}Z` };
  client.saves.set(save.saveId, data);
  client.sessions = [
    ...client.sessions.filter((r) => r.sessionId !== sessionId),
    { ...client.sessions.find((r) => r.sessionId === sessionId), ...sessionRecord(sessionId, state), turn, savedTurn: turn, work: 'saved', save },
  ];
  return { save, data };
}

const sessionRecord = (sessionId: string, state = 'stopped') => ({
  sessionId, runnerId: 'runner-1', state, turn: 1, work: 'unsaved', bytes: { ws: 1, home: 1, docker: 0 }, processes: 0, envKey: DEFAULT_ENV_KEY,
});

const savedRepo = (sessionId: string) => path.join(root, 'kits', sessionId, 'conversation.git');
const savedConversation = (sessionId: string) => git(savedRepo(sessionId), 'show', `refs/heads/saved:${LOG}`);
const copiedCalls = () => client.controlRpc.mock.calls.filter(([m]) => m === 'session.copied').map(([, p]) => p);
const fetchOffsets = () => client.opsOf('save.fetch').map((o) => o.options.opArgs.offset);

/** A file of what a config.apply or conversation.restore brought, whose bundle needs nothing before it. */
function inBundle(bundle: Buffer, file: string): string {
  const repo = fs.mkdtempSync(path.join(root, 'bundle-'));
  git(repo, 'init', '-q', '--bare');
  fs.writeFileSync(path.join(repo, 'b.bundle'), bundle);
  git(repo, 'fetch', '-q', 'b.bundle', `${NEWEST_REF}:${NEWEST_REF}`);
  return git(repo, 'show', `${NEWEST_REF}:${file}`);
}

/** The session's only copy is the tar of its conversation from before conversations were commits. */
function storeKit(sessionId: string, conversation: string): void {
  const dir = path.join(root, `kit-${sessionId}`);
  fs.mkdirSync(path.join(dir, path.dirname(LOG)), { recursive: true });
  fs.writeFileSync(path.join(dir, LOG), conversation);
  fs.mkdirSync(kits.dir(sessionId), { recursive: true });
  execFileSync('tar', ['-C', dir, '-cf', kits.kitPath(sessionId), '.']);
}

/** The session's work in a runner's workspace: its branch with one commit, plus a checkpoint. */
function makeRunnerWork(sessionId: string, branch: string, base: string, uncommitted = false, devcontainer = false): RunnerWork {
  const runnerWs = path.join(root, `runner-${sessionId}`);
  git(root, 'clone', '-q', '-c', 'core.autocrlf=false', project, runnerWs);
  git(runnerWs, 'config', 'user.email', 'runner@example.invalid');
  git(runnerWs, 'config', 'user.name', 'Runner');
  git(runnerWs, 'checkout', '-q', '-b', branch, base);
  fs.writeFileSync(path.join(runnerWs, 'b.txt'), 'from runner\n');
  if (devcontainer) {
    fs.mkdirSync(path.join(runnerWs, '.devcontainer'));
    fs.writeFileSync(path.join(runnerWs, '.devcontainer', 'devcontainer.json'), '{"image":"node:24"}\n');
  }
  git(runnerWs, 'add', '.');
  git(runnerWs, 'commit', '-q', '-m', 'runner work');
  const branchSha = git(runnerWs, 'rev-parse', 'HEAD');
  if (uncommitted) {
    fs.writeFileSync(path.join(runnerWs, 'c.txt'), 'not committed\n');
    git(runnerWs, 'add', '.');
  }
  const tree = git(runnerWs, 'write-tree');
  const checkpointSha = git(runnerWs, 'commit-tree', tree, '-p', branchSha, '-m', 'checkpoint');
  git(runnerWs, 'update-ref', `refs/nimbalyst/checkpoints/${sessionId}`, checkpointSha);
  const file = path.join(root, `${sessionId}-workspace.bundle`);
  git(runnerWs, 'bundle', 'create', '-q', file, `refs/heads/${branch}`, `refs/nimbalyst/checkpoints/${sessionId}`, `^${base}`);
  return { bundle: fs.readFileSync(file), branch, branchSha, checkpointSha };
}

describe('RunnerService turn start', () => {
  it('keeps a session without a runner local and never connects', async () => {
    addSession('local-1', {});
    await expect(service.resolve(ctx('local-1'))).resolves.toBeNull();
    expect(client.connect).not.toHaveBeenCalled();
  });

  it('fails a runner session visibly when settings are incomplete, never running it locally', async () => {
    addSession('s-1');
    settings.claudeToken = null;
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/Claude token for runner sessions/);
    settings.claudeToken = 'oauth-secret';
    settings.clientToken = null;
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/Settings > Runners/);
    expect(client.connect).not.toHaveBeenCalled();
  });

  it('refuses a new session without a GitHub token before touching the runner, but runs a follow-up turn of its own conversation', async () => {
    usageGate = { check: vi.fn(async () => null), remember: vi.fn() };
    settings.githubToken = null;
    addSession('s-1');
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/no GitHub token for runner sessions.*Settings > Runners/s);
    // A fork's first turn is a new session too.
    addSession('fork-1');
    await expect(service.resolve(ctx('fork-1', true))).rejects.toThrow(/no GitHub token/);
    expect(usageGate.check).not.toHaveBeenCalled();
    expect(client.connect).not.toHaveBeenCalled();

    sessions.set('s-1', { ...sessions.get('s-1')!, providerSessionId: 'claude-conversation-1' });
    await expect(service.resolve(ctx('s-1', true))).resolves.not.toBeNull();
  });

  it('refuses an Anthropic API key as the Claude token before touching the runner', async () => {
    addSession('s-1');
    for (const apiKey of ['sk-ant-api03-abc', 'sk-ant-usr-abc']) {
      settings.claudeToken = apiKey;
      await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/API key.*Settings > Runners/s);
    }
    expect(client.connect).not.toHaveBeenCalled();
  });

  it('refuses a new session at the usage limit before touching the runner, keeping its prompt for the resume', async () => {
    addSession('s-1');
    const limit = { limitType: 'five_hour', resetsAtMs: 1_800_000_000_000 };
    usageGate = { check: vi.fn(async () => limit), remember: vi.fn() };

    const refused = await service.resolve({ ...ctx('s-1'), prompt: 'Fix the parser' }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ usageLimit: limit, message: expect.stringMatching(/usage limit reached \(5-hour limit, resets .*\)\. The runner session was not started/) });
    expect(usageGate.check).toHaveBeenCalledWith('oauth-secret');
    expect(client.connect).not.toHaveBeenCalled();
    expect(client.controlRpc).not.toHaveBeenCalled();
    await expect(service.refusedStartPrompt('s-1')).resolves.toBe('Fix the parser');
    // Moved off the runner: a resume must not resend the old prompt.
    const record = sessions.get('s-1')!;
    sessions.set('s-1', { ...record, metadata: { ...record.metadata, runner: null } });
    await expect(service.refusedStartPrompt('s-1')).resolves.toBeNull();
    sessions.set('s-1', record);

    // The limit reset: the start goes ahead and the kept prompt is dropped.
    usageGate.check = vi.fn(async () => null);
    await expect(service.resolve({ ...ctx('s-1'), prompt: 'Fix the parser' })).resolves.not.toBeNull();
    await expect(service.refusedStartPrompt('s-1')).resolves.toBeNull();
  });

  it('starts a new session at the usage limit when its runner keeps the prompt until that is over', async () => {
    addSession('s-1');
    usageGate = { check: vi.fn(async () => ({ limitType: 'five_hour', resetsAtMs: 1_800_000_000_000 })), remember: vi.fn() };
    await expect(service.prepareHosted(ctx('s-1'))).rejects.toThrow(/usage limit reached/);
    await expect(service.prepareHosted(ctx('s-1'), { waitsForLimit: true })).resolves.toMatchObject({ cwd: expect.any(String) });
  });

  it('checks a fork\'s first turn but never a turn that continues the session\'s own conversation, and remembers a limit a runner turn hit', async () => {
    addSession('fork-1');
    usageGate = { check: vi.fn(async () => ({ limitType: 'seven_day', resetsAtMs: null })), remember: vi.fn() };
    await expect(service.resolve(ctx('fork-1', true))).rejects.toThrow(/usage limit reached \(weekly limit\)/);

    addSession('s-1');
    sessions.set('s-1', { ...sessions.get('s-1')!, providerSessionId: 'claude-conversation-1' });
    usageGate.check = vi.fn(async () => ({ limitType: 'seven_day', resetsAtMs: null }));
    const execution = await service.resolve(ctx('s-1', true));
    expect(usageGate.check).not.toHaveBeenCalled();
    execution!.onUsageLimit!({ limitType: 'five_hour', resetsAtMs: 5 });
    expect(usageGate.remember).toHaveBeenCalledWith('oauth-secret', { limitType: 'five_hour', resetsAtMs: 5 });
  });

  it('sends the base history the mirror lacks, ensures the session, and spawns in its workspace with only the allowlisted env', async () => {
    addSession('s-1');
    const head = git(project, 'rev-parse', 'HEAD');
    const rootCommit = git(project, 'rev-list', '--max-parents=0', 'HEAD');

    const execution = await service.resolve(ctx('s-1'));

    expect(client.connect).toHaveBeenCalledWith('ws://control:8787', 'client-secret');
    expect(client.pushed).toHaveLength(1);
    expect(bundleHeads(client.pushed[0])).toContain(`${head} refs/nimbalyst/bases/s-1`);
    expect(client.opsOf('git.push')[0].options.opArgs).toEqual({ repoId: rootCommit, blobId: sha256(client.pushed[0]) });
    const ensure = client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')!;
    expect(ensure[1]).toEqual({
      sessionId: 's-1',
      runnerId: 'runner-1',
      // No dev-container config at the base: the runner's default image environment.
      repo: { repoId: rootCommit, baseSha: head, branch: 'runner/fix-the-parser-s1', envKey: DEFAULT_ENV_KEY },
    });
    expect(sessions.get('s-1')!.metadata!.runnerSync).toEqual({ branch: 'runner/fix-the-parser-s1', baseSha: head });
    expect(execution?.cwd).toBe('/workspaces/s-1');
    // Up to 30 minutes waiting for a prebuild, then up to 30 for a cold create.
    expect(ensure[2]).toEqual({ timeoutMs: 65 * 60_000 });

    execution!.spawnClaudeCodeProcess({
      command: '/local/claude', args: ['--output-format', 'stream-json'], cwd: project,
      env: { CLAUDE_CODE_ENTRYPOINT: 'cli', ANTHROPIC_API_KEY: 'local-key', HOME: '/home/me' },
      signal: new AbortController().signal,
    } as any);
    const spawn = client.opsOf('claude')[0].options;
    expect(spawn).toMatchObject({ runnerId: 'runner-1', sessionId: 's-1', cwd: '/workspaces/s-1', args: ['--output-format', 'stream-json'] });
    // Only allowlisted SDK variables travel, plus the tokens and the repo's commit identity (a runner clone has none).
    expect(spawn.env).toEqual({
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
      GH_TOKEN: 'github_pat_secret',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: expect.any(String),
      GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    });
  });

  it('forwards the Claude settings env variables with the value the local CLI would get, but not API keys', async () => {
    claudeSettingsEnv = {
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', ANTHROPIC_API_KEY: 'from-settings', ANTHROPIC_AUTH_TOKEN: 'from-settings',
      Path: 'C:\\tools', HOME: 'C:\\Users\\me', LC_ALL: 'en_US.UTF-8',
    };
    addSession('s-env');
    const execution = await service.resolve(ctx('s-env'));
    execution!.spawnClaudeCodeProcess({
      command: 'claude', args: [], cwd: project,
      env: {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', ANTHROPIC_API_KEY: 'local-key', ANTHROPIC_AUTH_TOKEN: 'local-token',
        Path: 'C:\\tools', HOME: 'C:\\Users\\me', LC_ALL: 'en_US.UTF-8',
      },
      signal: new AbortController().signal,
    } as any);
    const env = client.opsOf('claude')[0].options.env;
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
    // Credentials stay local, and this machine's paths would break the runner CLI's start.
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'Path', 'HOME', 'LC_ALL']) expect(env).not.toHaveProperty(name);
  });

  it('copies the Claude config before the CLI starts, again only after a change or a rebuild, and names the plugins', async () => {
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(path.join(configDir, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'skills', 'a', 'SKILL.md'), 'skill\n');
    const pluginDir = path.join(root, 'ext', 'planning');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{}');
    claudeConfig = { configDir, memoryDir: null, pluginDirs: [pluginDir] };
    addSession('s-cfg');

    const first = await service.resolve(ctx('s-cfg'));
    expect(client.timeline.slice(-1)).toEqual(['config.apply']);
    expect(inBundle(client.configs[0]!, 'config/skills/a/SKILL.md')).toBe('skill');
    expect(first!.plugins).toEqual([{ type: 'local', path: '/opt/nimbalyst/claude-home/nimbalyst-plugins/planning' }]);

    // Unchanged: not sent again, same plugins.
    const second = await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(1);
    expect(second!.plugins).toEqual(first!.plugins);

    fs.writeFileSync(path.join(configDir, 'skills', 'a', 'SKILL.md'), 'skill, edited\n');
    await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(2);

    // A rebuilt session lost its home volume: applied again from the runner's copy, after the conversation is restored.
    client.rebuilt = true;
    storeKit('s-cfg', 'hello\n');
    client.timeline.length = 0;
    await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(3);
    expect(client.configs[2]).toBeNull();
    expect(client.timeline.filter((t) => t === 'conversation.restore' || t === 'config.apply')).toEqual(['conversation.restore', 'config.apply']);

    // A prebuild includes the copy the runner holds.
    await service.prepareEnvironment(project, 'runner-1');
    const observed = client.controlRpc.mock.calls.find(([m]) => m === 'env.observe')![1];
    expect(observed.config).toEqual({ storeId: expect.any(String), commit: client.opsOf('config.apply').at(-1)!.options.opArgs.commit });
  });

  it('starts the turn when the control server refuses the Claude config op or the copy fails', async () => {
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    claudeConfig = { configDir, memoryDir: null, pluginDirs: [] };
    client.interruptOnce.set('config.apply', 'bad_request');
    addSession('s-refused');
    const refused = await service.resolve(ctx('s-refused'));
    expect(refused?.cwd).toBe('/workspaces/s-refused');
    expect(refused!.plugins).toEqual([]);
    expect(client.opsOf('config.apply')).toHaveLength(1); // not retried

    client.failOps.add('config.apply');
    addSession('s-failed-copy');
    // The failure, and a dev container built without the runner's Features, show once in the session.
    client.sessionExtra = { featuresMissing: ['ghcr.io/devcontainers/features/node@sha256:' + 'd'.repeat(64)] };
    const failed = await service.resolve(ctx('s-failed-copy'));
    expect(failed?.cwd).toBe('/workspaces/s-failed-copy');
    expect(failed!.notices).toEqual([
      expect.stringMatching(/^Runner: this session's dev container was built without the runner's Dev Container Features \(node\)/),
      expect.stringMatching(/^Runner: your Claude config could not be copied to this session: /),
    ]);
    expect((await service.resolve(ctx('s-failed-copy')))!.notices).toBeUndefined();
  });

  it('starts the session again and repeats the config copy when its VM stopped meanwhile, once', async () => {
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    claudeConfig = { configDir, memoryDir: null, pluginDirs: [] };
    addSession('s-1');
    await service.resolve(ctx('s-1'));

    // Rebuilt, so the unchanged config is applied again. The second ensure only starts the VM: the cut-off copy must not count.
    client.timeline.length = 0;
    client.rebuilt = true;
    storeKit('s-1', 'hello\n');
    client.stopVmDuringCopy = 1;
    const execution = await service.resolve(ctx('s-1'));
    expect(client.timeline.filter((t) => t === 'session.ensure' || t === 'config.apply'))
      .toEqual(['session.ensure', 'config.apply', 'session.ensure', 'config.apply']);
    expect(execution!.notices).toBeUndefined();

    client.stopVmDuringCopy = 2;
    fs.writeFileSync(path.join(configDir, 'CLAUDE.md'), 'rules, edited\n');
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/VM stopped/);
    expect(client.opsOf('claude')).toHaveLength(0);
  });

  it('gives the CLI the GitHub origin, GH_TOKEN and a credential helper that reads it; a follow-up turn without a token gets no credentials', async () => {
    const spawnEnv = async (sessionId: string, followUp = false) => {
      addSession(sessionId);
      if (followUp) sessions.set(sessionId, { ...sessions.get(sessionId)!, providerSessionId: `conversation-${sessionId}` });
      const execution = await service.resolve(ctx(sessionId, followUp));
      execution!.spawnClaudeCodeProcess({ command: 'claude', args: [], cwd: project, env: {}, signal: new AbortController().signal } as any);
      return client.opsOf('claude').at(-1)!.options.env as Record<string, string>;
    };
    git(project, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git');

    let env = await spawnEnv('s-2');
    expect(env).toMatchObject({
      NIM_GIT_ORIGIN: 'https://github.com/acme/widgets.git',
      GH_TOKEN: 'github_pat_secret',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
      GIT_AUTHOR_NAME: 'Test',
    });
    // The helper reads the token from the environment when git calls it; the value itself never holds it.
    expect(env.GIT_CONFIG_VALUE_0).toContain('$GH_TOKEN');
    expect(env.GIT_CONFIG_VALUE_0).not.toContain('github_pat_secret');

    // A remote that is not GitHub: no origin for the runner, the token still goes to gh and git.
    git(project, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widgets.git');
    env = await spawnEnv('s-3');
    expect(env.NIM_GIT_ORIGIN).toBeUndefined();
    expect(env.GH_TOKEN).toBe('github_pat_secret');

    // A follow-up turn after the token was removed: the origin travels, no credentials do.
    settings.githubToken = null;
    git(project, 'remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git');
    env = await spawnEnv('s-1', true);
    expect(env.NIM_GIT_ORIGIN).toBe('https://github.com/acme/widgets.git');
    expect(Object.keys(env).filter((k) => k === 'GH_TOKEN' || k.startsWith('GIT_CONFIG_'))).toEqual([]);

    // The token never reaches a log line.
    const logged = JSON.stringify([(service as any).deps.log.info.mock.calls, (service as any).deps.log.warn.mock.calls]);
    expect(logged).not.toContain('github_pat_secret');
    expect(logged).toContain('GitHub token set');
  });

  it('fails the turn instead of waiting forever when the control server does not answer', async () => {
    addSession('s-1');
    client.connect.mockImplementation(() => new Promise(() => {}));
    (service as any).deps.connectTimeoutMs = 30;
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/Cannot reach the control server/);
  });

  it('fails the turn with the runner\'s whole setup failure, naming the runner', async () => {
    addSession('s-1');
    const reason = 'session setup failed (exit 1): devcontainer up failed (exit 1): postCreateCommand from devcontainer.json failed.\n\nOutput:\n'
      + Array.from({ length: 200 }, (_, i) => `build step ${i}`).join('\n');
    const ensure = client.controlRpc.getMockImplementation()!;
    client.controlRpc.mockImplementation(async (method, params, options) => {
      if (method === 'session.ensure') throw Object.assign(new Error(reason), { code: 'internal' });
      return ensure(method, params, options);
    });
    await expect(service.resolve(ctx('s-1'))).rejects.toMatchObject({ code: 'internal', message: `Runner runner-1 could not start this session: ${reason}` });
    expect(client.opsOf('claude')).toEqual([]);
  });

  describe('a start without memory on the runner', () => {
    const LOW = 'The runner is low on memory.';
    let news: any[];
    /** The answers to the next session.ensure calls: an error code, or null to start. */
    let answers: Array<Promise<string | null> | string | null>;
    let events: any[];
    const ensures = () => client.controlRpc.mock.calls.filter(([m]) => m === 'session.ensure').map(([, params]) => params);
    const queueOf = () => sessions.get('s-1')!.metadata?.runnerQueue as any;
    const start = (over: Record<string, unknown> = {}) => service.resolve({ ...ctx('s-1'), prompt: 'build it', onProgress: () => {}, ...over });

    beforeEach(() => {
      news = [];
      events = [];
      answers = [];
      const answer = client.controlRpc.getMockImplementation()!;
      client.controlRpc.mockImplementation(async (method, params, options) => {
        if (method === 'state.events') return events as any;
        if (method === 'session.ensure') {
          client.timeline.push('asked');
          const code = await answers.shift();
          if (code) throw Object.assign(new Error(code === 'queued' ? LOW : code), { code });
        }
        return answer(method, params, options);
      });
      service = new RunnerService(serviceDeps({
        startProgressPoll: { firstPollMs: 2, pollMs: 2 }, queueTiming: { announceAfterMs: 0, retryPauseMs: 1 }, onQueueNews: (n) => news.push(n),
      }));
      addSession('s-1');
    });

    it('keeps asking with its place, also when the connection drops, and tells when it is queued and when it got in', async () => {
      const since = '2026-12-27T10:00:00.000Z';
      let queuedEnd!: (code: string) => void;
      answers = [new Promise((resolve) => { queuedEnd = resolve; }), 'disconnected', 'runner_offline', null];
      events = [{ id: 1, at: '', kind: 'runner.setup.progress', detail: { text: LOW, waiting: true, ahead: 2, since } }];
      const turn = start();
      await vi.waitFor(() => expect(news).toEqual([{ kind: 'queued', sessionId: 's-1', reason: LOW, ahead: 2 }]));
      expect(queueOf()).toMatchObject({ runnerId: 'runner-1', since, reason: LOW, ahead: 2, prompt: 'build it' });
      queuedEnd('queued');
      expect(await turn).toMatchObject({ describe: 'runner runner-1' });
      expect(ensures().map((p) => p.waitingSince)).toEqual([undefined, since, since, since]);
      expect(news.at(-1)).toMatchObject({ kind: 'started', sessionId: 's-1' });
      expect(queueOf()).toBeNull();
    });

    it('fails at once on what is not about memory, and does not retry a lost connection before it was queued', async () => {
      for (const code of ['runner_full', 'disconnected']) {
        answers = [code];
        await expect(start()).rejects.toMatchObject({ code });
      }
      expect(ensures()).toHaveLength(2);
      expect(news).toEqual([]);
    });

    it('ends when the turn is stopped, and leaves the queue', async () => {
      const stop = new AbortController();
      answers = ['queued', new Promise(() => {})];
      const turn = start({ signal: stop.signal });
      await vi.waitFor(() => expect(ensures()).toHaveLength(2));
      stop.abort();
      await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
      expect(client.timeline).toContain('session.cancelStart');
      expect(queueOf()).toBeNull();
      expect(news.filter((n) => n.kind === 'started')).toEqual([]);
    });

    it('is no longer queued when the start after an app restart fails before it reaches the queue', async () => {
      const stored = { runnerId: 'runner-1', since: '2026-12-27T10:00:00.000Z', reason: LOW, prompt: 'build it' };
      sessions.set('s-1', { ...sessions.get('s-1')!, metadata: { ...sessions.get('s-1')!.metadata, runnerQueue: stored } });
      client.connect.mockRejectedValue(new Error('unreachable'));
      await expect(start()).rejects.toThrow(/unreachable|Cannot reach/);
      expect(queueOf()).toBeNull();
    });

    it('fails when the connection is lost after it got in, as any start does, and tells nobody that it started', async () => {
      let lose!: (code: string) => void;
      answers = [new Promise((resolve) => { lose = resolve; })];
      events = [{ id: 1, at: '', kind: 'runner.setup.progress', detail: { text: LOW, waiting: true, ahead: 0 } }];
      const turn = start().catch((e: unknown) => e);
      await vi.waitFor(() => expect(news).toHaveLength(1));
      events.unshift({ id: 2, at: '', kind: 'session.waited_for_memory', detail: { admitted: true } });
      await vi.waitFor(() => expect(queueOf()).toBeNull());
      lose('disconnected');
      expect(await turn).toMatchObject({ code: 'disconnected' });
      expect(news.map((n) => n.kind)).toEqual(['queued']);
    });

    it('stays queued over an app restart: the state outlives a quit, and the next start asks for the old place', async () => {
      let quitting = false;
      service = new RunnerService(serviceDeps({ isQuitting: () => quitting }));
      answers = ['queued', new Promise((resolve) => setTimeout(() => { quitting = true; resolve('closed'); }, 5))];
      await expect(start()).rejects.toMatchObject({ code: 'closed' });
      const { since } = queueOf();
      service = new RunnerService(serviceDeps());
      await start();
      expect(ensures().at(-1)).toMatchObject({ waitingSince: since });
      expect(queueOf()).toBeNull();
    });
  });

  describe('progress of a slow start', () => {
    /** Newest first, as the control server answers; ids grow over the whole log. */
    let log: Array<{ id: number; at: string; sessionId: string; kind: string; detail?: Record<string, unknown> }>;
    const add = (sessionId: string, kind: string, detail?: Record<string, unknown>) => {
      log.unshift({ id: log.length + 1, at: '', sessionId, kind, ...(detail ? { detail } : {}) });
    };
    let release: (error?: Error) => void;
    let lines: string[];

    beforeEach(() => {
      log = [];
      lines = [];
      const answer = client.controlRpc.getMockImplementation()!;
      const ensured = new Promise<void>((resolve, reject) => { release = (error) => (error ? reject(error) : resolve()); });
      client.controlRpc.mockImplementation(async (method, params, options) => {
        if (method === 'state.events') return log.filter((e) => !params.sessionId || e.sessionId === params.sessionId) as any;
        if (method === 'session.ensure') await ensured;
        return answer(method, params, options);
      });
      service = new RunnerService(serviceDeps({ startProgressPoll: { firstPollMs: 5, pollMs: 5 } }));
      addSession('s-1');
    });
    const start = () => service.resolve({ ...ctx('s-1'), onProgress: (text: string) => { lines.push(text); } });
    const said = (text: string) => vi.waitFor(() => expect(lines.at(-1)).toContain(text));

    it('follows the prebuild the session waits for, then says it is ready', async () => {
      // An earlier start of the same session, whose steps are not this one's.
      add('s-1', 'runner.setup.progress', { text: 'old step' });
      add('s-1', 'session.create_failed');
      add('pb-b-1', 'base.queued', { ahead: 1 });
      add('s-1', 'session.waiting_for_base', { baseId: 'b-1' });
      const turn = start();
      await said('building another one first');
      add('pb-b-1', 'base.building');
      await said("Building this project's dev container");
      add('pb-b-1', 'runner.setup.progress', { text: 'step 2/5: RUN pnpm install' });
      await said('step 2/5: RUN pnpm install');
      add('s-1', 'session.waited_for_base', { baseId: 'b-1', state: 'ready', seconds: 252 });
      add('s-1', 'session.created');
      release();
      await turn;
      expect(lines).toHaveLength(4);
      expect(lines[3]).toBe('Dev container ready after 4 min 12 s. Starting the session.');
    });

    it('says that the runner makes room first', async () => {
      add('s-1', 'session.waiting_for_space', { usedBytes: 5 });
      const turn = start();
      await said("The runner's storage is full, so it is making room.");
      add('s-1', 'session.waited_for_space', { admitted: true, seconds: 40 });
      release();
      await turn;
      expect(lines).toHaveLength(1);
    });

    it('says that the runner restarts first', async () => {
      add('s-1', 'session.waiting_for_restart');
      const turn = start();
      await said('The runner is restarting to update.');
      add('s-1', 'session.waited_for_restart');
      release();
      await turn;
      expect(lines).toHaveLength(1);
    });

    it('reports the build inside the session when there was no prebuild to use', async () => {
      add('s-1', 'session.waiting_for_base', { baseId: 'b-1' });
      add('s-1', 'session.waited_for_base', { baseId: 'b-1', state: 'failed', seconds: 9 });
      add('s-1', 'runner.setup.progress', { text: 'running postCreateCommand' });
      const turn = start();
      await said('running postCreateCommand');
      expect(lines[0]).toContain('is being built in the session');
      release();
      await turn;
    });

    it('fails the turn only for the start itself, never for an unreadable event log', async () => {
      const answer = client.controlRpc.getMockImplementation()!;
      let reads = 0;
      client.controlRpc.mockImplementation(async (method, params, options) => {
        if (method === 'state.events') { reads += 1; throw new Error('timeout'); }
        return answer(method, params, options);
      });
      const turn = start();
      await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
      release();
      await turn;
      expect(lines).toEqual([]);
    });

    it('leaves build steps out of the recent events in Settings', async () => {
      add('s-1', 'session.created');
      add('pb-b-1', 'runner.setup.progress', { text: 'step 1/5' });
      expect((await service.getEvents({ limit: 1 })).map((e) => e.kind)).toEqual(['session.created']);
    });
  });

  it('reads the memory record of one runner, and nothing from a control server that keeps none', async () => {
    const report = { repos: [], runs: [] };
    client.controlRpc.mockImplementationOnce(async () => report as never);
    expect(await service.getMemory('runner-1', 's-1')).toBe(report);
    expect(client.controlRpc).toHaveBeenLastCalledWith('state.memory', { runnerId: 'runner-1', sessionId: 's-1' });
    client.controlRpc.mockImplementationOnce(async () => { throw new Error('unknown control method state.memory'); });
    expect(await service.getMemory('runner-1')).toBeNull();
    client.controlRpc.mockImplementationOnce(async () => { throw new Error('not connected'); });
    await expect(service.getMemory('runner-1')).rejects.toThrow('not connected');
  });

  it('sends nothing when the mirror already has the base', async () => {
    addSession('s-1');
    client.mirror.add(git(project, 'rev-parse', 'HEAD'));
    await service.resolve(ctx('s-1'));
    expect(client.opsOf('git.push')).toHaveLength(0);
  });

  it('uploads the history once when two sessions start together on the same runner and repo', async () => {
    addSession('s-1');
    addSession('s-2');
    const head = git(project, 'rev-parse', 'HEAD');
    client.afterPush = () => client.mirror.add(head);
    await Promise.all([service.resolve(ctx('s-1')), service.resolve(ctx('s-2'))]);
    expect(client.opsOf('git.push')).toHaveLength(1);
    // The second waited for the first, then probed again and found the mirror had it.
    expect(client.rpc.mock.calls.filter(([, method]) => method === 'git.mirrorHas')).toHaveLength(2);
  });

  it('continues an upload the link dropped where it stopped, in the same start and in the next one', async () => {
    fs.writeFileSync(path.join(project, 'large.bin'), randomBytes(6 * 1024 * 1024));
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'large');
    addSession('s-1');
    const lines: string[] = [];
    const start = () => service.resolve({ ...ctx('s-1'), onProgress: (text) => { lines.push(text); } });
    const MB = 1024 * 1024;

    // Two parts arrive, then the link carries nothing until the start gives up.
    client.cutUploads = [2 * MB, 2 * MB, 0, 0, 0, 0];
    await expect(start()).rejects.toThrow(/dropped during an upload of 6\.\d MB.*The runner keeps what arrived/s);
    expect(client.timeline).not.toContain('session.ensure');
    expect(lines).toContain(`The upload was cut off and continues at 2.0 MB of 6.0 MB.`);

    client.cutUploads = [MB];
    await start();
    expect(client.uploaded).toBe(client.pushed[0].length);
    expect(client.pushed).toHaveLength(1);
    expect(bundleHeads(client.pushed[0])).toContain(`${git(project, 'rev-parse', 'HEAD')} refs/nimbalyst/bases/s-1`);
  });

  it('starts nothing on a runner that has yet to update, saying that it does so by itself', async () => {
    addSession('s-1');
    client.listRunners.mockResolvedValue([{ runnerId: 'runner-1', name: 'VM', online: true, lastSeenAt: '', outdated: true }]);
    await expect(service.resolve(ctx('s-1'))).rejects.toThrow(/Runner VM .*updates itself once it is idle/);
    expect(client.timeline).toEqual([]);
  });

  it('keeps a recorded base instead of the current HEAD (a child starts from its parent commit)', async () => {
    const first = git(project, 'rev-parse', 'HEAD~1');
    addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerSync: { baseSha: first } });
    await service.resolve(ctx('s-1'));
    const ensure = client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')!;
    expect(ensure[1].repo.baseSha).toBe(first);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/bases/s-1')).toBe(first);
  });

  it('fetches the work of a session that the runner made first, since it starts at a commit only the runner had', async () => {
    const work = makeRunnerWork('s-1', BRANCH, git(project, 'rev-parse', 'HEAD'));
    addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerHosted: true, runnerSync: { baseSha: work.branchSha, branch: BRANCH } });
    client.sessions = [{ ...sessionRecord('s-1'), work: 'unsaved' }];
    await expect(service.prepareHosted(ctx('s-1', true))).rejects.toThrow(/still on runner runner-1/);

    runnerSaves('s-1', { conversation: 'after turn 1\n', work });
    await service.prepareHosted(ctx('s-1', true));
    expect(copiedCalls()).toHaveLength(1);
    expect(client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')![1].repo).toMatchObject({ baseSha: work.branchSha, branch: BRANCH, checkpointSha: work.checkpointSha });
  });

  it('restores the stored conversation before the CLI starts when the runner rebuilt the session', async () => {
    addSession('s-1');
    storeKit('s-1', 'saved as a tar\n');
    client.rebuilt = true;

    const execution = await service.resolve(ctx('s-1', true));

    expect(execution).not.toBeNull();
    expect(client.imported.map((bundle) => inBundle(bundle, LOG))).toEqual(['saved as a tar']);
    expect(client.opsOf('claude')).toHaveLength(0);
    expect(fs.existsSync(kits.kitPath('s-1'))).toBe(true);
  });

  it('fails the turn when a rebuilt session must resume but no conversation copy exists', async () => {
    addSession('s-1');
    client.rebuilt = true;
    await expect(service.resolve(ctx('s-1', true))).rejects.toThrow(/no copy of its conversation/);
  });
});

describe('RunnerService turn that lost its CLI', () => {
  const spawnCli = (execution: Awaited<ReturnType<RunnerService['resolve']>>) =>
    execution!.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal } as any) as unknown as FakeProcess;
  const fail = (process: FakeProcess, code: string) => process.emit('error', Object.assign(new Error(code), { code }));

  it('retries once when the VM stopped before the CLI could start, and again only after a CLI did start', async () => {
    addSession('s-1');
    const run = async (code: string, opened = false) => {
      const execution = await service.resolve(ctx('s-1'));
      const cli = spawnCli(execution);
      if (opened) cli.emit('opened', { processId: 'p-1' });
      fail(cli, code);
      return execution!.recover!({ claudeSessionId: null, progress: 'none' });
    };
    // Its daemon was about to restart: session.ensure waits for it.
    expect(await run('restarting')).toEqual({ kind: 'retry' });
    expect(await run('restarting')).toBeNull();
    expect(await run('not_found')).toEqual({ kind: 'retry' });
    expect(await run('not_found')).toBeNull();
    // The state of the process is unknown: a second CLI could run next to it.
    expect(await run('spawn_interrupted')).toBeNull();
    expect(await run('not_found')).toEqual({ kind: 'retry' });
    expect(await run('replaced', true)).toBeNull();
    expect(await run('not_found')).toEqual({ kind: 'retry' });
  });

  it('leaves a turn that failed for another reason alone', async () => {
    addSession('s-1');
    const execution = await service.resolve(ctx('s-1'));
    spawnCli(execution).emit('opened', { processId: 'p-1' });
    client.sessions = [{ ...sessionRecord('s-1'), turn: 2, interruptedTurn: 1 }];
    expect(await execution!.recover!({ claudeSessionId: 'conv', progress: 'working' })).toBeNull();
    expect(notices).toEqual([]);
  });

  describe('because its VM went down while this computer was away', () => {
    const entry = (uuid: string, type: 'user' | 'assistant', content: unknown, extra: object = {}) =>
      `${JSON.stringify({ type, uuid, sessionId: 'conv', message: { role: type, content, ...extra } })}\n`;
    const earlier = entry('u1', 'user', 'fix it') + entry('a1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]);
    async function loseCli() {
      storedIds.add('a1');
      addSession('s-1');
      const execution = await service.resolve(ctx('s-1'));
      const cli = spawnCli(execution);
      cli.emit('opened', { processId: 'p-1' });
      fail(cli, 'process_gone');
      return execution!;
    }

    it('waits for the save of the turn and gives back the messages that never arrived, without a new start', async () => {
      const execution = await loseCli();
      client.sessions = [{ ...sessionRecord('s-1'), saveError: 'the VM is being repaired' }];
      const recovery = execution.recover!({ claudeSessionId: 'conv', progress: 'working' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      runnerSaves('s-1', { conversation: earlier + entry('r1', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]) + entry('a2', 'assistant', 'Done.', { stop_reason: 'end_turn' }) });

      const recovered = await recovery;
      expect(recovered).toMatchObject({ kind: 'recovered', finished: true });
      expect((recovered as { chunks: Array<{ uuid: string }> }).chunks.map((chunk) => chunk.uuid)).toEqual(['r1', 'a2']);
      expect(client.timeline.filter((t) => t === 'session.ensure')).toHaveLength(1);
      expect(copiedCalls()).toHaveLength(1);

      // The turn's end finds nothing left to fetch.
      execution.onTurnEnd!();
      await service.whenSynced('s-1');
      expect(client.opsOf('save.fetch')).toHaveLength(1);
    });

    it('never passes off the conversation held here as this turn when the runner lost the session', async () => {
      runnerSaves('s-1', { conversation: earlier });
      addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerSync: { branch: BRANCH, baseSha: git(project, 'rev-parse', 'HEAD') } });
      client.runners = [{ runnerId: 'runner-1', online: true }];
      await service.refreshState();
      await vi.waitFor(() => expect(copiedCalls()).toHaveLength(1), { timeout: 5000 });

      const execution = await loseCli();
      client.sessions = [{ ...sessionRecord('s-1', 'failed'), turn: 2, bytes: { ws: 0, home: 0, docker: 0 } }];
      expect(await execution.recover!({ claudeSessionId: 'conv', progress: 'working' })).toBeNull();
    });
  });
});

describe('RunnerService turn cut off by a restart of its runner', () => {
  const entry = (uuid: string, type: 'user' | 'assistant', text: string, extra: object = {}) =>
    `${JSON.stringify({ type, uuid, sessionId: 'conv', message: { role: type, content: [{ type: 'text', text }], ...extra } })}\n`;
  const unfinished = entry('u1', 'user', 'fix it') + entry('a1', 'assistant', 'I look at it.') + entry('a2', 'assistant', 'Now the tests.');
  const finished = entry('u1', 'user', 'fix it') + entry('a1', 'assistant', 'Done.', { stop_reason: 'end_turn' });
  const online = { runnerId: 'runner-1', name: 'VM', online: true };
  const cutOff = () => { client.sessions = client.sessions.map((record) => ({ ...record, interruptedTurn: record.turn })); };
  /** Everything a state read starts has had time to happen. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  beforeEach(() => {
    client.runners = [online];
    addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerSync: { branch: BRANCH, baseSha: git(project, 'rev-parse', 'HEAD') } });
    sessions.set('s-1', { ...sessions.get('s-1')!, providerSessionId: 'conv' });
  });

  /** The app has the turn running when the runner ends its CLI, by a signal. */
  async function runningTurn() {
    const execution = (await service.resolve(ctx('s-1', true)))!;
    execution.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal } as any);
    const cli = client.opsOf('claude').at(-1)!.process;
    cli.emit('opened', { processId: 'p-1' });
    running.add('s-1');
    client.sessions = [{ ...sessionRecord('s-1'), interruptedTurn: 1 }];
    cli.finish(143);
    return execution;
  }

  it('ends quietly with the messages it missed, then continues once the runner is back', async () => {
    storedIds.add('a1');
    const execution = await runningTurn();
    client.listRunners.mockResolvedValue([{ ...online, restarting: true }]);
    client.runners = [{ ...online, restarting: true }];
    const recovery = execution.recover!({ claudeSessionId: 'conv', progress: 'working' });
    await vi.waitFor(() => expect(notices).toEqual([['s-1', 'The runner restarted to update. This session continues by itself once it is back.']]));
    runnerSaves('s-1', { conversation: unfinished });
    cutOff();
    await settle();
    expect(client.opsOf('save.fetch')).toEqual([]); // its daemon is going away

    client.listRunners.mockResolvedValue([online]);
    client.runners = [online];
    expect(await recovery).toMatchObject({ kind: 'recovered', quiet: true, chunks: [{ uuid: 'a2' }] });

    // The turn is still ending here.
    await service.refreshState();
    await settle();
    expect(sentPrompts).toEqual([]);

    running.clear();
    execution.onTurnEnd!();
    await service.refreshState();
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(1));
    expect(sentPrompts[0]).toEqual(['s-1', expect.stringMatching(/^Continue\.\n\n<NIMBALYST_SYSTEM_MESSAGE>.*restarted.*<\/NIMBALYST_SYSTEM_MESSAGE>$/s)]);
    await service.refreshState();
    await settle();
    expect(sentPrompts).toHaveLength(1);
  });

  it('ends quietly also when its work cannot be fetched in time', async () => {
    const execution = await runningTurn();
    runnerSaves('s-1', { conversation: unfinished });
    cutOff();
    client.noLink.add('s-1');
    expect(await execution.recover!({ claudeSessionId: 'conv', progress: 'working' })).toEqual({ kind: 'recovered', chunks: [], finished: false, quiet: true });
  });

  it('runs a turn again that had not begun', async () => {
    const execution = await runningTurn();
    expect(await execution.recover!({ claudeSessionId: 'conv', progress: 'none' })).toEqual({ kind: 'retry' });
    expect(notices).toEqual([]);
  });

  it('continues a turn that waited here for background work, and not one that had its answer', async () => {
    for (const [progress, prompts] of [['answered', 0], ['working', 1]] as const) {
      service = new RunnerService(serviceDeps());
      const execution = await runningTurn();
      const { save } = runnerSaves('s-1', { conversation: finished.replace('fix it', `fix it (${progress})`) });
      cutOff();
      expect(await execution.recover!({ claudeSessionId: 'conv', progress })).toMatchObject({ quiet: true });
      expect(notices).toHaveLength(prompts);
      running.clear();
      await service.refreshState();
      await vi.waitFor(() => expect(copiedCalls().some((call) => call.saveId === save.saveId)).toBe(true), { timeout: 3000 });
      await service.refreshState();
      // Dealt with: continued, or found to be complete.
      await vi.waitFor(() => expect(sessions.get('s-1')!.metadata!.runnerContinuedTurn).toBe(1), { timeout: 3000 });
      expect(sentPrompts).toHaveLength(prompts);
      sessions.set('s-1', { ...sessions.get('s-1')!, metadata: { ...sessions.get('s-1')!.metadata, runnerContinuedTurn: null } });
    }
  });

  it('continues a turn that was cut off while the app was closed, after copying it, and not again after another app start', async () => {
    runnerSaves('s-1', { conversation: unfinished });
    cutOff();
    await service.refreshState();
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(1), { timeout: 3000 });
    expect(savedConversation('s-1')).toBe(unfinished.trim());

    service = new RunnerService(serviceDeps());
    await service.refreshState();
    await settle();
    expect(sentPrompts).toHaveLength(1);

    // The continued turn is cut off too.
    runnerSaves('s-1', { conversation: unfinished + entry('a3', 'assistant', 'Almost.'), turn: 2 });
    cutOff();
    await service.refreshState();
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(2), { timeout: 3000 });
  });

  it('leaves a turn alone that the user stopped, also after another app start', async () => {
    const execution = await runningTurn();
    runnerSaves('s-1', { conversation: unfinished });
    cutOff();
    running.clear();
    execution.onStop!();
    execution.onTurnEnd!();
    await vi.waitFor(() => expect(copiedCalls()).toHaveLength(1), { timeout: 5000 });
    await service.refreshState();
    await settle();
    service = new RunnerService(serviceDeps());
    await service.refreshState();
    await settle();
    expect(sentPrompts).toEqual([]);
  });

  it('waits for a runner that can start the session, and tries again when the prompt could not be queued', async () => {
    runnerSaves('s-1', { conversation: unfinished });
    cutOff();
    for (const away of [{ online: false }, { outdated: true }, { restarting: true }]) {
      client.runners = [online];
      running.add('s-1');
      await service.refreshState();
      await settle(); // copied by now
      running.clear();
      client.runners = [{ ...online, ...away }];
      await service.refreshState();
      await settle();
      expect(sentPrompts).toEqual([]);
    }
    const deps = (service as any).deps as RunnerServiceDeps;
    const send = vi.spyOn(deps.sessions, 'sendPrompt').mockRejectedValueOnce(new Error('database is locked'));
    client.runners = [online];
    await service.refreshState();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await settle();
    await service.refreshState();
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(1));
  });

  it('continues neither an archived session, nor one that moved off the runner or is not here, nor one of the local runner', async () => {
    const base = sessions.get('s-1')!;
    sessions.set('archived', { ...base, id: 'archived', isArchived: true });
    sessions.set('moved', { ...base, id: 'moved', metadata: { ...base.metadata, runner: null } });
    client.sessions = ['archived', 'moved', 'elsewhere'].map((id) => ({ ...sessionRecord(id), work: 'copied', copiedTurn: 1, interruptedTurn: 1 }));
    const local = localRunnerService({ running: true });
    local.client.runners = [{ runnerId: LOCAL_RUNNER_ID, name: 'Local runner', online: true }];
    sessions.set('local', { ...base, id: 'local', metadata: { runner: { runnerId: LOCAL_RUNNER_ID } } });
    local.client.sessions = [{ ...sessionRecord('local'), runnerId: LOCAL_RUNNER_ID, work: 'copied', copiedTurn: 1, interruptedTurn: 1 }];
    vi.spyOn((local.service as any).transfer, 'readConversation').mockResolvedValue(unfinished);
    await local.service.refreshState();
    await settle();
    expect(sentPrompts).toEqual([]);
  });

  it('holds a new start back until the runner has restarted, before it sends anything there', async () => {
    client.listRunners.mockResolvedValue([{ ...online, online: false, restarting: true, outdated: true }]);
    const lines: string[] = [];
    const start = service.resolve({ ...ctx('s-1', true), onProgress: (text) => { lines.push(text); } });
    await vi.waitFor(() => expect(client.listRunners.mock.calls.length).toBeGreaterThan(2));
    expect(client.rpc).not.toHaveBeenCalled();
    expect(lines).toEqual(['The runner is restarting to update. The session starts once it is back.']);
    client.listRunners.mockResolvedValue([online]);
    expect(await start).not.toBeNull();
  });
});

describe('RunnerService turn end', () => {
  /** Runs a turn that ends with this work saved on the runner, until the save was tried to fetch. */
  async function turn(options: Parameters<typeof runnerSaves>[1] = {}) {
    if (!sessions.has('s-1')) addSession('s-1');
    const execution = await service.resolve(ctx('s-1'));
    const saved = runnerSaves('s-1', options);
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');
    return saved;
  }

  it('copies the runner\'s save of the turn: the conversation, the branch and the checkpoint, then says so', async () => {
    const work = makeRunnerWork('s-1', BRANCH, git(project, 'rev-parse', 'HEAD'));
    const { save } = await turn({ conversation: 'after turn 1\n', work });

    expect(savedConversation('s-1')).toBe('after turn 1');
    expect(git(project, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(work.branchSha);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/checkpoints/s-1')).toBe(work.checkpointSha);
    expect(copiedCalls()).toEqual([{ sessionId: 's-1', turn: 1, saveId: save.saveId, checkpointSha: work.checkpointSha }]);
    expect(sessions.get('s-1')!.metadata!.runnerSync).toMatchObject({ branchSha: work.branchSha, checkpointSha: work.checkpointSha, uncommitted: false });
    expect(fs.readdirSync(kits.dir('s-1'))).toEqual(['conversation.git']);

    await service.resolve(ctx('s-1', true));
    const ensures = client.controlRpc.mock.calls.filter(([m]) => m === 'session.ensure');
    expect(ensures[1][1].repo.checkpointSha).toBe(work.checkpointSha);
    // The agent did not touch the dev container: nothing to prebuild.
    expect(client.timeline).not.toContain('env.observe');
  });

  it('starts the next turn while the last one is still being copied', async () => {
    let open!: () => void;
    client.fetchGate = new Promise((resolve) => { open = resolve; });
    const ended = turn({ conversation: 'after turn 1\n' });
    await vi.waitFor(() => expect(client.fetching).toBe(1), { timeout: 5000 });
    await service.resolve(ctx('s-1', true));
    expect(copiedCalls()).toEqual([]);
    // A child spawned by that turn would start from the turn before, so its spawn asks.
    client.sessions = client.sessions.map((record) => ({ ...record, turn: 2, work: 'working' }));
    expect(await service.hasLastTurn('s-1', 5)).toBe(false);
    const waited = service.hasLastTurn('s-1', 5000);
    open();
    expect(await waited).toBe(true);
    await ended;
    expect(copiedCalls()).toHaveLength(1);
  });

  it('leaves a turn the runner cannot save yet to the runner, and copies it once a later state read shows its save', async () => {
    addSession('s-1');
    const execution = await service.resolve(ctx('s-1'));
    client.sessions = [{ ...sessionRecord('s-1'), saveError: 'no space left' }];
    client.runners = [{ runnerId: 'runner-1', online: true }];
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');
    expect(client.opsOf('save.fetch')).toEqual([]);

    runnerSaves('s-1', { conversation: 'late\n' });
    await service.refreshState();
    await vi.waitFor(() => expect(copiedCalls()).toHaveLength(1), { timeout: 5000 });
    expect(savedConversation('s-1')).toBe('late');
  });

  it('observes the new environment, after sending the branch to the mirror, when the agent changed the dev container', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const work = makeRunnerWork('s-1', BRANCH, base, false, true);
    client.mirror.add(base);
    await turn({ work });
    expect(client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')![1].repo.envKey).toBe(DEFAULT_ENV_KEY);

    const tree = git(project, 'rev-parse', `${work.branchSha}:.devcontainer`);
    const observes = client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe').map(([, p]) => p);
    expect(observes).toEqual([{ runnerId: 'runner-1', repoId: expect.any(String), envKey: `dc2:${tree}:${RUNTIME_KEY}`, commit: work.branchSha }]);
    // The mirror must hold the commit before the control server builds from it.
    expect(client.timeline.lastIndexOf('git.push')).toBeGreaterThan(client.timeline.indexOf('session.copied'));
    expect(client.timeline.lastIndexOf('git.push')).toBeLessThan(client.timeline.indexOf('env.observe'));
    expect(bundleHeads(client.pushed[client.pushed.length - 1])).toContain(`${work.branchSha} refs/heads/${BRANCH}`);

    // The same environment on the next turn is not observed again.
    await turn({ turn: 2, manifest: { branch: BRANCH, branchSha: work.branchSha, checkpointSha: work.checkpointSha } });
    expect(copiedCalls()).toHaveLength(2);
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe')).toHaveLength(1);
  });

  it('copies the rest when the session branch is checked out locally, which stays where it is', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    const work = makeRunnerWork('s-1', BRANCH, base);
    git(project, 'checkout', '-q', '-b', BRANCH);
    await turn({ conversation: 'one\n', work });

    expect(git(project, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(base);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/checkpoints/s-1')).toBe(work.checkpointSha);
    expect(copiedCalls()).toMatchObject([{ turn: 1, checkpointSha: work.checkpointSha }]);
    expect(savedConversation('s-1')).toBe('one');
    // A child takes branchSha as its base, so it must never name a commit this desktop did not fetch.
    expect((sessions.get('s-1')!.metadata as any).runnerSync.branchSha).toBeUndefined();
  });

  it('copies a save without new commits, keeping the checkpoint it already holds', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    await turn({ conversation: 'one\n' });
    expect(copiedCalls()).toEqual([{ sessionId: 's-1', turn: 1, saveId: expect.any(String) }]);
    // The session branch is visible from the first turn, at its base until the agent commits.
    expect(git(project, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(base);

    await turn({ turn: 2, conversation: 'two\n', manifest: { branch: BRANCH, branchSha: base, checkpointSha: base } });
    expect(copiedCalls()[1]).toMatchObject({ turn: 2, checkpointSha: base });
    expect(git(project, 'rev-parse', 'refs/nimbalyst/checkpoints/s-1')).toBe(base);
  });

  it('records uncommitted runner work when the checkpoint differs from the branch head', async () => {
    await turn({ work: makeRunnerWork('s-1', BRANCH, git(project, 'rev-parse', 'HEAD'), true) });
    expect((sessions.get('s-1')!.metadata as any).runnerSync.uncommitted).toBe(true);
  });

  it('says nothing and keeps the previous conversation when a save needs commits that are not here', async () => {
    await turn({ conversation: 'one\n' });
    const missing = 'd'.repeat(40);
    await turn({ turn: 2, conversation: 'two\n', manifest: { branch: BRANCH, branchSha: missing, checkpointSha: missing } });
    expect(savedConversation('s-1')).toBe('one');
    expect(copiedCalls()).toHaveLength(1);
  });
});

describe('RunnerService saves', () => {
  const branches = (id: string) => ({ runner: { runnerId: 'runner-1' }, runnerSync: { branch: `runner/${id}`, baseSha: git(project, 'rev-parse', 'HEAD') } });
  const copied = (count: number) => vi.waitFor(() => expect(copiedCalls()).toHaveLength(count), { timeout: 5000 });
  const failures = (s: RunnerService) => (s as any).deps.log.warn.mock.calls.filter(([m]: [string]) => /could not be copied/.test(m));

  beforeEach(() => {
    client.runners = [{ runnerId: 'runner-1', name: 'VM', online: true }];
    addSession('s-1', branches('s-1'));
  });

  it('continues a fetch the link dropped where it stopped, sending no byte twice', async () => {
    const { data } = runnerSaves('s-1', { conversation: `${randomBytes(400_000).toString('hex')}\n` });
    client.cutFetches = [150_000, 0, 100_000];
    await service.refreshState();
    await copied(1);
    expect(fetchOffsets()).toEqual([0, 150_000, 150_000, 250_000]);
    expect(client.fetched).toBe(data.length);
    expect(failures(service)).toEqual([]);
  });

  it('counts the logs of a save and writes them out, and has the save also when that fails', async () => {
    runnerSaves('s-1', { conversation: 'one\n' });
    await service.refreshState();
    await vi.waitFor(() => expect(fs.readFileSync(path.join(root, 'logs', LOG), 'utf8')).toBe('one\n'), { timeout: 5000 });
    expect(counted).toEqual([['s-1', ['one']]]);

    fs.rmSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs'), 'not a folder');
    runnerSaves('s-1', { conversation: 'one\ntwo\n', turn: 2 });
    await service.refreshState();
    await copied(2);
    expect(savedConversation('s-1')).toBe('one\ntwo');
    expect(failures(service)).toEqual([]);
  });

  it('continues after an app restart with what the last run had fetched', async () => {
    const { data } = runnerSaves('s-1', { conversation: `${randomBytes(400_000).toString('hex')}\n` });
    client.cutFetches = [150_000, 0, 0, 0];
    service = new RunnerService(serviceDeps({ retryPauseMs: { first: 60_000, max: 60_000 } }));
    await service.refreshState();
    await vi.waitFor(() => expect(failures(service)).toHaveLength(1));

    service = new RunnerService(serviceDeps());
    await service.refreshState();
    await copied(1);
    expect(fetchOffsets().at(-1)).toBe(150_000);
    expect(client.fetched).toBe(data.length);
  });

  it('fetches a file that arrived damaged again from the start', async () => {
    const { save } = runnerSaves('s-1', { conversation: 'one\n' });
    fs.mkdirSync(kits.dir('s-1'), { recursive: true });
    fs.writeFileSync(path.join(kits.dir('s-1'), `${save.saveId}.save`), 'x'.repeat(100));
    await service.refreshState();
    await copied(1);
    expect(fetchOffsets()).toEqual([100, 0]);
    expect(savedConversation('s-1')).toBe('one');
  });

  it('keeps a save twice without harm when the control server did not hear that it was copied', async () => {
    const work = makeRunnerWork('s-1', 'runner/s-1', git(project, 'rev-parse', 'HEAD'));
    runnerSaves('s-1', { conversation: 'one\n', work });
    const answer = client.controlRpc.getMockImplementation()!;
    let refuse = true;
    client.controlRpc.mockImplementation(async (method, params, options) => {
      if (method === 'session.copied' && refuse) {
        refuse = false;
        throw Object.assign(new Error('connection lost'), { code: 'disconnected' });
      }
      return answer(method, params, options);
    });
    await service.refreshState();
    await copied(2);
    expect(client.opsOf('save.fetch')).toHaveLength(1);
    expect(git(savedRepo('s-1'), 'rev-list', '--count', 'refs/heads/saved')).toBe('1');
    expect(git(project, 'rev-parse', 'refs/heads/runner/s-1')).toBe(work.branchSha);
  });

  it('fetches every session that is not here after a night offline, one at a time, whatever becomes of one of them', async () => {
    for (const id of ['s-2', 's-3', 's-4']) addSession(id, branches(id));
    // The oldest save never arrives. One belongs to another computer.
    for (const id of ['s-1', 's-2', 's-3', 's-4', 'elsewhere']) runnerSaves(id, { conversation: `${id}\n` });
    client.noLink.add('s-1');
    const answer = client.controlRpc.getMockImplementation()!;
    let offline = true;
    client.controlRpc.mockImplementation(async (method, params, options) => {
      if (offline) throw Object.assign(new Error('not connected'), { code: 'disconnected' });
      return answer(method, params, options);
    });
    await service.refreshState();
    expect(client.opsOf('save.fetch')).toEqual([]);

    offline = false;
    client.emit('connected');
    await copied(3);
    expect(copiedCalls().map((p) => p.sessionId)).toEqual(['s-2', 's-3', 's-4']);
    for (const id of ['s-2', 's-3', 's-4']) expect(savedConversation(id)).toBe(id);
    expect(client.mostFetching).toBe(1);

    // The failing one goes on being tried, and arrives once its link works.
    client.noLink.clear();
    await copied(4);
    expect(client.opsOf('save.fetch').some((o) => o.options.sessionId === 'elsewhere')).toBe(false);
  });

  it('fetches when a runner comes online, and nothing from one that is away', async () => {
    client.runners = [{ runnerId: 'runner-1', name: 'VM', online: false }];
    runnerSaves('s-1', { conversation: 'one\n' });
    await service.refreshState();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.opsOf('save.fetch')).toEqual([]);

    client.runners = [{ runnerId: 'runner-1', name: 'VM', online: true }];
    client.emit('runner_status', client.runners[0]);
    await copied(1);
  });

  it('fetches the session whose turn just ended before those that were waiting', async () => {
    for (const id of ['s-2', 's-3']) addSession(id, branches(id));
    let open!: () => void;
    client.fetchGate = new Promise((resolve) => { open = resolve; });
    const execution = await service.resolve(ctx('s-1'));
    for (const id of ['s-2', 's-3']) runnerSaves(id, { conversation: `${id}\n` });
    await service.refreshState();
    await vi.waitFor(() => expect(client.fetching).toBe(1));
    runnerSaves('s-1', { conversation: 's-1\n' });
    execution!.onTurnEnd!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    open();
    await copied(3);
    expect(copiedCalls().map((p) => p.sessionId)).toEqual(['s-2', 's-1', 's-3']);
  });

  it('asks once for a complete save when this computer lacks what the save builds on, and takes that one', async () => {
    const real = service['transfer'].receiveSave.bind(service['transfer']);
    const partial = runnerSaves('s-1', { conversation: 'one\n' });
    vi.spyOn(service['transfer'], 'receiveSave').mockImplementation(async (target, sync, save) => {
      if (save.saveId === partial.save.saveId) throw new Error('error: Repository lacks these prerequisite commits:\nerror: 1234');
      return real(target, sync, save);
    });
    const rpc = client.controlRpc.getMockImplementation()!;
    client.controlRpc.mockImplementation((...call) => (call[0] === 'session.save' ? new Promise(() => {}) : rpc(...call)));
    await service.refreshState();
    const asked = () => client.controlRpc.mock.calls.filter(([m]) => m === 'session.save').map(([, p]) => p);
    await vi.waitFor(() => expect(asked()).toEqual([{ sessionId: 's-1', full: true }]));
    // The runner may need long for it. The other saves do not wait.
    addSession('s-2', branches('s-2'));
    runnerSaves('s-2', { conversation: 'two\n' });
    await service.refreshState();
    await copied(1);
    expect(savedConversation('s-2')).toBe('two');
    runnerSaves('s-1', { conversation: 'one, whole\n' });
    client.emit('session_saved', client.sessions.find((s) => s.sessionId === 's-1')!);
    await copied(2);
    expect(savedConversation('s-1')).toBe('one, whole');
    expect(asked()).toHaveLength(1);
  });

  it('takes the newer save when it replaced the one it was fetching', async () => {
    const old = runnerSaves('s-1', { conversation: `${randomBytes(100_000).toString('hex')}\n` });
    client.cutFetches = [50_000];
    let open!: () => void;
    client.fetchGate = new Promise((resolve) => { open = resolve; });
    await service.refreshState();
    await vi.waitFor(() => expect(client.fetching).toBe(1));
    client.saves.delete(old.save.saveId);
    runnerSaves('s-1', { conversation: 'two\n', turn: 2 });
    client.cutFetches = [];
    open();
    await copied(1);
    expect(copiedCalls()[0]).toMatchObject({ turn: 2 });
    expect(savedConversation('s-1')).toBe('two');
    expect(fs.readdirSync(kits.dir('s-1'))).toEqual(['conversation.git']);
  });

  it('fetches the last turn before it rebuilds a session whose disks the runner has freed', async () => {
    client.runners = []; // only the start itself fetches
    const work = makeRunnerWork('s-1', 'runner/s-1', git(project, 'rev-parse', 'HEAD'));
    runnerSaves('s-1', { conversation: 'last turn\n', work, state: 'evicted' });
    client.rebuilt = true;
    const lines: string[] = [];
    await service.resolve({ ...ctx('s-1', true), onProgress: (text) => { lines.push(text); } });

    expect(lines[0]).toMatch(/^Fetching the last turn's work from the runner/);
    const order = client.timeline.filter((t) => ['save.fetch', 'session.ensure', 'conversation.restore'].includes(t));
    expect(order).toEqual(['save.fetch', 'session.ensure', 'conversation.restore']);
    expect(inBundle(client.imported[0], LOG)).toBe('last turn');
    const ensure = client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')![1];
    expect(ensure.repo.checkpointSha).toBe(work.checkpointSha);
    expect(bundleHeads(client.pushed.at(-1)!)).toContain(work.branchSha);
  });

  it('fails the start, keeping what arrived, when that last turn cannot be fetched', async () => {
    client.runners = [];
    const { data } = runnerSaves('s-1', { conversation: `${randomBytes(100_000).toString('hex')}\n`, state: 'purged' });
    client.cutFetches = [60_000, 0, 0, 0];
    await expect(service.resolve(ctx('s-1', true))).rejects.toThrow(/last turn is saved on runner runner-1 and could not be fetched.*send your message again/s);
    expect(client.timeline).not.toContain('session.ensure');

    await service.resolve(ctx('s-1', true));
    expect(client.fetched).toBe(data.length);
    expect(client.timeline).toContain('session.ensure');
  });
});

describe('RunnerService paused runner', () => {
  it('tells the running sessions of that runner once that they are paused, and once that they continue', async () => {
    addSession('s-1');
    addSession('s-2');
    for (const id of ['s-1', 's-2']) {
      const execution = await service.resolve(ctx(id));
      execution!.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal } as any);
    }
    client.opsOf('claude')[1].process.finish(0);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const status = (pausedForSpace: boolean, online = true) => client.emit('runner_status', { runnerId: 'runner-1', name: 'VM', online, pausedForSpace });
    status(false);
    expect(notices).toEqual([]);
    status(true);
    status(true);
    client.emit('runner_status', { runnerId: 'runner-2', online: true, pausedForSpace: false });
    status(false, false); // away: it cannot tell
    status(false);
    expect(notices).toEqual([
      ['s-1', "Paused: the runner's storage is full. It continues when there is space."],
      ['s-1', 'The runner has space again. This session continues.'],
    ]);
  });
});

describe('RunnerGit', () => {
  it('picks the same repo id for a repo with several roots, and reports an empty bundle instead of throwing', async () => {
    const rg = new RunnerGit();
    git(project, 'checkout', '-q', '--orphan', 'other');
    fs.writeFileSync(path.join(project, 'c.txt'), 'other root\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'other root');
    git(project, 'checkout', '-q', 'main');
    git(project, 'merge', '-q', '--allow-unrelated-histories', '-m', 'join', 'other');
    const roots = git(project, 'rev-list', '--max-parents=0', 'HEAD').split(/\s+/).sort();
    expect(roots).toHaveLength(2);
    expect(await rg.repoId(project)).toBe(roots[0]);

    const head = git(project, 'rev-parse', 'HEAD');
    git(project, 'update-ref', 'refs/nimbalyst/bases/x', head);
    expect(await rg.createBundle(project, path.join(root, 'empty.bundle'), ['refs/nimbalyst/bases/x'], [head])).toBe(false);
  });

  it('keys the environment by the .devcontainer folder, else .devcontainer.json, else the default image', async () => {
    const rg = new RunnerGit();
    const plain = git(project, 'rev-parse', 'HEAD');

    fs.writeFileSync(path.join(project, '.devcontainer.json'), '{"image":"node:24"}\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'json config');
    const withJson = git(project, 'rev-parse', 'HEAD');

    fs.mkdirSync(path.join(project, '.devcontainer'));
    fs.writeFileSync(path.join(project, '.devcontainer', 'devcontainer.json'), '{"image":"node:22"}\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'folder config');
    const withFolder = git(project, 'rev-parse', 'HEAD');

    expect(await rg.envKey(project, plain)).toBe(`default2:${RUNTIME_KEY}`);
    expect(await rg.envKey(project, withJson)).toBe(`dcj2:${git(project, 'rev-parse', `${withJson}:.devcontainer.json`)}:${RUNTIME_KEY}`);
    expect(await rg.envKey(project, withFolder)).toBe(`dc2:${git(project, 'rev-parse', `${withFolder}:.devcontainer`)}:${RUNTIME_KEY}`);
    // Paths are from the repository root, whatever folder of it the project is.
    fs.mkdirSync(path.join(project, 'sub'));
    expect(await rg.envKey(path.join(project, 'sub'), withFolder)).toBe(await rg.envKey(project, withFolder));
  });

  it('ends every envKey with a hash of the runtime pins, so a new Node, Corepack or default image keys new environments', () => {
    expect(RUNTIME_KEY).toMatch(/^[0-9a-f]{12}$/);
    expect(RUNTIME_KEY).toBe(runtimeKey(RUNNER_DEV_CONTAINER_FEATURES, RUNNER_DEFAULT_DEV_DOCKERFILE));
    const [[ref, options], [corepackRef, corepackOptions]] = Object.entries(RUNNER_DEV_CONTAINER_FEATURES);
    expect(options.version).toBe(RUNNER_NODE_VERSION);
    expect(runtimeKey({ ...RUNNER_DEV_CONTAINER_FEATURES, [ref]: { ...options, version: '26.16.0' } })).not.toBe(RUNTIME_KEY);
    expect(runtimeKey({ ...RUNNER_DEV_CONTAINER_FEATURES, [corepackRef]: { ...corepackOptions, version: '0.38.0' } })).not.toBe(RUNTIME_KEY);
    expect(runtimeKey(RUNNER_DEV_CONTAINER_FEATURES, RUNNER_DEFAULT_DEV_DOCKERFILE.replace('bookworm-slim', 'trixie-slim'))).not.toBe(RUNTIME_KEY);
    // The longest key (a sha256 repository's tree id) still fits the control server's ENV_KEY.
    expect(`dcj2:${'a'.repeat(64)}:${RUNTIME_KEY}`).toMatch(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/);
    expect(DEFAULT_ENV_KEY).toBe(`default2:${RUNTIME_KEY}`);
    // Settings > Runners still names them, and the keys of older bases too.
    expect(formatEnvKey(DEFAULT_ENV_KEY)).toBe('Default image');
    expect(formatEnvKey(`dc2:${'ab12cd3'.padEnd(40, '0')}:${RUNTIME_KEY}`)).toBe('dev container ab12cd3');
    expect(formatEnvKey('default2')).toBe('Default image');
    expect(formatEnvKey(`dcj2:${'ab12cd3'.padEnd(40, '0')}`)).toBe('dev container ab12cd3');
  });

  it('derives the https URL of a GitHub origin and nothing for other remotes or none', async () => {
    const want = 'https://github.com/acme/widgets.git';
    for (const url of [
      'https://github.com/acme/widgets',
      'https://github.com/acme/widgets.git',
      'https://github.com/acme/widgets/',
      'https://someone:secret@github.com/acme/widgets.git',
      'git@github.com:acme/widgets.git',
      'git@github.com:acme/widgets',
      'ssh://git@github.com/acme/widgets.git',
      'ssh://git@github.com/acme/widgets',
      ' https://GitHub.com/acme/widgets.git\n',
    ]) expect(githubHttpsUrl(url)).toBe(want);
    expect(githubHttpsUrl('git@github.com:acme/my.repo.js.git')).toBe('https://github.com/acme/my.repo.js.git');
    for (const url of [
      'https://gitlab.com/acme/widgets.git',
      'git@gitlab.com:acme/widgets.git',
      'https://github.com.evil.example/acme/widgets.git',
      'https://github.com/acme',
      'https://github.com/acme/widgets/tree/main',
      'http://github.com/acme/widgets.git',
      '/srv/git/widgets.git',
      '',
    ]) expect(githubHttpsUrl(url)).toBeUndefined();

    const rg = new RunnerGit();
    expect(await rg.githubOrigin(project)).toBeUndefined();
    git(project, 'remote', 'add', 'origin', 'ssh://git@github.com/acme/widgets.git');
    expect(await rg.githubOrigin(project)).toBe(want);
    git(project, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widgets.git');
    expect(await rg.githubOrigin(project)).toBeUndefined();
  });

  it('adds the credential helper after existing GIT_CONFIG_* entries, and git answers github.com with GH_TOKEN', () => {
    expect(withGithubCredentialHelper({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_VALUE_1: '2' }))
      .toMatchObject({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_KEY_2: 'credential.https://github.com.helper' });

    // Real git, isolated from this machine's system and global config (and any credential manager there).
    const emptyConfig = path.join(root, 'empty.gitconfig');
    fs.writeFileSync(emptyConfig, '');
    const { GIT_ASKPASS: _askpass, SSH_ASKPASS: _sshAskpass, ...baseEnv } = process.env;
    const env = {
      ...baseEnv,
      ...withGithubCredentialHelper({}),
      GH_TOKEN: 'dummy-token-123',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_TERMINAL_PROMPT: '0',
    };
    const fill = (url: string) => execFileSync('git', ['credential', 'fill'], { cwd: project, env, input: `url=${url}\n\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    const answer = fill('https://github.com/acme/widgets.git');
    expect(answer).toContain('username=x-access-token\n');
    expect(answer).toContain('password=dummy-token-123\n');
    // Another host gets nothing from this helper (and with prompts off, git fails instead of asking).
    expect(() => fill('https://gitlab.com/acme/widgets.git')).toThrow();
  });
});

describe('RunnerRepoNames', () => {
  it('names repos after the most recent project that has them, and leaves out repos never opened here', async () => {
    const ids: Record<string, string> = { '/p/fork': 'aaa', '/p/upstream': 'aaa', '/p/no-origin': 'bbb' };
    const repoId = vi.fn(async (dir: string) => ids[dir] ?? Promise.reject(new Error('not a git repository')));
    const names = new RunnerRepoNames({
      projects: () => ['/p/deleted', '/p/fork', '/p/upstream', '/p/no-origin'],
      repoId,
      remoteName: async (dir) => (dir === '/p/no-origin' ? null : `me${dir.slice(2)}`),
      now: () => clock,
    });
    const expected = { aaa: 'me/fork', bbb: 'no-origin' };
    expect(await names.resolve(['aaa', 'bbb', 'ccc'])).toEqual(expected);
    // The state is polled: the history walk must not repeat.
    expect(await names.resolve(['aaa', 'bbb', 'ccc'])).toEqual(expected);
    expect(repoId).toHaveBeenCalledTimes(4);

    // A project that had no commits yet is found once it has some.
    ids['/p/deleted'] = 'ccc';
    clock += 5 * 60_000;
    expect(await names.resolve(['ccc'])).toEqual({ ccc: 'me/deleted' });
  });
});

describe('RunnerService prebuilt environments', () => {
  it('sends HEAD to the mirror, then observes its environment, once per pick window', async () => {
    const head = git(project, 'rev-parse', 'HEAD');
    const rootCommit = git(project, 'rev-list', '--max-parents=0', 'HEAD');

    const result = await service.prepareEnvironment(project, 'runner-1');

    expect(result).toEqual({ status: 'observed', envKey: DEFAULT_ENV_KEY, base: { baseId: 'b-000000000001', state: 'building' } });
    expect(client.opsOf('git.push')).toHaveLength(1);
    expect(client.opsOf('git.push')[0].options).toMatchObject({ runnerId: 'runner-1', sessionId: 'prepare-runner-1', opArgs: { repoId: rootCommit } });
    expect(bundleHeads(client.pushed[0])).toContain(`${head} refs/nimbalyst/prepare/runner-1`);
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe').map(([, p]) => p))
      .toEqual([{ runnerId: 'runner-1', repoId: rootCommit, envKey: DEFAULT_ENV_KEY, commit: head }]);
    expect(client.timeline.indexOf('git.push')).toBeLessThan(client.timeline.indexOf('env.observe'));

    // Picking it again right away (or twice at once) observes nothing new.
    const [again, concurrent] = await Promise.all([
      service.prepareEnvironment(project, 'runner-1'),
      service.prepareEnvironment(project, 'runner-1'),
    ]);
    expect(again).toEqual({ status: 'recent', envKey: DEFAULT_ENV_KEY });
    expect(concurrent).toEqual({ status: 'recent', envKey: DEFAULT_ENV_KEY });
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe')).toHaveLength(1);

    // Another runner, or the same one later, is observed.
    await service.prepareEnvironment(project, 'runner-2');
    clock += 6 * 60_000;
    client.mirror.add(head);
    await service.prepareEnvironment(project, 'runner-1');
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe').map(([, p]) => p.runnerId)).toEqual(['runner-1', 'runner-2', 'runner-1']);
    // The mirror already had HEAD the last time: observed without a push.
    expect(client.opsOf('git.push')).toHaveLength(2);
  });

  it('shares one observe between concurrent picks', async () => {
    const results = await Promise.all([service.prepareEnvironment(project, 'runner-1'), service.prepareEnvironment(project, 'runner-1')]);
    expect(results.map((r) => r.status)).toEqual(['observed', 'observed']);
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe')).toHaveLength(1);
  });

  it('answers a status instead of throwing for a project without git, an unset control server, or a failing runner', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    expect((await service.prepareEnvironment(plain, 'runner-1')).status).toBe('not-git');
    expect(client.connect).not.toHaveBeenCalled();

    client.rpc.mockRejectedValueOnce(Object.assign(new Error('runner runner-1 is not connected'), { code: 'runner_offline' }));
    expect(await service.prepareEnvironment(project, 'runner-1')).toEqual({ status: 'failed', error: 'runner runner-1 is not connected' });
    // A failure is not remembered: the next pick tries again.
    expect((await service.prepareEnvironment(project, 'runner-1')).status).toBe('observed');

    settings.clientToken = null;
    expect(await service.prepareEnvironment(project, 'runner-1')).toEqual({ status: 'not-configured' });
  });

  it('lists prebuilt environments without the deleted ones, and keeps working against a control server without them', async () => {
    client.bases = [
      { baseId: 'b-1', runnerId: 'runner-1', state: 'ready' },
      { baseId: 'b-2', runnerId: 'runner-1', state: 'deleted' },
    ];
    expect((await service.refreshState()).bases.map((b) => b.baseId)).toEqual(['b-1']);

    client.basesError = Object.assign(new Error('unknown method state.bases'), { code: 'bad_request' });
    const older = await service.refreshState();
    expect(older.error).toBeUndefined();
    expect(older.bases).toEqual([]);
  });
});

describe('RunnerService completed sessions', () => {
  it('reports each phase that differs from the control server\'s record, and nothing for sessions it cannot speak for', async () => {
    const runner = { runnerId: 'runner-1' };
    addSession('newly-complete', { runner, phase: 'complete' });
    addSession('reopened', { runner, phase: 'implementing' });
    addSession('already-known', { runner, phase: 'complete' });
    addSession('no-phase', { runner });
    addSession('evicted', { runner, phase: 'complete' });
    addSession('older-server', { runner, phase: 'complete' });
    client.sessions = [
      { sessionId: 'newly-complete', state: 'stopped', completed: false },
      { sessionId: 'reopened', state: 'stopped', completed: true },
      { sessionId: 'already-known', state: 'slim', completed: true },
      { sessionId: 'no-phase', state: 'running', completed: false },
      { sessionId: 'evicted', state: 'evicted', completed: false },
      { sessionId: 'older-server', state: 'stopped' },
      { sessionId: 'another-computers', state: 'stopped', completed: true },
    ];

    await service.refreshState();

    const reported = () => client.controlRpc.mock.calls.filter(([m]) => m === 'session.setCompleted').map(([, p]) => p);
    await vi.waitFor(() => expect(reported()).toEqual([
      { sessionId: 'newly-complete', completed: true },
      { sessionId: 'reopened', completed: false },
    ]));
  });
});

describe('RunnerService local runner', () => {
  it('runs a local runner session through the local runner\'s control server, starting it first', async () => {
    settings = { ...settings, controlUrl: '', clientToken: null };
    const local = localRunnerService({ running: false });
    addSession('s-1', { runner: { runnerId: LOCAL_RUNNER_ID } });

    const execution = await local.service.resolve(ctx('s-1'));
    expect(execution).not.toBeNull();
    expect(local.state.starts).toBe(1);
    expect(local.client.connect).toHaveBeenCalledWith('ws://127.0.0.1:54321/v1/connect', 'local-secret');
    expect(local.client.timeline).toContain('session.ensure');
    expect(client.connect).not.toHaveBeenCalled();
  });

  it('does not promise to continue a turn that the user ended by stopping the local runner', async () => {
    const local = localRunnerService({ running: true });
    addSession('s-1', { runner: { runnerId: LOCAL_RUNNER_ID } });
    const execution = (await local.service.resolve(ctx('s-1')))!;
    execution.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal } as any);
    const cli = local.client.opsOf('claude').at(-1)!.process;
    cli.emit('opened', { processId: 'p-1' });
    local.client.sessions = [{ ...sessionRecord('s-1'), runnerId: LOCAL_RUNNER_ID, interruptedTurn: 1 }];
    cli.finish(143);
    expect(await execution.recover!({ claudeSessionId: 'conv', progress: 'working' })).toBeNull();
    expect(notices).toEqual([]);
  });

  it('fails a local runner session that is not set up, saying where to set it up', async () => {
    const local = localRunnerService({ setUp: false });
    addSession('s-1', { runner: { runnerId: LOCAL_RUNNER_ID } });
    await expect(local.service.resolve(ctx('s-1'))).rejects.toThrow(/local runner is not set up/);
  });

  it('lists remote and local runners together, a stopped local runner as offline without starting it', async () => {
    client.runners = [{ runnerId: 'runner-1', name: 'VM', online: true }];
    const local = localRunnerService({ running: false });
    const stopped = await local.service.refreshState();
    expect(stopped.configured).toBe(true);
    expect(stopped.runners.map((r) => [r.runnerId, r.online])).toEqual([['runner-1', true], [LOCAL_RUNNER_ID, false]]);
    expect(local.state.starts).toBe(0);

    local.state.running = true;
    local.client.runners = [{ runnerId: LOCAL_RUNNER_ID, name: 'Local runner', online: true }];
    const running = await local.service.refreshState();
    expect(running.runners.map((r) => [r.runnerId, r.online])).toEqual([['runner-1', true], [LOCAL_RUNNER_ID, true]]);

    // The remote control server failing keeps its last runners and names the failure as its own.
    client.controlRpc.mockRejectedValueOnce(new Error('connection reset'));
    const remoteDown = await local.service.refreshState();
    expect(remoteDown.connectionErrors).toEqual({ remote: 'connection reset' });
    expect(remoteDown.runners.map((r) => r.runnerId)).toEqual(['runner-1', LOCAL_RUNNER_ID]);
  });

  it('counts as set up with only the local runner, and prepares only on it', async () => {
    settings = { ...settings, controlUrl: '', clientToken: null };
    const local = localRunnerService({ running: true });
    local.client.runners = [{ runnerId: LOCAL_RUNNER_ID, name: 'Local runner', online: true }];
    const onlyLocal = await local.service.refreshState();
    expect(onlyLocal.configured).toBe(true);
    expect(onlyLocal.error).toBeUndefined();
    expect(await local.service.prepareEnvironment(project, 'runner-1')).toEqual({ status: 'not-configured' });
    expect((await local.service.prepareEnvironment(project, LOCAL_RUNNER_ID)).status).toBe('observed');
  });
});

describe('RunnerService actions on one session of a runner', () => {
  const calls = (method: string) => client.controlRpc.mock.calls.filter(([m]) => m === method);

  it('saves, frees and deletes a session this computer does not have, with time to finish, and reads the runners again', async () => {
    const states = vi.fn();
    service.onState(states);
    const ended: string[] = [];
    service.onPurge((id) => void ended.push(id));
    pending = [{ sessionId: 'left-over', reason: 'archived', runnerId: 'runner-1' }];

    await service.saveOnRunner('runner-1', 'left-over');
    expect(calls('session.save')).toEqual([['session.save', { sessionId: 'left-over' }, { timeoutMs: 35 * 60_000 }]]);
    await service.freeOnRunner('runner-1', 'left-over');
    expect(calls('session.free')).toEqual([['session.free', { sessionId: 'left-over' }, { timeoutMs: 10 * 60_000 }]]);
    expect(ended).toEqual([]);

    const partial = path.join(kits.dir('left-over'), `${'a'.repeat(64)}.save`);
    fs.mkdirSync(kits.dir('left-over'), { recursive: true });
    fs.writeFileSync(partial, 'half');
    pending = [{ sessionId: 'left-over', reason: 'archived', runnerId: 'runner-1' }];
    await service.deleteFromRunner('runner-1', 'left-over');
    expect(calls('session.purge').at(-1)![1]).toMatchObject({ sessionId: 'left-over', force: true });
    expect(ended).toContain('left-over');
    expect(pending).toEqual([]);
    expect(fs.existsSync(partial)).toBe(false);
    expect(states.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects with the control server\'s reason, keeping nothing for a retry, and still reads the runners again', async () => {
    client.purgeError = new Error('runner runner-1 is not connected');
    const states = vi.fn();
    service.onState(states);
    await expect(service.deleteFromRunner('runner-1', 's-1')).rejects.toThrow('runner runner-1 is not connected');
    expect(pending).toEqual([]);
    expect(states).toHaveBeenCalled();
  });

  it('asks the control server to update a runner, by force or not, and passes on its refusal', async () => {
    await service.updateRunner('runner-1', false);
    await service.updateRunner('runner-1', true);
    expect(calls('runner.update').map(([, params]) => params)).toEqual([{ runnerId: 'runner-1' }, { runnerId: 'runner-1', force: true }]);
    client.controlRpc.mockRejectedValueOnce(new Error('this runner has no updater'));
    await expect(service.updateRunner('runner-1', false)).rejects.toThrow('this runner has no updater');
  });

  it('reads the largest folders from the runner, and tells "never read" from a failure', async () => {
    const usage = { at: '2026-12-24T16:00:00.000Z', folders: [{ part: 'ws', path: 'node_modules', bytes: 1 }] };
    client.rpc.mockResolvedValueOnce(usage as any);
    expect(await service.sessionUsage('runner-1', 's-1')).toEqual(usage);
    expect(client.rpc).toHaveBeenLastCalledWith('runner-1', 'session.usage', { sessionId: 's-1' });

    client.rpc.mockRejectedValueOnce(Object.assign(new Error('never read'), { code: 'not_found' }));
    expect(await service.sessionUsage('runner-1', 's-1')).toBeNull();
    client.rpc.mockRejectedValueOnce(Object.assign(new Error('runner runner-1 is not connected'), { code: 'runner_offline' }));
    await expect(service.sessionUsage('runner-1', 's-1')).rejects.toThrow('not connected');
  });

  it('says in the state why a save could not be copied, until it is', async () => {
    client.runners = [{ runnerId: 'runner-1', online: true }];
    addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerSync: { branch: BRANCH, baseSha: git(project, 'rev-parse', 'HEAD') } });
    runnerSaves('s-1', { conversation: 'hello\n' });
    client.noLink.add('s-1');
    await service.refreshState();
    await vi.waitFor(async () => {
      expect((await service.refreshState()).copyErrors).toEqual({ 's-1': { message: expect.stringContaining('interrupted'), at: expect.any(String) } });
    });

    client.noLink.clear();
    await vi.waitFor(() => expect(copiedCalls()).toHaveLength(1), { timeout: 5000 });
    expect((await service.refreshState()).copyErrors).toBeUndefined();
  });
});

describe('RunnerService purge', () => {
  it('purges only runner sessions, keeps failures for a retry, and clears them once the retry succeeds', async () => {
    client.purgeError = new Error('control server unreachable');
    // Port forwards end on archive even when the purge itself fails.
    const purging: string[] = [];
    service.onPurge((id) => void purging.push(id));
    await service.purgeSessions([
      { id: 'local-1', metadata: {} },
      { id: 's-1', metadata: { runner: { runnerId: 'runner-1' } } },
    ], 'archived');

    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', reason: 'archived' }]);
    expect(pending).toEqual([{ sessionId: 's-1', reason: 'archived', runnerId: 'runner-1' }]);
    expect(purging).toEqual(['s-1']);

    // The next connection is when it can work again.
    client.purgeError = null;
    client.emit('connected');
    await vi.waitFor(() => expect(pending).toEqual([]));
  });

  it('tells a runner that was away of an archived session as soon as it is back, with this computer connected all along', async () => {
    client.purgeError = Object.assign(new Error('runner runner-1 is not connected'), { code: 'runner_offline' });
    await service.purgeSessions([{ id: 's-1', metadata: { runner: { runnerId: 'runner-1' } } }], 'archived');
    expect(pending).toHaveLength(1);

    client.purgeError = null;
    client.controlRpc.mockClear();
    client.emit('runner_status', { runnerId: 'runner-2', online: true });
    client.emit('runner_status', { runnerId: 'runner-1', online: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge')).toEqual([]);
    client.emit('runner_status', { runnerId: 'runner-1', online: true });
    await vi.waitFor(() => expect(pending).toEqual([]));
  });

  it('purges by id, reading each session to skip local ones', async () => {
    addSession('s-1');
    addSession('local-1', {});
    await service.purgeSessionIds(['s-1', 'local-1', 'missing'], 'archived');
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', reason: 'archived' }]);
  });

  it('still fetches the save of an archived session, and forces out a deleted one with what was fetched of it', async () => {
    client.runners = [{ runnerId: 'runner-1', online: true }];
    const metadata = { runner: { runnerId: 'runner-1' }, runnerSync: { branch: 'runner/x', baseSha: git(project, 'rev-parse', 'HEAD') } };
    addSession('s-1', metadata);
    runnerSaves('s-1', { conversation: 'before the archive\n' });
    await service.purgeSessions([sessions.get('s-1')!], 'archived');
    client.sessions = client.sessions.map((record) => ({ ...record, state: 'purged' }));
    await service.refreshState();
    await vi.waitFor(() => expect(copiedCalls()).toHaveLength(1), { timeout: 5000 });
    expect(savedConversation('s-1')).toBe('before the archive');

    const partial = path.join(kits.dir('s-1'), `${'a'.repeat(64)}.save`);
    fs.writeFileSync(partial, 'half');
    await service.purgeSessions([sessions.get('s-1')!], 'deleted');
    expect(fs.existsSync(partial)).toBe(false);
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', reason: 'archived' }, { sessionId: 's-1', reason: 'deleted', force: true }]);
  });

  it('purges a local runner session through the local runner, and drops the purge once the local runner is gone', async () => {
    const local = localRunnerService({ running: true });
    await local.service.purgeSessions([{ id: 's-9', metadata: { runner: { runnerId: LOCAL_RUNNER_ID } } }], 'deleted');
    expect(local.client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-9', reason: 'deleted', force: true }]);
    expect(client.controlRpc).not.toHaveBeenCalled();

    // Removed keeping its data: the purge waits for the local runner to be set up again on those volumes.
    pending = [{ sessionId: 's-8', reason: 'archived', runnerId: LOCAL_RUNNER_ID }];
    local.state.setUp = false;
    await local.service.retryPendingPurges();
    expect(pending.map((p) => p.sessionId)).toEqual(['s-8']);
    // Removed with its data: nothing of its sessions is left to free; other runners' purges stay.
    pending = [...pending, { sessionId: 's-7', reason: 'archived', runnerId: 'runner-1' }];
    local.service.dropPendingPurges(LOCAL_RUNNER_ID);
    expect(pending.map((p) => p.sessionId)).toEqual(['s-7']);
  });

  it('drops a pending purge when the session is used again (unarchived and continued)', async () => {
    addSession('s-1');
    pending = [{ sessionId: 's-1', reason: 'archived' }, { sessionId: 's-2', reason: 'deleted' }];
    await service.resolve(ctx('s-1'));
    expect(pending).toEqual([{ sessionId: 's-2', reason: 'deleted' }]);
  });
});
