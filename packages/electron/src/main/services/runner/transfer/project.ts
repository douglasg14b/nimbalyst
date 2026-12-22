/**
 * The project's commits: to the runner's store before a turn, and the session's
 * branch and checkpoint back after it.
 */
import * as fs from 'fs';
import { pipeline } from 'stream/promises';
import type { RunnerLog } from '../RunnerService';
import { runnerRefs, type RunnerGit } from '../runnerGit';
import type { RunnerSyncState } from '../runnerMetadata';
import type { TransferChannel } from './channel';
import type { TransferTarget } from './index';

export interface Tip {
  ref: string;
  sha: string;
}

/** A project on this computer and the runner its commits go to. `sessionId` only names the channel for a send. */
export interface ProjectTarget extends TransferTarget {
  repoCwd: string;
  repoId: string;
}

export interface CollectedCommits {
  branchSha?: string;
  checkpointSha?: string;
  /** The branch head on the runner as fetched, even when git kept the local branch where it was. */
  runnerBranchHead?: string;
  uncommitted: boolean;
}

export interface ProjectTransferDeps {
  channel: TransferChannel;
  git: RunnerGit;
  tempFile: (sessionId: string, name: string) => string;
  log: RunnerLog;
}

export class ProjectTransfer {
  /** The last send queued per runner and repo; never rejects. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: ProjectTransferDeps) {}

  /**
   * Bundle the tips the runner's store lacks, minus the history it already has
   * (`tip ^have`), and send them with git.push.
   *
   * Sends to one runner and repo run one at a time: sessions started together
   * would otherwise each upload the same history. A later send asks the runner
   * after the earlier one finished, so it sends only what is still missing.
   */
  send(target: ProjectTarget, tips: Tip[]): Promise<void> {
    const key = `${target.runnerId}\n${target.repoId}`;
    const run = (this.queues.get(key) ?? Promise.resolve()).then(() => this.sendNow(target, tips));
    const tail = run.catch(() => {}); // a failed send must not fail the ones queued behind it
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  private async sendNow({ client, runnerId, sessionId, repoCwd, repoId }: ProjectTarget, tips: Tip[]): Promise<void> {
    const { git } = this.deps;
    const probes = [...new Set((await Promise.all(tips.map((tip) => git.probeCommits(repoCwd, tip.sha)))).flat())];
    const { missing } = await client.rpc(runnerId, 'git.mirrorHas', { repoId, shas: probes });
    const missingSet = new Set(missing);
    const send = tips.filter((tip) => missingSet.has(tip.sha));
    if (send.length === 0) return;
    const present = probes.filter((sha) => !missingSet.has(sha));
    const file = this.deps.tempFile(sessionId, 'push.bundle');
    try {
      if (!await git.createBundle(repoCwd, file, send.map((tip) => tip.ref), present)) return;
      this.deps.log.info(`[runner] ${sessionId}: sending ${send.map((t) => t.ref).join(', ')} to runner ${runnerId}`);
      await this.deps.channel.run({ client, runnerId, sessionId, op: 'git.push', opArgs: { repoId }, input: () => fs.createReadStream(file) });
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** git.export: fetch the session branch and its checkpoint into the project. */
  async collect({ client, runnerId, sessionId, repoCwd, repoId }: ProjectTarget, sync: RunnerSyncState & { branch: string }): Promise<CollectedCommits> {
    const { git, log } = this.deps;
    const { branch } = sync;
    const since = [...new Set([sync.baseSha, sync.branchSha, sync.checkpointSha].filter((s): s is string => !!s))];
    const file = this.deps.tempFile(sessionId, 'export.bundle');
    try {
      await this.deps.channel.run({
        client, runnerId, sessionId, op: 'git.export', opArgs: { repoId, since },
        consume: (stdout) => pipeline(stdout, fs.createWriteStream(file)),
      });
      // The runner sends nothing when this desktop already has everything, and
      // git may leave out a ref whose tip is in `since`; that tip is the one we hold.
      const heads = fs.statSync(file).size > 0 ? await git.bundleHeads(repoCwd, file) : [];
      const checkpointRef = runnerRefs.checkpoint(sessionId);
      const branchRef = runnerRefs.branch(branch);
      const checkpoint = heads.find((h) => h.ref === checkpointRef);
      const branchHead = heads.find((h) => h.ref === branchRef);
      const checkpointSpec = checkpoint ? [`${checkpointRef}:${checkpointRef}`] : [];
      let branchMoved = false;
      if (branchHead) {
        try {
          await git.fetchBundle(repoCwd, file, [...checkpointSpec, `${branchRef}:${branchRef}`]);
          branchMoved = true;
        } catch (error) {
          // Git refuses to move a branch checked out locally. The checkpoint's
          // parent chain still carries the runner's commits, so keep going.
          log.warn(`[runner] session ${sessionId}: ${branch} was not moved (${(error as Error).message}); fetched the checkpoint only`);
          if (checkpointSpec.length > 0) await git.fetchBundle(repoCwd, file, checkpointSpec);
        }
      } else if (checkpointSpec.length > 0) {
        await git.fetchBundle(repoCwd, file, checkpointSpec);
      }
      // Nothing new is "no change": the turn is still confirmed, with the checkpoint we hold (if any).
      const checkpointSha = checkpoint?.sha ?? sync.checkpointSha;
      const branchSha = branchHead && branchMoved ? branchHead.sha : sync.branchSha;
      // The session branch is visible from the first turn, at its base until the agent commits.
      if (!(await git.resolveRef(repoCwd, branchRef)) && sync.baseSha) await git.updateRef(repoCwd, branchRef, branchSha ?? sync.baseSha);
      return {
        branchSha,
        checkpointSha,
        runnerBranchHead: branchHead?.sha ?? sync.branchSha,
        uncommitted: checkpointSha ? await git.checkpointHasChanges(repoCwd, checkpointSha) : false,
      };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
}
