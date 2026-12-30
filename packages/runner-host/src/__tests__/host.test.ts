// @vitest-environment node
// Runner sessions driven by the session host: the real control server, daemon, host and
// provider, with a scripted Claude, and a desktop that comes and goes.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ClaudeScript, ScriptedClaude } from '../../../runner/src/daemon/__tests__/scriptedClaude.ts';
import type { TransferRig, TransferRigOptions } from '../../../runner/src/daemon/__tests__/transferRig.ts';
import { CONFIG, Desktop, project, startHostRig, until } from './hostRig.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(claude: ClaudeScript, options: Omit<TransferRigOptions, 'claude' | 'hostFile'> = {}): Promise<{ rig: TransferRig; dir: string }> {
  const { stop, ...rest } = await startHostRig(claude, options);
  cleanups.push(stop);
  return rest;
}

async function connect(rig: TransferRig, ...args: Parameters<typeof Desktop.connect> extends [unknown, ...infer R] ? R : never): Promise<Desktop> {
  const desktop = await Desktop.connect(rig, ...args);
  cleanups.push(() => desktop.close());
  return desktop;
}

const texts = (desktop: Desktop, sessionId: string): string =>
  desktop.bodies(sessionId, 'message').map(({ message }) => message.content).join('\n');

describe('a turn while the desktop is away', () => {
  const tenCalls = (done: { calls: number }): ClaudeScript => async (claude) => {
    for (let i = 1; i <= 10; i++) {
      await claude.bash(`echo step-${i}`, { output: `result-${i}`, ask: i % 2 === 0 });
      done.calls++;
    }
    claude.say('all ten are done');
  };

  it('ends while the desktop sleeps, and the desktop then has all of it', async () => {
    const done = { calls: 0 };
    let sleep: (() => void) | undefined;
    const { rig } = await start(async (claude, prompt) => {
      await until('the desktop sleeps', () => sleep !== undefined);
      await tenCalls(done)(claude, prompt);
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    sleep = rig.link.freeze();

    await until('the turn is over on the runner', () => done.calls === 10 && rig.processes().length === 0);
    expect(desktop.ends('s1')).toEqual([]);

    sleep();
    await until('the desktop has it', () => desktop.ends('s1').length === 1);
    expect(desktop.ends('s1')[0]).toMatchObject({ outcome: 'completed', summary: 'all ten are done' });
    for (let i = 1; i <= 10; i++) expect(texts(desktop, 's1')).toContain(`result-${i}`);
  }, 30_000);

  it('goes on when the control server has given the desktop up', async () => {
    const done = { calls: 0 };
    let dropped = false;
    const { rig } = await start(async (claude, prompt) => {
      await until('the desktop is dropped', () => dropped);
      await tenCalls(done)(claude, prompt);
    }, { deadPeerMs: 300 });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    const wake = rig.link.freeze();
    await new Promise((resolve) => setTimeout(resolve, 700));
    // Still a process somebody drives: nothing may count it as left behind.
    expect(rig.processes()).toMatchObject([{ sessionId: 's1', attached: true }]);
    dropped = true;

    await until('the turn is over on the runner', () => done.calls === 10 && rig.processes().length === 0);
    wake();
    await until('the desktop is back and has it', () => desktop.ends('s1').length === 1);
    expect(texts(desktop, 's1')).toContain('all ten are done');
    expect(await desktop.client.controlRpc('state.sessions', {})).toMatchObject([{ sessionId: 's1', turn: 1 }]);
  }, 30_000);
});

describe('two projects in one host', () => {
  it('keeps their rules, settings and conversations apart, though both work in /workspaces', async () => {
    const seen: Record<string, ScriptedClaude> = {};
    const { rig } = await start(async (claude, prompt) => {
      seen[prompt] = claude;
      await until('both run', () => Object.keys(seen).length === 2);
      const { behavior } = await claude.bash('make', { ask: true });
      claude.say(`${prompt} was ${behavior}`);
    });
    const desktop = await connect(rig, [
      project('/projects/one', { cliEnv: { GIT_AUTHOR_NAME: 'One' } }),
      project('/projects/two', { trust: { trusted: true, mode: 'ask' }, cliEnv: { GIT_AUTHOR_NAME: 'Two' } }),
    ]);
    await desktop.create('s1', { cwd: '/workspaces/project' });
    await desktop.create('s2', { projectPath: '/projects/two', cwd: '/workspaces/project' });
    await desktop.prompt('s1', 'first');
    await desktop.prompt('s2', 'second');

    await until('the first is done and the second asks', () => desktop.ends('s1').length === 1 && desktop.bodies('s2', 'ask').length === 1);
    expect(desktop.bodies('s1', 'ask')).toEqual([]);
    expect(texts(desktop, 's1')).toContain('first was allow');
    expect([seen.first.env.GIT_AUTHOR_NAME, seen.second.env.GIT_AUTHOR_NAME]).toEqual(['One', 'Two']);

    const [{ ask }] = desktop.bodies('s2', 'ask');
    expect(ask.kind).toBe('permission');
    await desktop.host.command('session.answer', { sessionId: 's2', askId: ask.askId, answer: { kind: 'permission', decision: 'deny', scope: 'once' } });
    await until('the second is done', () => desktop.ends('s2').length === 1);
    expect(texts(desktop, 's2')).toContain('second was deny');
    expect(texts(desktop, 's1')).not.toContain('second');
  }, 30_000);
});

describe('the tokens', () => {
  it('reach Claude in its environment, and are kept only in a file that only the host can read', async () => {
    const { rig, dir } = await start(async (claude) => {
      await claude.bash('true');
      claude.say('ok');
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    await until('the turn is over', () => desktop.ends('s1').length === 1);

    const [claude] = rig.claudes;
    expect(claude.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: CONFIG.claudeToken, GH_TOKEN: CONFIG.githubToken });
    expect(claude.args.join(' ')).not.toContain(CONFIG.claudeToken);
    expect(JSON.stringify([...desktop.logs])).not.toContain(CONFIG.claudeToken);

    const holders = files(dir).filter((file) => readFileSync(file).includes(CONFIG.claudeToken!));
    expect(holders.length).toBeGreaterThan(0);
    for (const file of holders) {
      expect(file.startsWith(join(rig.dataDir, 'host') + '/')).toBe(true);
      expect(statSync(file).mode & 0o077).toBe(0);
    }
    expect(statSync(join(rig.dataDir, 'host')).mode & 0o077).toBe(0);
  }, 30_000);
});

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}
