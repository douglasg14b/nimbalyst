// The Agent SDK's `spawnClaudeCodeProcess`, backed by a control server channel instead of a
// local child process.
import type { ControlClient } from './controlClient.ts';
import type { RunnerProcess } from './runnerProcess.ts';

/** The fields of the SDK's SpawnOptions this spawner reads (structurally the SDK type). */
export interface SdkSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: { [name: string]: string | undefined };
  signal: AbortSignal;
}

/**
 * SDK-set variables worth forwarding to a CLI on a runner. Credentials are not in it;
 * pass CLAUDE_CODE_OAUTH_TOKEN through `extraEnv`.
 */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS',
  'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'ENABLE_TOOL_SEARCH',
  'DISABLE_AUTOUPDATER',
];

export interface RunnerSpawnerOptions {
  client: ControlClient;
  runnerId: string;
  sessionId: string;
  /** Names of SDK env variables forwarded to the runner. Everything else in the SDK's env (the desktop's own environment) stays local. */
  envAllowlist: readonly string[];
  /** Added after the allowlisted variables and wins over them (e.g. CLAUDE_CODE_OAUTH_TOKEN). */
  extraEnv?: Record<string, string>;
  /** Working directory inside the container. The SDK's cwd is a desktop path and is never forwarded; omitted means the session's workspace. */
  cwd?: string;
  /** Called with each RunnerProcess before it is returned to the SDK, e.g. to hook `reattached` to `query.reinitialize()`. */
  onProcess?: (process: RunnerProcess) => void;
}

export function createRunnerSpawner(options: RunnerSpawnerOptions): (spawnOptions: SdkSpawnOptions) => RunnerProcess {
  const { client, runnerId, sessionId, envAllowlist, extraEnv, cwd, onProcess } = options;
  return (spawnOptions) => {
    // spawnOptions.command is the desktop's local CLI path; the runner runs its own `claude`.
    const env: Record<string, string> = {};
    for (const name of envAllowlist) {
      const value = spawnOptions.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, extraEnv);
    const remote = client.openProcess({
      runnerId,
      sessionId,
      args: spawnOptions.args,
      env,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    // The SDK's forwarded signal aborts only after its stdin-EOF grace window.
    const { signal } = spawnOptions;
    if (signal.aborted) {
      remote.kill('SIGTERM');
    } else {
      const onAbort = () => remote.kill('SIGTERM');
      signal.addEventListener('abort', onAbort, { once: true });
      const release = () => signal.removeEventListener('abort', onAbort);
      remote.once('exit', release);
      remote.once('error', release);
    }
    onProcess?.(remote);
    return remote;
  };
}
