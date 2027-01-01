// @vitest-environment node
// Sessions that a session starts on its runner while no desktop is connected.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ClaudeScript, ScriptedClaude } from '../../../runner/src/daemon/__tests__/scriptedClaude.ts';
import type { TransferRig } from '../../../runner/src/daemon/__tests__/transferRig.ts';
import { commit, CONFIG, Desktop, git, giveProject, project, startHostRig, until } from './hostRig.ts';

let rig: TransferRig;
let desktop: Desktop;
let stop: () => Promise<void>;
let repo: ReturnType<typeof giveProject>;
/** By the first words of the prompt; what no script is for is an update for the coordinator. */
const scripts: Record<string, ClaudeScript> = {};
const updates: string[] = [];

beforeAll(async () => {
  let dir: string;
  ({ rig, dir, stop } = await startHostRig(async (claude, labelled) => {
    const prompt = labelled.replace(/^\[\d\d:\d\d · session: .*\]\n/, ''); // who gave it
    const name = Object.keys(scripts).find((start) => prompt.startsWith(start));
    if (name) return scripts[name](claude, prompt);
    updates.push(...prompt.split(/(?=\[Child Session Update\])/).filter((part) => part.startsWith('[Child'))); // one turn may have several
    claude.say('noted');
  }));
  repo = giveProject(rig, dir);
  await connect();
}, 30_000);
afterAll(async () => {
  await desktop?.close();
  await stop?.();
});

const connect = async () => (desktop = await Desktop.connect(rig, [project('/projects/one'), project('/projects/ask', { trust: { trusted: true, mode: 'ask' } })]));

async function start(sessionId: string, prompt: string, script: ClaudeScript, projectPath = '/projects/one'): Promise<void> {
  scripts[prompt] = script;
  await desktop.client.controlRpc('session.ensure', { sessionId, runnerId: desktop.runnerId, repo: { ...repo, branch: `runner/${sessionId}` } });
  await desktop.create(sessionId, { projectPath });
  await desktop.prompt(sessionId, prompt);
}

const spawn = async (claude: ScriptedClaude, args: Record<string, unknown>) => JSON.parse(await claude.mcp('nimbalyst-host', 'spawn_session', args));

describe('a session that starts others', () => {
  it('gives them its newest commit, and gets their words and commits, with no desktop there', async () => {
    let away = false;
    const seen: Record<string, boolean> = {};
    const results: string[] = [];
    let spawned: Array<{ sessionId: string; branch: string; startsAt: string; warning?: string }> = [];
    let made = '';
    const worker = (file: string): ClaudeScript => async (claude, prompt) => {
      const ws = rig.workspace(claude.cwd.replace('/workspaces/', ''));
      seen[file] = existsSync(join(ws, 'plan')) && !existsSync(join(ws, 'loose'));
      commit(ws, file);
      claude.say(`${file} is done: ${prompt}`);
    };
    scripts['make part one'] = worker('one');
    scripts['make part two'] = worker('two');
    await start('boss', 'coordinate', async (claude) => {
      await until('the desktop is away', () => away);
      made = commit(rig.workspace('boss'), 'plan');
      writeFileSync(join(rig.workspace('boss'), 'loose'), '');
      const wishes = ['one', 'two'].map((part) => ({ prompt: `make part ${part}`, title: `Part ${part}`, reporting: 'final' }));
      for (const wish of wishes) spawned = [...spawned, await spawn(claude, wish)];
      claude.say('two started');
    });
    await desktop.close();
    away = true;
    await until('both are told', () => updates.length === 2, 30_000);
    scripts['what came of it'] = async (claude) => {
      for (const { sessionId } of spawned) results.push(await claude.mcp('nimbalyst-host', 'get_session_result', { sessionId }));
      results.push(await claude.mcp('nimbalyst-host', 'list_spawned_sessions', {}));
      claude.say('all read');
    };
    await connect();
    await desktop.prompt('boss', 'what came of it');
    await until('it is read', () => results.length === 3 && desktop.ends('boss').at(-1)?.summary === 'all read');

    expect(spawned.map(({ startsAt }) => startsAt)).toEqual([made, made]);
    expect(spawned[0].warning).toContain('1 files of your checkout are not committed');
    expect(seen).toEqual({ one: true, two: true });
    for (const [i, part] of ['one', 'two'].entries()) {
      const { sessionId, branch } = spawned[i];
      const update = updates.find((text) => text.includes(sessionId))!;
      expect(update.split('\n').slice(0, 4)).toEqual(['[Child Session Update]', `Session: "Part ${part}" (${sessionId})`, 'Status: idle', 'Event: session:completed']);
      expect(update).toContain(`Branch: ${branch} at `);
      expect(update).toContain(`- Assistant: ${part} is done: make part ${part}`);
      expect(git(rig.workspace('boss'), 'show', '--stat', '--format=%P', `refs/remotes/${branch}`)).toContain(made);
      expect(JSON.parse(results[i])).toMatchObject({ sessionId, status: 'idle', originalPrompt: expect.stringContaining(`\nmake part ${part}`), fullResponse: `${part} is done: make part ${part}`, pendingPrompt: null });
    }
    expect(JSON.parse(results[2]).map(({ title }: { title: string }) => title)).toEqual(['Part one', 'Part two']);
    const shown = desktop.bodies('boss', 'message').map(({ message }) => message).filter(({ content, direction }) => direction === 'input' && content.includes('Child Session Update'));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown[0].metadata).toMatchObject({ promptProvenance: { actor: 'agent', origin: 'child-session-update', messageKind: 'report' } });
  }, 60_000);

  it('answers their questions, and hears of their failures', async () => {
    let answered: Record<string, string> = {};
    let child = '';
    const heard: string[] = [];
    scripts['ask first'] = async (claude) => {
      answered = await claude.askUser('Red or blue?', ['Red', 'Blue']);
      claude.fail('API Error: overloaded', { error: 'server_error' });
    };
    await start('asker', 'start one that asks', async (claude) => {
      ({ sessionId: child } = await spawn(claude, { prompt: 'ask first', reporting: 'final' }));
      scripts[`[Child Session Update]\nSession: "ask first" (${child})`] = async (parent, update) => {
        heard.push(update);
        if (heard.length > 1) return parent.say('it failed');
        const promptId = /promptId: "(.*)"/.exec(update)![1];
        const respond = (response: unknown, id = promptId) => parent.mcp('nimbalyst-host', 'respond_to_prompt', { sessionId: child, promptId: id, promptType: 'ask_user_question_request', response });
        expect(await respond({ answers: {} }, 'none')).toContain('has no open prompt none');
        expect(JSON.parse(await respond({ answers: { 'Red or blue?': 'Blue' } }))).toMatchObject({ success: true });
      };
      claude.say('started');
    });
    await until('it hears of the failure', () => heard.length === 2 && desktop.ends('asker').length === 3, 30_000);
    expect(heard[0]).toContain('Event: session:waiting');
    expect(heard[0]).toContain('ACTION REQUIRED');
    expect(heard[0]).toContain('      * Blue');
    expect(answered).toEqual({ 'Red or blue?': 'Blue' });
    expect(heard[1]).toContain('Event: session:error');
    expect(heard[1]).toMatch(/\nError: .*overloaded/);
  }, 60_000);

  it('hears of one whose turn a restart of the runner cut off once that is really over', async () => {
    let child = '';
    let runs = 0;
    const before = updates.length;
    scripts['work long'] = async (claude) => {
      runs++;
      if (runs === 1) await new Promise(() => {});
      claude.say('finished after all');
    };
    scripts['Continue.'] = scripts['work long'];
    await start('patient', 'start a long one', async (claude) => {
      ({ sessionId: child } = await spawn(claude, { prompt: 'work long', reporting: 'final' }));
      claude.say('started');
    });
    await until('it works', () => runs === 1 && desktop.ends('patient').length === 1);
    await rig.stopDaemon();
    await rig.startDaemon();
    await until('it is told', () => updates.length === before + 1, 30_000);
    expect(updates.at(-1)).toContain(child);
    expect(updates.at(-1)).toContain('- Assistant: finished after all');
  }, 60_000);

  it('gives them prompts, asks before it starts one when the project wants that, and keeps to the limits', async () => {
    const said: string[] = [];
    let interrupted: Record<string, unknown> = {};
    scripts['run on'] = () => new Promise(() => {});
    scripts['do this instead'] = async (claude) => claude.say('done instead');
    await desktop.host.request('configure', { config: { ...CONFIG, childSessions: { concurrent: 1, lifetime: 1, reports: true } } });
    await start('strict', 'try the limits', async (claude) => {
      const call = (name: string, args: Record<string, unknown>) => claude.mcp('nimbalyst-host', name, args, { ask: true });
      said.push(await call('spawn_session', { prompt: 'x', isolated: true, reporting: 'final' }));
      said.push(await call('spawn_session', { prompt: 'x', model: 'gpt' }));
      const { sessionId, model } = JSON.parse(await call('spawn_session', { prompt: 'run on', model: 'haiku', reporting: 'none' }));
      said.push(model);
      said.push(await call('spawn_session', { prompt: 'x' }));
      await until('it runs', () => rig.processes().some((p) => p.sessionId === sessionId));
      interrupted = JSON.parse(await call('send_prompt', { sessionId, prompt: 'do this instead', interrupt: true }));
      const state = async () => JSON.parse(await call('get_session_status', { sessionId }));
      for (let i = 0; i < 200 && (await state()).status !== 'idle'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      said.push(await call('get_session_summary', { sessionId }));
      said.push(await call('spawn_session', { prompt: 'x' }));
      said.push(await call('get_session_status', { sessionId: 'boss' }));
      claude.say('tried');
    }, '/projects/ask');
    const answer = setInterval(() => {
      for (const { ask } of desktop.bodies('strict', 'ask')) {
        if (desktop.bodies('strict', 'answered').some(({ askId }) => askId === ask.askId)) continue;
        void desktop.host.command('session.answer', { sessionId: 'strict', askId: ask.askId, answer: { kind: 'permission', decision: 'allow', scope: 'once' } }).catch(() => {});
      }
    }, 20);
    await until('it is over', () => desktop.ends('strict').length === 1, 30_000).finally(() => clearInterval(answer));
    await desktop.host.request('configure', { config: CONFIG });

    expect(said[0]).toContain('isolated cannot be combined');
    expect(said[1]).toContain('claude-code:haiku');
    expect(said[2]).toBe('claude-code:haiku');
    expect(said[3]).toContain('Too many child sessions running at once (1/1');
    expect(interrupted).toMatchObject({ statusBeforeQueue: 'running', interrupted: true });
    expect(said[4]).toMatch(/2\. "\[\d\d:\d\d · session: strict \(strict\)\]\s+do this instead"/);
    expect(said[4]).toContain('"done instead"');
    expect(said[5]).toContain('has started 1 sessions');
    expect(said[6]).toContain('not found on this runner'); // of another project
    // Only what starts or changes something needs a permission.
    expect(new Set(desktop.bodies('strict', 'ask').map(({ ask }) => (ask.data.request as { toolName: string }).toolName)))
      .toEqual(new Set(['mcp__nimbalyst-host__spawn_session', 'mcp__nimbalyst-host__send_prompt']));
    expect(updates.some((text) => text.includes('run on'))).toBe(false); // reporting: none
  }, 60_000);

  it('has room for another one when one was archived, and not when only its VM was removed for space', async () => {
    const said: string[] = [];
    scripts['a small job'] = async (claude) => claude.say('small job done');
    const trySpawn: ClaudeScript = async (claude) => {
      said.push(await claude.mcp('nimbalyst-host', 'spawn_session', { prompt: 'a small job', reporting: 'none' }));
      claude.say('tried');
    };
    scripts['another one'] = trySpawn;
    await desktop.host.request('configure', { config: { ...CONFIG, childSessions: { concurrent: 1, lifetime: 1, reports: true } } });
    await start('full', 'the first one', trySpawn);
    await until('it has one', () => desktop.ends('full').length === 1);
    const { sessionId } = JSON.parse(said[0]);
    const child = async () => (await desktop.client.controlRpc('state.sessions', {})).find((session) => session.sessionId === sessionId)!;
    await until('that is done and saved', async () => desktop.ends(sessionId).length === 1 && (await child()).work === 'saved');

    await desktop.client.controlRpc('session.free', { sessionId });
    await desktop.prompt('full', 'another one');
    await until('it tried again', () => desktop.ends('full').length === 2);
    expect(said[1]).toContain('has started 1 sessions');

    // Nothing says that it is archived before the runner has heard of it.
    const archive = () => desktop.client.controlRpc('session.purge', { sessionId, reason: 'archived' });
    await rig.stopDaemon();
    await until('the runner is away', async () => !(await desktop.client.listRunners())[0].online);
    await expect(archive()).rejects.toMatchObject({ code: 'runner_offline' });
    await rig.startDaemon();
    await archive();
    expect(await child()).toMatchObject({ state: 'purged', save: expect.anything() });
    await desktop.prompt('full', 'another one', { promptId: 'once more' });
    await until('it tried a last time', () => desktop.ends('full').length === 3);
    await desktop.host.request('configure', { config: CONFIG });
    expect(JSON.parse(said[2]).sessionId).not.toBe(sessionId);
    await expect(desktop.host.request('log.read', { sessionId, after: 0 })).rejects.toThrow('does not have session');
  }, 60_000);
});
