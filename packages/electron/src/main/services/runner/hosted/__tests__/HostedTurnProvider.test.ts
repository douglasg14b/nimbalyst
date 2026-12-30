// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { ClaudeCodeDeps } from '@nimbalyst/runtime/ai/server/providers/claudeCode/dependencyInjection';
import type { Ask } from '@nimbalyst/runner/protocol';
import { HostedTurnProvider } from '../HostedTurnProvider';

afterEach(() => ClaudeCodeDeps.setClaudeSettingsPatternSaver(null));

function setUp(...asks: Ask[]) {
  const session = {
    sessionId: 's1',
    openAsk: (askId: string) => asks.find((ask) => ask.askId === askId),
    answer: vi.fn(),
    stop: vi.fn(() => true),
  };
  return { session, provider: new HostedTurnProvider(session) };
}

const permission = (pattern: string, toolName = 'Bash') => ({
  askId: 'a1', kind: 'permission',
  data: { workspacePath: '/projects/one', request: { toolName, actionsNeedingApproval: [{ action: { pattern } }] } },
}) as unknown as Ask;

it('passes an answer to the runner, and says so when nothing there waits for it', () => {
  const { session, provider } = setUp({ askId: 'q1', kind: 'question', data: {} } as unknown as Ask);
  expect(provider.resolveAskUserQuestion('q1', { Color: 'red' })).toBe(true);
  expect(provider.resolveAskUserQuestion('gone', { Color: 'red' })).toBe(false);
  expect(session.answer.mock.calls).toEqual([['q1', { kind: 'question', answers: { Color: 'red' } }]]);
});

it('keeps an "always" as a rule of the project here, and a one-time yes nowhere', () => {
  const save = vi.fn(async () => {});
  ClaudeCodeDeps.setClaudeSettingsPatternSaver(save);

  const { session, provider } = setUp(permission('Bash(git push:*)'));
  provider.resolveToolPermission('a1', { decision: 'allow', scope: 'once' });
  expect(save).not.toHaveBeenCalled();
  provider.resolveToolPermission('a1', { decision: 'allow', scope: 'always' });
  setUp(permission('WebFetch(domain:example.com)', 'WebFetch')).provider.resolveToolPermission('a1', { decision: 'allow', scope: 'always-all' });

  expect(save.mock.calls).toEqual([['/projects/one', 'Bash(git push:*)'], ['/projects/one', 'WebFetch']]);
  expect(session.answer).toHaveBeenLastCalledWith('a1', { kind: 'permission', decision: 'allow', scope: 'always' });
});

it('ends the turn on the runner only when the user stops it, not when the app lets the provider go', () => {
  const { session, provider } = setUp();
  provider.destroy();
  expect(session.stop).not.toHaveBeenCalled();
  provider.abort();
  expect(session.stop).toHaveBeenCalledTimes(1);
});
