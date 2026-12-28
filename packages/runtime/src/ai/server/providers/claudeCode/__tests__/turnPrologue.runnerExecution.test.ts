// @vitest-environment node
/**
 * A runner session's CLI runs in a container, so the turn prologue must not
 * hold it to local preconditions (the project folder on disk, the local git
 * snapshot, local spawn diagnostics), and must hand the resolved runner to
 * buildSdkOptions instead of letting it ask the host a second time.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const { describeUnusable, buildSdkOptionsMock } = vi.hoisted(() => ({
  describeUnusable: vi.fn<(p?: string) => string | null>(),
  buildSdkOptionsMock: vi.fn(),
}));

vi.mock('../../workspacePreconditions', () => ({
  describeUnusableWorkspacePath: describeUnusable,
}));

vi.mock('../sdkOptionsBuilder', () => ({
  buildSdkOptions: buildSdkOptionsMock,
}));

import { buildTurnQuery, type TurnQueryHost } from '../turnPrologue';
import { createTurnState } from '../turnState';
import { ClaudeCodeDeps } from '../dependencyInjection';

function makeHost(overrides: Partial<TurnQueryHost> = {}): TurnQueryHost {
  return {
    getAgentRole: async () => 'standard',
    getWorkflowPreset: async () => 'default' as any,
    ensureGitContext: vi.fn(async () => {}),
    ensureSessionPromptInputs: async () => {},
    buildSystemPrompt: () => 'system',
    emit: () => {},
    withPromptProvenanceMetadata: () => ({}),
    logAgentMessage: async () => {},
    resolveModelVariant: () => 'opus',
    getMcpServersSnapshot: async () => ({}),
    createCanUseToolHandler: () => () => true,
    toolHooksService: {
      createPreToolUseHook: () => () => ({}),
      createPostToolUseHook: () => () => ({}),
      createPermissionDeniedHook: () => () => ({}),
    },
    teammateManager: { resolveTeamContext: async () => undefined },
    sessions: { getSessionId: () => null },
    config: {},
    abortController: new AbortController(),
    currentMode: 'agent',
    metaAgentAllowedTools: [],
    publishSdkResult: () => {},
    useRunnerExecution: vi.fn(),
    ...overrides,
  };
}

async function runTurn(host: TurnQueryHost) {
  const state = createTurnState({ startTime: Date.now(), hideMessages: true, originalMessage: 'hi' });
  state.message = 'hi';
  const setup = await buildTurnQuery(host, state, {
    sessionId: 's-1',
    workspacePath: '/gone/project',
    paths: { currentMode: 'agent', pathForTrust: undefined, permissionsPath: undefined, mcpConfigWorkspacePath: undefined },
    prepared: {
      staging: { root: '/tmp', mode: 'temp' },
      preflightAttachmentDenyRule: null,
      imageContentBlocks: [],
      documentContentBlocks: [],
      largeAttachmentFilePaths: [],
      failedAttachments: [],
    },
  });
  return { setup, state };
}

describe('buildTurnQuery with runner execution', () => {
  afterEach(() => {
    ClaudeCodeDeps.setRunnerExecutionLoader(null);
    describeUnusable.mockReset();
    buildSdkOptionsMock.mockReset();
  });

  it('skips the local workspace, git and spawn-diagnostic preconditions for a runner session', async () => {
    const remote = { cwd: '/workspaces/s-1', spawnClaudeCodeProcess: vi.fn() as any, describe: 'runner test' };
    const loader = vi.fn(async () => remote);
    ClaudeCodeDeps.setRunnerExecutionLoader(loader);
    describeUnusable.mockReturnValue('The project folder no longer exists');
    buildSdkOptionsMock.mockResolvedValue({
      options: { cwd: '/workspaces/s-1', pathToClaudeCodeExecutable: 'claude' },
      promptInput: (async function* () {})(),
      promptController: { end() {}, isEnded: () => false, push: () => true },
      helperMethod: 'native',
    });
    const host = makeHost();

    const { setup, state } = await runTurn(host);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(describeUnusable).not.toHaveBeenCalled();
    expect(host.ensureGitContext).not.toHaveBeenCalled();
    expect(host.useRunnerExecution).toHaveBeenCalledWith(remote);
    expect(buildSdkOptionsMock.mock.calls[0][1].runnerExecution).toBe(remote);
    expect(setup.runnerExecution).toBe(remote);
    expect(state.spawnDiagContext).toEqual({});
  });

  it('still refuses a missing local project folder when the session is local', async () => {
    ClaudeCodeDeps.setRunnerExecutionLoader(async () => null);
    describeUnusable.mockReturnValue('The project folder no longer exists');
    const host = makeHost();

    await expect(runTurn(host)).rejects.toThrow('The project folder no longer exists');
    expect(host.ensureGitContext).toHaveBeenCalledWith('/gone/project');
    expect(host.useRunnerExecution).not.toHaveBeenCalled();
    expect(buildSdkOptionsMock).not.toHaveBeenCalled();
  });

  it('logs the prompt once, above the progress of a slow start, and nothing more after a stop', async () => {
    const abortController = new AbortController();
    const logged: Array<[string, any]> = [];
    const logAgentMessage = vi.fn(async (_id: string, _source: string, direction: string, content: string) => {
      logged.push([direction, JSON.parse(content)]);
    });
    buildSdkOptionsMock.mockResolvedValue({
      options: {},
      promptInput: (async function* () {})(),
      promptController: { end() {}, isEnded: () => false, push: () => true },
      helperMethod: 'native',
    });
    ClaudeCodeDeps.setRunnerExecutionLoader(async (ctx) => {
      ctx.onProgress?.('Building');
      ctx.onProgress?.('step 1/2');
      return { cwd: '/workspaces/s-1', spawnClaudeCodeProcess: vi.fn() as any, describe: 'runner test' };
    });
    await runTurn(makeHost({ abortController, logAgentMessage }));
    expect(logged.map(([direction, row]) => [direction, row.prompt ?? row.content]))
      .toEqual([['input', 'hi'], ['output', 'Building'], ['output', 'step 1/2']]);

    logged.length = 0;
    ClaudeCodeDeps.setRunnerExecutionLoader(async (ctx) => {
      abortController.abort();
      ctx.onProgress?.('step 2/2');
      throw new Error('stopped');
    });
    // As an abort: the user stopped it, so the turn must not end with an error.
    await expect(runTurn(makeHost({ abortController, logAgentMessage }))).rejects.toMatchObject({ name: 'AbortError' });
    expect(logged.map(([direction]) => direction)).toEqual(['input']);
  });

  it('fails the turn instead of running locally when the runner cannot be reached', async () => {
    ClaudeCodeDeps.setRunnerExecutionLoader(async () => { throw new Error('control server unreachable'); });
    describeUnusable.mockReturnValue(null);

    await expect(runTurn(makeHost())).rejects.toThrow('control server unreachable');
    expect(buildSdkOptionsMock).not.toHaveBeenCalled();
  });
});
