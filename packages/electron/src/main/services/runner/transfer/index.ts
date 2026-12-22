/**
 * The desktop's side of the transfer system: everything that moves between this
 * computer and a runner goes through here. RunnerService decides when something
 * moves; this decides how, so that as little as possible crosses the link.
 * See packages/runner/docs/TRANSFER.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { text } from 'stream/consumers';
import type { ConfigCopy } from '../claudeConfig/collect';
import { buildClaudeConfigTar } from '../claudeConfig/tar';
import type { RunnerControlPort, RunnerLog } from '../RunnerService';
import { runnerRefs, type RunnerGit } from '../runnerGit';
import type { KitReceipt, RunnerKitStore } from '../runnerKitStore';
import type { RunnerSyncState } from '../runnerMetadata';
import { TransferChannel } from './channel';
import { ConfigTransfer } from './config';
import { ProjectTransfer, type CollectedCommits, type ProjectTarget, type Tip } from './project';

/** The runner session a transfer is for. */
export interface TransferTarget {
  client: RunnerControlPort;
  runnerId: string;
  sessionId: string;
  /** What the runner supports (TRANSFER_VERSION); 0 for one from before content travelled as commits. */
  transferVersion: number;
}

export interface Collected extends CollectedCommits {
  /** Bytes of the conversation as received. */
  conversationBytes: number;
}

export interface RunnerTransferDeps {
  git: RunnerGit;
  kits: RunnerKitStore;
  /** Where this computer keeps what it last sent of the Claude config. */
  configDir: () => string;
  /** Scratch directory for bundles. */
  tempDir: () => string;
  log: RunnerLog;
  timeoutMs?: number;
}

export class RunnerTransfer {
  private readonly channel: TransferChannel;
  private readonly project: ProjectTransfer;
  private readonly config: ConfigTransfer;

  constructor(private readonly deps: RunnerTransferDeps) {
    const { git, log } = deps;
    const tempFile = (sessionId: string, name: string) => this.tempFile(sessionId, name);
    this.channel = new TransferChannel({ log, timeoutMs: deps.timeoutMs });
    this.project = new ProjectTransfer({ channel: this.channel, git, log, tempFile });
    this.config = new ConfigTransfer({ channel: this.channel, dir: deps.configDir, tempFile });
  }

  /** The TRANSFER_VERSION the runner reported; 0 when it, or the control server, is from before there was one. */
  async versionOf(client: RunnerControlPort, runnerId: string): Promise<number> {
    return (await client.listRunners()).find((runner) => runner.runnerId === runnerId)?.transferVersion ?? 0;
  }

  /**
   * Before a turn: the runner has the commits this session starts from. That is
   * its base and, after a rebuild-worthy eviction, the session branch and
   * checkpoint as last fetched.
   */
  async sendProject(target: ProjectTarget, repo: { baseSha: string; branch: string }): Promise<void> {
    const { git } = this.deps;
    const tips: Tip[] = [{ ref: runnerRefs.base(target.sessionId), sha: repo.baseSha }];
    for (const ref of [runnerRefs.branch(repo.branch), runnerRefs.checkpoint(target.sessionId)]) {
      const sha = await git.resolveRef(target.repoCwd, ref);
      if (sha) tips.push({ ref, sha });
    }
    await this.project.send(target, tips);
  }

  /** The runner has this commit, for work that needs no session (prebuilt environments). */
  async sendCommit(target: ProjectTarget, tip: Tip): Promise<void> {
    await this.project.send(target, [tip]);
  }

  /** Before a turn: the session has this copy of the user's Claude config. Resolves with the runner's report line. */
  async sendConfig(target: TransferTarget, copy: ConfigCopy): Promise<string> {
    if (target.transferVersion >= 1) return this.config.send(target, copy);
    const { client, runnerId, sessionId } = target;
    const tar = await buildClaudeConfigTar(copy.scan, copy.configDir);
    let report = '';
    await this.channel.run({
      client, runnerId, sessionId, op: 'config.import',
      input: () => Readable.from([tar]),
      consume: async (stdout) => { report = await text(stdout); },
    });
    return report;
  }

  hasConversation(sessionId: string): boolean {
    return this.deps.kits.has(sessionId);
  }

  /** After the runner rebuilt the session: its conversation as last saved here. */
  async restoreConversation(target: TransferTarget): Promise<void> {
    await this.channel.run({ ...target, op: 'kit.import', input: () => this.deps.kits.openRead(target.sessionId) });
  }

  /**
   * After a turn: the conversation and the session's commits, both saved here
   * before this resolves. A failure of either leaves the saved conversation as
   * it was, so the runner must not be told it can drop the session.
   */
  async collect(target: ProjectTarget, sync: RunnerSyncState): Promise<Collected> {
    const { client, runnerId, sessionId } = target;
    const { branch } = sync;
    if (!branch) throw new Error('no session branch recorded');
    const received: { kit?: KitReceipt } = {};
    try {
      await this.channel.run({
        client, runnerId, sessionId, op: 'kit.export',
        consume: async (stdout) => {
          received.kit?.discard(); // a re-run replaces an earlier attempt's partial kit
          received.kit = await this.deps.kits.receive(sessionId, stdout);
        },
      });
      if (!received.kit) throw new Error('kit.export produced no kit');
      const commits = await this.project.collect(target, { ...sync, branch });
      received.kit.commit();
      return { ...commits, conversationBytes: received.kit.bytes };
    } catch (error) {
      received.kit?.discard();
      throw error;
    }
  }

  private tempFile(sessionId: string, name: string): string {
    const dir = this.deps.tempDir();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${sessionId}-${Date.now()}-${name}`);
  }
}
