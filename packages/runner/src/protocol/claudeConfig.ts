// The contract for the user's Claude config in runner sessions, imported by the
// desktop and the runner. See docs/CLAUDE_CONFIG.md.

/** The CLI's ~/.claude inside a runner session's dev container (the home volume). */
export const RUNNER_CLAUDE_HOME = '/opt/nimbalyst/claude-home';

/**
 * The Node.js every runner session runs, setup included: the current LTS, exact
 * (docs/CLAUDE_CONFIG.md "Runtimes"). The default dev image is `node:<this>-bookworm-slim`;
 * a repo's own dev container gets it through RUNNER_DEV_CONTAINER_FEATURES.
 */
export const RUNNER_NODE_VERSION = '26.15.0';

/** One Dev Container Feature's options, as devcontainer.json `features` takes them. */
export type DevContainerFeatureOptions = Readonly<Record<string, string | boolean>>;

/**
 * The runtime table: Dev Container Features added to every dev container built from a
 * repo's own config (`devcontainer up --additional-features`). Everything is pinned
 * exactly, the Features themselves by digest: the CLI skips an additional Feature whose
 * reference the repo's config also uses (`node:2.1.2` with version 22 there would win).
 * The desktop hashes this table into every envKey (runnerGit.ts), so a change here
 * rebuilds prebuilt environments with no hand bump.
 */
export const RUNNER_DEV_CONTAINER_FEATURES: Readonly<Record<string, DevContainerFeatureOptions>> = {
  // ghcr.io/devcontainers/features/node:2.1.2
  'ghcr.io/devcontainers/features/node@sha256:20ac718cc67e7999a9d3fbb8387f1a3a5d53ecbd41fe7c075ebadb8e9b431b17': {
    version: RUNNER_NODE_VERSION,
    pnpmVersion: '12.29.0',
    nvmVersion: '0.41.0',
  },
};

/**
 * The top-level ~/.claude entries config.import owns: each one in the tar replaces
 * the session's copy, and one missing from the tar is removed. Everything else in
 * the home volume (the CLI's conversations, todos, caches) is left alone.
 */
export const CLAUDE_CONFIG_ENTRIES: readonly string[] = [
  'settings.json', 'settings.local.json', 'CLAUDE.md',
  'rules', 'skills', 'hooks', 'agents', 'commands', 'output-styles',
  'nimbalyst-plugins',
];

/** One user-level command hook that config.import checked in the session's dev container. */
export interface HookCheckResult {
  /** The copied settings file it is in: settings.json or settings.local.json. */
  file: string;
  /** The hook event, e.g. PreToolUse. */
  event: string;
  /** The command, with an exec-form hook's args appended. */
  command: string;
  /** False: it cannot start in the dev container, so it was removed from the session's copy. */
  ok: boolean;
  /** Why it cannot start, when ok is false. */
  reason?: string;
}

/**
 * The hook check's outcome. config.import prints it as its one stdout line,
 * `{"hookCheck":<HookCheckReport>}`; a runner older than the check prints nothing.
 */
export interface HookCheckReport {
  hooks: HookCheckResult[];
  /** The check could not judge some hooks; those were left in place. */
  error?: string;
}
