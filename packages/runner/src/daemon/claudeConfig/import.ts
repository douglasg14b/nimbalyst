// config.apply and config.import: unpack the user's Claude config into a session,
// check its hooks in the dev container, install its skills' dependencies, and
// report both as one stdout line. See packages/runner/docs/CLAUDE_CONFIG.md.
import { CLAUDE_CONFIG_ENTRIES, RUNNER_CLAUDE_HOME } from '../../protocol/claudeConfig.ts';
import { CONFIG_STORED_LINE, MISSING_BASE_EXIT, SESSION_STOPPED_EXIT } from '../../protocol/transfer.ts';
import type { CommandRunner } from '../command.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { KeyedMutex } from '../inventory.ts';
import { cwdProjectKey } from '../transfer/conversation.ts';
import { opHandle, pipeChild, type OpIO } from '../transfer/helper.ts';
import { ConfigStore, type ConfigCommit, type StoreOptions } from '../transfer/store.ts';
import { checkHooks, dockerHookCheckIO } from './hookCheck.ts';
import { CONFIG_IMPORT_SCRIPT, configImportLine } from './importScript.ts';
import { dockerSkillDepsIO, installSkillDeps } from './skillDeps.ts';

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

  /** config.import: the config is a tar on stdin. */
  start(target: ExecTarget, sessionId: string): ExecHandle {
    return opHandle((io) => this.imports.run(sessionId, async () => {
      const code = await this.extract(target, io);
      return code === 0 ? this.prepare(target, io) : this.failed(target, io, code);
    }));
  }

  /** config.apply: the config is a commit in the runner's config store, which stdin brings up to it. */
  apply(target: ExecTarget, sessionId: string, commit: ConfigCommit): ExecHandle {
    return opHandle((io) => this.imports.run(sessionId, async () => {
      const code = await this.store.unpack(commit, io, (tar) => this.extract(target, { ...io, stdin: tar }));
      if (code !== 0) return this.failed(target, io, code);
      io.stdout.write(`${CONFIG_STORED_LINE}\n`);
      return this.prepare(target, io);
    }));
  }

  private extract(target: ExecTarget, io: OpIO): Promise<number> {
    return pipeChild(this.docker, ['exec', '-i', target.hostId, 'sh', '-c', CONFIG_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), ...CLAUDE_CONFIG_ENTRIES], io);
  }

  /** The hook check and the skill dependency installs, reported as one stdout line. */
  private async prepare(target: ExecTarget, io: OpIO): Promise<number> {
    const { docker, run } = this;
    const hooks = await checkHooks(dockerHookCheckIO({ docker, run, home: HOST_CLAUDE_HOME, target }));
    // Nobody reads the report of an abandoned import; the next import installs.
    if (io.signal.aborted) return 0;
    const deps = await installSkillDeps(dockerSkillDepsIO({ docker, run, home: HOST_CLAUDE_HOME, containerHome: RUNNER_CLAUDE_HOME, entries: CLAUDE_CONFIG_ENTRIES, target }));
    if (deps.error) {
      const code = await this.failed(target, io, 0);
      if (code !== 0) return code;
    }
    io.stdout.write(configImportLine(hooks, deps));
    return 0;
  }

  /** `code`, or SESSION_STOPPED_EXIT when the step went wrong because the session's VM is gone. */
  private async failed(target: ExecTarget, io: OpIO, code: number): Promise<number> {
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
