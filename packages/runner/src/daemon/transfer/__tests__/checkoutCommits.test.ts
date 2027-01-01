// @vitest-environment node
// What one session on a runner hands to another without a desktop: its commits and
// Claude's config. The real scripts on folders in place of containers and volumes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeLocalDocker } from '../../__tests__/localDocker.ts';
import { runCommand } from '../../command.ts';
import { CONFIG_VOLUME } from '../../containers.ts';
import { ConfigStore, RepoStore } from '../store.ts';
import { CheckoutCommits } from '../workspace.ts';

const REPO = 'a'.repeat(40);
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=A', '-c', 'user.email=a@example.invalid', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

describe.skipIf(process.platform === 'win32')('what a session hands to another on its runner', () => {
  let dir: string;
  let opts: { run: typeof runCommand; docker: string; helperImage: () => Promise<string> };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nim-commits-'));
    opts = { run: runCommand, docker: writeLocalDocker(dir), helperImage: async () => 'image' };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const commit = (ws: string, file: string) => {
    writeFileSync(join(ws, file), file);
    git(ws, 'add', file);
    git(ws, 'commit', '-q', '-m', file);
    return git(ws, 'rev-parse', 'HEAD');
  };

  it('is the commit it is at, there and back, however little of the history the checkout has', async () => {
    const source = join(dir, 'source');
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    commit(source, 'one');
    commit(source, 'two');
    const store = join(dir, 'nim-mirrors', `${REPO}.git`);
    git(dir, 'clone', '-q', '--bare', source, store);
    const parent = join(dir, 'ws-parent');
    const child = join(dir, 'ws-child');
    git(dir, 'clone', '-q', '--depth', '1', `file://${store}`, parent);
    git(dir, 'clone', '-q', store, child);

    const commits = new CheckoutCommits({ ...opts, repos: new RepoStore(opts) });
    const at = (name: string) => ({ hostId: name, workspaceDir: `/workspaces/${name}` });

    // Nothing new: the store has the commit already.
    const start = git(parent, 'rev-parse', 'HEAD');
    expect(await commits.put(at('parent'), 'parent', REPO, 'runner/first')).toEqual({ commit: start, uncommitted: 0 });
    expect(git(store, 'rev-parse', 'refs/heads/runner/first')).toBe(start);

    const made = commit(parent, 'three');
    writeFileSync(join(parent, 'loose'), '');
    expect(await commits.put(at('parent'), 'parent', REPO, 'runner/child')).toEqual({ commit: made, uncommitted: 1 });
    expect(git(store, 'rev-parse', 'refs/heads/runner/child')).toBe(made);

    await commits.fetch(at('child'), REPO, 'runner/child');
    git(child, 'checkout', '-q', '-B', 'runner/child', 'nimbalyst/runner/child');
    const answer = commit(child, 'four');
    await commits.put(at('child'), 'child', REPO, 'runner/child');
    await commits.fetch(at('parent'), REPO, 'runner/child');
    expect(git(parent, 'rev-parse', 'refs/remotes/nimbalyst/runner/child')).toBe(answer);
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(made);

    await expect(commits.fetch(at('parent'), REPO, 'runner/none')).rejects.toThrow(/runner\/none/);
    git(dir, 'init', '-q', join(dir, 'ws-empty'));
    await expect(commits.put(at('empty'), 'empty', REPO, 'runner/x')).rejects.toThrow('the workspace has no commit');
  });

  it("is Claude's config, with the memory of the project", async () => {
    const work = join(dir, 'config-work');
    for (const [file, text] of [['config/settings.json', '{}'], ['memory/proj/MEMORY.md', 'mine'], ['memory/other/MEMORY.md', 'theirs']]) {
      mkdirSync(join(work, file, '..'), { recursive: true });
      writeFileSync(join(work, file), text);
    }
    git(work, 'init', '-q');
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'config');
    const version = git(work, 'rev-parse', 'HEAD');
    git(dir, 'clone', '-q', '--bare', work, join(dir, CONFIG_VOLUME, 'desk.git'));

    const read = async (memoryKey?: string) => {
      const out = mkdtempSync(join(dir, 'out-'));
      const io = { stdout: new PassThrough().resume(), stderr: new PassThrough().resume(), signal: AbortSignal.timeout(20_000) };
      const code = await new ConfigStore(opts).read({ storeId: 'desk', commit: version, ...(memoryKey ? { memoryKey } : {}) }, io, async (tar) => {
        const chunks: Buffer[] = [];
        for await (const chunk of tar) chunks.push(chunk as Buffer);
        execFileSync('tar', ['-x', '-C', out], { input: Buffer.concat(chunks) });
        return 0;
      });
      expect(code).toBe(0);
      return out;
    };
    const own = await read('proj');
    expect(readFileSync(join(own, 'settings.json'), 'utf8')).toBe('{}');
    expect(readFileSync(join(own, 'memory/MEMORY.md'), 'utf8')).toBe('mine');
    expect(existsSync(join(await read(), 'memory'))).toBe(false);
  });
});
