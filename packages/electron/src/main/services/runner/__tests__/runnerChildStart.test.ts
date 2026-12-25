// @vitest-environment node
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execGit } from '../runnerGit';
import {
  assertCheckoutPushed,
  describeCheckout,
  resolveRequestedBranch,
  runnerSpawnWarnings,
  setRunnerLastTurnCheck,
  waitForParentTurn,
  setRunnerSpawnStatusProvider,
  summarizeRunnerStart,
} from '../runnerChildStart';

/**
 * Real repositories: `origin` is a GitHub URL that git rewrites (insteadOf) to a
 * local bare repository, so ls-remote and the worktree listing run for real.
 */
let root: string;
let repo: string;
let other: string;
const GITHUB_URL = 'https://github.com/acme/widget.git';

const git = (cwd: string, ...args: string[]) => execGit(cwd, args);
async function commit(cwd: string, file: string, message: string): Promise<string> {
  fs.writeFileSync(path.join(cwd, file), `${message}\n`);
  await git(cwd, 'add', file);
  await git(cwd, 'commit', '-q', '-m', message);
  return (await git(cwd, 'rev-parse', 'HEAD')).trim();
}
async function clone(dir: string): Promise<void> {
  await git(root, 'init', '-q', '-b', 'main', dir);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'],
    [`url.${path.join(root, 'origin.git').replace(/\\/g, '/')}.insteadOf`, GITHUB_URL]]) {
    await git(dir, 'config', key, value);
  }
  await git(dir, 'remote', 'add', 'origin', GITHUB_URL);
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-child-start-'));
  await git(root, 'init', '-q', '--bare', 'origin.git');
  repo = path.join(root, 'repo');
  other = path.join(root, 'other');
  await clone(repo);
  await commit(repo, 'a.txt', 'Initial');
  await git(repo, 'push', '-q', 'origin', 'main');
  // A pushed feature branch, checked out in a worktree Nimbalyst knows nothing about.
  await git(repo, 'worktree', 'add', '-q', '-b', 'feature/pushed', path.join(root, 'wt'));
  await commit(path.join(root, 'wt'), 'b.txt', 'Pushed feature work');
  await git(path.join(root, 'wt'), 'push', '-q', 'origin', 'feature/pushed');
  // Never pushed; one commit ahead of origin; origin ahead with a commit not fetched here.
  await git(repo, 'branch', 'feature/local-only');
  await git(repo, 'branch', 'feature/ahead', 'main');
  await git(repo, 'push', '-q', 'origin', 'feature/ahead');
  await git(repo, 'checkout', '-q', 'feature/ahead');
  await commit(repo, 'c.txt', 'Unpushed');
  await git(repo, 'checkout', '-q', 'main');
  await clone(other);
  await git(other, 'fetch', '-q', 'origin', 'main');
  await git(other, 'checkout', '-q', '-b', 'feature/elsewhere', 'origin/main');
  await commit(other, 'd.txt', 'From another machine');
  await git(other, 'push', '-q', 'origin', 'feature/elsewhere');
  await git(repo, 'branch', 'feature/elsewhere', 'main');
}, 60_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveRequestedBranch', () => {
  it('starts from a pushed branch checked out in an unregistered worktree, warning about its uncommitted files', async () => {
    const tip = (await git(repo, 'rev-parse', 'feature/pushed')).trim();
    fs.writeFileSync(path.join(root, 'wt', 'scratch.txt'), 'not committed\n');

    const start = await resolveRequestedBranch(repo, 'feature/pushed');

    expect(start).toMatchObject({ sha: tip, branch: 'feature/pushed', subject: 'Pushed feature work', from: 'branch' });
    expect(start.warnings).toHaveLength(1);
    expect(start.warnings[0]).toMatch(/1 uncommitted change in .*wt \(on feature\/pushed\)/);
    fs.rmSync(path.join(root, 'wt', 'scratch.txt'));
  });

  it('refuses a branch that is not on origin', async () => {
    await expect(resolveRequestedBranch(repo, 'feature/local-only')).rejects.toThrow(/feature\/local-only is not on origin\. Push it first \(`git push -u origin feature\/local-only`\)/);
  });

  it('refuses a local branch with commits origin lacks, with the counts', async () => {
    await expect(resolveRequestedBranch(repo, 'feature/ahead')).rejects.toThrow(/1 commit not pushed, 0 commits on origin not pulled\. Push feature\/ahead/);
  });

  it('refuses when origin has a commit this repository has not fetched', async () => {
    await expect(resolveRequestedBranch(repo, 'feature/elsewhere')).rejects.toThrow(/which this repository has not fetched/);
  });

  it('refuses a branch that does not exist locally, a bad name, and a non-GitHub origin', async () => {
    await expect(resolveRequestedBranch(repo, 'feature/nope')).rejects.toThrow(/no local branch feature\/nope/);
    await expect(resolveRequestedBranch(repo, 'bad..name')).rejects.toThrow(/not a branch name a runner accepts/);
    await git(other, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widget.git');
    await expect(resolveRequestedBranch(other, 'feature/elsewhere')).rejects.toThrow(/not a GitHub repository/);
    await git(other, 'remote', 'set-url', 'origin', GITHUB_URL);
  });
});

describe('describeCheckout', () => {
  it('names the checked-out branch, or none when HEAD is detached', async () => {
    expect(await describeCheckout(repo)).toMatchObject({ branch: 'main', subject: 'Initial', from: 'checkout', cwd: repo, warnings: [] });
    const wt = path.join(root, 'wt');
    expect((await describeCheckout(wt)).branch).toBe('feature/pushed');
    await git(wt, 'checkout', '-q', '--detach');
    try {
      expect((await describeCheckout(wt)).branch).toBeNull();
    } finally {
      await git(wt, 'checkout', '-q', 'feature/pushed');
    }
  });
});

describe('assertCheckoutPushed', () => {
  it('accepts a commit that is on origin under any branch, and refuses one that is not with the push to run', async () => {
    await git(repo, 'checkout', '-q', 'feature/local-only'); // same commit as the pushed main
    await expect(assertCheckoutPushed(await describeCheckout(repo))).resolves.toBeUndefined();
    await git(repo, 'checkout', '-q', 'feature/ahead');
    try {
      await expect(assertCheckoutPushed(await describeCheckout(repo))).rejects.toThrow(/\("Unpushed"\).*\(on feature\/ahead\).*not on origin\. Push it first \(`git push -u origin feature\/ahead`/);
      await git(repo, 'checkout', '-q', '--detach');
      await expect(assertCheckoutPushed(await describeCheckout(repo))).rejects.toThrow(/git push origin HEAD:refs\/heads\//);
    } finally {
      await git(repo, 'checkout', '-q', 'main');
    }
  });

  it('asks nothing of a project that is not on GitHub', async () => {
    await commit(other, 'e.txt', 'Never pushed');
    await git(other, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/widget.git');
    await expect(assertCheckoutPushed(await describeCheckout(other))).resolves.toBeUndefined();
    await git(other, 'remote', 'remove', 'origin');
    await expect(assertCheckoutPushed(await describeCheckout(other))).resolves.toBeUndefined();
  });
});

describe('runner spawn warnings', () => {
  it('warns about an offline or unknown runner, and never throws', async () => {
    setRunnerSpawnStatusProvider(async () => ({ runners: [{ runnerId: 'r1', online: false }] }));
    expect(await runnerSpawnWarnings('r1')).toEqual([expect.stringMatching(/Runner r1 is offline/)]);
    setRunnerSpawnStatusProvider(async () => ({ runners: [{ runnerId: 'r1', online: true }] }));
    expect(await runnerSpawnWarnings('r1')).toEqual([]);
    expect(await runnerSpawnWarnings('r2')).toEqual([expect.stringMatching(/Runner r2 is not one of the control server's runners/)]);
    setRunnerSpawnStatusProvider(async () => { throw new Error('control server down'); });
    expect(await runnerSpawnWarnings('r1')).toEqual(['Could not check runner r1: control server down']);
    setRunnerSpawnStatusProvider(() => new Promise(() => {}));
    expect(await runnerSpawnWarnings('r1', 20)).toEqual(['Could not check runner r1: no answer within 0 s']);
    setRunnerSpawnStatusProvider(null);
  });

  it('warns a runner parent whose last turn is not here, or cannot be checked', async () => {
    setRunnerLastTurnCheck(async () => true);
    expect(await waitForParentTurn('s-1')).toEqual([]);
    setRunnerLastTurnCheck(async () => false);
    expect(await waitForParentTurn('s-1')).toEqual([expect.stringMatching(/last completed turn is not on this computer yet/)]);
    setRunnerLastTurnCheck(async () => { throw new Error('not connected'); });
    expect(await waitForParentTurn('s-1')).toEqual([expect.stringMatching(/may start from an earlier one: not connected/)]);
    setRunnerLastTurnCheck(null);
  });

  it('puts the start, the note and every warning in the summary', () => {
    const summary = summarizeRunnerStart(
      { sha: 'a'.repeat(40), branch: 'feature/x', subject: 'Tip', from: 'branch', warnings: ['dirty'] },
      'runner/x-1234', ['offline'],
    );
    expect(summary).toMatchObject({ sessionBranch: 'runner/x-1234', startsAt: 'a'.repeat(40), startBranch: 'feature/x', warnings: ['dirty', 'offline'] });
    expect(summary.note).toContain('git push origin HEAD:feature/x');
  });
});
