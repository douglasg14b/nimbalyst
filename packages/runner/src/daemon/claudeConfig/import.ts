// config.apply: unpack the user's Claude config into a session,
// check its hooks in the dev container, install its skills' dependencies, and
// report both as one stdout line. See packages/runner/docs/CLAUDE_CONFIG.md.
import { PassThrough, Writable } from 'node:stream';

import { CLAUDE_CONFIG_ENTRIES, RUNNER_CLAUDE_HOME, type HookCheckReport, type SkillDepsReport } from '../../protocol/claudeConfig.ts';
import { CONFIG_STORED_LINE, MISSING_BASE_EXIT, SESSION_STOPPED_EXIT } from '../../protocol/transfer.ts';
import type { CommandRunner } from '../command.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
import type { ExecTarget } from '../exec.ts';
import { KeyedMutex } from '../inventory.ts';
import { cwdProjectKey } from '../transfer/conversation.ts';
import { pipeChild, type BlobIO } from '../transfer/helper.ts';
import { ConfigStore, type ConfigCommit, type StoreOptions } from '../transfer/store.ts';
import { checkHooks, dockerHookCheckIO } from './hookCheck.ts';
import { CONFIG_IMPORT_SCRIPT, configImportLine } from './importScript.ts';
import { dockerSkillDepsIO, installSkillDeps, SKILL_DEPS_FAILED_FILE } from './skillDeps.ts';

/** For copying a config the runner already has into a prebuild's builder. */
const PREBUILD_COPY_TIMEOUT_MS = 2 * 60_000;
/** For applyStored, with the installs of skill dependencies. */
const STORED_APPLY_TIMEOUT_MS = 15 * 60_000;

export class ClaudeConfigImport {
  private readonly docker: string;
  private readonly run: CommandRunner;
  /**
   * One import per session at a time: a retried import (the desktop re-runs it after a
   * lost channel) waits for the previous one, whose install the in-container time limit
   * bounds, instead of replacing the entries under it.
   */
  private readonly imports = new KeyedMutex();

  private readonly store: ConfigStore;

  constructor(opts: StoreOptions) {
    this.docker = opts.docker;
    this.run = opts.run;
    this.store = new ConfigStore(opts);
  }

  /** The config is a commit in the runner's config store, which stdin, if there is one, brings up to it. */
  apply(target: ExecTarget, sessionId: string, commit: ConfigCommit, io: BlobIO): Promise<number> {
    return this.imports.run(sessionId, async () => {
      const code = await this.store.unpack(commit, io, (tar) => this.extract(target, { ...io, stdin: tar }));
      if (code !== 0) return this.failed(target, io, code);
      io.stdout.write(`${CONFIG_STORED_LINE}\n`);
      return this.prepare(target, io);
    });
  }

  /** The same from the store alone, with the project's memory: for a session that no desktop prepares. */
  applyStored(target: ExecTarget, sessionId: string, commit: ConfigCommit): Promise<void> {
    return this.imports.run(sessionId, async () => {
      let said = '';
      const stderr = new Writable({ write: (chunk, _encoding, done) => { said += String(chunk); done(); } });
      const io: BlobIO = { stdout: new PassThrough().resume(), stderr, signal: AbortSignal.timeout(STORED_APPLY_TIMEOUT_MS) };
      const code = await this.store.read(commit, io, (tar) => this.extract(target, { ...io, stdin: tar }));
      if ((code || await this.prepare(target, io)) !== 0) throw new Error(`Claude's config was not copied into the session: ${said.trim()}`);
    });
  }

  /**
   * Puts a config the store has into a prebuild's builder, the way apply() does, so
   * that the sessions cloned from it start with its skill dependencies installed.
   * A clone's own apply() replaces the config and keeps the installs that still
   * match. Resolves with what could not be checked or installed. Throws when the
   * config could not be copied, and then leaves nothing of it behind.
   */
  async prebuild(target: ExecTarget, { storeId, commit }: ConfigCommit, installSeconds: number): Promise<string[]> {
    const { docker, run } = this;
    let said = '';
    const stderr = new Writable({ write: (chunk, _encoding, done) => { said += String(chunk); done(); } });
    const io: BlobIO = { stdout: new PassThrough().resume(), stderr, signal: AbortSignal.timeout(PREBUILD_COPY_TIMEOUT_MS) };
    const remove = (...names: string[]) => run(docker, ['exec', target.hostId, 'sh', '-c', 'cd "$1" && shift && rm -rf "$@" .config-import.*', 'sh', HOST_CLAUDE_HOME, ...names], { timeoutMs: 60_000 });
    // Without the project's memory: each clone gets that itself.
    const code = await this.store.read({ storeId, commit }, io, (tar) => this.extract(target, { ...io, stdin: tar }));
    if (code !== 0) {
      await remove(...CLAUDE_CONFIG_ENTRIES);
      throw new Error(`the Claude config was not copied (exit ${code}): ${said.trim()}`);
    }
    const hooks = await this.checkHooks(target);
    const deps = await this.installDeps(target, installSeconds);
    // An install that failed here is tried again in each clone.
    const dropped = await remove(SKILL_DEPS_FAILED_FILE);
    const kept = dropped.code === 0 ? undefined : `the failed installs are not tried again: ${dropped.stderr.trim()}`;
    return [hooks.error, deps.error, kept, ...deps.installs.map((i) => (i.state === 'installed' || i.state === 'kept' ? undefined : `${i.dir}: ${i.reason}`))].filter((e) => e !== undefined);
  }

  private checkHooks(target: ExecTarget): Promise<HookCheckReport> {
    const { docker, run } = this;
    return checkHooks(dockerHookCheckIO({ docker, run, home: HOST_CLAUDE_HOME, target }));
  }

  private installDeps(target: ExecTarget, seconds?: number): Promise<SkillDepsReport> {
    const { docker, run } = this;
    return installSkillDeps(dockerSkillDepsIO({ docker, run, home: HOST_CLAUDE_HOME, containerHome: RUNNER_CLAUDE_HOME, entries: CLAUDE_CONFIG_ENTRIES, target }), seconds);
  }

  private extract(target: ExecTarget, io: BlobIO): Promise<number> {
    return pipeChild(this.docker, ['exec', '-i', target.hostId, 'sh', '-c', CONFIG_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), ...CLAUDE_CONFIG_ENTRIES], io);
  }

  /** The hook check and the skill dependency installs, reported as one stdout line. */
  private async prepare(target: ExecTarget, io: BlobIO): Promise<number> {
    const hooks = await this.checkHooks(target);
    // Nobody reads the report of an abandoned import; the next import installs.
    if (io.signal.aborted) return 0;
    const deps = await this.installDeps(target);
    if (deps.error) {
      const code = await this.failed(target, io, 0);
      if (code !== 0) return code;
    }
    io.stdout.write(configImportLine(hooks, deps));
    return 0;
  }

  /** `code`, or SESSION_STOPPED_EXIT when the step went wrong because the session's VM is gone. */
  private async failed(target: ExecTarget, io: BlobIO, code: number): Promise<number> {
    // A runner that lacks the bundle's base says so; that is no sign of a stopped VM.
    if (code === MISSING_BASE_EXIT || io.signal.aborted || !(await this.stopped(target))) return code;
    io.stderr.write("the session's VM stopped while it was being set up\n");
    return SESSION_STOPPED_EXIT;
  }

  /** Asks for up to 3 s: Docker may notice a VM's end only after the exec in it returned. */
  private async stopped(target: ExecTarget): Promise<boolean> {
    for (let attempt = 0; attempt < 7; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500));
      const r = await this.run(this.docker, ['inspect', '--format', '{{.State.Running}}', target.hostId], { timeoutMs: 30_000 });
      if (r.code === 0 ? r.stdout.trim() === 'false' : /no such/i.test(r.stderr)) return true;
    }
    return false;
  }
}
