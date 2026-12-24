// @vitest-environment node
/**
 * RunnerService against real git repos in temp dirs and a fake control client
 * whose channel ops stream real bytes (tar stand-ins and git bundles).
 */
import { EventEmitter } from 'events';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Writable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunnerService, type PendingPurge, type RunnerServiceDeps, type RunnerSessionRecord } from '../RunnerService';
import { DEFAULT_ENV_KEY, RUNTIME_KEY, RunnerGit, githubHttpsUrl, runtimeKey } from '../runnerGit';
import { RUNNER_DEFAULT_DEV_DOCKERFILE, RUNNER_DEV_CONTAINER_FEATURES, RUNNER_NODE_VERSION, SESSION_STOPPED_EXIT, withGithubCredentialHelper } from '@nimbalyst/runner/protocol';
import { formatEnvKey } from '../../../../renderer/components/Runners/runnerFormat';
import { RunnerKitStore } from '../runnerKitStore';
import { RunnerRepoNames } from '../runnerRepoNames';
import { LOCAL_RUNNER_ID } from '../runnerMetadata';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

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
  readonly stdout = new PassThrough();
  readonly received: Buffer[] = [];
  readonly stdin: Writable;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => true);
  constructor(onStdinEnd: (data: Buffer) => void) {
    super();
    this.stdin = new Writable({
      write: (chunk, _enc, cb) => { this.received.push(Buffer.from(chunk)); cb(); },
      final: (cb) => { cb(); onStdinEnd(Buffer.concat(this.received)); },
    });
  }
  finish(code: number, output?: Buffer): void {
    this.stdout.end(output);
    setImmediate(() => { this.exitCode = code; this.emit('exit', code, null); });
  }
}

class FakeClient extends EventEmitter {
  connect = vi.fn(async (_url: string, _token: string) => {});
  close = vi.fn(async () => {});
  /** No transferVersion: a runner that takes tars. transfer.test.ts covers the ones that take commits. */
  listRunners = vi.fn(async () => [{ runnerId: 'runner-1', name: 'VM', online: true, lastSeenAt: '' }]);
  rebuilt = false;
  mirror = new Set<string>();
  kitBytes = Buffer.from('kit-v1');
  exportBundle: Buffer | null = null;
  failOps = new Set<string>();
  purgeError: Error | null = null;
  pushed: Buffer[] = [];
  /** Called after each successful git.push, e.g. to record what the mirror now has. */
  afterPush: (() => void) | null = null;
  imported: Buffer[] = [];
  configs: Buffer[] = [];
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
    if (method === 'env.observe') return { base: { baseId: 'b-000000000001', state: 'building' } };
    if (method === 'state.runners') return this.runners;
    if (method === 'state.sessions') return this.sessions;
    if (method === 'state.bases') {
      if (this.basesError) throw this.basesError;
      return this.bases;
    }
    return { record: {} };
  });
  rpc = vi.fn(async (_runnerId: string, method: string, params: any) => {
    if (method === 'git.mirrorHas') return { missing: params.shas.filter((s: string) => !this.mirror.has(s)) };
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
      setImmediate(() => lost.emit('error', Object.assign(new Error(`channel lost (${interrupt})`), { code: interrupt })));
      return lost;
    }
    const process: FakeProcess = new FakeProcess((data) => {
      if (op === 'git.push') {
        this.pushed.push(data);
        if (!this.failOps.has(op)) this.afterPush?.();
        process.finish(this.failOps.has(op) ? 1 : 0);
      }
      if (op === 'kit.import') { this.imported.push(data); process.finish(this.failOps.has(op) ? 1 : 0); }
      if (op === 'config.import') {
        this.configs.push(data);
        if (this.stopVmDuringCopy > 0) {
          this.stopVmDuringCopy -= 1;
          this.rebuilt = false; // the disks survive, so the next ensure only starts the VM
          process.finish(SESSION_STOPPED_EXIT);
        } else process.finish(this.failOps.has(op) ? 1 : 0);
      }
    });
    this.opened.push({ options, process });
    const fail = this.failOps.has(op);
    if (op === 'kit.export') setImmediate(() => process.finish(fail ? 1 : 0, this.kitBytes));
    if (op === 'git.export') setImmediate(() => process.finish(fail ? 1 : 0, this.exportBundle ?? Buffer.alloc(0)));
    return process;
  });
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

beforeEach(() => {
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
  return {
    now: () => clock,
    settings: { get: () => settings },
    createClient: () => client as any,
    sessions: {
      get: async (id) => sessions.get(id) ?? null,
      mergeMetadata: async (id, patch) => {
        const s = sessions.get(id)!;
        sessions.set(id, { ...s, metadata: { ...(s.metadata ?? {}), ...patch } });
      },
      storedMessageIds: async () => new Set(),
      phases: async (ids) => new Map(ids.filter((id) => sessions.has(id)).map((id) => [id, (sessions.get(id)!.metadata?.phase as string | undefined) ?? null])),
    },
    git: new RunnerGit(),
    kits,
    pendingPurges: { load: () => pending, save: (list) => { pending = list; } },
    configDir: () => path.join(root, 'config'),
    tempDir: () => path.join(root, 'tmp'),
    claudeSettingsEnv: async () => claudeSettingsEnv,
    claudeConfig: async () => claudeConfig,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    exitWaitMs: 50,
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

/** What the runner's git.export would send: the session branch with one commit, plus a checkpoint. */
function makeRunnerExport(
  sessionId: string, branch: string, base: string, uncommitted = false, devcontainer = false,
): { bundle: Buffer; branchSha: string; checkpointSha: string } {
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
  const file = path.join(root, `${sessionId}-export.bundle`);
  git(runnerWs, 'bundle', 'create', file, `refs/heads/${branch}`, `refs/nimbalyst/checkpoints/${sessionId}`, `^${base}`);
  return { bundle: fs.readFileSync(file), branchSha, checkpointSha };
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
    expect(client.opsOf('git.push')[0].options.opArgs).toEqual({ repoId: rootCommit });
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
    expect(client.timeline.slice(-1)).toEqual(['config.import']);
    expect(client.configs[0].includes(Buffer.from('skills/a/SKILL.md'))).toBe(true);
    expect(first!.plugins).toEqual([{ type: 'local', path: '/opt/nimbalyst/claude-home/nimbalyst-plugins/planning' }]);

    // Unchanged: not sent again, same plugins.
    const second = await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(1);
    expect(second!.plugins).toEqual(first!.plugins);

    fs.writeFileSync(path.join(configDir, 'skills', 'a', 'SKILL.md'), 'skill, edited\n');
    await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(2);

    // A rebuilt session lost its home volume: sent again, after the conversation is restored.
    client.rebuilt = true;
    (await kits.receive('s-cfg', PassThrough.from([Buffer.from('kit')]) as any)).commit();
    client.timeline.length = 0;
    await service.resolve(ctx('s-cfg'));
    expect(client.configs).toHaveLength(3);
    expect(client.timeline.filter((t) => t === 'kit.import' || t === 'config.import')).toEqual(['kit.import', 'config.import']);
  });

  it('starts the turn when the control server refuses the Claude config op or the copy fails', async () => {
    const configDir = path.join(root, 'claude-config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'CLAUDE.md'), 'rules\n');
    claudeConfig = { configDir, memoryDir: null, pluginDirs: [] };
    // A control server older than config.import refuses the open with bad_request.
    client.interruptOnce.set('config.import', 'bad_request');
    addSession('s-old-server');
    const refused = await service.resolve(ctx('s-old-server'));
    expect(refused?.cwd).toBe('/workspaces/s-old-server');
    expect(refused!.plugins).toEqual([]);
    expect(client.opsOf('config.import')).toHaveLength(1); // not retried

    client.failOps.add('config.import');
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

    // Rebuilt, so the unchanged config is sent again. The second ensure only starts the VM: the cut-off copy must not count.
    client.timeline.length = 0;
    client.rebuilt = true;
    (await kits.receive('s-1', PassThrough.from([Buffer.from('kit')]) as any)).commit();
    client.stopVmDuringCopy = 1;
    const execution = await service.resolve(ctx('s-1'));
    expect(client.timeline.filter((t) => t === 'session.ensure' || t === 'config.import'))
      .toEqual(['session.ensure', 'config.import', 'session.ensure', 'config.import']);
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

  it('re-sends the bundle from the start when the push lost stdin with its channel', async () => {
    addSession('s-1');
    client.interruptOnce.set('git.push', 'stdin_lost');
    await service.resolve(ctx('s-1'));
    expect(client.opsOf('git.push')).toHaveLength(2);
    expect(bundleHeads(client.pushed[0])).toContain(`${git(project, 'rev-parse', 'HEAD')} refs/nimbalyst/bases/s-1`);
  });

  it('keeps a recorded base instead of the current HEAD (a child starts from its parent commit)', async () => {
    const first = git(project, 'rev-parse', 'HEAD~1');
    addSession('s-1', { runner: { runnerId: 'runner-1' }, runnerSync: { baseSha: first } });
    await service.resolve(ctx('s-1'));
    const ensure = client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')!;
    expect(ensure[1].repo.baseSha).toBe(first);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/bases/s-1')).toBe(first);
  });

  it('restores the stored conversation before the CLI starts when the runner rebuilt the session', async () => {
    addSession('s-1');
    const stored = await kits.receive('s-1', PassThrough.from([Buffer.from('saved-kit')]) as any);
    stored.commit();
    client.rebuilt = true;

    const execution = await service.resolve(ctx('s-1', true));

    expect(execution).not.toBeNull();
    expect(client.imported.map(String)).toEqual(['saved-kit']);
    expect(client.opsOf('claude')).toHaveLength(0);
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
      return execution!.recover!({ claudeSessionId: null });
    };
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
    expect(await execution!.recover!({ claudeSessionId: 'conv' })).toBeNull();
  });
});

describe('RunnerService turn end', () => {
  it('stores the kit, fetches the branch and checkpoint, confirms kitSeq 1, and the next turn waits for it', async () => {
    addSession('s-1');
    const base = git(project, 'rev-parse', 'HEAD');
    const runnerExport = makeRunnerExport('s-1', 'runner/fix-the-parser-s1', base);
    client.exportBundle = runnerExport.bundle;
    client.kitBytes = Buffer.from('kit-after-turn-1');

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    const next = service.resolve(ctx('s-1', true));
    await service.whenSynced('s-1');
    await next;

    expect(fs.readFileSync(kits.kitPath('s-1'), 'utf8')).toBe('kit-after-turn-1');
    expect(git(project, 'rev-parse', 'refs/heads/runner/fix-the-parser-s1')).toBe(runnerExport.branchSha);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/checkpoints/s-1')).toBe(runnerExport.checkpointSha);
    expect(client.opsOf('git.export')[0].options.opArgs).toEqual({ repoId: expect.any(String), since: [base] });
    const confirms = client.controlRpc.mock.calls.filter(([m]) => m === 'session.kitConfirmed');
    expect(confirms).toEqual([['session.kitConfirmed', { sessionId: 's-1', kitSeq: 1, checkpointSha: runnerExport.checkpointSha }]]);
    expect(sessions.get('s-1')!.metadata!.runnerSync).toMatchObject({
      kitSeq: 1, branchSha: runnerExport.branchSha, checkpointSha: runnerExport.checkpointSha, uncommitted: false,
    });
    // The second turn's ensure came after the sync and carries the checkpoint it fetched.
    const order = client.controlRpc.mock.calls.map(([m]) => m);
    expect(order.lastIndexOf('session.ensure')).toBeGreaterThan(order.indexOf('session.kitConfirmed'));
    const ensures = client.controlRpc.mock.calls.filter(([m]) => m === 'session.ensure');
    expect(ensures[1][1].repo.checkpointSha).toBe(runnerExport.checkpointSha);
    // The agent did not touch the dev container: nothing to prebuild.
    expect(client.timeline).not.toContain('env.observe');
  });

  it('observes the new environment, after sending the branch to the mirror, when the agent changed the dev container', async () => {
    addSession('s-1');
    const base = git(project, 'rev-parse', 'HEAD');
    const runnerExport = makeRunnerExport('s-1', 'runner/fix-the-parser-s1', base, false, true);
    client.exportBundle = runnerExport.bundle;
    client.mirror.add(base);

    const execution = await service.resolve(ctx('s-1'));
    expect(client.controlRpc.mock.calls.find(([m]) => m === 'session.ensure')![1].repo.envKey).toBe(DEFAULT_ENV_KEY);
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    const tree = git(project, 'rev-parse', `${runnerExport.branchSha}:.devcontainer`);
    const observes = client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe').map(([, p]) => p);
    expect(observes).toEqual([{ runnerId: 'runner-1', repoId: expect.any(String), envKey: `dc2:${tree}:${RUNTIME_KEY}`, commit: runnerExport.branchSha }]);
    // The mirror must hold the commit before the control server builds from it.
    expect(client.timeline.lastIndexOf('git.push')).toBeGreaterThan(client.timeline.indexOf('session.kitConfirmed'));
    expect(client.timeline.lastIndexOf('git.push')).toBeLessThan(client.timeline.indexOf('env.observe'));
    expect(bundleHeads(client.pushed[client.pushed.length - 1])).toContain(`${runnerExport.branchSha} refs/heads/runner/fix-the-parser-s1`);

    // The same environment on the next turn is not observed again.
    const next = await service.resolve(ctx('s-1', true));
    next!.onTurnEnd!();
    await service.whenSynced('s-1');
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'env.observe')).toHaveLength(1);
  });

  it('still stores and confirms the kit when the session branch is checked out locally, fetching the checkpoint alone', async () => {
    addSession('s-1');
    const base = git(project, 'rev-parse', 'HEAD');
    const runnerExport = makeRunnerExport('s-1', 'runner/fix-the-parser-s1', base);
    client.exportBundle = runnerExport.bundle;
    git(project, 'checkout', '-q', '-b', 'runner/fix-the-parser-s1');

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect(git(project, 'rev-parse', 'refs/heads/runner/fix-the-parser-s1')).toBe(base);
    expect(git(project, 'rev-parse', 'refs/nimbalyst/checkpoints/s-1')).toBe(runnerExport.checkpointSha);
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.kitConfirmed').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', kitSeq: 1, checkpointSha: runnerExport.checkpointSha }]);
    expect(fs.readFileSync(kits.kitPath('s-1'), 'utf8')).toBe('kit-v1');
    // A child takes branchSha as its base, so it must never name a commit this desktop did not fetch.
    expect((sessions.get('s-1')!.metadata as any).runnerSync.branchSha).toBeUndefined();
  });

  it('re-runs an op once when its channel is lost, but not after a clean failing exit', async () => {
    addSession('s-1');
    client.interruptOnce.set('kit.export', 'output_gap');
    client.kitBytes = Buffer.from('kit-second-try');

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect(client.opsOf('kit.export')).toHaveLength(2);
    expect(fs.readFileSync(kits.kitPath('s-1'), 'utf8')).toBe('kit-second-try');
    expect(client.controlRpc.mock.calls.some(([m]) => m === 'session.kitConfirmed')).toBe(true);

    client.failOps.add('kit.export');
    const next = await service.resolve(ctx('s-1', true));
    next!.onTurnEnd!();
    await service.whenSynced('s-1');
    expect(client.opsOf('kit.export')).toHaveLength(3);
  });

  it('confirms the checkpoint it already holds when the runner has nothing new to export', async () => {
    const base = git(project, 'rev-parse', 'HEAD');
    addSession('s-1', {
      runner: { runnerId: 'runner-1' },
      runnerSync: { branch: 'runner/x-s1', baseSha: base, kitSeq: 4, checkpointSha: base },
    });
    client.exportBundle = Buffer.alloc(0);

    const execution = await service.resolve(ctx('s-1', true));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.kitConfirmed').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', kitSeq: 5, checkpointSha: base }]);
  });

  it('still confirms the kit, without a checkpoint, when nothing is new and no checkpoint is held yet', async () => {
    addSession('s-1');
    client.exportBundle = Buffer.alloc(0);
    client.kitBytes = Buffer.from('kit-no-change');

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect(fs.readFileSync(kits.kitPath('s-1'), 'utf8')).toBe('kit-no-change');
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.kitConfirmed').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', kitSeq: 1 }]);
    // The session branch is visible from the first turn, at its base until the agent commits.
    expect(git(project, 'rev-parse', 'refs/heads/runner/fix-the-parser-s1')).toBe(git(project, 'rev-parse', 'HEAD'));
  });

  it('records uncommitted runner work when the checkpoint differs from the branch head', async () => {
    addSession('s-1');
    const base = git(project, 'rev-parse', 'HEAD');
    client.exportBundle = makeRunnerExport('s-1', 'runner/fix-the-parser-s1', base, true).bundle;

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect((sessions.get('s-1')!.metadata as any).runnerSync.uncommitted).toBe(true);
  });

  it('confirms nothing and keeps the previous kit when the git export fails', async () => {
    addSession('s-1');
    const previous = await kits.receive('s-1', PassThrough.from([Buffer.from('kit-v0')]) as any);
    previous.commit();
    client.failOps.add('git.export');

    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.whenSynced('s-1');

    expect(fs.readFileSync(kits.kitPath('s-1'), 'utf8')).toBe('kit-v0');
    expect(client.controlRpc.mock.calls.some(([m]) => m === 'session.kitConfirmed')).toBe(false);
    expect((sessions.get('s-1')!.metadata!.runnerSync as any).kitSeq).toBeUndefined();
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

describe('RunnerService purge', () => {
  it('purges only runner sessions, keeps failures for a retry, and clears them once the retry succeeds', async () => {
    client.purgeError = new Error('control server unreachable');
    // Port forwards end on archive even when the purge itself fails.
    const purging: string[] = [];
    service.onPurge((id) => purging.push(id));
    await service.purgeSessions([
      { id: 'local-1', metadata: {} },
      { id: 's-1', metadata: { runner: { runnerId: 'runner-1' } } },
    ], 'archived');

    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', reason: 'archived' }]);
    expect(pending).toEqual([{ sessionId: 's-1', reason: 'archived', runnerId: 'runner-1' }]);
    expect(purging).toEqual(['s-1']);

    client.purgeError = null;
    await service.retryPendingPurges();
    expect(pending).toEqual([]);
  });

  it('purges by id, reading each session to skip local ones', async () => {
    addSession('s-1');
    addSession('local-1', {});
    await service.purgeSessionIds(['s-1', 'local-1', 'missing'], 'archived');
    expect(client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-1', reason: 'archived' }]);
  });

  it('waits for the turn-end sync before purging, so the purge is the last word', async () => {
    addSession('s-1');
    const execution = await service.resolve(ctx('s-1'));
    execution!.onTurnEnd!();
    await service.purgeSessions([{ id: 's-1', metadata: { runner: { runnerId: 'runner-1' } } }], 'archived');

    const order = client.controlRpc.mock.calls.map(([m]) => m);
    expect(order.indexOf('session.kitConfirmed')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('session.purge')).toBeGreaterThan(order.indexOf('session.kitConfirmed'));
  });

  it('purges a local runner session through the local runner, and drops the purge once the local runner is gone', async () => {
    const local = localRunnerService({ running: true });
    await local.service.purgeSessions([{ id: 's-9', metadata: { runner: { runnerId: LOCAL_RUNNER_ID } } }], 'deleted');
    expect(local.client.controlRpc.mock.calls.filter(([m]) => m === 'session.purge').map(([, p]) => p))
      .toEqual([{ sessionId: 's-9', reason: 'deleted' }]);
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
