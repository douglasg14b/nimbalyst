// @vitest-environment node
/**
 * NIM-1573: honest failure on the run path when the bundled Claude runtime is
 * missing.
 *
 * On packaged builds there is no SDK self-resolve fallback. If buildSdkOptions
 * lets pathToClaudeCodeExecutable become undefined, the SDK self-resolves its JS
 * cli.js and emits a misleading "does not match this system's libc ... musl"
 * ReferenceError. Instead, buildSdkOptions must throw the honest
 * "repair Nimbalyst" message so the provider's catch surfaces it verbatim.
 *
 * In dev (isPackaged false) the SDK can self-resolve, so a resolution failure
 * must remain non-fatal (options.pathToClaudeCodeExecutable === undefined).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { isPackagedRef, resolveCliMock } = vi.hoisted(() => ({
  isPackagedRef: { value: true },
  resolveCliMock: vi.fn<() => Promise<string>>(),
}));

vi.mock('../../../../host/hostEnvironment', () => ({
  getHostEnvironment: () => ({
    isPackaged: () => isPackagedRef.value,
    getAppPath: () => '/repo/packages/electron',
  }),
}));

vi.mock('../claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: resolveCliMock,
}));

vi.mock('../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));

import { buildSdkOptions } from '../claudeCode/sdkOptionsBuilder';
import { ClaudeCodeDeps } from '../claudeCode/dependencyInjection';

const HONEST_MESSAGE =
  "Nimbalyst's bundled Claude runtime is missing -- reinstall or repair Nimbalyst.";

function makeDeps(overrides: Partial<Parameters<typeof buildSdkOptions>[0]> = {}) {
  return {
    resolveModelVariant: () => 'opus',
    getMcpServersSnapshot: async () => ({}),
    createCanUseToolHandler: () => () => true,
    toolHooksService: {
      createPreToolUseHook: () => () => ({}),
      createPostToolUseHook: () => () => ({}),
      createPermissionDeniedHook: () => () => ({}),
    },
    teammateManager: {
      resolveTeamContext: async () => undefined,
      packagedBuildOptions: undefined as any,
    },
    sessions: { getSessionId: () => null },
    config: {},
    abortController: new AbortController(),
    ...overrides,
  } as Parameters<typeof buildSdkOptions>[0];
}

function makeParams(overrides: Partial<Parameters<typeof buildSdkOptions>[1]> = {}) {
  return {
    message: 'hello',
    workspacePath: '/tmp/workspace',
    settingsEnv: {},
    shellEnv: {},
    systemPrompt: '',
    currentMode: undefined,
    imageContentBlocks: [],
    documentContentBlocks: [],
    ...overrides,
  } as Parameters<typeof buildSdkOptions>[1];
}

describe('buildSdkOptions missing bundled runtime (NIM-1573)', () => {
  beforeEach(() => {
    resolveCliMock.mockReset();
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(null as any);
    isPackagedRef.value = true;
  });

  afterEach(() => {
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(null as any);
  });

  it('throws the honest repair message (not undefined path) on a packaged build with no binary', async () => {
    isPackagedRef.value = true;
    resolveCliMock.mockRejectedValue(new Error(HONEST_MESSAGE));

    await expect(buildSdkOptions(makeDeps(), makeParams())).rejects.toThrow(/repair Nimbalyst/i);
  });

  it('does NOT throw in dev (SDK can self-resolve); leaves the path undefined', async () => {
    isPackagedRef.value = false;
    resolveCliMock.mockRejectedValue(new Error(HONEST_MESSAGE));

    const { options } = await buildSdkOptions(makeDeps(), makeParams());
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();
  });

  it('uses a user-configured custom path instead of failing, even when the bundled binary is missing', async () => {
    isPackagedRef.value = true;
    resolveCliMock.mockRejectedValue(new Error(HONEST_MESSAGE));
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(() => '/custom/claude');

    const { options } = await buildSdkOptions(makeDeps(), makeParams());
    expect(options.pathToClaudeCodeExecutable).toBe('/custom/claude');
  });
});

describe('buildSdkOptions for a runner session', () => {
  const spawn = vi.fn();
  const remote = { cwd: '/workspaces/s-1', spawnClaudeCodeProcess: spawn as any, describe: 'runner test' };

  beforeEach(() => {
    resolveCliMock.mockReset();
    // A broken packaged install must not matter: nothing local is resolved.
    resolveCliMock.mockRejectedValue(new Error(HONEST_MESSAGE));
    isPackagedRef.value = true;
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(() => '/custom/claude');
    ClaudeCodeDeps.setExtensionPluginsLoader(async () => [{ type: 'local', path: '/local/plugin' }]);
    ClaudeCodeDeps.setAdditionalDirectoriesLoader(() => ['/local/sdk-docs']);
  });

  afterEach(() => {
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(null as any);
    ClaudeCodeDeps.setExtensionPluginsLoader(null);
    ClaudeCodeDeps.setAdditionalDirectoriesLoader(null);
    ClaudeCodeDeps.setRunnerExecutionLoader(null);
  });

  it('spawns through the loader-supplied spawner in the runner cwd, with no local paths or MCP servers', async () => {
    const loader = vi.fn(async () => remote);
    ClaudeCodeDeps.setRunnerExecutionLoader(loader);
    const getMcpServersSnapshot = vi.fn(async () => ({ nimbalyst: { type: 'sse', url: 'http://127.0.0.1:1' } }));

    const { options } = await buildSdkOptions(
      makeDeps({ getMcpServersSnapshot }),
      makeParams({ sessionId: 's-1' }),
    );

    expect(loader).toHaveBeenCalledWith({ sessionId: 's-1', workspacePath: '/tmp/workspace', resumesConversation: false });
    expect(resolveCliMock).not.toHaveBeenCalled();
    expect(getMcpServersSnapshot).not.toHaveBeenCalled();
    expect(options.spawnClaudeCodeProcess).toBe(spawn);
    expect(options.pathToClaudeCodeExecutable).toBe('claude');
    expect(options.cwd).toBe('/workspaces/s-1');
    expect(options.mcpServersDelivery).toBe('initialize');
    expect(options.mcpServers).toEqual({});
    expect(options.plugins).toEqual([]);
    expect(options.additionalDirectories).toEqual([]);
  });

  it('tells the loader when the turn resumes an existing conversation', async () => {
    const loader = vi.fn(async () => null);
    ClaudeCodeDeps.setRunnerExecutionLoader(loader);

    await buildSdkOptions(
      makeDeps({ sessions: { getSessionId: () => 'claude-conv-1' } }),
      makeParams({ sessionId: 's-1' }),
    );

    expect(loader).toHaveBeenCalledWith(expect.objectContaining({ resumesConversation: true }));
  });

  it('keeps local behavior when the loader returns null', async () => {
    isPackagedRef.value = false;
    resolveCliMock.mockReset();
    resolveCliMock.mockResolvedValue('/bundled/claude');
    ClaudeCodeDeps.setCustomClaudeCodePathLoader(null as any);
    ClaudeCodeDeps.setRunnerExecutionLoader(async () => null);

    const { options } = await buildSdkOptions(makeDeps(), makeParams({ sessionId: 's-1' }));

    expect(resolveCliMock).toHaveBeenCalled();
    expect(options.spawnClaudeCodeProcess).toBeUndefined();
    expect(options.mcpServersDelivery).toBeUndefined();
    expect(options.pathToClaudeCodeExecutable).toBe('/bundled/claude');
    expect(options.cwd).toBe('/tmp/workspace');
    expect(options.plugins).toEqual([{ type: 'local', path: '/local/plugin' }]);
    expect(options.additionalDirectories).toEqual(['/local/sdk-docs']);
  });
});
