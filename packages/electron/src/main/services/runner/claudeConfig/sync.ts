// The one entry point RunnerService calls before a runner session's turn: copies
// the user's Claude config into the session and names the settings env
// variables the runner CLI gets. See packages/runner/docs/CLAUDE_CONFIG.md.
import { SESSION_STOPPED_EXIT, type HookCheckReport, type HookCheckResult, type SkillDepsReport, type SkillDepsResult } from '@nimbalyst/runner/protocol';
import type { RunnerLog, RunnerSessionRecord } from '../RunnerService';
import { scanClaudeConfig, type ClaudeConfigSource, type ConfigCopy } from './collect';
import {
  copyNotice, environmentNotice, hookNotice, newNotices, RUNNER_NOTICES_METADATA_KEY, shownNoticeKeys,
  skillDepsErrorNotice, skillDepsNotice, skillDepsPendingNotice,
  type RunnerEnvironmentFacts, type RunnerNotice,
} from './notices';
import { forwardsSettingsEnv } from './settings';

/** A Claude config copy larger than this is not sent (it would hold up the turn). */
const MAX_CLAUDE_CONFIG_BYTES = 200 * 1024 * 1024;

export interface ClaudeConfigSyncDeps {
  /** The user's Claude config to copy into a session; none when absent or null. */
  source?: (session: RunnerSessionRecord) => Promise<ClaudeConfigSource | null>;
  /** The `env` block of the user's Claude settings (~/.claude/settings.json). */
  settingsEnv: () => Promise<Record<string, string>>;
  /** Saves the session's metadata value that lists the notices it has shown (notices.ts). */
  rememberNotices: (sessionId: string, value: Record<string, unknown>) => Promise<void>;
  log: RunnerLog;
}

export interface ClaudeConfigSyncRequest {
  runnerId: string;
  session: RunnerSessionRecord;
  /** The runner rebuilt the session, so its home volume lost the last copy. */
  rebuilt: boolean;
  /** What this start's session setup reported about the dev container (session.ensure's session). */
  environment?: RunnerEnvironmentFacts;
  /** Puts the copy into the session (transfer/) and resolves with what the runner printed about it. */
  send: (copy: ConfigCopy) => Promise<string>;
}

export interface ClaudeConfigSyncResult {
  /** The extension plugins' runner paths. */
  plugins: string[];
  /** The Claude settings env variables the runner CLI gets. */
  settingsEnvNames: string[];
  /** The runner's hook check of the session's current copy; empty when a runner older than the check took it. */
  hooks: HookCheckResult[];
  /** The runner's skill dependency installs for the session's current copy; empty from an older runner. */
  skillDeps: SkillDepsResult[];
  /** One line per problem this session has not been told about yet, for its transcript. */
  notices: string[];
}

interface Copy {
  fingerprint: string;
  plugins: string[];
  hooks: HookCheckResult[];
  skillDeps: SkillDepsResult[];
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/**
 * The reports in config.import's one stdout line. hookCheck is null for an older
 * runner's empty output or anything unreadable; skillDeps is null from a runner
 * older than the installs.
 */
function parseConfigImport(stdout: string): { hookCheck: HookCheckReport | null; skillDeps: SkillDepsReport | null } {
  const line = stdout.trim().split('\n').pop() ?? '';
  let parsed: { hookCheck?: HookCheckReport; skillDeps?: SkillDepsReport } | null;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { hookCheck: null, skillDeps: null };
  }
  const report = parsed?.hookCheck;
  const hookCheck = report && Array.isArray(report.hooks)
    ? {
      hooks: report.hooks.filter((h) => h && typeof h.event === 'string' && typeof h.command === 'string' && typeof h.ok === 'boolean'),
      ...(typeof report.error === 'string' ? { error: report.error } : {}),
    }
    : null;
  const deps = parsed?.skillDeps;
  const skillDeps = deps && Array.isArray(deps.installs)
    ? {
      installs: deps.installs.filter((d) => d && typeof d.dir === 'string' && typeof d.state === 'string' && typeof d.lockHash === 'string'),
      ...(typeof deps.error === 'string' ? { error: deps.error } : {}),
    }
    : null;
  return { hookCheck, skillDeps };
}

/** The session's VM stopped during the copy, so its CLI cannot start before the session is ensured again. */
export function isSessionStopped(error: unknown): boolean {
  return (error as { exitCode?: unknown } | null)?.exitCode === SESSION_STOPPED_EXIT;
}

export class ClaudeConfigSync {
  /** Session -> the Claude config last copied to it (this app run): its fingerprint, plugin paths and hook check. */
  private readonly copies = new Map<string, Copy>();

  constructor(private readonly deps: ClaudeConfigSyncDeps) {}

  /** A failure is logged and the turn goes on. Throws only when the session's VM stopped (isSessionStopped). */
  async sync(request: ClaudeConfigSyncRequest): Promise<ClaudeConfigSyncResult> {
    const problems: RunnerNotice[] = [];
    const env = environmentNotice(request.environment);
    if (env) problems.push(env);
    const { plugins, hooks, skillDeps } = await this.copy(request, problems);
    const settingsEnvNames = await this.settingsEnvNames();
    const notices = await this.notices(request.session, problems);
    return { plugins, settingsEnvNames, hooks, skillDeps, notices };
  }

  /** The problems this session has not shown yet; remembered in its metadata so each shows once. */
  private async notices(session: RunnerSessionRecord, problems: RunnerNotice[]): Promise<string[]> {
    if (problems.length === 0) return [];
    const { fresh, keys } = newNotices(problems, shownNoticeKeys(session.metadata));
    if (fresh.length === 0) return [];
    try {
      await this.deps.rememberNotices(session.id, { [RUNNER_NOTICES_METADATA_KEY]: keys });
    } catch (error) {
      this.deps.log.warn(`[runner] session ${session.id}: could not remember the notices shown, so they may show again: ${message(error)}`);
    }
    return fresh.map((n) => n.text);
  }

  /**
   * Copies the user's Claude config (settings, CLAUDE.md, rules, skills, hooks,
   * agents, commands, extension plugins, the project's memory) into the
   * session's home on the runner, so the runner CLI works the way the local one
   * does. Sent when the files changed since the last copy to this session, and
   * again after a rebuild. A failure is logged and the turn goes on: the CLI then
   * runs with whatever config the session already has. Returns the plugins'
   * runner paths and the runner's hook check of the copy.
   */
  private async copy({ runnerId, session, rebuilt, send }: ClaudeConfigSyncRequest, problems: RunnerNotice[]): Promise<Omit<Copy, 'fingerprint'>> {
    const sessionId = session.id;
    const previous = this.copies.get(sessionId);
    try {
      const source = await this.deps.source?.(session);
      if (!source) return { plugins: [], hooks: [], skillDeps: [] };
      const scan = await scanClaudeConfig(source);
      if (!rebuilt && previous?.fingerprint === scan.fingerprint) return previous;
      if (scan.bytes > MAX_CLAUDE_CONFIG_BYTES) {
        throw new Error(`it is ${Math.round(scan.bytes / 1024 / 1024)} MB, over the ${MAX_CLAUDE_CONFIG_BYTES / 1024 / 1024} MB limit`);
      }
      const { hookCheck: report, skillDeps: depsReport } = parseConfigImport(await send({ scan, configDir: source.configDir, memoryDir: source.memoryDir }));
      const hooks = report?.hooks ?? [];
      const skillDeps = depsReport?.installs ?? [];
      this.copies.set(sessionId, { fingerprint: scan.fingerprint, plugins: scan.plugins, hooks, skillDeps });
      const disabled = hooks.filter((h) => !h.ok);
      const failed = skillDeps.filter((d) => d.state === 'failed');
      this.deps.log.info(
        `[runner] session ${sessionId}: copied the Claude config to runner ${runnerId}`
        + ` (${scan.files} files, ${Math.round(scan.bytes / 1024)} KB,${scan.plugins.length} plugins${source.memoryDir ? ', project memory' : ''}`
        + `${report ? `, ${hooks.length} hooks checked, ${disabled.length} disabled` : ''}`
        + `${depsReport ? `, skill dependencies: ${skillDeps.map((d) => `${d.dir} ${d.state}`).join(', ') || 'none'}` : ''})`,
      );
      for (const h of disabled) {
        this.deps.log.warn(`[runner] session ${sessionId}: disabled the ${h.event} hook "${h.command.slice(0, 200)}" from ${h.file} on runner ${runnerId}; it cannot start there: ${h.reason ?? 'unknown reason'}`);
        problems.push(hookNotice(h));
      }
      for (const d of failed) {
        this.deps.log.warn(`[runner] session ${sessionId}: the dependencies of ${d.dir} (${d.tool}) could not be installed on runner ${runnerId}: ${d.reason ?? 'unknown reason'}`);
        problems.push(skillDepsNotice(d));
      }
      for (const d of skillDeps.filter((x) => x.state === 'pending')) {
        this.deps.log.warn(`[runner] session ${sessionId}: the dependencies of ${d.dir} (${d.tool}) were not installed on runner ${runnerId}: ${d.reason ?? 'not started'}`);
        problems.push(skillDepsPendingNotice(d));
      }
      if (report?.error) {
        this.deps.log.warn(`[runner] session ${sessionId}: the hook check on runner ${runnerId} left some hooks unchecked; they stay on: ${report.error}`);
      }
      if (depsReport?.error) {
        this.deps.log.warn(`[runner] session ${sessionId}: the skill dependency installs on runner ${runnerId} did not all run: ${depsReport.error}`);
        problems.push(skillDepsErrorNotice(depsReport.error));
      }
      return { plugins: scan.plugins, hooks, skillDeps };
    } catch (error) {
      if (isSessionStopped(error)) {
        this.copies.delete(sessionId); // cut off, so the next copy is sent even when nothing changed
        throw error;
      }
      this.deps.log.warn(`[runner] session ${sessionId}: could not copy the Claude config to runner ${runnerId}; the CLI runs with the copy it has: ${message(error)}`);
      problems.push(copyNotice(message(error), rebuilt));
      return rebuilt
        ? { plugins: [], hooks: [], skillDeps: [] }
        : { plugins: previous?.plugins ?? [], hooks: previous?.hooks ?? [], skillDeps: previous?.skillDeps ?? [] };
    }
  }

  /**
   * The variables of the user's Claude settings `env` block (auto-compact window and the like). A local
   * CLI gets them, so the runner CLI does too, with the value the local CLI would see. Credentials and
   * names describing this machine (PATH, HOME, ...) are not forwarded; see forwardsSettingsEnv.
   */
  private async settingsEnvNames(): Promise<string[]> {
    try {
      return Object.keys(await this.deps.settingsEnv()).filter(forwardsSettingsEnv);
    } catch (error) {
      this.deps.log.warn(`[runner] cannot read the Claude settings env; the runner CLI gets none of it: ${message(error)}`);
      return [];
    }
  }
}
