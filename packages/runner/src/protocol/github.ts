// How a git command on a runner reaches GitHub: the agent's own git in a
// session, and repo.fetch.

/**
 * Git credential helper for github.com, set through git's environment config: on `get`
 * it answers with the GH_TOKEN of the calling process's environment, so the token itself
 * is never written into git config or onto disk. Other actions (store, erase) do nothing.
 * Kept as a plain string: `$1` and `$GH_TOKEN` are for the shell git runs the helper in.
 */
export const GITHUB_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || return 0; printf \'username=x-access-token\\n\'; printf \'password=%s\\n\' "$GH_TOKEN"; }; f';

/** `env` plus one GIT_CONFIG_* entry that adds the GitHub credential helper after any entries already there. */
export function withGithubCredentialHelper(env: Record<string, string>): Record<string, string> {
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  return {
    ...env,
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${index}`]: GITHUB_CREDENTIAL_HELPER,
  };
}

/** The only URLs repo.fetch takes; the desktop builds them with githubHttpsUrl (runnerGit.ts). */
export const GITHUB_REPO_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.\.?\.git$)[A-Za-z0-9._-]+\.git$/;
