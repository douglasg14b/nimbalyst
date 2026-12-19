import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prepareShellContentBaseline, SHELL_BASELINE_CAPTURE_MS, type ShellContentBaseline } from './ShellContentBaseline';
import { contentFingerprint } from '../../file/knownFileWrites';
import { isObservableWorkspaceDirectory } from '../../file/WorkspaceEventBus';

export interface CheckoutCandidate { filePath: string; fingerprint: string | null }
export interface ShellCheckoutBaseline {
  defer(filePath: string): Promise<boolean>;
  finish(candidates: CheckoutCandidate[]): Promise<Map<string, 'edit' | 'initialization' | 'unchanged'>>;
  /**
   * Content at capture time: exact for a file tracked and clean then; for a
   * dirty file, the entry of `observed` whose fingerprint matches. Undefined otherwise.
   */
  baselineContent?(filePath: string, observed?: readonly string[]): Promise<string | undefined>;
  /** Observable worktree roots snapshotted (`reused` of them from an earlier capture), out of the repository's inventory. Diagnostics only. */
  roots?: { snapshotted: number; inventory: number; reused: number };
}

/**
 * What one workspace subscription keeps between captures, so consecutive
 * commands reuse what has not changed (#2198). `ShellFileAttribution` owns it
 * and answers the event and watcher-health questions; this module fills in the
 * inventory and the per-root snapshots.
 */
export interface ShellSnapshotCache {
  inventory?: { roots: Set<string>; common: string; stamp: number };
  /** Per canonical root: its content snapshot and the `watch` mark taken just before capture. */
  readonly roots: Map<string, { content: ShellContentBaseline; mark: number }>;
  /** Starts recording events under `root` (in the watcher's path form); undefined while the watcher is unhealthy. */
  watch(root: string): number | undefined;
  /** True when the watcher stayed healthy and delivered nothing under `root` after `mark`. */
  unchangedSince(root: string, mark: number): boolean;
}

let gitLaunches = 0;
/** Git processes this module has launched since start. The `[ShellHook]` log reports per-snapshot deltas. */
export function shellBaselineGitLaunches(): number {
  return gitLaunches;
}

async function git(cwd: string, args: string[], deadline = Date.now() + SHELL_BASELINE_CAPTURE_MS): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`git ${args[0]}: baseline budget exhausted`);
    gitLaunches++;
    // Reserve half the remaining budget for one retry, without extending the
    // shared capture deadline across sequential or parallel Git queries.
    const timeout = Math.max(1, Math.floor(remaining / (attempt === 0 ? 2 : 1)));
    try {
      return await new Promise<string>((resolve, reject) => {
        // Read-only queries must not refresh `.git/index`, which the ref watcher treats as a repository change.
        execFile('git', ['--no-optional-locks', '-C', cwd, ...args], { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
          (error, stdout) => error ? reject(error) : resolve(stdout));
      });
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      const timedOut = failure.code === 'ETIMEDOUT' || (failure.killed && failure.signal === 'SIGTERM');
      if (!timedOut) throw error;
      if (attempt === 0 && Date.now() < deadline) continue;
      throw new Error(`git ${args[0]} timed out (${attempt + 1} attempts): ${failure.message}`);
    }
  }
}
function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** Changes when a linked worktree is added or removed: one stat, no process. */
async function worktreesStamp(common: string): Promise<number> {
  try { return (await fs.stat(path.join(common, 'worktrees'))).mtimeMs; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return -1; throw error; }
}

const OBJECT_ID = /^[0-9a-f]{40,64}$/;
/**
 * The checkout's HEAD revision from Git's files, without launching Git.
 * Undefined when it cannot be resolved (unborn branch, reftable, symbolic
 * loose ref): the caller then re-captures.
 */
async function readHeadRevision(root: string): Promise<string | undefined> {
  let gitDir = path.join(root, '.git');
  if ((await fs.lstat(gitDir)).isFile()) {
    const pointer = (await fs.readFile(gitDir, 'utf8')).match(/^gitdir: (.+)$/m)?.[1]?.trim();
    if (!pointer) return undefined;
    gitDir = path.resolve(root, pointer);
  }
  const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
  const ref = head.match(/^ref: (.+)$/)?.[1];
  if (!ref) return OBJECT_ID.test(head) ? head : undefined;
  // A linked worktree keeps branch refs and packed-refs in the common directory.
  const commonDir = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').then(value => path.resolve(gitDir, value.trim()), () => gitDir);
  for (const dir of new Set([gitDir, commonDir])) {
    const loose = await fs.readFile(path.join(dir, ref), 'utf8').then(value => value.trim(), () => undefined);
    if (loose !== undefined) return OBJECT_ID.test(loose) ? loose : undefined;
  }
  const packed = await fs.readFile(path.join(commonDir, 'packed-refs'), 'utf8').catch(() => '');
  const revision = packed.split('\n').find(line => line.endsWith(' ' + ref))?.split(' ')[0];
  return revision && OBJECT_ID.test(revision) ? revision : undefined;
}

/**
 * Per-tool inventory; Git supplies repository identity, never session ownership.
 * With a `cache`, the inventory and each unchanged root's snapshot carry over
 * from the previous capture, so a command after one that changed nothing launches no Git.
 */
export async function prepareShellCheckoutBaseline(workspace: string, cache?: ShellSnapshotCache): Promise<ShellCheckoutBaseline | undefined> {
  const deadline = Date.now() + SHELL_BASELINE_CAPTURE_MS;
  const captureGit = (cwd: string, args: string[]) => git(cwd, args, deadline);
  let inventory = cache?.inventory;
  if (inventory && await worktreesStamp(inventory.common) !== inventory.stamp) inventory = undefined;
  if (!inventory) {
    let commonDir: string;
    try { commonDir = await captureGit(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir']); }
    catch (error) {
      // execFile's error message includes stderr. Other failures must not invent a baseline.
      if (String(error).includes('not a git repository')) return undefined;
      throw error;
    }
    const common = await fs.realpath(commonDir.trim());
    // Stamped before listing, so a worktree added in between refreshes next time.
    const stamp = await worktreesStamp(common);
    const listed = (await captureGit(workspace, ['worktree', 'list', '--porcelain', '-z']))
      .split('\0').filter(s => s.startsWith('worktree ')).map(s => path.resolve(s.slice(9)));
    if (listed.length > 256) throw new Error('Worktree inventory exceeds tracking capacity');
    const roots = new Set(await Promise.all(listed.map(async root => {
      try { return await fs.realpath(root); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root; throw error; }
    })));
    inventory = { roots, common, stamp };
    if (cache) {
      cache.inventory = inventory;
      for (const root of cache.roots.keys()) if (!roots.has(root)) cache.roots.delete(root);
    }
  }
  const { roots: knownRoots, common } = inventory;
  const canonicalWorkspace = await fs.realpath(workspace);
  const content = new Map<string, ShellContentBaseline>();
  let reused = 0;
  // Only roots whose files the workspace watcher delivers: no attribution path
  // ever reads a snapshot of a root it cannot observe (#2198).
  const observable = [...knownRoots].filter(root => inside(canonicalWorkspace, root) && isObservableWorkspaceDirectory(canonicalWorkspace, root));
  await Promise.all(observable.map(async root => {
    // Events arrive in the watcher's form of the path, not the canonical one.
    const observed = path.join(workspace, path.relative(canonicalWorkspace, root));
    const cached = cache?.roots.get(root);
    if (cache && cached && cache.unchangedSince(observed, cached.mark) && cached.content.revision !== undefined
      && await readHeadRevision(root).catch(() => undefined) === cached.content.revision) {
      content.set(root, cached.content);
      reused++;
      return;
    }
    cache?.roots.delete(root);
    const mark = cache?.watch(observed);
    const captured = await prepareShellContentBaseline(root, captureGit, git);
    content.set(root, captured);
    if (cache && mark !== undefined) cache.roots.set(root, { content: captured, mark });
  }));
  const directories = new Map<string, Promise<string | undefined>>();
  const initial = new Map<string, Promise<string | undefined>>();
  const staged = new Map<string, string>();
  const known = new Map<string, Promise<boolean>>();

  const findRoot = (dir: string): Promise<string | undefined> => {
    const cached = directories.get(dir);
    if (cached) return cached;
    if (!inside(workspace, dir)) return Promise.resolve(undefined);
    if (directories.size >= 16_384) throw new Error('Repository discovery exceeds tracking capacity');
    const promise = (async () => {
      try { await fs.lstat(path.join(dir, '.git')); return dir; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      return dir === workspace ? undefined : findRoot(path.dirname(dir));
    })();
    directories.set(dir, promise);
    return promise;
  };
  const initialRevision = (root: string): Promise<string | undefined> => {
    let pending = initial.get(root);
    if (!pending) {
      pending = (async () => {
        const rootCommon = await fs.realpath((await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
        if (rootCommon !== common) return undefined;
        // The first worktree HEAD reflog entry preserves the checkout revision even
        // when the creating command edits AND commits before watcher delivery.
        const logPath = (await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'])).trim();
        const file = await fs.open(logPath, 'r');
        try {
          const buffer = Buffer.alloc(4096);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          const revision = buffer.subarray(0, bytesRead).toString().match(/^[0-9a-f]{40,64} ([0-9a-f]{40,64}) /)?.[1];
          if (!revision || /^0+$/.test(revision)) throw new Error('Missing worktree initialization revision');
          return revision;
        } finally { await file.close(); }
      })();
      initial.set(root, pending);
    }
    return pending;
  };
  return {
    roots: { snapshotted: content.size, inventory: knownRoots.size, reused },
    async defer(filePath) {
      const root = await findRoot(path.dirname(filePath));
      if (!root) return false;
      let existing = known.get(root);
      if (!existing) { existing = fs.realpath(root).then(value => knownRoots.has(value)); known.set(root, existing); }
      if (await existing) {
        const canonical = await fs.realpath(root);
        if (!content.has(canonical)) return false;
        staged.set(filePath, root);
        return true;
      }
      const revision = await initialRevision(root);
      if (!revision) return false; // An unrelated nested repository is not a new worktree.
      // A worktree the cached inventory lacks: list again on the next capture.
      if (cache?.inventory === inventory) cache.inventory = undefined;
      staged.set(filePath, root);
      return true;
    },
    async baselineContent(filePath, observed) {
      const root = staged.get(filePath) ?? await findRoot(path.dirname(filePath));
      if (!root) return undefined;
      const existing = content.get(await fs.realpath(root));
      if (!existing) return undefined;
      return existing.baselineContent(path.relative(root, filePath).split(path.sep).join('/'), observed);
    },
    async finish(candidates) {
      const result = new Map<string, 'edit' | 'initialization' | 'unchanged'>();
      for (const root of new Set(candidates.map(c => staged.get(c.filePath)).filter((r): r is string => !!r))) {
        const existing = content.get(await fs.realpath(root));
        if (existing) {
          for (const [file, outcome] of await existing(candidates.filter(c => staged.get(c.filePath) === root), root)) result.set(file, outcome);
          continue;
        }
        const revision = await initialRevision(root);
        if (!revision) throw new Error('Lost worktree initialization revision');
        const [tree, diff] = await Promise.all([
          git(root, ['ls-tree', '-r', '--name-only', '-z', revision]),
          git(root, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', revision, '--']),
        ]);
        const tracked = new Set(tree.split('\0').filter(Boolean)), changed = new Set(diff.split('\0').filter(Boolean));
        if (tracked.size > 100_000) throw new Error('Checkout tree exceeds tracking capacity');
        for (const candidate of candidates) {
          if (staged.get(candidate.filePath) !== root) continue;
          let fingerprint: string | null;
          try { fingerprint = contentFingerprint(await fs.readFile(candidate.filePath)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            fingerprint = null;
          }
          // A competing or late write is not evidence for the original tool.
          if (fingerprint !== candidate.fingerprint) continue;
          const relative = path.relative(root, candidate.filePath).split(path.sep).join('/');
          result.set(candidate.filePath, tracked.has(relative) && !changed.has(relative) ? 'initialization' : 'edit');
        }
      }
      return result;
    },
  };
}
