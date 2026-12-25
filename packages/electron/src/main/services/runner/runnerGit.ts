/**
 * The git side of runner sessions, run against the local project repo.
 *
 * Refs (one place, so the names the runner sees stay consistent):
 * - `refs/heads/runner/<slug>`: the session branch, visible to the user.
 * - `refs/nimbalyst/checkpoints/<sessionId>`: the runner workspace's
 *   uncommitted files at the last turn end (a commit on the branch head).
 * - `refs/nimbalyst/bases/<sessionId>`: the session's base commit. Git can
 *   only bundle named refs, and the ref also keeps the base from being gc'd.
 * - `refs/nimbalyst/prepare/<runnerKey>`: the project HEAD last sent to a
 *   runner ahead of a session (prebuilt environments), not tied to a session.
 *
 * What moves between here and a runner, and how, is in transfer/.
 */

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { Readable } from 'stream';

import { RUNNER_DEFAULT_DEV_DOCKERFILE, RUNNER_DEV_CONTAINER_FEATURES } from '@nimbalyst/runner/protocol';

export interface GitExecOptions {
  /** Kills git after that long (network commands); local commands run unbounded. */
  timeoutMs?: number;
  /** Added to the app's git environment. */
  env?: Record<string, string>;
  /** Streamed to git's stdin. */
  input?: AsyncIterable<Buffer | string>;
}
export type GitExec = (cwd: string, args: string[], options?: GitExecOptions) => Promise<string>;

/**
 * Git options for a bundle that is uploaded: with one thread, the same commits
 * make the same file, which the runner knows by its hash. An upload that was cut
 * off then continues, also after a failed turn start or an app restart.
 */
export const SAME_PACK = ['-c', 'pack.threads=1'];

/** The host sets the app's git environment (enhanced PATH, sanitized GIT_* vars); tests keep process.env. */
let gitEnv: () => NodeJS.ProcessEnv = () => process.env;
export function setRunnerGitEnv(provider: () => NodeJS.ProcessEnv): void {
  gitEnv = provider;
}

/** `git <args>` in cwd; rejects with git's stderr in the message. */
export const execGit: GitExec = (cwd, args, options) =>
  new Promise((resolve, reject) => {
    // LC_ALL=C keeps git's messages (e.g. the empty-bundle refusal) in English.
    // No credential prompt can block the main process: git and Git Credential Manager fail instead.
    const env = { ...gitEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...options?.env };
    const timeoutMs = options?.timeoutMs ?? 0;
    let inputError: Error | undefined;
    const child = execFile('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (inputError) {
        reject(inputError);
        return;
      }
      if (error) {
        const timedOut = timeoutMs > 0 && (error as { killed?: boolean }).killed;
        const detail = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (stderr || error.message || '').toString().trim();
        const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
        reject(Object.assign(new Error(`git ${command} failed: ${detail}`), { stderr: String(stderr ?? ''), code: (error as { code?: unknown }).code }));
        return;
      }
      resolve(String(stdout));
    });
    if (options?.input) {
      const stdin = child.stdin!;
      stdin.on('error', () => {}); // git stopped reading: its own exit says why
      const source = Readable.from(options.input);
      source.on('error', (error) => {
        // The input could not be read (a file vanished): half of it must not count as all of it.
        inputError = error;
        child.kill();
      });
      source.pipe(stdin);
    }
  });

export const runnerRefs = {
  branch: (branch: string) => `refs/heads/${branch}`,
  checkpoint: (sessionId: string) => `refs/nimbalyst/checkpoints/${sessionId}`,
  base: (sessionId: string) => `refs/nimbalyst/bases/${sessionId}`,
  prepare: (runnerKey: string) => `refs/nimbalyst/prepare/${runnerKey}`,
};

/**
 * The runner's runtime pins as 12 hex characters, the last part of every envKey: the Features
 * table (RUNNER_DEV_CONTAINER_FEATURES, every dev container's Node and Corepack) and the
 * default image's Dockerfile (RUNNER_DEFAULT_DEV_DOCKERFILE). A new pin in either keys new
 * bases, so prebuilt environments are rebuilt under it with no hand bump.
 */
export function runtimeKey(features: typeof RUNNER_DEV_CONTAINER_FEATURES, defaultDockerfile: string = RUNNER_DEFAULT_DEV_DOCKERFILE): string {
  return createHash('sha256').update(JSON.stringify({ features, defaultDockerfile })).digest('hex').slice(0, 12);
}
export const RUNTIME_KEY = runtimeKey(RUNNER_DEV_CONTAINER_FEATURES);

/**
 * envKey of a commit without a dev-container config: the runner's built-in default image.
 * The digit in every envKey scheme is the runner's dev container layout: bumping it makes
 * the control server build new bases instead of reusing ones whose dev containers lack
 * something every container now gets. 2: the GitHub CLI mount at /opt/nimbalyst/bin/gh.
 */
export const DEFAULT_ENV_KEY = `default2:${RUNTIME_KEY}`;

/**
 * The https URL of a GitHub remote, rebuilt from its owner and repo (so credentials
 * embedded in the local URL never travel): `https://github.com/o/r(.git)`,
 * `git@github.com:o/r(.git)` and `ssh://git@github.com/o/r(.git)` all give
 * `https://github.com/o/r.git`. Anything else gives undefined.
 */
export function githubHttpsUrl(remoteUrl: string): string | undefined {
  const match = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i
    .exec(remoteUrl.trim());
  if (!match || match[2] === '.' || match[2] === '..') return undefined;
  return `https://github.com/${match[1]}/${match[2]}.git`;
}

/** First-parent ancestors probed with `git.mirrorHas`: 0, 1, 2, 4, ... back to 1024. */
const PROBE_DEPTH = 1024;

export class RunnerGit {
  constructor(private readonly git: GitExec = execGit) {}

  /** The repo's identity on runners: its root commit. Several roots (merged histories): the lowest sha. */
  async repoId(cwd: string): Promise<string> {
    const roots = (await this.git(cwd, ['rev-list', '--max-parents=0', 'HEAD'])).split(/\s+/).filter(Boolean).sort();
    if (roots.length === 0) throw new Error('The project repository has no commits.');
    return roots[0];
  }

  async headSha(cwd: string): Promise<string> {
    return (await this.git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  }

  /**
   * The dev-container config at a commit, as the control server keys
   * environments: `dc2:<tree sha of .devcontainer/>`, else
   * `dcj2:<blob sha of .devcontainer.json>`, else `default2`, each followed by
   * `:<RUNTIME_KEY>`. Paths are from the repository root, whatever folder of it
   * cwd is. The digit is the dev container layout (see DEFAULT_ENV_KEY).
   */
  async envKey(cwd: string, sha: string): Promise<string> {
    const entries = (await this.git(cwd, ['ls-tree', '--full-tree', sha, '--', '.devcontainer', '.devcontainer.json']))
      .split(/\r?\n/)
      .map((line) => /^\d+ (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(line.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map(([, type, object, name]) => ({ type, object, name }));
    const dir = entries.find((e) => e.name === '.devcontainer' && e.type === 'tree');
    if (dir) return `dc2:${dir.object}:${RUNTIME_KEY}`;
    const file = entries.find((e) => e.name === '.devcontainer.json' && e.type === 'blob');
    if (file) return `dcj2:${file.object}:${RUNTIME_KEY}`;
    return DEFAULT_ENV_KEY;
  }

  /** The commit a ref points at, or null when it does not exist. */
  async resolveRef(cwd: string, ref: string): Promise<string | null> {
    try {
      return (await this.git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * The user's commit identity in this repo, as env for the runner CLI: a clone
   * on the runner has no git config, so commits there would otherwise fail.
   */
  async commitIdentityEnv(cwd: string): Promise<Record<string, string>> {
    const read = async (key: string) => {
      try { return (await this.git(cwd, ['config', '--get', key])).trim(); } catch { return ''; }
    };
    const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
    return {
      ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
      ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}),
    };
  }

  /** The https URL of the repo's `origin` when it is on GitHub; undefined when it is not, or there is no origin. */
  async githubOrigin(cwd: string): Promise<string | undefined> {
    try {
      return githubHttpsUrl(await this.git(cwd, ['remote', 'get-url', 'origin']));
    } catch {
      return undefined;
    }
  }

  /** A checkpoint is HEAD on the runner plus the uncommitted files: true when it differs from its parent. */
  async checkpointHasChanges(cwd: string, checkpointSha: string): Promise<boolean> {
    try {
      const [tree, parentTree] = (await this.git(cwd, ['rev-parse', `${checkpointSha}^{tree}`, `${checkpointSha}^1^{tree}`])).split(/\s+/).filter(Boolean);
      return !!tree && tree !== parentTree;
    } catch {
      return false; // no parent: not a checkpoint this desktop can compare
    }
  }

  async updateRef(cwd: string, ref: string, sha: string): Promise<void> {
    await this.git(cwd, ['update-ref', ref, sha]);
  }

  /** Points a branch at a commit, creating it if needed. Rejects for one checked out in any worktree. */
  async moveBranch(cwd: string, branch: string, sha: string): Promise<void> {
    await this.git(cwd, ['branch', '--force', '--no-track', branch, sha]);
  }

  /** Commits to ask the mirror about for a tip: the tip and first-parent ancestors at doubling distances. */
  async probeCommits(cwd: string, tip: string): Promise<string[]> {
    const chain = (await this.git(cwd, ['rev-list', '--first-parent', `--max-count=${PROBE_DEPTH + 1}`, tip]))
      .split(/\s+/).filter(Boolean);
    const picked: string[] = [];
    for (let i = 0; i < chain.length; i = i === 0 ? 1 : i * 2) picked.push(chain[i]);
    return picked;
  }

  /**
   * The newest commits GitHub has, as far as this repository knows, on the way to
   * each tip: the tip itself when it was pushed, else the commits its unpushed
   * ones build on. Empty when nothing of a tip was ever pushed.
   */
  async pushedCommits(cwd: string, tips: string[]): Promise<string[]> {
    const pushed = new Set<string>();
    for (const tip of tips) {
      const lines = (await this.git(cwd, ['rev-list', '--boundary', tip, '--not', '--remotes=origin'])).split(/\s+/).filter(Boolean);
      if (lines.length === 0) pushed.add(tip);
      for (const line of lines) if (line.startsWith('-')) pushed.add(line.slice(1));
    }
    return [...pushed];
  }

  /**
   * Bundle `refs` excluding history reachable from `exclude`. Returns false when
   * there is nothing to bundle (git refuses an empty bundle).
   */
  async createBundle(cwd: string, file: string, refs: string[], exclude: string[]): Promise<boolean> {
    try {
      await this.git(cwd, [...SAME_PACK, 'bundle', 'create', file, ...refs, ...exclude.map((sha) => `^${sha}`)]);
      return true;
    } catch (error) {
      if (/empty bundle/i.test(String((error as { stderr?: string }).stderr ?? (error as Error).message))) return false;
      throw error;
    }
  }

  async bundleHeads(cwd: string, file: string): Promise<Array<{ sha: string; ref: string }>> {
    return (await this.git(cwd, ['bundle', 'list-heads', file]))
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length === 2 && /^[0-9a-f]{40,64}$/.test(parts[0]))
      .map(([sha, ref]) => ({ sha, ref }));
  }

  /**
   * Fetch from a bundle with forced refspecs. Git itself refuses to update a
   * branch checked out in any worktree; that error propagates.
   */
  async fetchBundle(cwd: string, file: string, refspecs: string[]): Promise<void> {
    await this.git(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', file, ...refspecs.map((spec) => `+${spec}`)]);
  }
}
