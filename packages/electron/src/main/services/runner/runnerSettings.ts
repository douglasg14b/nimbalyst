/**
 * Settings > Runners: the control server URL (app settings store) and
 * secrets kept like extension secrets (safeStorage-encrypted files under
 * `<userData>/runner-secrets/`):
 * - the client token the desktop presents to the control server;
 * - the Claude token passed to runner CLIs as CLAUDE_CODE_OAUTH_TOKEN;
 * - the GitHub token (a fine-grained personal access token) passed to runner
 *   CLIs as GH_TOKEN, for git and the GitHub CLI inside the session; a new
 *   runner session does not start without it.
 *
 * Secrets never go back to the renderer; it only learns whether each is saved.
 *
 * Either token may instead come from a file the user already keeps (e.g. the
 * output of `claude setup-token` saved to disk): only the path is stored, and
 * the file is read each time the token is needed. Each token has exactly one
 * source at a time: saving a file path deletes a stored token, and storing a
 * token clears the file path.
 *
 * And which groups of Nimbalyst's tools new runner sessions get.
 */
import { DEFAULT_TOOL_GROUPS, TOOL_GROUPS, type ToolGroup, type ToolGroupId } from '@nimbalyst/runner/protocol';

/** The user's choices by group id; a group without one is as it is by default. */
export const RUNNER_TOOL_GROUPS_SETTING = 'runnerToolGroups';
export const RUNNER_CONTROL_URL_SETTING = 'runnerControlUrl';
export const RUNNER_CLIENT_TOKEN_SECRET = 'runner-client-token';
export const RUNNER_CLAUDE_TOKEN_SECRET = 'runner-claude-token';
export const RUNNER_CLIENT_TOKEN_FILE_SETTING = 'runnerClientTokenFile';
export const RUNNER_CLAUDE_TOKEN_FILE_SETTING = 'runnerClaudeTokenFile';
export const RUNNER_GITHUB_TOKEN_SECRET = 'runner-github-token';
export const RUNNER_GITHUB_TOKEN_FILE_SETTING = 'runnerGithubTokenFile';

/**
 * Why a Claude token cannot be used for runner sessions, or null when it can.
 * Runner sessions must bill the Claude subscription (an OAuth token from
 * `claude setup-token`, `sk-ant-oat...`). An Anthropic API key (`sk-ant-api...`,
 * `sk-ant-usr...`) is also accepted by Claude Code, silently, and bills the API
 * account instead, so every `sk-ant-` token that is not an OAuth token is refused.
 */
export function claudeTokenProblem(token: string): string | null {
  const trimmed = token.trim();
  if (/^sk-ant-/i.test(trimmed) && !/^sk-ant-oat/i.test(trimmed)) {
    return 'This looks like an Anthropic API key, which bills your API account. Runner sessions need an OAuth token (starts with sk-ant-oat); create one with `claude setup-token`.';
  }
  return null;
}

export interface RunnerSettings {
  controlUrl: string;
  clientToken: string | null;
  claudeToken: string | null;
  /** Required to start a new runner session; a follow-up turn without it runs without GitHub credentials. */
  githubToken: string | null;
}

/** Where a token comes from: a file read on use, a token stored (encrypted) by the app, or nowhere. */
export type RunnerTokenSource = 'file' | 'stored' | null;

/** What the renderer may see: never a token, only paths and whether each token resolves. */
export interface RunnerSettingsView {
  controlUrl: string;
  hasClientToken: boolean;
  hasClaudeToken: boolean;
  hasGithubToken: boolean;
  clientTokenSource: RunnerTokenSource;
  claudeTokenSource: RunnerTokenSource;
  githubTokenSource: RunnerTokenSource;
  clientTokenFile: string;
  claudeTokenFile: string;
  githubTokenFile: string;
  /** Set when a token file is configured but cannot be read or is empty. */
  clientTokenFileError?: string;
  claudeTokenFileError?: string;
  githubTokenFileError?: string;
  /** Set when the saved Claude token (stored or from the file) is an API key rather than an OAuth token. */
  claudeTokenError?: string;
  toolGroups: Array<ToolGroup & { enabled: boolean }>;
}

/** `null` clears a secret; `undefined` leaves it alone. An empty file path clears it. */
export interface RunnerSettingsUpdate {
  controlUrl?: string;
  clientToken?: string | null;
  claudeToken?: string | null;
  githubToken?: string | null;
  clientTokenFile?: string;
  claudeTokenFile?: string;
  githubTokenFile?: string;
}

export interface RunnerSettingsBackend {
  getSetting(key: string): unknown;
  setSetting(key: string, value: unknown): void;
  readSecret(key: string): string | null;
  writeSecret(key: string, value: string): void;
  deleteSecret(key: string): void;
  /** Reads a UTF-8 file; throws when it cannot. */
  readFile(filePath: string): string;
  homeDir(): string;
}

type TokenSource = { token: string | null; source: RunnerTokenSource; file: string; fileError?: string };

export class RunnerSettingsStore {
  private listeners = new Set<() => void>();

  constructor(private readonly backend: RunnerSettingsBackend) {}

  /** `~`, `$HOME` and `%USERPROFILE%` at the start of a path mean the home directory. */
  private expandPath(filePath: string): string {
    const match = /^(~|\$HOME|%USERPROFILE%)(?=$|[\\/])/i.exec(filePath);
    return match ? this.backend.homeDir() + filePath.slice(match[0].length) : filePath;
  }

  private resolve(secretKey: string, fileSetting: string): TokenSource {
    const secret = this.backend.readSecret(secretKey)?.trim() || null;
    const fileValue = this.backend.getSetting(fileSetting);
    const file = typeof fileValue === 'string' ? fileValue.trim() : '';
    if (secret) return { token: secret, source: 'stored', file: '' };
    if (!file) return { token: null, source: null, file };
    try {
      const token = this.backend.readFile(this.expandPath(file)).trim();
      return token ? { token, source: 'file', file } : { token: null, source: 'file', file, fileError: `${file} is empty` };
    } catch (error) {
      return { token: null, source: 'file', file, fileError: `Cannot read ${file}: ${(error as Error)?.message ?? error}` };
    }
  }

  get(): RunnerSettings {
    const url = this.backend.getSetting(RUNNER_CONTROL_URL_SETTING);
    return {
      controlUrl: typeof url === 'string' ? url.trim() : '',
      clientToken: this.resolve(RUNNER_CLIENT_TOKEN_SECRET, RUNNER_CLIENT_TOKEN_FILE_SETTING).token,
      claudeToken: this.resolve(RUNNER_CLAUDE_TOKEN_SECRET, RUNNER_CLAUDE_TOKEN_FILE_SETTING).token,
      githubToken: this.resolve(RUNNER_GITHUB_TOKEN_SECRET, RUNNER_GITHUB_TOKEN_FILE_SETTING).token,
    };
  }

  view(): RunnerSettingsView {
    const url = this.backend.getSetting(RUNNER_CONTROL_URL_SETTING);
    const client = this.resolve(RUNNER_CLIENT_TOKEN_SECRET, RUNNER_CLIENT_TOKEN_FILE_SETTING);
    const claude = this.resolve(RUNNER_CLAUDE_TOKEN_SECRET, RUNNER_CLAUDE_TOKEN_FILE_SETTING);
    const github = this.resolve(RUNNER_GITHUB_TOKEN_SECRET, RUNNER_GITHUB_TOKEN_FILE_SETTING);
    const claudeError = claude.token ? claudeTokenProblem(claude.token) : null;
    return {
      controlUrl: typeof url === 'string' ? url.trim() : '',
      hasClientToken: !!client.token,
      hasClaudeToken: !!claude.token && !claudeError,
      hasGithubToken: !!github.token,
      clientTokenSource: client.source,
      claudeTokenSource: claude.source,
      githubTokenSource: github.source,
      clientTokenFile: client.file,
      claudeTokenFile: claude.file,
      githubTokenFile: github.file,
      ...(client.fileError && { clientTokenFileError: client.fileError }),
      ...(claude.fileError && { claudeTokenFileError: claude.fileError }),
      ...(claudeError && { claudeTokenError: claudeError }),
      ...(github.fileError && { githubTokenFileError: github.fileError }),
      toolGroups: TOOL_GROUPS.map((group) => ({ ...group, enabled: this.toolGroups().includes(group.id) })),
    };
  }

  /** The groups of Nimbalyst's tools that a new runner session gets. */
  toolGroups(): ToolGroupId[] {
    const choices = this.toolGroupChoices();
    return TOOL_GROUPS.map(({ id }) => id).filter((id) => choices[id] ?? DEFAULT_TOOL_GROUPS.includes(id));
  }

  setToolGroup(id: string, enabled: boolean): RunnerSettingsView {
    if (!TOOL_GROUPS.some((group) => group.id === id)) throw new Error(`There is no tool group ${id}`);
    this.backend.setSetting(RUNNER_TOOL_GROUPS_SETTING, { ...this.toolGroupChoices(), [id]: enabled });
    return this.view();
  }

  private toolGroupChoices(): Record<string, boolean> {
    return (this.backend.getSetting(RUNNER_TOOL_GROUPS_SETTING) ?? {}) as Record<string, boolean>;
  }

  /** True when the desktop can reach a control server at all. */
  isConfigured(): boolean {
    const settings = this.get();
    return !!settings.controlUrl && !!settings.clientToken;
  }

  update(update: RunnerSettingsUpdate): RunnerSettingsView {
    // Before any write, so a refused token leaves everything as it was.
    const claudeProblem = update.claudeToken ? claudeTokenProblem(update.claudeToken) : null;
    if (claudeProblem) throw new Error(claudeProblem);
    if (update.controlUrl !== undefined) {
      const url = update.controlUrl.trim();
      if (url && !/^wss?:\/\//i.test(url)) throw new Error('The control server URL must start with ws:// or wss://');
      this.backend.setSetting(RUNNER_CONTROL_URL_SETTING, url);
    }
    // One source per token: a stored token clears the file path and vice versa.
    const applyToken = (secretKey: string, fileSetting: string, token: string | null | undefined, file: string | undefined) => {
      if (token !== undefined) {
        const trimmed = token?.trim() ?? '';
        if (trimmed) {
          this.backend.writeSecret(secretKey, trimmed);
          this.backend.setSetting(fileSetting, '');
        } else {
          this.backend.deleteSecret(secretKey);
        }
      }
      if (file !== undefined) {
        const trimmed = file.trim();
        this.backend.setSetting(fileSetting, trimmed);
        if (trimmed) this.backend.deleteSecret(secretKey);
      }
    };
    applyToken(RUNNER_CLIENT_TOKEN_SECRET, RUNNER_CLIENT_TOKEN_FILE_SETTING, update.clientToken, update.clientTokenFile);
    applyToken(RUNNER_CLAUDE_TOKEN_SECRET, RUNNER_CLAUDE_TOKEN_FILE_SETTING, update.claudeToken, update.claudeTokenFile);
    applyToken(RUNNER_GITHUB_TOKEN_SECRET, RUNNER_GITHUB_TOKEN_FILE_SETTING, update.githubToken, update.githubTokenFile);
    for (const listener of this.listeners) listener();
    return this.view();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
