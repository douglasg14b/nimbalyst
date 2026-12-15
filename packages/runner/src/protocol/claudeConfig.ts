// The contract for the user's Claude config in runner sessions, imported by the
// desktop and the runner. See docs/CLAUDE_CONFIG.md.

/** The CLI's ~/.claude inside a runner session's dev container (the home volume). */
export const RUNNER_CLAUDE_HOME = '/opt/nimbalyst/claude-home';

/**
 * The Node.js every runner session runs, setup included: the current LTS, exact
 * (docs/CLAUDE_CONFIG.md "Runtimes"). A repo's own dev container gets it through
 * RUNNER_DEV_CONTAINER_FEATURES; the default image is built on it (RUNNER_DEFAULT_DEV_DOCKERFILE).
 */
export const RUNNER_NODE_VERSION = '26.15.0';

/**
 * The Corepack every runner dev container has, exact: the Corepack Feature's version and the
 * default image's install both read it. Corepack is the only pnpm there.
 */
export const RUNNER_COREPACK_VERSION = '0.37.0';

/** One Dev Container Feature's options, as devcontainer.json `features` takes them. */
export type DevContainerFeatureOptions = Readonly<Record<string, string | boolean>>;

/**
 * The runtime table: Dev Container Features added to a repo's own dev container config
 * (`devcontainer up --additional-features`). The default image gets no Features; it carries
 * the same Node and Corepack itself (RUNNER_DEFAULT_DEV_DOCKERFILE).
 * Everything is pinned exactly, the Features themselves by digest: the CLI skips an
 * additional Feature whose reference the repo's config also uses (`node:2.1.2` with
 * version 22 there would win). The desktop hashes this table into every envKey
 * (runnerGit.ts), so a change here rebuilds prebuilt environments with no hand bump.
 *
 * - node: Node, npm and nvm. `pnpmVersion: "none"`: Corepack's pnpm is the only pnpm.
 *   `installYarnUsingApt: true` exists only so the Corepack install does not clash: without
 *   it, an image with no yarn gets yarn 1 installed globally with npm into Node's bin, and
 *   the Corepack Feature's `npm install -g corepack` then fails with EEXIST on `bin/yarn`.
 *   Costs: on Debian and Ubuntu it adds the dl.yarnpkg.com apt repository to the image for
 *   good (later `apt-get update` calls depend on it). On RHEL-family images yarn still goes
 *   in with npm, the Corepack Feature fails, and setup falls back to building without the
 *   Features: no Node 26, with the one notice. Yarn itself is not supported.
 * - corepack (community, containers.dev index): `npm install -g corepack@<version>`, through
 *   nanolayer, which its install script downloads from GitHub at build time. Its package
 *   ships the `pnpm` shim. A folder's `packageManager` pin picks its pnpm exactly. With no
 *   pin, Corepack 0.37.0 uses the latest pnpm on the npm registry (12.29.0 on 2026-12-12), by
 *   decision: COREPACK_DEFAULT_TO_LATEST stays unset, so its built-in 11.29.0 is never used.
 */
export const RUNNER_DEV_CONTAINER_FEATURES: Readonly<Record<string, DevContainerFeatureOptions>> = {
  // ghcr.io/devcontainers/features/node:2.1.2
  'ghcr.io/devcontainers/features/node@sha256:20ac718cc67e7999a9d3fbb8387f1a3a5d53ecbd41fe7c075ebadb8e9b431b17': {
    version: RUNNER_NODE_VERSION,
    pnpmVersion: 'none',
    nvmVersion: '0.41.0',
    installYarnUsingApt: true,
  },
  // ghcr.io/devcontainers-extra/features/corepack:1.0.2
  'ghcr.io/devcontainers-extra/features/corepack@sha256:5142e3f736841bf4cd1b9d8e6a2e51885cab510d5f014eac10be9b0627a9bf97': {
    version: RUNNER_COREPACK_VERSION,
  },
};

/**
 * The default image, for a repo with no dev container config, run with no Features: the
 * official image of the runner's Node plus git (so agents can commit) and the runner's
 * Corepack, enabled, as the only pnpm. The Node 26 image ships no yarn, pnpm or corepack, so
 * nothing clashes with Corepack's shims. Part of the envKey hash with the table (runnerGit.ts).
 */
export const RUNNER_DEFAULT_DEV_DOCKERFILE = [
  `FROM node:${RUNNER_NODE_VERSION}-bookworm-slim`,
  'RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client && rm -rf /var/lib/apt/lists/* \\',
  ` && npm install -g corepack@${RUNNER_COREPACK_VERSION} && npm cache clean --force \\`,
  ' && corepack enable',
  '',
].join('\n');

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
 * The hook check's outcome. config.import prints it in its one stdout line,
 * `{"hookCheck":<HookCheckReport>,"skillDeps":<SkillDepsReport>}`; a runner older
 * than the check prints nothing, one older than skill dependencies no `skillDeps`.
 */
export interface HookCheckReport {
  hooks: HookCheckResult[];
  /** The check could not judge some hooks; those were left in place. */
  error?: string;
}

/** The package managers a copied folder's lockfile selects. Yarn is not supported: a yarn.lock alone is skipped. */
export type SkillDepsTool = 'npm' | 'pnpm';

/** Each tool's install command, as reports name it. */
export const SKILL_DEPS_COMMANDS: Readonly<Record<SkillDepsTool, string>> = {
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
};

/**
 * How long config.import may spend installing skill dependencies before the turn
 * (docs/CLAUDE_CONFIG.md "Skill dependencies"). An install still running then is killed.
 */
export const SKILL_DEPS_TIMEOUT_SECONDS = 180;

/** One copied folder with a lockfile, and what config.import did about its dependencies. */
export interface SkillDepsResult {
  /** The folder, relative to ~/.claude (e.g. skills/local-review). */
  dir: string;
  tool: SkillDepsTool;
  /** sha256 of the lockfile the state refers to. */
  lockHash: string;
  /**
   * installed: installed now. kept: already installed for this lockfile.
   * failed: the install failed or timed out now. skipped: it failed for this
   * lockfile before and is not retried until the lockfile changes or the session
   * is rebuilt. pending: not started, the time limit was used up; tried on the next
   * copy (the desktop sends one after a config change, an app restart or a rebuild).
   */
  state: 'installed' | 'kept' | 'failed' | 'skipped' | 'pending';
  /** Why, for failed, skipped and pending. */
  reason?: string;
}

export interface SkillDepsReport {
  installs: SkillDepsResult[];
  /** The install step could not run or read its state; folders without a result were left as they were. */
  error?: string;
}
