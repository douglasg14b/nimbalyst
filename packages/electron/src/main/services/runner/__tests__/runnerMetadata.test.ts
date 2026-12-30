// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { becomesHosted, describeRunnersForAgent, guardRunnerMetadataUpdate, readHostingRunner, readRunnerIdFromMetadata, runnerBranchName } from '../runnerMetadata';
import { RunnerSettingsStore, type RunnerSettingsBackend } from '../runnerSettings';

describe('runner metadata', () => {
  it('reads the runner id from parsed or JSON-text metadata', () => {
    expect(readRunnerIdFromMetadata({ runner: { runnerId: 'r1' } })).toBe('r1');
    expect(readRunnerIdFromMetadata(JSON.stringify({ runner: { runnerId: 'r1' } }))).toBe('r1');
    expect(readRunnerIdFromMetadata({ runner: JSON.stringify({ runnerId: 'r1' }) })).toBe('r1');
    expect(readRunnerIdFromMetadata({ runner: { runnerId: ' ' } })).toBeUndefined();
    expect(readRunnerIdFromMetadata(null)).toBeUndefined();
  });

  it('lets the runner change before the first turn and refuses it after', () => {
    const fresh = { metadata: {}, providerSessionId: null };
    expect(guardRunnerMetadataUpdate(fresh, { runner: { runnerId: 'r1' } })).toEqual({ runner: { runnerId: 'r1' } });

    const started = { metadata: { runner: { runnerId: 'r1' } }, providerSessionId: 'conv-1' };
    expect(() => guardRunnerMetadataUpdate(started, { runner: null })).toThrow(/cannot change after its first turn/);
    expect(() => guardRunnerMetadataUpdate({ metadata: {}, providerSessionId: 'conv-1' }, { runner: { runnerId: 'r1' } }))
      .toThrow(/cannot change after its first turn/);
    // Rewriting the same binding, or other keys, stays allowed.
    expect(guardRunnerMetadataUpdate(started, { runner: { runnerId: 'r1' }, phase: 'x' })).toEqual({ runner: { runnerId: 'r1' }, phase: 'x' });
  });

  it('lets a session that moves before its first turn be driven from here again', () => {
    const hosted = { metadata: { runner: { runnerId: 'r1' }, runnerHosted: true }, providerSessionId: null };
    expect(guardRunnerMetadataUpdate(hosted, { runner: { runnerId: 'local-runner' } })).toEqual({ runner: { runnerId: 'local-runner' }, runnerHosted: null });
    expect(guardRunnerMetadataUpdate(hosted, { runner: { runnerId: 'r1' } })).toEqual({ runner: { runnerId: 'r1' } });
  });

  it('drops main-owned sync state from renderer writes', () => {
    expect(guardRunnerMetadataUpdate({}, { runnerSync: { branch: 'main' }, runnerHosted: false, effortLevel: 'high' })).toEqual({ effortLevel: 'high' });
  });

  it('has a remote runner drive new Claude Agent sessions, and no session that already has a conversation', () => {
    const metadata = { runner: { runnerId: 'r1' } };
    expect(becomesHosted({ metadata, provider: 'claude-code' })).toBe(true);
    expect(becomesHosted({ metadata, provider: 'claude-code', providerSessionId: 'conv-1' })).toBe(false);
    expect(becomesHosted({ metadata: { runner: { runnerId: 'local-runner' } }, provider: 'claude-code' })).toBe(false);
    expect(becomesHosted({ metadata: {}, provider: 'claude-code' })).toBe(false);
    expect(readHostingRunner(metadata)).toBeUndefined();
    expect(readHostingRunner(JSON.stringify({ ...metadata, runnerHosted: true }))).toBe('r1');
  });

  // No disk or budget figure: the budget manages itself, and agents read it as a full disk and stopped using the runner.
  it('tells an agent the runner ids it can pass and where it runs itself, and nothing about disk use', () => {
    const state = { configured: true, runners: [{ runnerId: 'sim-runner-1', name: 'Sim', online: true, nimBytes: 25, budgetBytes: 100 }] };
    const described = describeRunnersForAgent(state, { runner: { runnerId: 'sim-runner-1' } });
    expect(described.youRunOn).toBe('sim-runner-1');
    expect(described.runners).toEqual([{ runnerId: 'sim-runner-1', name: 'Sim', online: true }]);
    const outdated = { ...state, runners: [{ ...state.runners[0], outdated: true }] };
    expect(describeRunnersForAgent(outdated, null).runners).toMatchObject([{ updating: expect.stringContaining('updated itself') }]);
    expect(describeRunnersForAgent({ configured: false, runners: [] }, null)).toMatchObject({ configured: false, youRunOn: 'local', runners: [] });
  });

  it('names the session branch from the title plus an id fragment, or the fragment alone', () => {
    expect(runnerBranchName('3f2a9c1e-77', 'Fix the parser: edge cases!')).toBe('runner/fix-the-parser-edge-cases-3f2a9c1e');
    expect(runnerBranchName('3f2a9c1e-77', 'Untitled Session')).toBe('runner/3f2a9c1e');
    expect(runnerBranchName('3f2a9c1e-77', null)).toBe('runner/3f2a9c1e');
  });
});

describe('RunnerSettingsStore', () => {
  function backend(files: Record<string, string> = {}): RunnerSettingsBackend & { secrets: Map<string, string>; values: Map<string, unknown> } {
    const secrets = new Map<string, string>();
    const values = new Map<string, unknown>();
    return {
      secrets,
      values,
      getSetting: (k) => values.get(k),
      setSetting: (k, v) => { values.set(k, v); },
      readSecret: (k) => secrets.get(k) ?? null,
      writeSecret: (k, v) => { secrets.set(k, v); },
      deleteSecret: (k) => { secrets.delete(k); },
      readFile: (p) => {
        if (!(p in files)) throw new Error('ENOENT');
        return files[p];
      },
      homeDir: () => '/home/u',
    };
  }

  it('reads a token from a file path (home-relative) and stores only the path', () => {
    const b = backend({ '/home/u/.proof/oauth-token': 'from-file\n' });
    const store = new RunnerSettingsStore(b);

    const view = store.update({ claudeTokenFile: ' $HOME/.proof/oauth-token ' });

    expect(view.hasClaudeToken).toBe(true);
    expect(view.claudeTokenSource).toBe('file');
    expect(view.claudeTokenFile).toBe('$HOME/.proof/oauth-token');
    expect(JSON.stringify(view)).not.toContain('from-file');
    expect(b.secrets.size).toBe(0);
    expect(store.get().claudeToken).toBe('from-file');
  });

  it('keeps one source per token: storing a token clears the file path, and saving a path deletes the stored token', () => {
    const b = backend({ '/tok': 'from-file' });
    const store = new RunnerSettingsStore(b);

    store.update({ clientTokenFile: '/tok' });
    let view = store.update({ clientToken: 'pasted' });
    expect(view).toMatchObject({ clientTokenSource: 'stored', clientTokenFile: '' });
    expect(store.get().clientToken).toBe('pasted');

    view = store.update({ clientTokenFile: '/tok' });
    expect(view).toMatchObject({ clientTokenSource: 'file', clientTokenFile: '/tok' });
    expect(b.secrets.has('runner-client-token')).toBe(false);
    expect(store.get().clientToken).toBe('from-file');
  });

  it('keeps the choice of tool groups, and tells nobody that connections must be made again', () => {
    const store = new RunnerSettingsStore(backend());
    const changed = vi.fn();
    store.onChange(changed);
    expect(store.toolGroups()).toContain('browser');
    const view = store.setToolGroup('browser', false);
    expect(view.toolGroups.find(({ id }) => id === 'browser')?.enabled).toBe(false);
    expect(store.toolGroups()).not.toContain('browser');
    expect(store.toolGroups()).toContain('display');
    expect(() => store.setToolGroup('nonsense', true)).toThrow('no tool group');
    expect(changed).not.toHaveBeenCalled();
  });

  it('reports an unreadable token file instead of a token', () => {
    const store = new RunnerSettingsStore(backend());
    const view = store.update({ clientTokenFile: '~/missing' });
    expect(view.hasClientToken).toBe(false);
    expect(view.clientTokenSource).toBe('file');
    expect(view.clientTokenFileError).toMatch(/Cannot read ~\/missing/);
    expect(store.isConfigured()).toBe(false);
  });

  it('stores tokens as secrets, exposes only whether they are saved, and clears them on empty input', () => {
    const b = backend();
    const store = new RunnerSettingsStore(b);
    const changed = vi.fn();
    store.onChange(changed);

    const view = store.update({ controlUrl: ' ws://control:8787 ', clientToken: 'client-secret', claudeToken: 'oauth' });

    expect(view).toEqual({
      controlUrl: 'ws://control:8787',
      hasClientToken: true,
      hasClaudeToken: true,
      hasGithubToken: false,
      clientTokenSource: 'stored',
      claudeTokenSource: 'stored',
      githubTokenSource: null,
      clientTokenFile: '',
      claudeTokenFile: '',
      githubTokenFile: '',
      toolGroups: expect.any(Array),
    });
    expect(JSON.stringify(view)).not.toContain('secret');
    expect(store.get()).toEqual({ controlUrl: 'ws://control:8787', clientToken: 'client-secret', claudeToken: 'oauth', githubToken: null });
    expect(changed).toHaveBeenCalledTimes(1);

    store.update({ claudeToken: '' });
    expect(store.view().hasClaudeToken).toBe(false);
    expect(store.view().hasClientToken).toBe(true);
  });

  it('keeps the optional GitHub token like the others: one source at a time, never in the view', () => {
    const b = backend({ '/home/u/.gh-pat': 'github_pat_from_file\n' });
    const store = new RunnerSettingsStore(b);
    expect(store.view()).toMatchObject({ hasGithubToken: false, githubTokenSource: null, githubTokenFile: '' });
    expect(store.get().githubToken).toBeNull();

    let view = store.update({ githubToken: ' github_pat_pasted ' });
    expect(view).toMatchObject({ hasGithubToken: true, githubTokenSource: 'stored', githubTokenFile: '' });
    expect(JSON.stringify(view)).not.toContain('github_pat');
    expect(b.secrets.get('runner-github-token')).toBe('github_pat_pasted');
    expect(store.get().githubToken).toBe('github_pat_pasted');

    view = store.update({ githubTokenFile: '~/.gh-pat' });
    expect(view).toMatchObject({ hasGithubToken: true, githubTokenSource: 'file', githubTokenFile: '~/.gh-pat' });
    expect(JSON.stringify(view)).not.toContain('github_pat');
    expect(b.secrets.has('runner-github-token')).toBe(false);
    expect(store.get().githubToken).toBe('github_pat_from_file');

    view = store.update({ githubTokenFile: '~/gone' });
    expect(view).toMatchObject({ hasGithubToken: false, githubTokenSource: 'file' });
    expect(view.githubTokenFileError).toMatch(/Cannot read ~\/gone/);

    view = store.update({ githubToken: null, githubTokenFile: '' });
    expect(view).toMatchObject({ hasGithubToken: false, githubTokenSource: null });
    // The other tokens are untouched by the GitHub token's fields.
    expect(b.values.get('runnerClaudeTokenFile')).toBeUndefined();
  });

  it('refuses an Anthropic API key as the Claude token, and accepts an OAuth token', () => {
    const b = backend({ '/key-file': 'sk-ant-api03-from-file\n' });
    const store = new RunnerSettingsStore(b);

    for (const apiKey of ['sk-ant-api03-abc', ' sk-ant-usr-abc ']) {
      expect(() => store.update({ claudeToken: apiKey })).toThrow(/API key.*sk-ant-oat/s);
    }
    expect(b.secrets.size).toBe(0);

    // A key read from a file is saved (the path may be written before the file) but never reported as usable.
    const view = store.update({ claudeTokenFile: '/key-file' });
    expect(view).toMatchObject({ hasClaudeToken: false, claudeTokenSource: 'file' });
    expect(view.claudeTokenError).toMatch(/API key/);

    expect(store.update({ claudeToken: 'sk-ant-oat01-abc' })).toMatchObject({ hasClaudeToken: true, claudeTokenSource: 'stored' });
    expect(store.view().claudeTokenError).toBeUndefined();
  });

  it('rejects a URL that is not a WebSocket URL', () => {
    expect(() => new RunnerSettingsStore(backend()).update({ controlUrl: 'http://control' })).toThrow(/ws:\/\//);
  });
});
