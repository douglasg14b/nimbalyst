/**
 * Where a runner child session starts, decided when spawn_session or
 * create_session makes it.
 *
 * A runner child works on its own session branch (`runner/<slug>`), starting at
 * one commit. The runner gets it from GitHub when it is there, so that this
 * computer need not upload it (see packages/runner/docs/TRANSFER.md). It is:
 * - with `branch`: the tip of that branch, which must be on origin and match the
 *   local branch exactly. The caller may work in a worktree Nimbalyst did not
 *   create, and only the caller can say which branch that is;
 * - without, for a runner parent: the parent's session branch as last fetched;
 * - without, for a local parent: HEAD of its Nimbalyst worktree, else of the
 *   project checkout (often main). The spawn result says which branch that was.
 *   It must be on origin too (assertCheckoutPushed).
 */

import { execGit, githubHttpsUrl, type GitExec } from './runnerGit';
import { LOCAL_RUNNER_ID } from './runnerMetadata';

/** How long `git ls-remote origin` may take before the spawn is refused. */
export const LS_REMOTE_TIMEOUT_MS = 30_000;

/** The runner setup script's branch-name check (BRANCH in packages/runner/docker/nim-session-setup.mjs); git check-ref-format runs too. */
const RUNNER_BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!.*\/$)(?!.*@\{)[A-Za-z0-9._/-]{1,200}$/;

export interface RunnerChildStart {
  /** The commit the child's session branch starts at. */
  sha: string;
  /** The branch whose tip that is, when it is one; null for a detached checkout. */
  branch: string | null;
  /** That commit's subject line; empty when git cannot read it. */
  subject: string;
  from: 'branch' | 'runner-parent' | 'checkout';
  /** The working directory read, for a start from a checkout. */
  cwd?: string;
  /** What the child will not see (uncommitted changes); never a refusal. */
  warnings: string[];
}

const short = (sha: string) => sha.slice(0, 12);
const errorText = (error: unknown) => (error as Error)?.message ?? String(error);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function commitOrNull(git: GitExec, cwd: string, rev: string): Promise<string | null> {
  try {
    return (await git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

async function subjectOf(git: GitExec, cwd: string, sha: string): Promise<string> {
  try {
    return (await git(cwd, ['log', '-1', '--format=%s', sha])).trim();
  } catch {
    return '';
  }
}

/** Tracked and untracked changes in a working tree; null when git cannot tell. */
async function uncommittedCount(git: GitExec, cwd: string): Promise<number | null> {
  try {
    return (await git(cwd, ['status', '--porcelain'])).split(/\r?\n/).filter((line) => line.trim()).length;
  } catch {
    return null;
  }
}

/** Working trees (main checkout included) that have `branch` checked out. */
async function worktreesOnBranch(git: GitExec, repoCwd: string, branch: string): Promise<string[]> {
  try {
    const blocks = (await git(repoCwd, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/);
    return blocks.flatMap((block) => {
      const lines = block.split(/\r?\n/);
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      return path && lines.includes(`branch refs/heads/${branch}`) ? [path] : [];
    });
  } catch {
    return [];
  }
}

function uncommittedWarning(count: number, path: string, branch: string | null): string {
  return `${plural(count, 'uncommitted change')} in ${path}${branch ? ` (on ${branch})` : ''} will not reach the child: commit${branch ? ' and push' : ''} them first if it needs them.`;
}

/**
 * The start of a runner child asked to work from `branch`. Refuses, with what
 * to fix, unless the branch exists locally, is on the GitHub origin, and both
 * point at the same commit.
 */
export async function resolveRequestedBranch(repoCwd: string, requested: string, git: GitExec = execGit): Promise<RunnerChildStart> {
  const branch = requested.trim().replace(/^refs\/heads\//, '');
  const badName = new Error(`branch "${requested}" is not a branch name a runner accepts. Pass the name \`git branch --show-current\` prints.`);
  if (!RUNNER_BRANCH.test(branch)) throw badName;
  try {
    await git(repoCwd, ['check-ref-format', '--branch', branch]);
  } catch {
    throw badName;
  }

  let originUrl: string;
  try {
    // As configured: `remote get-url` applies url.*.insteadOf rewrites.
    originUrl = (await git(repoCwd, ['config', '--get', 'remote.origin.url'])).trim();
  } catch {
    throw new Error(`The project repository has no origin remote, so a runner child cannot work from ${branch}: it pushes its work to the GitHub origin. Add origin, push ${branch}, then spawn again.`);
  }
  if (!githubHttpsUrl(originUrl)) {
    throw new Error(`The project's origin is not a GitHub repository, so a runner child cannot work from ${branch}: runner sessions push only to GitHub.`);
  }

  const local = await commitOrNull(git, repoCwd, `refs/heads/${branch}`);
  if (!local) {
    throw new Error(`There is no local branch ${branch}. Pass the branch you have checked out (\`git branch --show-current\` in your working directory).`);
  }

  let listing: string;
  try {
    listing = await git(repoCwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeoutMs: LS_REMOTE_TIMEOUT_MS });
  } catch (error) {
    throw new Error(`Could not check whether ${branch} is on origin, so the runner child was not started (${errorText(error)}). Retry once git can reach origin.`);
  }
  const remote = listing.split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find(([sha, ref]) => /^[0-9a-f]{40,64}$/.test(sha ?? '') && ref === `refs/heads/${branch}`)?.[0];
  if (!remote) {
    throw new Error(`Branch ${branch} is not on origin. Push it first (\`git push -u origin ${branch}\`), then spawn again: the runner child pushes its work to origin.`);
  }

  if (remote !== local) {
    if (!(await commitOrNull(git, repoCwd, remote))) {
      throw new Error(`origin's ${branch} is at ${short(remote)}, which this repository has not fetched (local ${branch} is at ${short(local)}). Pull ${branch}, push it if yours has commits origin lacks, then spawn again.`);
    }
    const [ahead, behind] = (await git(repoCwd, ['rev-list', '--left-right', '--count', `${local}...${remote}`]))
      .trim().split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
    const fix = ahead && behind ? `Pull, then push ${branch}` : ahead ? `Push ${branch} (\`git push origin ${branch}\`)` : `Pull ${branch}`;
    throw new Error(
      `Local ${branch} (${short(local)}) is not what origin has (${short(remote)}): ${plural(ahead, 'commit')} not pushed, ${plural(behind, 'commit')} on origin not pulled. `
      + `${fix} so the runner child starts from the commit you are working on, then spawn again.`,
    );
  }

  const warnings: string[] = [];
  for (const path of await worktreesOnBranch(git, repoCwd, branch)) {
    const count = await uncommittedCount(git, path);
    if (count) warnings.push(uncommittedWarning(count, path, branch));
  }
  return { sha: local, branch, subject: await subjectOf(git, repoCwd, local), from: 'branch', warnings };
}

/** The start of a runner child of a local parent that named no branch: the checkout at cwd. */
export async function describeCheckout(cwd: string, git: GitExec = execGit): Promise<RunnerChildStart> {
  const sha = (await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  let branch: string | null = null;
  try {
    branch = (await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim() || null;
  } catch {
    // detached HEAD
  }
  const count = await uncommittedCount(git, cwd);
  return {
    sha,
    branch,
    subject: await subjectOf(git, cwd, sha),
    from: 'checkout',
    cwd,
    warnings: count ? [uncommittedWarning(count, cwd, branch)] : [],
  };
}

/**
 * Refuses a start from a checkout whose commit was not pushed, naming the push
 * to run; does nothing in a project that is not on GitHub. Asks git's own record
 * of origin, which every push updates, not the network.
 */
export async function assertCheckoutPushed(start: RunnerChildStart, git: GitExec = execGit): Promise<void> {
  const cwd = start.cwd!;
  let originUrl: string;
  try {
    originUrl = (await git(cwd, ['config', '--get', 'remote.origin.url'])).trim();
  } catch {
    return; // no origin
  }
  if (!githubHttpsUrl(originUrl)) return;
  if ((await git(cwd, ['for-each-ref', '--count=1', '--contains', start.sha, 'refs/remotes/origin'])).trim()) return;
  const push = start.branch ? `git push -u origin ${start.branch}` : 'git push origin HEAD:refs/heads/<new branch>';
  throw new Error(
    `The runner child would start at ${short(start.sha)}${start.subject ? ` ("${start.subject}")` : ''}, the commit checked out in ${cwd}${start.branch ? ` (on ${start.branch})` : ''}, which is not on origin. `
    + `Push it first (\`${push}\` in that directory), then spawn again: the runner gets the project from GitHub. To start from another branch that is pushed, pass branch.`,
  );
}

/** The start of a runner child of a runner parent: the parent's session branch as last fetched. */
export async function describeRunnerParentStart(
  repoCwd: string, sha: string, branch: string | null, warnings: string[] = [], git: GitExec = execGit,
): Promise<RunnerChildStart> {
  return { sha, branch, subject: await subjectOf(git, repoCwd, sha), from: 'runner-parent', warnings };
}

/** Registered by the runner IPC registration: whether the work of a runner session's last ended turn is on this computer. */
let lastTurnCheck: ((sessionId: string, waitMs: number) => Promise<boolean>) | null = null;

export function setRunnerLastTurnCheck(check: typeof lastTurnCheck): void {
  lastTurnCheck = check;
}

/** How long a spawn waits for the parent's last ended turn to be copied here. */
const PARENT_TURN_WAIT_MS = 20_000;

/** Gives the copy of a runner parent's last ended turn a moment to finish; a warning when it did not. Never throws. */
export async function waitForParentTurn(sessionId: string, waitMs = PARENT_TURN_WAIT_MS): Promise<string[]> {
  if (!lastTurnCheck) return [];
  try {
    if (await lastTurnCheck(sessionId, waitMs)) return [];
    return ['The work of your last completed turn is not on this computer yet, so the child starts from the turn before it. If it needs that work, stop it and spawn it again later, or push your branch and pass branch.'];
  } catch (error) {
    return [`Could not check whether the work of your last completed turn is on this computer, so the child may start from an earlier one: ${errorText(error)}`];
  }
}

/** The `runnerStart` of a spawn result: the caller's only sign of which commit its runner child got. */
export interface RunnerStartSummary {
  /** The child's own branch on the runner, copied back into this repository after each turn. */
  sessionBranch: string;
  startsAt: string;
  startBranch: string | null;
  subject: string;
  from: RunnerChildStart['from'];
  note: string;
  warnings: string[];
}

export function summarizeRunnerStart(start: RunnerChildStart, sessionBranch: string, extraWarnings: string[] = []): RunnerStartSummary {
  const where = start.from === 'branch'
    ? `the tip of origin/${start.branch}, the same commit as your local ${start.branch}. It was told to push with \`git push origin HEAD:${start.branch}\``
    : start.from === 'runner-parent'
      ? `your runner session branch${start.branch ? ` ${start.branch}` : ''} as last copied back from the runner`
      : `${start.branch ? `${start.branch}, the branch checked out in` : 'the detached HEAD of'} ${start.cwd ?? 'the project checkout'}. `
        + 'If you are working on another branch (for example in a worktree Nimbalyst did not create), stop this child and spawn again with branch set to that branch';
  return {
    sessionBranch,
    startsAt: start.sha,
    startBranch: start.branch,
    subject: start.subject,
    from: start.from,
    note: `The child works on ${sessionBranch}, starting at ${short(start.sha)}${start.subject ? ` ("${start.subject}")` : ''}: ${where}.`,
    warnings: [...start.warnings, ...extraWarnings],
  };
}

/** Appended to a runner child's first prompt when it starts from a requested branch. */
export function requestedBranchNote(start: RunnerChildStart, sessionBranch: string): string {
  return `[Nimbalyst: you run on a runner, on your own branch ${sessionBranch}, which starts at ${short(start.sha)}, the tip of origin/${start.branch}`
    + `${start.subject ? ` ("${start.subject}")` : ''}. To update ${start.branch} on GitHub, push with \`git push origin HEAD:${start.branch}\`.]`;
}

// ---------------------------------------------------------------- runner status at spawn time

/** Registered by the runner IPC registration, which owns the settings: whether a usable GitHub token for runner sessions is saved. */
let githubTokenCheck: (() => boolean) | null = null;

export function setRunnerGithubTokenCheck(check: (() => boolean) | null): void {
  githubTokenCheck = check;
}

/** Refuses a runner child before anything is created: without a GitHub token its first turn is refused. */
export function assertRunnerGithubTokenSaved(): void {
  if (githubTokenCheck && !githubTokenCheck()) {
    throw new Error('No GitHub token is saved for runner sessions, or its token file cannot be read, so a runner session cannot start. The user adds it in Settings > Runners; until then pass runner: "local".');
  }
}

export interface RunnerSpawnStatus {
  /** The control server's runners; null when no control server is configured. */
  runners: Array<{ runnerId: string; online: boolean }> | null;
  /** Why the control server could not be asked. */
  error?: string;
}

/** Registered by the runner IPC registration, which owns the settings and the control server client. */
let statusProvider: (() => Promise<RunnerSpawnStatus>) | null = null;

export function setRunnerSpawnStatusProvider(provider: (() => Promise<RunnerSpawnStatus>) | null): void {
  statusProvider = provider;
}

/** How long the spawn result waits for the runner check. */
export const SPAWN_STATUS_TIMEOUT_MS = 10_000;

/** Warnings for the spawn result about a runner child's runner; never throws, never waits past timeoutMs. */
export async function runnerSpawnWarnings(runnerId: string, timeoutMs = SPAWN_STATUS_TIMEOUT_MS): Promise<string[]> {
  if (!statusProvider) return [];
  let status: RunnerSpawnStatus;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    status = await Promise.race([
      statusProvider(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    return [`Could not check runner ${runnerId}: ${errorText(error)}`];
  } finally {
    clearTimeout(timer);
  }
  const warnings: string[] = [];
  if (status.error) {
    warnings.push(`Could not ask the control server about runner ${runnerId}: ${status.error}`);
  } else if (status.runners) {
    const runner = status.runners.find((r) => r.runnerId === runnerId);
    if (!runner) warnings.push(`Runner ${runnerId} is not one of the control server's runners (see list_runners), so the child's first turn will fail.`);
    // A stopped local runner is started by the child's first turn.
    else if (!runner.online && runnerId !== LOCAL_RUNNER_ID) warnings.push(`Runner ${runnerId} is offline, so the child's first turn will fail until it is back.`);
  }
  return warnings;
}
