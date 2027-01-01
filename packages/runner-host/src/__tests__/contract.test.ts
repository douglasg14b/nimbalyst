// @vitest-environment node
// What the host relies on in ClaudeCodeProvider, which belongs to upstream: its events,
// its chunks and its methods for answers. scripts/fork/sync-upstream.mjs runs this after
// every merge of an upstream release, so a change there fails here and not at night.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ClaudeScript } from '../../../runner/src/daemon/__tests__/scriptedClaude.ts';
import type { TransferRig } from '../../../runner/src/daemon/__tests__/transferRig.ts';
import { Desktop, project, startHostRig, until } from './hostRig.ts';

let rig: TransferRig;
let desktop: Desktop;
let stop: () => Promise<void>;
const scripts: Record<string, ClaudeScript> = {};

beforeAll(async () => {
  ({ rig, stop } = await startHostRig((claude, prompt) => scripts[Object.keys(scripts).find((name) => prompt.includes(name))!](claude, prompt)));
  desktop = await Desktop.connect(rig, [project('/projects/one'), project('/projects/ask', { trust: { trusted: true, mode: 'ask' } })]);
}, 30_000);
afterAll(async () => {
  await desktop?.close();
  await stop?.();
});

/** Waits for the session's `nth` question and checks that the turn waits with it. */
async function asked(sessionId: string, nth: number) {
  await until(`question ${nth} is asked`, () => desktop.bodies(sessionId, 'ask').length === nth && desktop.bodies(sessionId, 'status').at(-1)?.status === 'waiting');
  return desktop.bodies(sessionId, 'ask')[nth - 1].ask;
}

const over = (sessionId: string, turns = 1) => until(`turn ${turns} is over`, () => desktop.ends(sessionId).length === turns);

describe('the provider, as the turn host uses it', () => {
  it('gives the conversation id and the usage, and continues the conversation in the next turn', async () => {
    scripts['say hello'] = async (claude) => claude.say('hello');
    await desktop.create('s1');
    await desktop.prompt('s1', 'say hello');
    await over('s1');
    expect(desktop.ends('s1')[0]).toMatchObject({
      outcome: 'completed', summary: 'hello',
      usage: { usage: { input_tokens: 2, output_tokens: 3 }, modelUsage: { 'claude-haiku-5-5': { contextWindow: 200_000 } } },
    });
    const conversation = rig.claudes.at(-1)!.sessionId;
    expect(desktop.bodies('s1', 'session').map(({ patch }) => patch.providerSessionId)).toContain(conversation);

    await desktop.prompt('s1', 'say hello again');
    await over('s1', 2);
    expect(rig.claudes.at(-1)!.args.join(' ')).toContain(conversation);
    const prompts = desktop.bodies('s1', 'message').filter(({ message }) => message.direction === 'input').map(({ message }) => JSON.parse(message.content).prompt);
    expect(prompts).toEqual(['say hello', 'say hello again']);
  });

  it('asks a question and takes the answer', async () => {
    let answers: Record<string, string> = {};
    scripts['which colour'] = async (claude) => {
      answers = await claude.askUser('Which colour?', ['Teal', 'Amber']);
      claude.say(`it is ${answers['Which colour?']}`);
    };
    await desktop.create('s2');
    await desktop.prompt('s2', 'which colour');
    const ask = await asked('s2', 1);
    expect(ask).toMatchObject({ kind: 'question', data: { questions: [{ question: 'Which colour?' }] } });

    const answer = { sessionId: 's2', askId: ask.askId, answer: { kind: 'question' as const, answers: { 'Which colour?': 'Amber' } } };
    expect(await desktop.host.command('session.answer', answer)).toEqual({ accepted: true });
    expect(await desktop.host.command('session.answer', answer)).toEqual({ accepted: false });
    await over('s2');
    expect(answers).toMatchObject({ 'Which colour?': 'Amber' });
    expect(desktop.bodies('s2', 'status').map(({ status }) => status)).toEqual(['running', 'waiting', 'running', 'idle']);
  });

  it('asks for permission, and remembers "for this session" and "always" as they say', async () => {
    scripts['run make'] = async (claude) => {
      const { behavior } = await claude.bash('make all', { ask: true });
      claude.say(behavior);
    };
    await desktop.create('s3', { projectPath: '/projects/ask' });
    await desktop.prompt('s3', 'run make');
    const first = await asked('s3', 1);
    expect(first.kind).toBe('permission');
    await desktop.host.command('session.answer', { sessionId: 's3', askId: first.askId, answer: { kind: 'permission', decision: 'allow', scope: 'session' } });
    await over('s3');
    await desktop.prompt('s3', 'run make');
    await over('s3', 2);
    expect(desktop.bodies('s3', 'ask')).toHaveLength(1);

    // Another session of the project is asked itself; "always" is then for all of them.
    await desktop.create('s4', { projectPath: '/projects/ask' });
    await desktop.prompt('s4', 'run make');
    const second = await asked('s4', 1);
    await desktop.host.command('session.answer', { sessionId: 's4', askId: second.askId, answer: { kind: 'permission', decision: 'allow', scope: 'always' } });
    await over('s4');
    await desktop.create('s5', { projectPath: '/projects/ask' });
    await desktop.prompt('s5', 'run make');
    await over('s5');
    expect(desktop.bodies('s5', 'ask')).toEqual([]);
  });

  it('presents a plan and takes the decision', async () => {
    const decisions: string[] = [];
    scripts['make a plan'] = async (claude) => {
      for (const plan of ['do it badly', 'do it well']) decisions.push((await claude.exitPlan(plan)).behavior);
    };
    await desktop.create('s6', { mode: 'planning' });
    await desktop.prompt('s6', 'make a plan');
    const first = await asked('s6', 1);
    expect(first).toMatchObject({ kind: 'plan', data: { planSummary: 'do it badly' } });
    await desktop.host.command('session.answer', { sessionId: 's6', askId: first.askId, answer: { kind: 'plan', approved: false, feedback: 'better' } });
    const second = await asked('s6', 2);
    await desktop.host.command('session.answer', { sessionId: 's6', askId: second.askId, answer: { kind: 'plan', approved: true } });
    await over('s6');
    expect(decisions).toEqual(['deny', 'allow']);
  });

  it('stops: the open question is closed, and the session takes the next prompt', async () => {
    scripts['ask and wait'] = async (claude) => void await claude.askUser('Stay?', ['Yes', 'No']);
    await desktop.create('s7');
    await desktop.prompt('s7', 'ask and wait');
    const ask = await asked('s7', 1);
    expect(await desktop.host.command('session.stop', { sessionId: 's7' })).toEqual({ stopped: true });
    await over('s7');
    expect(desktop.ends('s7')[0].outcome).toBe('stopped');
    expect(desktop.bodies('s7', 'answered')).toEqual([{ kind: 'answered', askId: ask.askId, answer: null }]);
    expect(await desktop.host.command('session.stop', { sessionId: 's7' })).toEqual({ stopped: false });

    await desktop.prompt('s7', 'say hello');
    await over('s7', 2);
    expect(desktop.ends('s7')[1].outcome).toBe('completed');
  });

  it('drops the waiting prompts on a stop, or runs the next of them when it keeps them', async () => {
    scripts['wait here'] = async (claude) => void await claude.askUser('Stay?', ['Yes']);
    await desktop.create('q1');
    await desktop.prompt('q1', 'wait here');
    await asked('q1', 1);
    for (const text of ['say hello a', 'say hello b', 'say hello c']) await desktop.prompt('q1', text);
    await desktop.host.command('session.queue', { sessionId: 'q1', promptIds: ['say hello c', 'say hello a'] });
    const waiting = () => desktop.bodies('q1', 'queue').at(-1)!.prompts.map((p) => p.promptId);
    expect(waiting()).toEqual(['say hello c', 'say hello a']);

    await desktop.host.command('session.stop', { sessionId: 'q1', keepQueue: true });
    await over('q1', 3);
    expect(desktop.bodies('q1', 'status').flatMap(({ promptId }) => promptId ?? [])).toEqual(['wait here', 'say hello c', 'say hello a']);

    await desktop.prompt('q1', 'wait here');
    await asked('q1', 2);
    await desktop.prompt('q1', 'say hello never');
    await desktop.host.command('session.stop', { sessionId: 'q1' });
    await over('q1', 4);
    expect(waiting()).toEqual([]);
    expect(desktop.bodies('q1', 'status').at(-1)).toMatchObject({ status: 'idle' });
  });

  it('says so when the usage limit or Claude itself ends the turn', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    scripts['hit the limit'] = async (claude) => {
      claude.send({ type: 'rate_limit_event', session_id: claude.sessionId, uuid: '00000000-0000-4000-8000-000000000001', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } });
      claude.fail("You've hit your session limit", { error: 'rate_limit' });
    };
    await desktop.create('s8');
    await desktop.prompt('s8', 'hit the limit');
    await over('s8');
    expect(desktop.ends('s8')[0]).toMatchObject({ outcome: 'usage_limit', resetsAtMs: resetsAt * 1000 });

    scripts['crash'] = async (claude) => claude.exit(1);
    await desktop.create('s9');
    await desktop.prompt('s9', 'crash');
    await over('s9');
    expect(desktop.ends('s9')[0]).toMatchObject({ outcome: 'failed', error: expect.any(String) });
  });
});
