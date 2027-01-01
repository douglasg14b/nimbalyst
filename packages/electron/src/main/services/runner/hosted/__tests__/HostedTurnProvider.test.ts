// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import type { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import type { Ask, AskAnswer } from '@nimbalyst/runner/protocol';
import { hostedStandIns, type AnsweredSession } from '../HostedTurnProvider';
import { ruleOf } from '../permissionRules';
import { remoteMcpServers } from '../remoteMcpServers';

afterEach(() => { ProviderFactory.standIn = null; });

function setUp() {
  const session = { answer: vi.fn<AnsweredSession['answer']>((askId) => askId === 'q1'), stop: vi.fn(() => true) };
  ProviderFactory.standIn = hostedStandIns((sessionId) => (sessionId === 's1' ? session : null));
  return session;
}
const provider = () => ProviderFactory.getProvider('claude-code', 's1') as ClaudeCodeProvider;

it('passes an answer to the runner, and says so when nothing there waits for it', () => {
  const session = setUp();
  expect(provider().resolveAskUserQuestion('q1', { Color: 'red' })).toBe(true);
  expect(provider().resolveAskUserQuestion('gone', { Color: 'red' })).toBe(false);
  expect(session.answer.mock.calls[0]).toEqual(['q1', 'question', { kind: 'question', answers: { Color: 'red' } }]);
  expect(ProviderFactory.getProvider('claude-code', 'a local session')).toBeNull();
});

it('is still there when the app lets the provider go, and ends the turn only when the user stops it', () => {
  const session = setUp();
  provider();
  ProviderFactory.destroyProvider('s1');
  expect(session.stop).not.toHaveBeenCalled();
  provider().abort();
  expect(session.stop).toHaveBeenCalledTimes(1);
});

it('makes a rule of an "always", and of nothing else', () => {
  const ask = (pattern: string, toolName = 'Bash') => ({
    askId: 'a1', kind: 'permission', data: { workspacePath: '/projects/one', request: { toolName, actionsNeedingApproval: [{ action: { pattern } }] } },
  }) as unknown as Ask;
  const allow = (scope: 'once' | 'always' | 'always-all') => ({ kind: 'permission', decision: 'allow', scope }) as AskAnswer;
  expect(ruleOf(ask('Bash(git push:*)'), allow('once'))).toBeNull();
  expect(ruleOf(ask('Bash(git push:*)'), allow('always'))).toEqual({ projectPath: '/projects/one', rule: 'Bash(git push:*)' });
  expect(ruleOf(ask('WebFetch(domain:example.com)', 'WebFetch'), allow('always-all'))?.rule).toBe('WebFetch');
  expect(ruleOf(ask('Bash:compound:1'), allow('always'))).toBeNull();
});

it('gives the runner the MCP servers that a VM can reach by itself', () => {
  expect(remoteMcpServers({
    docs: { type: 'http', url: 'https://mcp.example.com/', headers: { Authorization: 'Bearer x' }, disabled: false },
    events: { type: 'sse', url: 'https://sse.example.com/' },
    program: { command: 'npx', args: ['server'] },
    here: { type: 'http', url: 'http://127.0.0.1:3000/' },
    broken: null,
  })).toEqual({
    docs: { type: 'http', url: 'https://mcp.example.com/', headers: { Authorization: 'Bearer x' } },
    events: { type: 'sse', url: 'https://sse.example.com/' },
  });
});
