// The one entry point RunnerService calls before a runner session's turn: copies
// the user's Claude config into the session and names the settings env
// variables the runner CLI gets. See packages/runner/docs/CLAUDE_CONFIG.md.
import { Readable } from 'stream';
import type { HookCheckReport, HookCheckResult } from '@nimbalyst/runner/protocol';
import type { RunnerLog, RunnerSessionRecord } from '../RunnerService';
import { scanClaudeConfig, type ClaudeConfigSource } from './collect';
import { forwardsSettingsEnv } from './settings';
import { buildClaudeConfigTar } from './tar';

/** A Claude config copy larger than this is not sent (it would hold up the turn). */
const MAX_CLAUDE_CONFIG_BYTES = 200 * 1024 * 1024;

export interface ClaudeConfigSyncDeps {
  /** The user's Claude config to copy into a session; none when absent or null. */
  source?: (session: RunnerSessionRecord) => Promise<ClaudeConfigSource | null>;
  /** The `env` block of the user's Claude settings (~/.claude/settings.json). */
  settingsEnv: () => Promise<Record<string, string>>;
  log: RunnerLog;
}

export interface ClaudeConfigSyncRequest {
  runnerId: string;
  session: RunnerSessionRecord;
  /** The runner rebuilt the session, so its home volume lost the last copy. */
  rebuilt: boolean;
  /**
   * Runs the op on the session with this stdin (a factory, since a retry reads
   * it again), handing its stdout to `consume` once per attempt.
   */
  runOp: (op: 'config.import', input: () => Readable, consume: (stdout: Readable) => Promise<unknown>) => Promise<void>;
}

export interface ClaudeConfigSyncResult {
  /** The extension plugins' runner paths. */
  plugins: string[];
  /** The Claude settings env variables the runner CLI gets. */
  settingsEnvNames: string[];
  /** The runner's hook check of the session's current copy; empty when a runner older than the check took it. */
  hooks: HookCheckResult[];
}

interface Copy {
  fingerprint: string;
  plugins: string[];
  hooks: HookCheckResult[];
}

/** config.import's stdout is one result line; more than this is not a report. */
const MAX_REPORT_BYTES = 1024 * 1024;

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/** The hook check report in config.import's stdout; null for an older runner's empty output or anything unreadable. */
function parseHookCheck(stdout: string): HookCheckReport | null {
  const line = stdout.trim().split('\n').pop() ?? '';
  try {
    const report = (JSON.parse(line) as { hookCheck?: HookCheckReport })?.hookCheck;
    if (!report || !Array.isArray(report.hooks)) return null;
    const hooks = report.hooks.filter((h) => h && typeof h.event === 'string' && typeof h.command === 'string' && typeof h.ok === 'boolean');
    return { hooks, ...(typeof report.error === 'string' ? { error: report.error } : {}) };
  } catch {
    return null;
  }
}

export class ClaudeConfigSync {
  /** Session -> the Claude config last copied to it (this app run): its fingerprint, plugin paths and hook check. */
  private readonly copies = new Map<string, Copy>();

  constructor(private readonly deps: ClaudeConfigSyncDeps) {}

  /** Never throws: a failure is logged and the turn goes on. */
  async sync(request: ClaudeConfigSyncRequest): Promise<ClaudeConfigSyncResult> {
    const { plugins, hooks } = await this.copy(request);
    const settingsEnvNames = await this.settingsEnvNames();
    return { plugins, settingsEnvNames, hooks };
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
  private async copy({ runnerId, session, rebuilt, runOp }: ClaudeConfigSyncRequest): Promise<Omit<Copy, 'fingerprint'>> {
    const sessionId = session.id;
    const previous = this.copies.get(sessionId);
    try {
      const source = await this.deps.source?.(session);
      if (!source) return { plugins: [], hooks: [] };
      const scan = await scanClaudeConfig(source);
      if (!rebuilt && previous?.fingerprint === scan.fingerprint) return previous;
      if (scan.bytes > MAX_CLAUDE_CONFIG_BYTES) {
        throw new Error(`it is ${Math.round(scan.bytes / 1024 / 1024)} MB, over the ${MAX_CLAUDE_CONFIG_BYTES / 1024 / 1024} MB limit`);
      }
      const tar = await buildClaudeConfigTar(scan, source.configDir);
      let stdout = '';
      await runOp('config.import', () => Readable.from([tar]), async (out) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of out) {
          if (bytes < MAX_REPORT_BYTES) chunks.push(Buffer.from(chunk));
          bytes += chunk.length;
        }
        stdout = Buffer.concat(chunks).toString('utf8');
      });
      const report = parseHookCheck(stdout);
      const hooks = report?.hooks ?? [];
      this.copies.set(sessionId, { fingerprint: scan.fingerprint, plugins: scan.plugins, hooks });
      const disabled = hooks.filter((h) => !h.ok);
      this.deps.log.info(
        `[runner] session ${sessionId}: copied the Claude config to runner ${runnerId}`
        + ` (${scan.files} files, ${Math.round(tar.length / 1024)} KB, ${scan.plugins.length} plugins${source.memoryDir ? ', project memory' : ''}`
        + `${report ? `, ${hooks.length} hooks checked, ${disabled.length} disabled` : ''})`,
      );
      for (const h of disabled) {
        this.deps.log.warn(`[runner] session ${sessionId}: disabled the ${h.event} hook "${h.command.slice(0, 200)}" from ${h.file} on runner ${runnerId}; it cannot start there: ${h.reason ?? 'unknown reason'}`);
      }
      if (report?.error) {
        this.deps.log.warn(`[runner] session ${sessionId}: the hook check on runner ${runnerId} left some hooks unchecked; they stay on: ${report.error}`);
      }
      return { plugins: scan.plugins, hooks };
    } catch (error) {
      this.deps.log.warn(`[runner] session ${sessionId}: could not copy the Claude config to runner ${runnerId}; the CLI runs with the copy it has: ${message(error)}`);
      return rebuilt ? { plugins: [], hooks: [] } : { plugins: previous?.plugins ?? [], hooks: previous?.hooks ?? [] };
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
