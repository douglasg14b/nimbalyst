/**
 * The project's commits: to the runner's store before a turn, and the session's
 * branch and checkpoint back after it.
 */
import * as fs from 'fs';
import { pipeline } from 'stream/promises';
import type { RunnerLog } from '../RunnerService';
import { runnerRefs, type RunnerGit } from '../runnerGit';
import type { RunnerSyncState } from '../runnerMetadata';
import { formatBytes, type TransferChannel } from './channel';
import type { TransferTarget } from './index';
import { KeyedQueue } from './queue';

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
  /** Tells the user what a slow send is about, one line each. */
  report?: (text: string) => void;
}

/** An upload above this is worth telling the user about. */
const LARGE_UPLOAD_BYTES = 5 * 1024 * 1024;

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
      await this.deps.channel.run({ ...target, op: 'git.push', opArgs: { repoId }, input: () => fs.createReadStream(file) });
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Has the runner fetch what was pushed of these tips. A failure is an answer, not an error: the upload is the fallback. */
  private async fetchFromGithub(target: ProjectTarget, missing: Tip[]): Promise<{ /** Asked for, not necessarily there. */ shas: string[]; error?: string }> {
    const { github, repoCwd, repoId, sessionId, runnerId } = target;
    if (!github || target.transferVersion < 1) return { shas: [] };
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
