// @vitest-environment node
// Runner sessions driven by the turn host: the real control server, daemon, host and
// provider, with a scripted Claude, and a desktop that comes and goes.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { createLogger, jsonLineSink } from '@nimbalyst/runner/log';
import type { AskAnswer } from '@nimbalyst/runner/protocol';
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

async function connect(...args: Parameters<typeof Desktop.connect>): Promise<Desktop> {
  const desktop = await Desktop.connect(...args);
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
    await until('Claude runs', () => rig.processes().length === 1);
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

  it('costs a desktop that is back what it missed, and nothing for what it has', async () => {
    const KB = 1024;
    const { rig } = await start(async (claude) => {
      for (let i = 0; i < 4; i++) await claude.bash('cat noise', { output: randomBytes(150 * KB).toString('base64') });
    });
    let desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    await until('the first turn is over', () => desktop.ends('s1').length === 1);
    const { logs } = desktop;
    const comeBack = async (): Promise<number> => {
      const before = rig.link.down();
      desktop = await connect(rig, undefined, logs);
      await until('it has all', () => logs.get('s1')!.at(-1)!.seq === desktop.hello?.sessions[0].lastSeq);
      return rig.link.down() - before;
    };
    await desktop.close();
    expect(await comeBack()).toBeLessThan(10 * KB);

    await desktop.prompt('s1', 'and again');
    await desktop.close();
    await until('the second turn is over on the runner', () => rig.claudes.length === 2 && rig.processes().length === 0);
    expect(await comeBack()).toBeLessThan(1000 * KB); // 600 KB of noise, once, a third larger as base64
    expect(desktop.ends('s1')).toHaveLength(2);
  }, 30_000);
});

describe('what starts a turn while no desktop is there', () => {
  const started = (rig: TransferRig): string[] => rig.claudes.map(({ content }) => (typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')));
  const later = async (rig: TransferRig, desktop: Desktop): Promise<Desktop> => {
    await desktop.close();
    return connect(rig);
  };
  const asks = (sessionId: string, desktop: Desktop) => until('it asks', () => desktop.bodies(sessionId, 'ask').length > desktop.bodies(sessionId, 'answered').length);

  it('runs the waiting prompts one after the other', async () => {
    let go = false;
    const { rig } = await start(async (claude, prompt) => {
      await until('the desktop is gone', () => go);
      claude.say(`did ${prompt}`);
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    for (const prompt of ['one', 'two', 'three']) await desktop.prompt('s1', prompt);
    await desktop.close();
    go = true;
    await until('all three ran', () => started(rig).length === 3 && rig.processes().length === 0);

    const back = await connect(rig);
    await until('the desktop has them', () => back.ends('s1').length === 3);
    expect(back.ends('s1').map(({ summary }) => summary)).toEqual(['did one', 'did two', 'did three']);
  }, 30_000);

  it('gives the prompts that waited to one turn, as the desktop does for its own sessions', async () => {
    const seen: string[] = [];
    let go = false;
    const { rig } = await start(async (claude, prompt) => {
      seen.push(prompt);
      await until('all of them wait', () => go);
      claude.say('done');
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.create('s2', { title: 'Worker' });
    const from = (actor: 'human' | 'agent') => ({ context: { promptProvenance: { actor, ...(actor === 'agent' ? { originSessionId: 's2' } : {}) } } });
    await desktop.prompt('s1', 'one', from('human'));
    await desktop.prompt('s1', 'two', from('human'));
    await desktop.prompt('s1', 'three', { ...from('agent'), queuedAt: new Date().setHours(8, 5) });
    await desktop.prompt('s1', '/compact', from('human'));
    await desktop.prompt('s1', 'four', from('human'));
    go = true;
    await until('all of them ran', () => desktop.ends('s1').length === 4);
    expect(seen[1]).toMatch(/^\[\d\d:\d\d · user\]\ntwo\n\n\[08:05 · session: Worker \(s2\)\]\nthree/);
    expect([seen[0], ...seen.slice(2)].map((text) => text.split('\n')[0])).toEqual(['one', '/compact', 'four']);
    expect(desktop.bodies('s1', 'status').flatMap(({ promptId, others }) => (promptId ? [[promptId, ...others ?? []].join()] : []))).toEqual(['one', 'two,three', '/compact', 'four']);
  }, 30_000);

  it('starts the stopped VM when a wakeup is due, and not when it was cancelled', async () => {
    const { rig } = await start(async (claude, prompt) => {
      if (prompt.startsWith('watch')) await claude.wakeMeUp(prompt === 'watch' ? 60 : 3600, 'look again');
      claude.say('ok');
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.create('s2');
    await desktop.prompt('s1', 'watch');
    await desktop.prompt('s2', 'watch later');
    await until('both turns are over', () => desktop.ends('s1').length === 1 && desktop.ends('s2').length === 1);
    const wakeup = desktop.bodies('s1', 'wakeup')[0].wakeup!;
    expect(wakeup).toMatchObject({ kind: 'agent', prompt: 'look again', reason: 'to look again' });
    expect(wakeup.fireAt - Date.now()).toBeGreaterThan(50_000);

    const { wakeupId } = desktop.bodies('s2', 'wakeup')[0].wakeup!;
    await desktop.host.command('session.wakeup', { sessionId: 's2', action: { do: 'cancel', wakeupId } });
    await until('it is cancelled', () => desktop.bodies('s2', 'wakeup').length === 2);
    await rig.stopSession('s1');
    const vm = async () => (await desktop.client.controlRpc('state.sessions', {})).find(({ sessionId }) => sessionId === 's1')?.state;
    expect(await vm()).toBe('stopped');
    await rig.stopDaemon();
    const db = new DatabaseSync(join(rig.dataDir, 'host', 'host.sqlite'));
    db.prepare("UPDATE sessions SET state = json_set(state, '$.wakeup.fireAt', 1) WHERE session_id = 's1'").run(); // the minute passes
    db.close();
    await rig.startDaemon();
    await until('it ran', () => desktop.ends('s1').length === 2);
    expect(desktop.ends('s1')[1].outcome).toBe('completed');
    expect(await vm()).toBe('running');
    expect(desktop.bodies('s1', 'wakeup').at(-1)).toEqual({ kind: 'wakeup', wakeup: null });
    expect(started(rig).filter((prompt) => prompt.includes('look again'))).toHaveLength(1);
  }, 30_000);

  it('goes on with a turn that a restart of the runner cut off, and with the prompts behind it', async () => {
    let restarted = false;
    const { rig } = await start(async (claude, prompt) => {
      if (prompt === 'long work') await claude.bash('sleep 1000', { output: await until('never', () => false, 20_000).then(() => '', () => '') });
      claude.say(restarted ? 'went on' : 'too early');
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'long work');
    await desktop.prompt('s1', 'then this');
    await until('it works', () => rig.claudes[0]?.content !== '' && rig.claudes.length === 1);
    await until('its prompt is written down', () => desktop.bodies('s1', 'message').length > 0);
    await desktop.close();
    await rig.stopDaemon();
    restarted = true;
    await rig.startDaemon();

    const back = await connect(rig);
    await until('both are done', () => back.ends('s1').length === 3);
    expect(back.ends('s1').map(({ outcome }) => outcome)).toEqual(['interrupted', 'completed', 'completed']);
    expect(started(rig)[1]).toContain('was restarted');
    expect(started(rig)[2]).toContain('then this');
    expect(rig.claudes[1].sessionId).toBe(rig.claudes[0].sessionId);
  }, 40_000);

  it('keeps a question open while its VM is released or its runner restarts, and goes on with the answer', async () => {
    const { rig } = await start(async (claude, prompt) => {
      if (prompt === 'choose') await claude.askUser('Which colour?', ['Teal', 'Amber']);
      else if (prompt === 'plan') await claude.exitPlan('build it');
      claude.say(`heard: ${prompt}`);
    });
    let desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.create('s2', { mode: 'planning' });
    await desktop.prompt('s1', 'choose');
    await desktop.prompt('s2', 'plan');
    await asks('s1', desktop);
    await asks('s2', desktop);
    expect(await rig.parkSession('s1')).toBe(true);
    await until('its Claude is gone', () => rig.processes().every(({ sessionId }) => sessionId !== 's1'));
    await rig.stopSession('s1');
    await rig.stopDaemon();
    await rig.startDaemon();

    desktop = await later(rig, desktop);
    for (const id of ['s1', 's2']) {
      expect(desktop.hello!.sessions.find(({ sessionId }) => sessionId === id)).toMatchObject({ status: 'waiting', asks: [{}] });
      expect(texts(desktop, id)).not.toContain('cancelled');
      expect(desktop.ends(id)).toEqual([]);
    }
    const answer = (sessionId: string, given: AskAnswer) =>
      desktop.host.command('session.answer', { sessionId, askId: desktop.bodies(sessionId, 'ask')[0].ask.askId, answer: given });
    expect(await answer('s1', { kind: 'question', answers: { 'Which colour?': 'Amber' } })).toEqual({ accepted: true });
    expect(await answer('s2', { kind: 'plan', approved: true })).toEqual({ accepted: true });
    await until('both went on', () => desktop.ends('s1').length === 1 && desktop.ends('s2').length === 1);
    expect(texts(desktop, 's1')).toContain('Which colour?: Amber');
    expect(desktop.ends('s2')[0].summary).toContain('approved your plan');
    expect(desktop.bodies('s2', 'session').map(({ patch }) => patch.mode)).toContain('agent');
  }, 40_000);

  it('remembers a permission that was given after the turn was parked for the call it was about', async () => {
    const { rig } = await start(async (claude) => {
      const { behavior } = await claude.bash('make', { ask: true });
      claude.say(`make: ${behavior}`);
    });
    const desktop = await connect(rig, [project('/projects/one', { trust: { trusted: true, mode: 'ask' } })]);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    await asks('s1', desktop);
    expect(await rig.parkSession('s1')).toBe(true);
    await desktop.host.command('session.answer', { sessionId: 's1', askId: desktop.bodies('s1', 'ask')[0].ask.askId, answer: { kind: 'permission', decision: 'allow', scope: 'once' } });
    await until('it went on', () => desktop.ends('s1').length === 1);
    expect(desktop.ends('s1')[0].summary).toBe('make: allow');
    expect(desktop.bodies('s1', 'ask')).toHaveLength(1);
  }, 30_000);

  it('closes the question of a parked turn when the user stops it', async () => {
    const { rig } = await start(async (claude) => void await claude.askUser('Stay?', ['Yes']));
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    await asks('s1', desktop);
    await rig.parkSession('s1');
    expect(await desktop.host.command('session.stop', { sessionId: 's1' })).toEqual({ stopped: true });
    await until('it is over', () => desktop.ends('s1').length === 1);
    expect(desktop.ends('s1')[0].outcome).toBe('stopped');
    expect(texts(desktop, 's1')).toContain('cancelled');
  }, 30_000);

  it('gives Claude the next prompt while its background work goes on, and then the news of that', async () => {
    let finish: ((news: string) => void) | undefined;
    const { rig } = await start(async (claude, prompt) => {
      if (prompt === 'build') finish = await claude.inBackground('make all');
      claude.say(`did ${prompt}`);
    });
    const desktop = await connect(rig);
    await desktop.create('s1');
    await desktop.prompt('s1', 'build');
    await until('it builds', () => finish !== undefined);
    await desktop.prompt('s1', 'meanwhile');
    await until('the second is answered', () => texts(desktop, 's1').includes('did meanwhile'));
    expect(rig.claudes).toHaveLength(1);
    expect(desktop.bodies('s1', 'status').at(-1)).not.toMatchObject({ status: 'idle' });
    finish!('the build is done');
    await until('it is over', () => desktop.bodies('s1', 'status').at(-1)?.status === 'idle');
    expect(texts(desktop, 's1')).toContain('the build is done');
    expect(desktop.ends('s1').at(-1)!.outcome).toBe('completed');
    expect(desktop.ends('s1')[0]).toMatchObject({ outcome: 'completed', summary: 'did build', usage: {} });
  }, 40_000);

  it('goes on after a usage limit when the user wants that, before the prompts that waited', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) - 58; // over: 2 seconds are left of the minute after it
    let limited = true;
    const { rig } = await start(async (claude, prompt) => {
      if (!limited) return claude.say(`did ${prompt.split('\n')[0]}`);
      claude.send({ type: 'rate_limit_event', session_id: claude.sessionId, uuid: randomUUID(), rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } });
      claude.fail("You've hit your session limit", { error: 'rate_limit' });
    });
    const desktop = await connect(rig);
    await desktop.host.request('configure', { config: { ...CONFIG, resumeAfterUsageLimit: true } });
    await desktop.create('s1');
    await desktop.prompt('s1', 'one');
    await desktop.prompt('s1', 'two');
    await until('the limit stops it', () => desktop.ends('s1').length === 1);
    await until('it waits for the reset', () => desktop.bodies('s1', 'wakeup').length === 1);
    expect(desktop.bodies('s1', 'wakeup')[0].wakeup).toMatchObject({ kind: 'usage_limit' });
    limited = false;
    const { wakeupId } = desktop.bodies('s1', 'wakeup')[0].wakeup!;
    await desktop.host.command('session.wakeup', { sessionId: 's1', action: { do: 'run', wakeupId } });
    await until('both are done', () => desktop.ends('s1').length === 3);
    expect(desktop.ends('s1').slice(1).map(({ summary }) => summary)).toEqual(['did Continue.', 'did two']);
  }, 30_000);
});

describe('a prompt with files', () => {
  it('gives Claude the image in the prompt and the long text as a file, and shows the desktop its own files', async () => {
    let read = '';
    const { rig, dir } = await start(async (claude, prompt) => {
      const [, path] = /\/tmp\/nimbalyst-attachments(\/\S+)/.exec(prompt) ?? [];
      read = readFileSync(files(dir).find((file) => file.endsWith(path!))!, 'utf8'); // in the container's folder
      claude.say('seen');
    });
    const desktop = await connect(rig);
    const sessionId = `files-${randomUUID()}`;
    cleanups.push(async () => rmSync(`/tmp/nimbalyst-attachments/large/${sessionId}`, { recursive: true, force: true }));
    await desktop.create(sessionId);
    const image = Buffer.from('not really a png');
    const text = `start ${'x'.repeat(50_000)} end`;
    const shown = [
      { id: 'a', filename: 'shot.png', filepath: 'C:\\Users\\doug\\shot.png', mimeType: 'image/png', size: image.length, type: 'image' },
      { id: 'b', filename: 'notes.txt', filepath: '/home/doug/notes.txt', mimeType: 'text/plain', size: text.length, type: 'document' },
    ];
    const missing = createHash('sha256').update('never sent').digest('hex');
    await expect(desktop.prompt(sessionId, 'look', { attachments: [{ blobId: missing, shown: shown[0] }] })).rejects.toMatchObject({ code: 'not_found' });

    const blobs = [await desktop.upload(sessionId, image), await desktop.upload(sessionId, Buffer.from(text))];
    await desktop.prompt(sessionId, 'look', { attachments: shown.map((s, i) => ({ blobId: blobs[i], shown: s })) });
    await until('the turn is over', () => desktop.ends(sessionId).length === 1);
    expect(desktop.ends(sessionId)[0]).toMatchObject({ outcome: 'completed', summary: 'seen' });
    expect(read).toBe(text);
    expect(rig.claudes[0].content).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.toString('base64') } });
    const row = desktop.bodies(sessionId, 'message').find(({ message }) => message.direction === 'input')!;
    expect(row.message.metadata?.attachments).toEqual(shown);
    expect(row.message.providerMessageId).toBe('look');

    // Deleted: the host forgets the session with the runner.
    const kept = (): string[] => files(join(rig.dataDir, 'host')).filter((file) => blobs.some((id) => file.includes(id)));
    expect(kept()).toHaveLength(2);
    await desktop.client.controlRpc('session.purge', { sessionId, reason: 'deleted', force: true });
    await until('the files are gone', () => kept().length === 0);
    await expect(desktop.prompt(sessionId, 'more')).rejects.toThrow('does not have session');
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
    const written: string[] = [];
    const { rig, dir } = await start(async (claude) => {
      await claude.bash('true');
      claude.say('ok');
    }, { logger: createLogger({ level: 'debug', sink: jsonLineSink({ service: 'rig', write: (line) => written.push(line) }) }) });
    const docs = { type: 'http' as const, url: 'https://docs.example.invalid/mcp', headers: { Authorization: 'Bearer mcp-test-token' } };
    const desktop = await connect(rig, [project('/projects/one', { mcpServers: { docs } })]);
    await desktop.create('s1');
    await desktop.prompt('s1', 'go');
    await until('the turn is over', () => desktop.ends('s1').length === 1);

    const [claude] = rig.claudes;
    expect(claude.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: CONFIG.claudeToken, GH_TOKEN: CONFIG.githubToken });
    // A project's MCP server gets its token with the server, over stdin.
    expect(claude.mcpServers).toMatchObject({ docs });
    expect(desktop.ends('s1')[0].outcome).toBe('completed');

    expect(written.length).toBeGreaterThan(0);
    for (const token of [CONFIG.claudeToken!, 'mcp-test-token']) {
      expect(claude.args.join(' ')).not.toContain(token);
      expect(JSON.stringify([...desktop.logs])).not.toContain(token);
      expect(written.join('\n')).not.toContain(token);
      const holders = files(dir).filter((file) => readFileSync(file).includes(token));
      expect(holders.length).toBeGreaterThan(0);
      for (const file of holders) {
        expect(file.startsWith(join(rig.dataDir, 'host') + '/')).toBe(true);
        expect(statSync(file).mode & 0o077).toBe(0);
      }
    }
    expect(statSync(join(rig.dataDir, 'host')).mode & 0o077).toBe(0);
  }, 30_000);
});

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}
