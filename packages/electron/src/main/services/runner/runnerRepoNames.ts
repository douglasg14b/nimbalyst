/**
 * Names for the repositories runners report. A runner knows a repo only by its
 * root commit (RunnerGit.repoId), so the name comes from the projects opened on
 * this computer: the `owner/repo` of the origin, else the project's folder name.
 *
 * A label, not an identity: a fork shares its root commit with its upstream, and
 * the most recently opened project gives the name.
 */

import * as path from 'path';

/** A project whose id could not be read (no commits yet, folder unmounted) is tried again after this long. */
const FAILED_RETRY_MS = 5 * 60_000;

export interface RunnerRepoNamesDeps {
  /** Project paths, most recently opened first. */
  projects: () => string[];
  /** RunnerGit.repoId; rejects for a folder that is not a git repo with commits. */
  repoId: (projectPath: string) => Promise<string>;
  /** `owner/repo` of the project's origin; null without one. */
  remoteName: (projectPath: string) => Promise<string | null>;
  now?: () => number;
}

export class RunnerRepoNames {
  /** Project path -> its repo id, null when it could not be read. Reading one walks the repo's history, so it is kept. */
  private readonly ids = new Map<string, { id: Promise<string | null>; at: number }>();

  constructor(private readonly deps: RunnerRepoNamesDeps) {}

  /** The names of the given repo ids; ids of repos not opened on this computer are left out. */
  async resolve(repoIds: string[]): Promise<Record<string, string>> {
    const missing = new Set(repoIds);
    const names: Record<string, string> = {};
    // One at a time: the list of recent projects has no limit.
    for (const projectPath of this.deps.projects()) {
      if (missing.size === 0) break;
      const id = await this.idOf(projectPath);
      if (!id || !missing.delete(id)) continue;
      names[id] = (await this.deps.remoteName(projectPath)) ?? path.basename(projectPath);
    }
    return names;
  }

  private async idOf(projectPath: string): Promise<string | null> {
    const now = (this.deps.now ?? Date.now)();
    const known = this.ids.get(projectPath);
    if (known && ((await known.id) || now - known.at < FAILED_RETRY_MS)) return known.id;
    const id = this.deps.repoId(projectPath).catch(() => null);
    this.ids.set(projectPath, { id, at: now });
    return id;
  }
}
