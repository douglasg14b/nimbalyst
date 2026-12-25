/**
 * The project's commits: to the runner's store before a turn, and the session's
 * branch and checkpoint back into the project from its save.
 */
import * as fs from 'fs';
import type { SaveManifest } from '@nimbalyst/runner/protocol';
import type { RunnerLog } from '../RunnerService';
import { runnerRefs, type RunnerGit } from '../runnerGit';
import type { RunnerSyncState } from '../runnerMetadata';
import { formatBytes, type TransferChannel } from './channel';
import type { TransferTarget } from './index';
import { KeyedQueue } from './queue';
import { LARGE_UPLOAD_BYTES, type FileUpload } from './resume';

export interface Tip {
  ref: string;
  sha: string;
}

/** A project on this computer and the runner its commits go to. `sessionId` only names the channel for a send. */
export interface ProjectTarget extends TransferTarget {
  repoCwd: string;
  repoId: string;
  /** Where the runner can get the project's pushed commits itself. Absent for a project that is not on GitHub. */
  github?: { url: string; token: string | null };
}

export interface CollectedCommits {
  branchSha?: string;
  checkpointSha?: string;
  /** The branch head on the runner, even when git kept the local branch where it was. */
  runnerBranchHead?: string;
  uncommitted: boolean;
}

export interface ProjectTransferDeps {
  channel: TransferChannel;
  uploads: FileUpload;
  git: RunnerGit;
  tempFile: (sessionId: string, name: string) => string;
  log: RunnerLog;
}

export class ProjectTransfer {
  private readonly sends = new KeyedQueue();

  constructor(private readonly deps: ProjectTransferDeps) {}

  /**
   * The runner's store has the tips afterwards. What it lacks it gets from
   * GitHub, as far as it was pushed; the rest is bundled here without the
   * history the runner has by then (`tip ^have`). When GitHub does not work out,
   * everything it lacks comes from here.
   *
   * Sends to one runner and repo run one at a time: sessions started together
   * would otherwise each upload the same history. A later send asks the runner
   * after the earlier one finished, so it sends only what is still missing.
   */
  send(target: ProjectTarget, tips: Tip[]): Promise<void> {
    return this.sends.run(`${target.runnerId}\n${target.repoId}`, () => this.sendNow(target, tips));
  }

  private async sendNow(target: ProjectTarget, tips: Tip[]): Promise<void> {
    const { client, runnerId, sessionId, repoCwd, repoId, report } = target;
    const { git, log } = this.deps;
    const probes = new Set((await Promise.all(tips.map((tip) => git.probeCommits(repoCwd, tip.sha)))).flat());
    const ask = async () => {
      const missing = new Set((await client.rpc(runnerId, 'git.mirrorHas', { repoId, shas: [...probes] })).missing);
      return { missing: tips.filter((tip) => missing.has(tip.sha)), present: [...probes].filter((sha) => !missing.has(sha)) };
    };
    let state = await ask();
    if (state.missing.length === 0) return;

    const fetched = await this.fetchFromGithub(target, state.missing);
    if (fetched.shas.length > 0) {
      // After a failure too: the runner may have finished a fetch this computer lost sight of.
      for (const sha of fetched.shas) probes.add(sha);
      state = await ask();
      if (state.missing.length === 0) return;
    }

    const file = this.deps.tempFile(sessionId, 'push.bundle');
    try {
      if (!await git.createBundle(repoCwd, file, state.missing.map((tip) => tip.ref), state.present)) return;
      const { size } = fs.statSync(file);
      log.info(`[runner] ${sessionId}: sending ${state.missing.map((t) => t.ref).join(', ')} to runner ${runnerId} (${formatBytes(size)})`);
      if (size > LARGE_UPLOAD_BYTES) {
        report?.(`${fetched.error ? `The runner could not fetch this project from GitHub (${fetched.error}). ` : ''}Uploading ${formatBytes(size)} of its history from this computer.`);
      }
      await this.deps.uploads.run({ client, runnerId, sessionId, report, op: 'git.push', opArgs: { repoId } }, file);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Has the runner fetch what was pushed of these tips. A failure is an answer, not an error: the upload is the fallback. */
  private async fetchFromGithub(target: ProjectTarget, missing: Tip[]): Promise<{ /** Asked for, not necessarily there. */ shas: string[]; error?: string }> {
    const { github, repoCwd, repoId, sessionId, runnerId } = target;
    if (!github) return { shas: [] };
    let shas: string[] = [];
    try {
      shas = await this.deps.git.pushedCommits(repoCwd, missing.map((tip) => tip.sha));
      if (shas.length === 0) return { shas };
      await this.deps.channel.run({
        ...target, op: 'repo.fetch', opArgs: { repoId, url: github.url, shas, tips: missing },
        env: github.token ? { GH_TOKEN: github.token } : {},
      });
      return { shas };
    } catch (error) {
      const reason = (error as Error).message;
      this.deps.log.warn(`[runner] ${sessionId}: runner ${runnerId} could not fetch from ${github.url}; sending from here instead: ${reason}`);
      return { shas, error: reason };
    }
  }

  /**
   * Brings the session branch and its checkpoint into the project from a save's
   * bundle, or without one when this computer had all of it. Doing it again
   * changes nothing.
   */
  async receive(
    { sessionId, repoCwd }: ProjectTarget, sync: RunnerSyncState & { branch: string }, manifest: SaveManifest, bundle: string | null,
  ): Promise<CollectedCommits> {
    const { git, log } = this.deps;
    const { branch } = sync;
    const checkpointRef = runnerRefs.checkpoint(sessionId);
    const branchRef = runnerRefs.branch(branch);
    const heads = bundle ? await git.bundleHeads(repoCwd, bundle) : [];
    const checkpointSpec = heads.some((h) => h.ref === checkpointRef) ? [`${checkpointRef}:${checkpointRef}`] : [];
    const branchSpec = heads.some((h) => h.ref === branchRef) ? [`${branchRef}:${branchRef}`] : [];
    // Git refuses to move a branch checked out locally. The checkpoint's parent
    // chain still carries the runner's commits, so keep going.
    const notMoved = (error: unknown) => log.warn(`[runner] session ${sessionId}: ${branch} was not moved: ${(error as Error).message}`);
    let branchMoved = false;
    if (bundle && branchSpec.length > 0) {
      try {
        await git.fetchBundle(repoCwd, bundle, [...checkpointSpec, ...branchSpec]);
        branchMoved = true;
      } catch (error) {
        notMoved(error);
        if (checkpointSpec.length > 0) await git.fetchBundle(repoCwd, bundle, checkpointSpec);
      }
    } else if (bundle && checkpointSpec.length > 0) {
      await git.fetchBundle(repoCwd, bundle, checkpointSpec);
    }
    // The runner deletes the save once this is confirmed, so all it stands for must be here.
    for (const sha of [manifest.branchSha, manifest.checkpointSha]) {
      if (sha && !(await git.resolveRef(repoCwd, sha))) throw new Error(`the save builds on commit ${sha}, which this project does not have`);
    }
    // Git leaves a ref out of the bundle when this computer has its commit.
    if (manifest.checkpointSha && checkpointSpec.length === 0) await git.updateRef(repoCwd, checkpointRef, manifest.checkpointSha);
    // A branch the runner did not move stays where the user has it.
    if (manifest.branchSha && branchSpec.length === 0 && manifest.branchSha !== sync.branchSha) {
      branchMoved = await git.moveBranch(repoCwd, branch, manifest.branchSha).then(() => true, (error) => (notMoved(error), false));
    }
    const checkpointSha = manifest.checkpointSha ?? sync.checkpointSha;
    const branchSha = branchMoved ? manifest.branchSha : sync.branchSha;
    // The session branch is visible from the first turn, at its base until the agent commits.
    if (!(await git.resolveRef(repoCwd, branchRef)) && sync.baseSha) await git.updateRef(repoCwd, branchRef, branchSha ?? sync.baseSha);
    return {
      branchSha,
      checkpointSha,
      runnerBranchHead: manifest.branchSha ?? sync.branchSha,
      uncommitted: checkpointSha ? await git.checkpointHasChanges(repoCwd, checkpointSha) : false,
    };
  }
}
