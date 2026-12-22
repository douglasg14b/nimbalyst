// @vitest-environment node
/**
 * Whole transfers: this computer's RunnerTransfer over a metered link to the real
 * control server and daemon, which run their real git scripts on local folders
 * (packages/runner/src/daemon/__tests__/transferRig.ts).
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlClient } from '@nimbalyst/runner/client';
import { startTransferRig, type TransferRig } from '../../../../../../../runner/src/daemon/__tests__/transferRig';
import { scanClaudeConfig } from '../../claudeConfig/collect';
import { RunnerGit } from '../../runnerGit';
import { RunnerKitStore } from '../../runnerKitStore';
import { RunnerTransfer, type TransferTarget } from '../index';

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
