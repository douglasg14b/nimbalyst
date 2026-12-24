// @vitest-environment node
/**
 * Whole transfers: this computer's RunnerTransfer over a metered link to the real
 * control server and daemon, which run their real git scripts on local folders
 * (packages/runner/src/daemon/__tests__/transferRig.ts).
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlClient } from '@nimbalyst/runner/client';
import { startTransferRig, type TransferRig } from '../../../../../../../runner/src/daemon/__tests__/transferRig';
import { scanClaudeConfig } from '../../claudeConfig/collect';
import { RunnerGit } from '../../runnerGit';
import { RunnerKitStore } from '../../runnerKitStore';
import { RunnerService, type RunnerSessionRecord } from '../../RunnerService';
import { TransferChannel } from '../channel';
import { RunnerTransfer, type TransferTarget } from '../index';
import type { ProjectTarget } from '../project';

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
    configDir: () => path.join(root, 'config-repo'), tempDir: () => path.join(root, 'tmp'), log,
  });
}

async function connect(options?: Parameters<typeof startTransferRig>[1]) {
  rig = await startTransferRig(path.join(root, 'runner'), options);
  client = new ControlClient();
  await client.connect(rig.url, rig.clientToken);
}

/** A running session on the runner. */
async function session(sessionId: string): Promise<TransferTarget> {
  await client.controlRpc('session.ensure', { sessionId, runnerId: rig.runnerId });
  return { client, runnerId: rig.runnerId, sessionId, transferVersion: await transfer.versionOf(client, rig.runnerId) };
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-transfer-'));
  transfer = makeTransfer();
});

afterEach(async () => {
  await client?.close();
  await rig?.close();
  fs.rmSync(root, { recursive: true, force: true });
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

  it('goes as a tar to a runner from before config.apply', async () => {
    await connect({ hello: (hello) => ({ ...hello, transferVersion: undefined }) as typeof hello });
    const target = await session('s1');
    expect(target.transferVersion).toBe(0);
    await send(target);
    expect(read(home(target, 'CLAUDE.md'))).toBe('global rules\n');
    expect(fs.existsSync(rig.volume('nim-config'))).toBe(false);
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
  let storedIds: Set<string>;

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
    storedIds = new Set();
    service = new RunnerService({
      settings: { get: () => ({ controlUrl: rig.url, clientToken: rig.clientToken, claudeToken: 'oauth-secret', githubToken: 'github-secret' }) },
      createClient: () => new ControlClient(),
      sessions: {
        get: async (id) => sessions.get(id) ?? null,
        mergeMetadata: async (id, patch) => { sessions.set(id, { ...sessions.get(id)!, metadata: { ...sessions.get(id)!.metadata, ...patch } }); },
        storedMessageIds: async () => storedIds,
        phases: async () => new Map(),
      },
      git: new RunnerGit(), kits: new RunnerKitStore(() => path.join(root, 'kits')),
      configDir: () => path.join(root, 'config-repo'), tempDir: () => path.join(root, 'tmp'),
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
  const end = async (sessionId: string, execution: Awaited<ReturnType<typeof start>>) => {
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
    const conversation = path.join(rig.home('s2'), 'projects', '-workspaces-s2', 'c.jsonl');
    write(conversation, randomBytes(100 * KB).toString('hex'));
    write(path.join(rig.workspace('s2'), 'agent.bin'), randomBytes(50 * KB));
    expect(await metered(() => end('s2', execution))).toBeLessThan(200 * KB);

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
    write(path.join(ws, 'done.txt'), 'by the agent\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '-q', '-m', 'agent work');
    const upload = client.openProcess({ runnerId: rig.runnerId, sessionId: 's2', op: 'git.push', opArgs: { repoId: git(project, 'rev-list', '--max-parents=0', 'HEAD') }, args: [], env: {} });
    upload.on('error', () => {});
    const before = rig.dockerCalls().length;
    upload.stdin.write('the start of a long upload');
    await vi.waitFor(() => expect(rig.dockerCalls().length).toBeGreaterThan(before), { timeout: 5000 });
    await end('s1', execution);
    expect(git(project, 'rev-parse', git(ws, 'config', 'nimbalyst.branch'))).toBe(git(ws, 'rev-parse', 'HEAD'));
    upload.kill('SIGKILL');
  }, 15_000);

  it('upload a project that is not on GitHub', async () => {
    git(project, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widget.git');
    await start('s1');
    expect(git(rig.workspace('s1'), 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(opsUsed().some((call) => call.includes('gitlab'))).toBe(false);
  }, 30_000);

  it('bring a rebuilt session back to its branch when the runner gets that branch from GitHub', async () => {
    const execution = await start('s1');
    const ws = rig.workspace('s1');
    write(path.join(ws, 'done.txt'), 'by the agent\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '-q', '-m', 'agent work');
    write(path.join(rig.home('s1'), 'projects', '-workspaces-s1', 'c.jsonl'), 'conversation\n');
    await end('s1', execution);
    const tip = git(ws, 'rev-parse', 'HEAD');
    const branch = git(ws, 'config', 'nimbalyst.branch');
    git(project, 'push', '-q', 'origin', branch);

    await client.controlRpc('session.purge', { sessionId: 's1', reason: 'test' });
    fs.rmSync(rig.volume('nim-mirrors'), { recursive: true });
    await start('s1');
    expect(git(ws, 'rev-parse', branch)).toBe(tip);
    expect(read(path.join(rig.home('s1'), 'projects', '-workspaces-s1', 'c.jsonl'))).toBe('conversation\n');
  }, 30_000);

  describe('recover a turn whose process ended while this computer slept', () => {
    const entry = (uuid: string, type: 'user' | 'assistant', content: unknown, extra: object = {}) =>
      `${JSON.stringify({ type, uuid, sessionId: 'conv', message: { role: type, content, ...extra } })}\n`;
    const text = (value: string) => [{ type: 'text', text: value }];
    const conversation = () => path.join(rig.home('s1'), 'projects', '-workspaces-s1', 'conv.jsonl');

    /** Starts a turn, sleeps while the runner adds `missed` to the conversation and stops the session, and wakes up. */
    async function sleepThrough(missed: string, whileAsleep: () => Promise<unknown> = async () => {}) {
      const execution = (await start('s1'))!;
      const cli = execution.spawnClaudeCodeProcess({ command: 'claude', args: [], env: {}, signal: new AbortController().signal }) as unknown as EventEmitter;
      await new Promise((resolve) => cli.once('opened', resolve));
      write(conversation(), entry('u1', 'user', 'fix it') + entry('a1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], { stop_reason: 'tool_use' }));
      storedIds.add('a1');

      const failed = new Promise<Error>((resolve) => cli.once('error', resolve));
      const wake = rig.link.cut();
      fs.appendFileSync(conversation(), missed);
      write(path.join(rig.workspace('s1'), 'overnight.txt'), 'done while asleep\n');
      await rig.stopSession('s1');
      await whileAsleep();
      wake();
      expect(await failed).toMatchObject({ code: 'process_gone' });
      return execution;
    }

    it('gives back what the runner did meanwhile, and saves it here', async () => {
      const execution = await sleepThrough(
        entry('r1', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])
        + entry('p1', 'user', text('<task-notification>'))
        + entry('a2', 'assistant', text('All fixed.'), { stop_reason: 'end_turn' }),
      );

      const recovery = await execution.recover!({ claudeSessionId: 'conv' });
      expect(recovery).toMatchObject({ kind: 'recovered', finished: true });
      expect((recovery as { chunks: Array<{ uuid: string }> }).chunks.map((chunk) => chunk.uuid)).toEqual(['r1', 'a2']);

      execution.onTurnEnd!();
      await service.whenSynced('s1');
      const sync = sessions.get('s1')!.metadata!.runnerSync as { kitSeq: number; checkpointSha: string };
      expect(sync.kitSeq).toBe(1); // once: the turn's end does not copy everything a second time
      expect(git(project, 'show', `${sync.checkpointSha}:overnight.txt`)).toBe('done while asleep');
    }, 30_000);

    it('says the turn was cut off when it did not reach its end', async () => {
      const execution = await sleepThrough(entry('r1', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]));
      expect(await execution.recover!({ claudeSessionId: 'conv' })).toMatchObject({ kind: 'recovered', finished: false, chunks: [{ uuid: 'r1' }] });
    }, 30_000);

    it('never passes off the previous conversation as this turn when the runner lost the session', async () => {
      const first = await start('s1');
      write(conversation(), entry('a0', 'assistant', text('Earlier answer.'), { stop_reason: 'end_turn' }));
      await end('s1', first);
      const execution = await sleepThrough('', () => fs.promises.rm(rig.home('s1'), { recursive: true }).then(() => rig.forgetSession('s1')));

      expect(await execution.recover!({ claudeSessionId: 'conv' })).toBeNull();
      expect(read(conversation())).toContain('Earlier answer.'); // the runner has the saved copy again for the next turn
    }, 30_000);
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
    target = { client, runnerId: rig.runnerId, sessionId: 's1', transferVersion: 1, repoCwd: project, repoId: base };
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
  const collect = () => transfer.collect(target, { branch: BRANCH, baseSha: base });
  /** What a CLI turn adds to its log. */
  const turn = (bytes: number) => {
    fs.mkdirSync(path.dirname(log1()), { recursive: true });
    fs.appendFileSync(log1(), `${JSON.stringify({ type: 'assistant', text: randomBytes(bytes / 2).toString('hex') })}\n`);
  };
  const savedRepo = () => path.join(root, 'kits', 's1', 'conversation.git');
  const saved = (file: string, ref = 'refs/heads/saved') => execFileSync('git', ['--git-dir', savedRepo(), 'show', `${ref}:${file}`], { encoding: 'utf8', maxBuffer: 1e9 });
  const LOG = '-workspaces-s1/conv.jsonl';

  it('sends only what a turn added, keeps the runner\'s copy small, and gives a rebuilt session all of it', async () => {
    turn(1000 * KB);
    expect(await metered(collect)).toBeGreaterThan(400 * KB);
    write(path.join(projects(), '-workspaces-s1', 'memory', '.gitignore'), '*\r\n');
    write(path.join(projects(), '-workspaces-s1', 'memory', 'note.md'), 'line\r\n');
    for (let i = 0; i < 3; i += 1) {
      turn(10 * KB);
      expect(await metered(collect)).toBeLessThan(15 * KB);
    }
    // Nothing new: the save still counts.
    expect(await metered(collect)).toBeLessThan(5 * KB);
    expect(saved(LOG)).toBe(read(log1()));

    const store = path.join(rig.home('s1'), '.nim-conversation.git');
    expect(git(store, 'rev-list', '--count', 'refs/heads/newest')).toBe('1');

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

    turn(10 * KB);
    expect(await metered(collect)).toBeLessThan(15 * KB);
    expect(saved(LOG)).toBe(read(log1()));
  }, 30_000);

  it('keeps the previous save when a save is cut short or the commits cannot be fetched, and saves everything the next time', async () => {
    turn(100 * KB);
    await collect();
    const first = saved(LOG);

    turn(100 * KB);
    const open = client.openProcess.bind(client);
    const cut = vi.spyOn(client, 'openProcess').mockImplementation((options) => {
      const proc = open(options);
      if (options.op !== 'conversation.save') return proc;
      const half = new PassThrough();
      proc.stdout.once('data', (chunk: Buffer) => half.write(chunk.subarray(0, chunk.length / 2)));
      proc.stdout.once('end', () => half.end());
      return new Proxy(proc, {
        get: (p, key) => {
          if (key === 'stdout') return half;
          const value = Reflect.get(p, key, p);
          return typeof value === 'function' ? value.bind(p) : value;
        },
      });
    });
    await expect(collect()).rejects.toThrow();
    expect(saved(LOG)).toBe(first);
    cut.mockRestore();

    // The workspace is unusable, so its commits cannot come back.
    fs.renameSync(path.join(rig.workspace('s1'), '.git'), path.join(rig.workspace('s1'), 'gone'));
    await expect(collect()).rejects.toThrow(/git\.export/);
    expect(saved(LOG)).toBe(first);
    fs.renameSync(path.join(rig.workspace('s1'), 'gone'), path.join(rig.workspace('s1'), '.git'));

    await collect();
    expect(saved(LOG)).toBe(read(log1()));
  }, 30_000);

  it('never loses an earlier version: after files vanish, and after the runner lost its copy', async () => {
    turn(10 * KB);
    write(path.join(projects(), '-workspaces-s1', 'other.jsonl'), 'other conversation\n');
    await collect();
    const first = git(savedRepo(), 'rev-parse', 'refs/heads/saved');

    fs.rmSync(path.join(projects(), '-workspaces-s1', 'other.jsonl'));
    await collect();
    expect(log.warn.mock.calls.join('\n')).toMatch(/no longer has -workspaces-s1\/other\.jsonl/);
    expect(saved('-workspaces-s1/other.jsonl', 'refs/heads/saved~1')).toBe('other conversation\n');

    // The runner's repository is gone, so the next save does not build on this one.
    const second = git(savedRepo(), 'rev-parse', 'refs/heads/saved');
    fs.rmSync(path.join(rig.home('s1'), '.nim-conversation.git'), { recursive: true });
    turn(10 * KB);
    await collect();
    expect(saved(LOG)).toBe(read(log1()));
    expect(git(savedRepo(), 'rev-parse', `refs/kept/${second}`)).toBe(second);
    expect(git(savedRepo(), 'merge-base', '--is-ancestor', first, second)).toBe('');

    // A repository git cannot read is not an empty one: nothing is replaced.
    write(path.join(savedRepo(), 'HEAD'), 'broken');
    turn(10 * KB);
    await expect(collect()).rejects.toThrow();
  }, 30_000);

  it('restores a conversation saved by either kind of runner to either kind, always the latest', async () => {
    const rebuild = async (transferVersion: number) => {
      await purge();
      await start();
      target.transferVersion = transferVersion;
      await transfer.restoreConversation(target);
      return read(log1());
    };
    // Saved as a tar before the update; restored, then saved as a commit, on an updated runner.
    target.transferVersion = 0;
    turn(KB);
    await collect();
    let content = read(log1());
    expect(await rebuild(1)).toBe(content);
    turn(KB);
    await collect();
    content = read(log1());
    expect(saved(LOG)).toBe(content);

    // The runner goes back to an older version: the commit reaches it as a tar, and its next save is the current one.
    expect(await rebuild(0)).toBe(content);
    turn(KB);
    await collect();
    content = read(log1());
    expect(await rebuild(1)).toBe(content);
    expect(await rebuild(0)).toBe(content);
  }, 30_000);
});
