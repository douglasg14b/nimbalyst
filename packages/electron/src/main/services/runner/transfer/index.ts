/**
 * The desktop's side of the transfer system: everything that moves between this
 * computer and a runner goes through here. RunnerService decides when something
 * moves; this decides how, so that as little as possible crosses the link.
 * See packages/runner/docs/TRANSFER.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { PrebuildConfig, SaveInfo } from '@nimbalyst/runner/protocol';
import type { ConfigCopy } from '../claudeConfig/collect';
import type { RunnerControlPort, RunnerLog } from '../RunnerService';
import { runnerRefs, type RunnerGit } from '../runnerGit';
import type { RunnerKitStore } from '../runnerKitStore';
import type { RunnerSyncState } from '../runnerMetadata';
import { TransferChannel } from './channel';
import { ConfigTransfer } from './config';
import { ConversationTransfer } from './conversation';
import { ProjectTransfer, type CollectedCommits, type ProjectTarget, type Tip } from './project';
import { FileUpload } from './resume';
import { SaveFetcher } from './save';

/** The runner session a transfer is for. */
export interface TransferTarget {
  client: RunnerControlPort;
  runnerId: string;
  sessionId: string;
  /** Tells the user what a slow send is about, one line each. */
  report?: (text: string) => void;
}

export interface RunnerTransferDeps {
  git: RunnerGit;
  kits: RunnerKitStore;
  /** Where this computer keeps what it last sent of the Claude config. */
  configDir: () => string;
  /** Scratch directory for bundles. */
  tempDir: () => string;
  /** See ConversationTransferDeps. */
  logsDir: () => string;
  log: RunnerLog;
  /** See TransferChannelDeps. */
  stallMs?: number;
  /** See ResumeDeps. */
  pausesMs?: readonly number[];
}

export class RunnerTransfer {
  private readonly project: ProjectTransfer;
  private readonly config: ConfigTransfer;
  private readonly conversation: ConversationTransfer;
  private readonly saves: SaveFetcher;
  private readonly uploads: FileUpload;

  constructor(private readonly deps: RunnerTransferDeps) {
    const { git, kits, log, pausesMs } = deps;
    const tempFile = (sessionId: string, name: string) => this.tempFile(sessionId, name);
    const channel = new TransferChannel({ log, stallMs: deps.stallMs });
    const uploads = this.uploads = new FileUpload({ channel, log, pausesMs });
    this.project = new ProjectTransfer({ channel, uploads, git, log, tempFile });
    this.config = new ConfigTransfer({ channel, uploads, dir: deps.configDir, tempFile });
    this.conversation = new ConversationTransfer({ uploads, kits, log, tempFile, logsDir: deps.logsDir });
    this.saves = new SaveFetcher({ channel, kits, log, pausesMs, tempFile });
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
  sendConfig(target: TransferTarget, copy: ConfigCopy): Promise<string> {
    return this.config.send(target, copy);
  }

  /** The Claude config this runner holds of this computer, for a prebuild; null when it has none. */
  storedConfig(runnerId: string): Promise<PrebuildConfig | null> {
    return this.config.storedOn(runnerId);
  }

  /** Puts a file on the runner, for a prompt; its SHA-256, which names it there. */
  uploadFile(target: TransferTarget, file: string): Promise<string> {
    return this.uploads.put(target, file);
  }

  hasConversation(sessionId: string): Promise<boolean> {
    return this.conversation.has(sessionId);
  }

  /** A conversation of the session as last saved here, one JSON entry per line. */
  readConversation(sessionId: string, conversationId: string): Promise<string | null> {
    return this.conversation.read(sessionId, conversationId);
  }

  /** The session's logs as last saved here, subagents' included. */
  conversationLogs(sessionId: string): Promise<string[]> {
    return this.conversation.logs(sessionId);
  }

  /** Writes the logs that changed since the last export as plain files. */
  exportLogs(sessionId: string): Promise<void> {
    return this.conversation.exportLogs(sessionId);
  }

  /** After the runner rebuilt the session: its conversation as last saved here. */
  restoreConversation(target: TransferTarget): Promise<void> {
    return this.conversation.restore(target);
  }

  /**
   * After a turn: fetches the runner's save of it and takes the conversation and
   * the session's commits out of it, all of it kept here before this resolves. A
   * failure of either leaves the saved conversation as it was. The fetched file
   * stays until dropSave, so doing this again after a crash costs no bytes.
   */
  async receiveSave(target: ProjectTarget, sync: RunnerSyncState, save: SaveInfo): Promise<CollectedCommits> {
    const { branch } = sync;
    if (!branch) throw new Error('no session branch recorded');
    const file = await this.saves.fetch(target, save);
    return this.saves.open(target.sessionId, file, async (manifest, bundles) => {
      const keepConversation = await this.conversation.receive(target.sessionId, manifest.conversationSha, bundles.conversation);
      const commits = await this.project.receive(target, { ...sync, branch }, manifest, bundles.workspace);
      await keepConversation();
      return commits;
    });
  }

  /** Removes the session's fetched save, whole or not. */
  dropSave(sessionId: string): void {
    this.saves.drop(sessionId);
  }

  private tempFile(sessionId: string, name: string): string {
    const dir = this.deps.tempDir();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${sessionId}-${Date.now()}-${name}`);
  }
}
