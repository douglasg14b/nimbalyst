// The environment of a Claude process on a runner, for whoever starts it.
import { withGithubCredentialHelper } from './github.ts';

/** SDK-set variables worth forwarding to a CLI on a runner. Credentials are not in it, see withTokens(). */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS',
  'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'ENABLE_TOOL_SEARCH',
  'DISABLE_AUTOUPDATER',
];

/** Only these; everything else in the SDK's env belongs to the machine it runs on. */
export function pickEnv(env: Record<string, string | undefined>, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** With a GitHub token: GH_TOKEN (the GitHub CLI reads it) and a git credential helper for github.com that answers with it. */
export function withTokens(env: Record<string, string>, claudeToken: string, githubToken: string | null): Record<string, string> {
  return {
    ...(githubToken ? { ...withGithubCredentialHelper(env), GH_TOKEN: githubToken } : env),
    CLAUDE_CODE_OAUTH_TOKEN: claudeToken,
  };
}
