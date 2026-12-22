// config.import: unpacks the user's Claude config into a session, checks its hooks
// in the dev container, installs its skills' dependencies, and reports both as one
// stdout line. See packages/runner/docs/CLAUDE_CONFIG.md.
import { CLAUDE_CONFIG_ENTRIES, RUNNER_CLAUDE_HOME } from '../../protocol/claudeConfig.ts';
import type { CommandRunner } from '../command.ts';
import { HOST_CLAUDE_HOME } from '../containers.ts';
import type { ExecHandle, ExecTarget } from '../exec.ts';
import { KeyedMutex } from '../inventory.ts';
import { cwdProjectKey } from '../transfer/conversation.ts';
import { opHandle, pipeChild, type OpIO } from '../transfer/helper.ts';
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

  constructor(opts: { docker: string; run: CommandRunner }) {
    this.docker = opts.docker;
    this.run = opts.run;
  }

  start(target: ExecTarget, sessionId: string): ExecHandle {
    return opHandle((io) => this.imports.run(sessionId, () => this.unpack(target, io)));
  }

  private async unpack(target: ExecTarget, io: OpIO): Promise<number> {
    const { docker, run } = this;
    const code = await pipeChild(docker, ['exec', '-i', target.hostId, 'sh', '-c', CONFIG_IMPORT_SCRIPT, 'sh', HOST_CLAUDE_HOME, cwdProjectKey(target.workspaceDir), ...CLAUDE_CONFIG_ENTRIES], io);
    if (code !== 0) return code;
    const hooks = await checkHooks(dockerHookCheckIO({ docker, run, home: HOST_CLAUDE_HOME, target }));
    // Nobody reads the report of an abandoned import; the next import installs.
    if (io.signal.aborted) return code;
    const deps = await installSkillDeps(dockerSkillDepsIO({ docker, run, home: HOST_CLAUDE_HOME, containerHome: RUNNER_CLAUDE_HOME, entries: CLAUDE_CONFIG_ENTRIES, target }));
    io.stdout.write(configImportLine(hooks, deps));
    return code;
  }
}
