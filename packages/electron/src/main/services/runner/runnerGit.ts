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
 * Bundles go to the runner's mirror (git.push) and come back from the session
 * workspace (git.export); the runner never holds git credentials.
 */

import { execFile } from 'child_process';
import type { SessionResources } from '@nimbalyst/runner/protocol';

/** `timeoutMs` kills git after that long (network commands); local commands run unbounded. */
export type GitExec = (cwd: string, args: string[], options?: { timeoutMs?: number }) => Promise<string>;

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
    const env = { ...gitEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    const timeoutMs = options?.timeoutMs ?? 0;
    execFile('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) {
        const timedOut = timeoutMs > 0 && (error as { killed?: boolean }).killed;
        const detail = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (stderr || error.message || '').toString().trim();
        reject(Object.assign(new Error(`git ${args[0]} failed: ${detail}`), { stderr: String(stderr ?? '') }));
        return;
      }
      resolve(String(stdout));
    });
  });

export const runnerRefs = {
  branch: (branch: string) => `refs/heads/${branch}`,
  checkpoint: (sessionId: string) => `refs/nimbalyst/checkpoints/${sessionId}`,
  base: (sessionId: string) => `refs/nimbalyst/bases/${sessionId}`,
  prepare: (runnerKey: string) => `refs/nimbalyst/prepare/${runnerKey}`,
};

/**
 * envKey of a commit without a dev-container config: the runner's built-in default image.
 * The digit in every envKey scheme is the runner's dev container layout: bumping it makes
 * the control server build new bases instead of reusing ones whose dev containers lack
 * something every container now gets. 2: the GitHub CLI mount at /opt/nimbalyst/bin/gh.
 */
export const DEFAULT_ENV_KEY = 'default2';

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

/**
 * JSONC (devcontainer.json) to JSON: drops `//` and `/* *\/` comments and trailing
 * commas outside strings, and a leading BOM.
 */
export function stripJsonc(text: string): string {
  let out = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ]. Strings were copied
  // verbatim, so this pass must skip them too.
  return out.replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, str: string | undefined, close: string | undefined) => str ?? close ?? match);
}

const MEMORY = /^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b)?$/i;
const MB_PER_UNIT: Record<string, number> = { tb: 1024 * 1024, gb: 1024, mb: 1, kb: 1 / 1024, b: 1 / (1024 * 1024) };

/**
 * The session VM size a devcontainer.json's `hostRequirements` asks for: `cpus`
 * (a positive number) and `memory` ("6gb", "512mb"; a bare number is bytes) in
 * MiB, rounded up. Undefined when it asks for neither.
 */
export function parseHostRequirements(devcontainerJson: string): SessionResources | undefined {
  let config: unknown;
  try {
    config = JSON.parse(stripJsonc(devcontainerJson));
  } catch {
    return undefined;
  }
  const req = (config as { hostRequirements?: unknown } | null)?.hostRequirements;
  if (!req || typeof req !== 'object') return undefined;
  const { cpus, memory } = req as { cpus?: unknown; memory?: unknown };
  const out: SessionResources = {};
  if (typeof cpus === 'number' && Number.isFinite(cpus) && cpus > 0) out.cpus = cpus;
  const m = typeof memory === 'string' ? MEMORY.exec(memory.trim()) : null;
  if (m) {
    const mb = Math.ceil(Number(m[1]) * MB_PER_UNIT[(m[2] ?? 'b').toLowerCase()]);
    if (mb > 0) out.memoryMb = mb;
  }
  return out.cpus === undefined && out.memoryMb === undefined ? undefined : out;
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
   * `dcj2:<blob sha of .devcontainer.json>`, else `default2`. Paths are from
   * the repository root, whatever folder of it cwd is. The digit is the dev
   * container layout (see DEFAULT_ENV_KEY).
   */
  async envKey(cwd: string, sha: string): Promise<string> {
    const entries = (await this.git(cwd, ['ls-tree', '--full-tree', sha, '--', '.devcontainer', '.devcontainer.json']))
      .split(/\r?\n/)
      .map((line) => /^\d+ (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(line.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map(([, type, object, name]) => ({ type, object, name }));
    const dir = entries.find((e) => e.name === '.devcontainer' && e.type === 'tree');
    if (dir) return `dc2:${dir.object}`;
    const file = entries.find((e) => e.name === '.devcontainer.json' && e.type === 'blob');
    if (file) return `dcj2:${file.object}`;
    return DEFAULT_ENV_KEY;
  }

  /**
   * The session VM size the dev-container config at a commit asks for
   * (`hostRequirements`, see parseHostRequirements), from
   * `.devcontainer/devcontainer.json`, else `.devcontainer.json` (root-relative,
   * as envKey reads them). Undefined when there is no config, it does not parse,
   * or it sets no hostRequirements; never throws.
   */
  async hostRequirements(cwd: string, sha: string): Promise<SessionResources | undefined> {
    for (const file of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
      let text: string;
      try {
        text = await this.git(cwd, ['show', `${sha}:${file}`]);
      } catch {
        continue; // not at this commit
      }
      return parseHostRequirements(text);
    }
    return undefined;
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

  /** Commits to ask the mirror about for a tip: the tip and first-parent ancestors at doubling distances. */
  async probeCommits(cwd: string, tip: string): Promise<string[]> {
    const chain = (await this.git(cwd, ['rev-list', '--first-parent', `--max-count=${PROBE_DEPTH + 1}`, tip]))
      .split(/\s+/).filter(Boolean);
    const picked: string[] = [];
    for (let i = 0; i < chain.length; i = i === 0 ? 1 : i * 2) picked.push(chain[i]);
    return picked;
  }

  /**
   * Bundle `refs` excluding history reachable from `exclude`. Returns false when
   * there is nothing to bundle (git refuses an empty bundle).
   */
  async createBundle(cwd: string, file: string, refs: string[], exclude: string[]): Promise<boolean> {
    try {
      await this.git(cwd, ['bundle', 'create', file, ...refs, ...exclude.map((sha) => `^${sha}`)]);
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
