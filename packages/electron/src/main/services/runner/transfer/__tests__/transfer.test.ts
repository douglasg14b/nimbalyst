// @vitest-environment node
/**
 * Whole transfers: this computer's RunnerTransfer over a metered link to the real
 * control server and daemon, which run their real git scripts on local folders
 * (packages/runner/src/daemon/__tests__/transferRig.ts).
 */
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlClient, type RunnerProcess } from '@nimbalyst/runner/client';
import { STREAM_STDOUT, type SaveInfo } from '@nimbalyst/runner/protocol';
import { FakeControl } from '../../../../../../../runner/src/client/__tests__/fakeControl';
import { startTransferRig, type TransferRig } from '../../../../../../../runner/src/daemon/__tests__/transferRig';
import { scanClaudeConfig } from '../../claudeConfig/collect';
import { RunnerGit } from '../../runnerGit';
import { RunnerKitStore } from '../../runnerKitStore';
import { RunnerService, type RunnerSessionRecord } from '../../RunnerService';
import { TransferChannel } from '../channel';
import { RunnerTransfer, type TransferTarget } from '../index';
import type { ProjectTarget } from '../project';
import { SaveFetcher } from '../save';

const KB = 1024;

let root: string;
let rig: TransferRig;
let client: ControlClient;
let transfer: RunnerTransfer;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function write(file: string, content: string | Buffer, mode?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
}

const read = (file: string) => fs.readFileSync(file, 'utf8');
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

/** The bytes that crossed the link, both ways, while `work` ran. */
async function metered(work: () => Promise<unknown>): Promise<number> {
  const before = rig.link.up() + rig.link.down();
  await work();
  return rig.link.up() + rig.link.down() - before;
}

function makeTransfer(): RunnerTransfer {
  return new RunnerTransfer({
    git: new RunnerGit(), kits: new RunnerKitStore(() => path.join(root, 'kits')),
    configDir: () => path.join(root, 'config-repo'), tempDir: () => path.join(root, 'tmp'), logsDir: () => path.join(root, 'logs'), log,
  });
}

async function connect() {
  rig = await startTransferRig(path.join(root, 'runner'));
  client = new ControlClient();
  await client.connect(rig.url, rig.clientToken);
}

/** A running session on the runner. */
async function session(sessionId: string): Promise<TransferTarget> {
  await client.controlRpc('session.ensure', { sessionId, runnerId: rig.runnerId });
  return { client, runnerId: rig.runnerId, sessionId };
}

/** A Claude process of a session runs, does `work`, and ends. */
async function runCli(cli: Pick<RunnerProcess, 'once' | 'kill'>, work: () => void): Promise<void> {
  await new Promise((resolve) => cli.once('opened', resolve));
  work();
  const exited = new Promise((resolve) => cli.once('exit', resolve));
  cli.kill('SIGKILL');
  await exited;
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-transfer-'));
  transfer = makeTransfer();
});

afterEach(async () => {
  await client?.close();
  await rig?.close();
  // The runner packs a save after the turn has ended, and may still write.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// The scripts run on the runner, which is Linux.
describe.skipIf(process.platform !== 'linux')('the Claude config', () => {
  let configDir: string;

  beforeEach(() => {
    configDir = path.join(root, 'claude');
    // About the size of a real one, in text that compresses the way instructions do.
    for (let i = 0; i < 40; i += 1) {
      write(path.join(configDir, 'skills', `s${i}`, 'SKILL.md'), Array.from({ length: 300 }, () => `step ${randomBytes(12).toString('hex')} of the skill`).join('\n'));
    }
    write(path.join(configDir, 'CLAUDE.md'), 'global rules\n');
  });

  const memory = (project: string) => path.join(root, 'memories', project);
  const send = async (target: TransferTarget, project: string | null = null) => {
    const memoryDir = project && memory(project);
    const scan = await scanClaudeConfig({ configDir, memoryDir, pluginDirs: [] });
    return transfer.sendConfig(target, { scan, configDir, memoryDir });
  };
  const home = (target: TransferTarget, ...parts: string[]) => path.join(rig.home(target.sessionId), ...parts);
  const memoryOf = (target: TransferTarget) => home(target, 'projects', `-workspaces-${target.sessionId}`, 'memory');

  it('arrives byte for byte, whatever .gitignore and .gitattributes in it say, with the runner\'s report', async () => {
    await connect();
    const files: Record<string, string> = {
      'CLAUDE.md': 'one\r\ntwo\r\n',
      'skills/.gitattributes': '* text=auto eol=lf export-ignore\n*.md export-subst\n',
      'skills/.gitignore': '*\n',
      'skills/a/SKILL.md': 'made at $Format:%H$\r\n',
      'skills/a/we "ird\\ näme.md': 'x\n',
      'hooks/run.sh': '#!/bin/sh\n',
    };
    for (const [name, content] of Object.entries(files)) write(path.join(configDir, name), content);
    fs.chmodSync(path.join(configDir, 'hooks/run.sh'), 0o755);
    write(path.join(configDir, 'skills/.trash/old/SKILL.md'), 'deleted\n');
    write(path.join(memory('p1'), 'MEMORY.md'), '- fact\n');

    const target = await session('s1');
    const report = await send(target, 'p1');

    expect(JSON.parse(report.trim().split('\n').pop()!)).toHaveProperty('hookCheck');
    for (const [name, content] of Object.entries(files)) expect(read(home(target, name))).toBe(content);
    expect(fs.statSync(home(target, 'hooks/run.sh')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(home(target, 'CLAUDE.md')).mode & 0o777).toBe(0o644);
    expect(fs.existsSync(home(target, 'skills/.trash'))).toBe(false);
    expect(read(path.join(memoryOf(target), 'MEMORY.md'))).toBe('- fact\n');
  });

  it('crosses the link once per runner; after that, only what changed', async () => {
    await connect();
    const s1 = await session('s1');
    const first = await metered(() => send(s1));
    expect(first).toBeGreaterThan(100 * KB);

    const s2 = await session('s2');
    expect(await metered(() => send(s2))).toBeLessThan(5 * KB);
    expect(read(home(s2, 'CLAUDE.md'))).toBe('global rules\n');

    // Another app start on this computer.
    transfer = makeTransfer();
    fs.appendFileSync(path.join(configDir, 'skills/s3/SKILL.md'), '\none more step');
    fs.rmSync(path.join(configDir, 'skills/s4'), { recursive: true });
    expect(await metered(() => send(s2))).toBeLessThan(5 * KB);
    expect(read(home(s2, 'skills/s3/SKILL.md'))).toMatch(/one more step$/);
    expect(fs.existsSync(home(s2, 'skills/s4'))).toBe(false);
  });

  it('keeps projects\' memory apart, without sending it again when they take turns', async () => {
    await connect();
    write(path.join(memory('p1'), 'MEMORY.md'), `- one\n${randomBytes(20 * KB).toString('hex')}`);
    write(path.join(memory('p2'), 'MEMORY.md'), `- two\n${randomBytes(20 * KB).toString('hex')}`);
    const targets = [await session('s1'), await session('s2')];
    // Started together, so both build on what the runner had before either.
    await Promise.all([send(targets[0], 'p1'), send(targets[1], 'p2')]);
    expect(read(path.join(memoryOf(targets[0]), 'MEMORY.md'))).toMatch(/^- one/);
    expect(read(path.join(memoryOf(targets[1]), 'MEMORY.md'))).toMatch(/^- two/);
    expect(fs.readdirSync(path.join(rig.home('s2'))).filter((n) => n.startsWith('memory'))).toEqual([]);

    const s3 = await session('s3');
    expect(await metered(() => send(s3, 'p1'))).toBeLessThan(5 * KB);
    expect(read(path.join(memoryOf(s3), 'MEMORY.md'))).toMatch(/^- one/);
  });

  it('sends everything again to a runner that lost its copy, and leaves only the newest version there', async () => {
    await connect();
    write(path.join(configDir, 'rules', 'secret.md'), 'remove-me-please\n');
    const target = await session('s1');
    await send(target);
    fs.rmSync(rig.volume('nim-config'), { recursive: true });

    fs.rmSync(path.join(configDir, 'rules'), { recursive: true });
    write(path.join(configDir, 'CLAUDE.md'), 'edited\n');
    await send(target);
    expect(read(home(target, 'CLAUDE.md'))).toBe('edited\n');

    write(path.join(configDir, 'CLAUDE.md'), 'edited twice\n');
    await send(target);
    expect(read(home(target, 'CLAUDE.md'))).toBe('edited twice\n');
    const [store] = fs.readdirSync(rig.volume('nim-config'));
    const contents = git(path.join(rig.volume('nim-config'), store), 'cat-file', '--batch-all-objects', '--batch');
    expect(contents).toContain('edited twice');
    expect(contents).not.toContain('edited\n');
    expect(contents).not.toContain('remove-me-please');
  });
});

describe.skipIf(process.platform !== 'linux')('a session\'s turns', () => {
  const GITHUB = 'https://github.com/acme/widget.git';
  let project: string;
  let github: string;
  let configDir: string;
  let service: RunnerService;
  let sessions: Map<string, RunnerSessionRecord>;
  let progress: string[];
  let notices: string[];
  /** Prompts Nimbalyst sent by itself. */
  let sent: Array<{ id: string; prompt: string }>;

  const commit = (file: string, bytes: number) => {
    write(path.join(project, file), randomBytes(bytes));
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', file);
    return git(project, 'rev-parse', 'HEAD');
  };

  beforeEach(async () => {
    project = path.join(root, 'project');
    github = path.join(root, 'github.git');
    fs.mkdirSync(project);
    git(root, 'init', '-q', '--bare', github);
    git(project, 'init', '-q', '-b', 'main');
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], [`url.${github}.pushInsteadOf`, GITHUB]]) git(project, 'config', key, value);
    git(project, 'remote', 'add', 'origin', GITHUB);
    commit('history.bin', 1000 * KB);
    git(project, 'push', '-q', 'origin', 'main');

    configDir = path.join(root, 'claude');
    write(path.join(configDir, 'skills', 'a', 'SKILL.md'), randomBytes(200 * KB).toString('hex'));
    write(path.join(configDir, 'CLAUDE.md'), 'global rules\n');

    await connect();
    rig.serveGithub(GITHUB, github);
    sessions = new Map();
    progress = [];
    notices = [];
    sent = [];
    // Read once: a state read that outlives its test must not connect to the next test's server, as a second computer would.
    const { url: controlUrl, clientToken } = rig;
    service = new RunnerService({
      settings: { get: () => ({ controlUrl, clientToken, claudeToken: 'oauth-secret', githubToken: 'github-secret' }) },
      createClient: () => new ControlClient(),
      sessions: {
        get: async (id) => sessions.get(id) ?? null,
        mergeMetadata: async (id, patch) => { sessions.set(id, { ...sessions.get(id)!, metadata: { ...sessions.get(id)!.metadata, ...patch } }); },
        countLogs: async () => {},
        storedMessageIds: async () => new Set(),
        phases: async (ids) => new Map(ids.filter((id) => sessions.has(id)).map((id) => [id, null])),
        addNotice: async (_id, text) => { notices.push(text); },
        isRunning: () => false,
        sendPrompt: async (id, prompt) => { sent.push({ id, prompt }); },
      },
      git: new RunnerGit(), kits: new RunnerKitStore(() => path.join(root, 'kits')),
      configDir: () => path.join(root, 'config-repo'), tempDir: () => path.join(root, 'tmp'), logsDir: () => path.join(root, 'logs'),
      pendingPurges: { load: () => [], save: () => {} },
      claudeSettingsEnv: async () => ({}),
      claudeConfig: async () => ({ configDir, memoryDir: null, pluginDirs: [] }),
      log, exitWaitMs: 50,
    });
    // Connected before anything is measured, as the app is.
    await service.refreshState();
  });

  afterEach(() => service.resetConnection());

  const start = (sessionId: string) => {
    if (!sessions.has(sessionId)) sessions.set(sessionId, { id: sessionId, title: 'Work', metadata: { runner: { runnerId: rig.runnerId } }, providerSessionId: null, workspacePath: project, worktreePath: null });
    return service.resolve({ sessionId, workspacePath: project, resumesConversation: false, onProgress: (text) => progress.push(text) });
  };
  const spawnCli = (execution: Awaited<ReturnType<typeof start>>) =>
    execution!.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal }) as unknown as RunnerProcess;
  /** The turn: its CLI does `work` and ends, and the runner's save of that comes here. */
  const end = async (sessionId: string, execution: Awaited<ReturnType<typeof start>>, work: () => void = () => {}) => {
    await runCli(spawnCli(execution), work);
    execution!.onTurnEnd!();
    await service.whenSynced(sessionId);
  };
  const opsUsed = () => rig.dockerCalls().map(({ args }) => args.join(' '));

  it('stay within the byte budget', async () => {
    // First ever on this runner: the config once, nothing of the pushed history.
    const first = await metered(() => start('s1'));
    expect(first).toBeLessThan(300 * KB);
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));

    // A new session on a known runner, commits pushed, config unchanged.
    commit('pushed.bin', 500 * KB);
    git(project, 'push', '-q', 'origin', 'main');
    let execution: Awaited<ReturnType<typeof start>> = null;
    expect(await metered(async () => { execution = await start('s2'); })).toBeLessThan(100 * KB);
    expect(git(rig.workspace('s2'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));

    // The end of a turn: the new part of the conversation and the commits.
    expect(await metered(() => end('s2', execution, () => {
      write(path.join(rig.home('s2'), 'projects', '-workspaces-s2', 'c.jsonl'), randomBytes(100 * KB).toString('hex'));
      write(path.join(rig.workspace('s2'), 'agent.bin'), randomBytes(50 * KB));
    }))).toBeLessThan(200 * KB);
    expect(sessions.get('s2')!.metadata!.runnerSync).toMatchObject({ uncommitted: true });

    // A follow-up turn with nothing changed.
    expect(await metered(async () => { execution = await start('s2'); })).toBeLessThan(20 * KB);
    expect(await metered(() => end('s2', execution))).toBeLessThan(20 * KB);

    // One small config file changed.
    write(path.join(configDir, 'CLAUDE.md'), 'global rules, edited\n');
    expect(await metered(() => start('s2'))).toBeLessThan(70 * KB);
    expect(read(path.join(rig.home('s2'), 'CLAUDE.md'))).toBe('global rules, edited\n');
  }, 60_000);

  it('send only the commits that were not pushed, and give the token to nothing but the fetch', async () => {
    commit('local.bin', 100 * KB);
    const bytes = await metered(() => start('s1'));
    expect(bytes).toBeLessThan(450 * KB); // the config and the one commit, not the 1000 KB before it
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(progress.filter((line) => /Uploading/.test(line))).toEqual([]);

    const calls = rig.dockerCalls();
    const withToken = calls.filter(({ env }) => Object.values(env).some((value) => value.includes('github-secret')));
    expect(withToken).toHaveLength(1);
    expect(withToken[0].args).toEqual(expect.arrayContaining(['-e', 'GH_TOKEN', GITHUB]));
    expect(JSON.stringify(calls.map(({ args }) => args))).not.toContain('github-secret');
    // Every other helper stays without a network.
    expect(calls.filter(({ args }) => args[0] === 'run' && !args.includes('none'))).toEqual(withToken);
    expect(JSON.stringify(log)).not.toContain('github-secret');
  }, 30_000);

  it('upload everything when the runner cannot fetch, saying why', async () => {
    commit('large.bin', 6000 * KB);
    git(project, 'push', '-q', 'origin', 'main');
    fs.rmSync(github, { recursive: true });
    await start('s1');
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(progress).toContainEqual(expect.stringMatching(/^The runner could not fetch this project from GitHub \(repo\.fetch .*does not (appear to be|exist).*\)\. Uploading \d+\.\d MB of its history from this computer\.$/s));
  }, 30_000);

  it('upload nothing the runner got from GitHub before its fetch was reported as failed', async () => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(rig.volume('git'), `#!/bin/sh\n"${real}" "$@" || exit\ncase "$*" in *"fetch --progress --no-tags"*) exit 1;; esac\n`, { mode: 0o755 });
    expect(await metered(() => start('s1'))).toBeLessThan(300 * KB);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not fetch from'));
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
  }, 30_000);

  it('end without waiting for another upload of the same project', async () => {
    const execution = await start('s1');
    const ws = rig.workspace('s1');
    const upload = client.openProcess({ runnerId: rig.runnerId, sessionId: 's2', op: 'blob.put', opArgs: { blobId: 'a'.repeat(64), offset: 0, size: 1000 }, args: [], env: {} });
    upload.on('error', () => {});
    const opened = new Promise((resolve) => upload.once('opened', resolve));
    upload.stdin.write('the start of a long upload');
    await opened;
    await end('s1', execution, () => {
      write(path.join(ws, 'done.txt'), 'by the agent\n');
      git(ws, 'add', '.');
      git(ws, 'commit', '-q', '-m', 'agent work');
    });
    expect(git(project, 'rev-parse', git(ws, 'config', 'nimbalyst.branch'))).toBe(git(ws, 'rev-parse', 'HEAD'));
    upload.kill('SIGKILL');
  }, 15_000);

  it('continue an upload after the connection dropped, sending little of it twice', async () => {
    commit('large.bin', 6000 * KB);
    const up = rig.link.up();
    const started = start('s1');
    await vi.waitFor(() => expect(rig.link.up() - up).toBeGreaterThan(2000 * KB), { timeout: 10_000, interval: 1 });
    const wake = rig.link.cut();
    await new Promise((resolve) => setTimeout(resolve, 200));
    wake();
    await started;
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
    // What was under way when the link dropped is sent again.
    expect(rig.link.up() - up).toBeLessThan(8500 * KB);
  }, 60_000);

  it('upload a project that is not on GitHub', async () => {
    git(project, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widget.git');
    await start('s1');
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(opsUsed().some((call) => call.includes('gitlab'))).toBe(false);
  }, 30_000);

  it('bring a rebuilt session back to its branch when the runner gets that branch from GitHub', async () => {
    const execution = await start('s1');
    const ws = rig.workspace('s1');
    await end('s1', execution, () => {
      write(path.join(ws, 'done.txt'), 'by the agent\n');
      git(ws, 'add', '.');
      git(ws, 'commit', '-q', '-m', 'agent work');
      write(path.join(rig.home('s1'), 'projects', '-workspaces-s1', 'c.jsonl'), 'conversation\n');
    });
    const tip = git(ws, 'rev-parse', 'HEAD');
    const branch = git(ws, 'config', 'nimbalyst.branch');
    git(project, 'push', '-q', 'origin', branch);

    await client.controlRpc('session.purge', { sessionId: 's1', reason: 'test' });
    fs.rmSync(rig.volume('nim-mirrors'), { recursive: true });
    await start('s1');
    expect(git(ws, 'rev-parse', branch)).toBe(tip);
    expect(read(path.join(rig.home('s1'), 'projects', '-workspaces-s1', 'c.jsonl'))).toBe('conversation\n');
  }, 30_000);

  describe('while the runner restarts to update', () => {
    /** A turn that has done something and goes on. */
    async function running(sessionId: string) {
      const execution = (await start(sessionId))!;
      const cli = spawnCli(execution);
      const exited = new Promise<void>((resolve) => { cli.once('exit', () => resolve()); cli.once('error', () => resolve()); });
      await new Promise((resolve) => cli.once('opened', resolve));
      write(path.join(rig.workspace(sessionId), 'half.txt'), 'half done\n');
      write(path.join(rig.home(sessionId), 'projects', `-workspaces-${sessionId}`, 'conv.jsonl'),
        `${JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } })}\n`);
      sessions.set(sessionId, { ...sessions.get(sessionId)!, providerSessionId: 'conv' });
      return { execution, exited };
    }
    const record = async (sessionId: string) => (await client.controlRpc('state.sessions', { sessionId }))[0];
    const continued = (sessionId: string) => vi.waitFor(async () => {
      await service.refreshState();
      expect(sent.map(({ id }) => id)).toEqual([sessionId]);
    }, { timeout: 15_000, interval: 200 });

    it('are saved, end without an error and are continued once', async () => {
      const { execution, exited } = await running('s1');
      await rig.stopDaemon();
      await exited;
      expect(await record('s1')).toMatchObject({ turn: 1, interruptedTurn: 1, savedTurn: 1 });

      const recovery = execution.recover!({ claudeSessionId: 'conv', progress: 'working' });
      await rig.startDaemon();
      expect(await recovery).toMatchObject({ kind: 'recovered', quiet: true });
      execution.onTurnEnd!();
      expect(notices).toEqual([expect.stringContaining('continues by itself')]);

      await continued('s1');
      const sync = sessions.get('s1')!.metadata!.runnerSync as { checkpointSha: string };
      expect(git(project, 'show', `${sync.checkpointSha}:half.txt`)).toBe('half done');

      // The turn that continues it takes it off the list.
      const next = spawnCli(await start('s1'));
      await new Promise((resolve) => next.once('opened', resolve));
      const after = await record('s1');
      expect(after).toMatchObject({ turn: 2, work: 'working' });
      expect(after.interruptedTurn).toBeUndefined();
      await service.refreshState();
      expect(sent).toHaveLength(1);
    }, 30_000);

    it('are continued by a computer that was off meanwhile', async () => {
      await running('s1');
      const wake = rig.link.cut();
      await rig.stopDaemon();
      await rig.startDaemon();
      wake();
      await continued('s1');
    }, 30_000);

    it('start once it is back', async () => {
      await running('s1');
      await rig.stopDaemon();
      let started = false;
      const waiting = start('s2').then((execution) => { started = true; return execution; });
      await vi.waitFor(() => expect(progress).toContainEqual(expect.stringContaining('The runner is restarting')), { timeout: 5000 });
      expect(started).toBe(false);
      await rig.startDaemon();
      expect(await waiting).not.toBeNull();
    }, 30_000);
  });

  describe('whose end this computer slept through', () => {
    /** Starts a turn, sleeps while it goes on and the session stops, and wakes up. Resolves with how the CLI ended. */
    async function sleepThrough(sessionId: string, whileAsleep: () => Promise<unknown>) {
      const execution = (await start(sessionId))!;
      const cli = spawnCli(execution);
      await new Promise((resolve) => cli.once('opened', resolve));
      const exited = new Promise<number | null>((resolve, reject) => { cli.once('exit', resolve); cli.once('error', reject); });
      const wake = rig.link.cut();
      write(path.join(rig.workspace(sessionId), 'overnight.txt'), 'done while asleep\n');
      write(path.join(rig.home(sessionId), 'projects', `-workspaces-${sessionId}`, 'c.jsonl'), 'all fixed\n');
      await whileAsleep();
      wake();
      const code = await exited;
      execution.onTurnEnd!();
      await service.whenSynced(sessionId);
      return code;
    }

    it('end here too on waking up, with their work', async () => {
      expect(await sleepThrough('s1', () => rig.endTurn('s1').then(() => rig.stopSession('s1')))).toBe(0);
      const sync = sessions.get('s1')!.metadata!.runnerSync as { checkpointSha: string };
      expect(git(project, 'show', `${sync.checkpointSha}:overnight.txt`)).toBe('done while asleep');
      expect(git(path.join(root, 'kits', 's1', 'conversation.git'), 'show', 'refs/heads/saved:-workspaces-s1/c.jsonl')).toBe('all fixed');
      expect(log.info.mock.calls.filter(([line]) => /copied from runner/.test(line))).toHaveLength(1);
    }, 30_000);
  });
});

describe('a fetch whose connection drops', () => {
  it('asks for the rest on the next connection, and has every byte that arrived', async () => {
    const control = await FakeControl.start();
    client = new ControlClient({ reconnectMinMs: 5, reconnectMaxMs: 10 });
    try {
      const connecting = client.connect(control.url, 'good-token');
      const first = await control.nextConnection();
      await connecting;
      const content = 'the first half, the second half';
      const saveId = createHash('sha256').update(content).digest('hex');
      const kits = new RunnerKitStore(() => path.join(root, 'kits'));
      const saves = new SaveFetcher({ channel: new TransferChannel({ log }), kits, log, pausesMs: [5, 5], tempFile: () => '' });
      const fetching = saves.fetch({ client, runnerId: 'r', sessionId: 's1' }, { saveId, turn: 1, bytes: content.length, at: '' });

      const open = await first.take('open');
      expect(open).toMatchObject({ op: 'save.fetch', opArgs: { saveId, offset: 0 } });
      first.opened(open, 1, 'p-1');
      first.sendData(1, STREAM_STDOUT, content.slice(0, 15));
      const file = path.join(kits.dir('s1'), `${saveId}.save`);
      await vi.waitFor(() => expect(fs.statSync(file).size).toBe(15));
      first.drop();

      const second = await control.nextConnection();
      const again = await second.take('open');
      expect(again).toMatchObject({ op: 'save.fetch', opArgs: { saveId, offset: 15 } });
      second.opened(again, 1, 'p-2');
      second.sendData(1, STREAM_STDOUT, content.slice(15));
      second.send({ type: 'exit', channelId: 1, processId: 'p-2', code: 0, signal: null });
      expect(read(await fetching)).toBe(content);
    } finally {
      await client.close();
      await control.stop();
    }
  });
});

describe('the stall limit', () => {
  /** A process that says something every `everyMs`, `times` times, then exits (or never does). */
  function talking(everyMs: number, times: number, exits: boolean) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    let said = 0;
    const timer = setInterval(() => {
      if (said < times) proc.stderr.write(`Receiving objects:  ${(said += 1)}% (${said}/100)\r`);
      else {
        clearInterval(timer);
        if (!exits) return void proc.stderr.write('\nwaiting for another transfer of this repository\n');
        proc.stdout.end();
        proc.emit('exit', 0, null);
      }
    }, everyMs);
    return proc;
  }
  const run = (proc: ReturnType<typeof talking>) =>
    new TransferChannel({ log, stallMs: 150 }).run({ client: { openProcess: () => proc } as never, runnerId: 'r', sessionId: 's', op: 'git.push' });

  it('lets a slow transfer take its time, and stops one in which nothing moves, with the runner\'s last words', async () => {
    await run(talking(40, 10, true));

    const stuck = talking(20, 3, false);
    await expect(run(stuck)).rejects.toThrow('git.push on runner r was stopped: nothing moved for 0 s: waiting for another transfer of this repository');
    expect(stuck.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe.skipIf(process.platform !== 'linux')('the conversation', () => {
  const BRANCH = 'runner/work';
  let project: string;
  let base: string;
  let target: ProjectTarget;

  beforeEach(async () => {
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.name', 'Test');
    git(project, 'config', 'user.email', 'test@example.invalid');
    write(path.join(project, 'a.txt'), 'one\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'first');
    base = git(project, 'rev-parse', 'HEAD');
    git(project, 'update-ref', 'refs/nimbalyst/bases/s1', base);
    await connect();
    target = { client, runnerId: rig.runnerId, sessionId: 's1', repoCwd: project, repoId: base };
    await start();
  });

  /** Sends the project and brings the session up, as a turn does; also after its state was dropped. */
  async function start() {
    await transfer.sendProject(target, { baseSha: base, branch: BRANCH });
    await client.controlRpc('session.ensure', { sessionId: 's1', runnerId: rig.runnerId, repo: { repoId: base, baseSha: base, branch: BRANCH } });
  }
  const purge = () => client.controlRpc('session.purge', { sessionId: 's1', reason: 'test' });
  const projects = () => path.join(rig.home('s1'), 'projects');
  const log1 = () => path.join(projects(), '-workspaces-s1', 'conv.jsonl');
  /** A CLI turn that adds `bytes` to its log and does `work`; resolves with the runner's save of it. */
  async function turn(bytes: number, work: () => void = () => {}): Promise<SaveInfo> {
    await runCli(client.openProcess({ runnerId: rig.runnerId, sessionId: 's1', args: [], env: {} }), () => {
      fs.mkdirSync(path.dirname(log1()), { recursive: true });
      if (bytes) fs.appendFileSync(log1(), `${JSON.stringify({ type: 'assistant', text: randomBytes(bytes / 2).toString('hex') })}\n`);
      work();
    });
    return vi.waitFor(async () => {
      const [record] = await client.controlRpc('state.sessions', { runnerId: rig.runnerId });
      expect(record).toMatchObject({ work: 'saved' });
      return record.save!;
    }, { timeout: 10_000 });
  }
  const fetchSave = (save: SaveInfo) => transfer.receiveSave(target, { branch: BRANCH, baseSha: base }, save);
  /** The save is here, and the runner may forget it. */
  async function collect(save: SaveInfo) {
    const { checkpointSha } = await fetchSave(save);
    await client.controlRpc('session.copied', { sessionId: 's1', turn: save.turn, saveId: save.saveId, checkpointSha });
    transfer.dropSave('s1');
  }
  /** The conversation repository in the session's VM. */
  const runnersRepo = () => path.join(rig.volume('host-ctr-s1'), 'conversation.git');
  const savedRepo = () => path.join(root, 'kits', 's1', 'conversation.git');
  const saved = (file: string, ref = 'refs/heads/saved') => execFileSync('git', ['--git-dir', savedRepo(), 'show', `${ref}:${file}`], { encoding: 'utf8', maxBuffer: 1e9 });
  const LOG = '-workspaces-s1/conv.jsonl';

  it('sends only what a turn added, keeps the runner\'s copy small, and gives a rebuilt session all of it', async () => {
    const first = await turn(1000 * KB);
    expect(await metered(() => collect(first))).toBeGreaterThan(400 * KB);
    write(path.join(projects(), '-workspaces-s1', 'memory', '.gitignore'), '*\r\n');
    write(path.join(projects(), '-workspaces-s1', 'memory', 'note.md'), 'line\r\n');
    for (let i = 0; i < 3; i += 1) {
      const save = await turn(10 * KB);
      expect(await metered(() => collect(save))).toBeLessThan(15 * KB);
    }
    // Nothing new: the save still counts.
    const unchanged = await turn(0);
    expect(await metered(() => collect(unchanged))).toBeLessThan(5 * KB);
    expect(saved(LOG)).toBe(read(log1()));

    expect(git(runnersRepo(),'rev-list', '--count', 'refs/heads/newest')).toBe('1');

    const before = read(log1());
    await purge();
    await start();
    expect(fs.existsSync(log1())).toBe(false);
    transfer = makeTransfer(); // after an app restart too
    expect(await transfer.hasConversation('s1')).toBe(true);
    await transfer.restoreConversation(target);
    expect(read(log1())).toBe(before);
    expect(read(path.join(projects(), '-workspaces-s1', 'memory', 'note.md'))).toBe('line\r\n');
    expect(read(path.join(projects(), '-workspaces-s1', 'memory', '.gitignore'))).toBe('*\r\n');
    expect(fs.statSync(log1()).mode & 0o777).toBe(0o600);

    const next = await turn(10 * KB);
    expect(await metered(() => collect(next))).toBeLessThan(15 * KB);
    expect(saved(LOG)).toBe(read(log1()));
  }, 60_000);

  it('continues a fetch after the connection dropped, sending little of it twice, and keeps the previous save until all of it is here', async () => {
    await collect(await turn(100 * KB));
    const first = saved(LOG);

    const save = await turn(8000 * KB);
    const down = rig.link.down();
    const fetching = fetchSave(save);
    await vi.waitFor(() => expect(rig.link.down() - down).toBeGreaterThan(save.bytes / 3), { timeout: 10_000, interval: 1 });
    const wake = rig.link.cut();
    expect(saved(LOG)).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 200));
    wake();
    await fetching;
    expect(saved(LOG)).toBe(read(log1()));
    expect(rig.link.down() - down).toBeLessThan(save.bytes * 1.5);
  }, 60_000);

  it('writes the logs out as plain files: only what changed, only in the folders of runners, and no project notes', async () => {
    const out = (file: string) => path.join(root, 'logs', file);
    const SUBAGENT = '-workspaces-s1/conv/subagents/agent-a.jsonl';
    const bytes = Buffer.from([0xff, 0x00, 0x0a, 0x0a]);
    await collect(await turn(10 * KB, () => {
      write(path.join(projects(), SUBAGENT), 'subagent\n');
      write(path.join(projects(), '-workspaces-s1', 'conv', 'tool-results', 'b1.txt'), bytes);
      write(path.join(projects(), '-workspaces-s1', 'memory', 'MEMORY.md'), 'notes\n');
      write(path.join(projects(), '-home-me-project', 'mine.jsonl'), 'from the runner\n');
      fs.symlinkSync(root, path.join(projects(), '-workspaces-s1', 'link'));
    }));
    await transfer.exportLogs('s1');
    expect(read(out(LOG))).toBe(read(log1()));
    expect(read(out(SUBAGENT))).toBe('subagent\n');
    expect(fs.readFileSync(out('-workspaces-s1/conv/tool-results/b1.txt'))).toEqual(bytes);
    expect(fs.readdirSync(out('.'))).toEqual(['-workspaces-s1']);
    expect(fs.readdirSync(out('-workspaces-s1')).sort()).toEqual(['conv', 'conv.jsonl']);
    expect(await transfer.conversationLogs('s1')).toHaveLength(3);

    // Someone cleaned up a log that has not changed since: it stays away.
    fs.rmSync(out(SUBAGENT));
    await collect(await turn(10 * KB));
    await transfer.exportLogs('s1');
    expect(read(out(LOG))).toBe(read(log1()));
    expect(fs.existsSync(out(SUBAGENT))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'tmp'))).toEqual([]);
  }, 60_000);

  it('never loses an earlier version: after files vanish, and after the runner lost its copy', async () => {
    const other = path.join(projects(), '-workspaces-s1', 'other.jsonl');
    await collect(await turn(10 * KB, () => write(other, 'other conversation\n')));
    const first = git(savedRepo(), 'rev-parse', 'refs/heads/saved');

    await collect(await turn(0, () => fs.rmSync(other)));
    expect(log.warn.mock.calls.join('\n')).toMatch(/no longer has -workspaces-s1\/other\.jsonl/);
    expect(saved('-workspaces-s1/other.jsonl', 'refs/heads/saved~1')).toBe('other conversation\n');

    // The runner's repository is gone, so the next save does not build on this one.
    const second = git(savedRepo(), 'rev-parse', 'refs/heads/saved');
    fs.rmSync(runnersRepo(), { recursive: true });
    await collect(await turn(10 * KB));
    expect(saved(LOG)).toBe(read(log1()));
    expect(git(savedRepo(), 'rev-parse', `refs/kept/${second}`)).toBe(second);
    expect(git(savedRepo(), 'merge-base', '--is-ancestor', first, second)).toBe('');

    // A repository git cannot read is not an empty one: nothing is replaced.
    write(path.join(savedRepo(), 'HEAD'), 'broken');
    const last = await turn(10 * KB);
    await expect(collect(last)).rejects.toThrow();
  }, 60_000);

  it('restores a conversation that was only saved as a tar, and builds the next saves on it', async () => {
    const LONG = `-workspaces-s1/${'long name '.repeat(12)}.jsonl`;
    const kit = path.join(root, 'old');
    write(path.join(kit, LOG), 'saved as a tar\n');
    write(path.join(kit, LONG), 'another\n');
    fs.mkdirSync(path.join(root, 'kits', 's1'), { recursive: true });
    execFileSync('tar', ['-C', kit, '-cf', path.join(root, 'kits', 's1', 'projects.tar'), '.']);

    expect(await transfer.hasConversation('s1')).toBe(true);
    await transfer.restoreConversation(target);
    expect(read(log1())).toBe('saved as a tar\n');
    expect(read(path.join(projects(), LONG))).toBe('another\n');

    await collect(await turn(KB));
    expect(saved(LOG)).toBe(read(log1()));
    expect(saved(LOG)).toMatch(/^saved as a tar\n/);
    expect(saved(LOG, 'refs/heads/kit')).toBe('saved as a tar\n');
  }, 60_000);
});
