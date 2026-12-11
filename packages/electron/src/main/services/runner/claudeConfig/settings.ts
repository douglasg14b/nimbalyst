// Settings files in the Claude config copy: paths into the local config dir are
// pointed at the runner's, and API keys stay local.
import { RUNNER_CLAUDE_HOME } from '@nimbalyst/runner/protocol';

/** The copied files whose JSON is rewritten by rewriteSettingsFile. */
export const SETTINGS_FILES: ReadonlySet<string> = new Set(['settings.json', 'settings.local.json']);

/**
 * Settings `env` variables that never reach a runner CLI, by environment or by
 * copied settings file: Nimbalyst never uses a credential it did not configure,
 * and runner sessions authenticate with the Claude token, which these would
 * outrank.
 */
export const LOCAL_ONLY_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'OPENAI_API_KEY',
]);

/**
 * Names whose value describes this machine (paths, user, locale). The runner CLI
 * never gets this machine's value for them as an environment variable: a
 * Windows PATH would stop `claude` from starting there. The copied settings
 * file still carries them, with config paths rewritten, for the CLI to apply.
 */
const PLATFORM_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LANGUAGE',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'NODE_OPTIONS',
]);

/** Whether a Claude settings `env` variable is forwarded to the runner CLI as an environment variable. */
export function forwardsSettingsEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return !LOCAL_ONLY_ENV.has(name) && !PLATFORM_ENV.has(upper) && !upper.startsWith('LC_');
}

/**
 * A settings file with every path into the local config dir pointed at the
 * runner's and the LOCAL_ONLY_ENV variables removed. Unparseable: left out
 * (it could hold a key that cannot be removed).
 */
export function rewriteSettingsFile(data: Buffer, configDir: string): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  const settings = rewriteConfigPaths(parsed, configDir) as { env?: Record<string, unknown> };
  if (settings && typeof settings.env === 'object' && settings.env) {
    for (const name of Object.keys(settings.env)) if (LOCAL_ONLY_ENV.has(name)) delete settings.env[name];
  }
  return Buffer.from(`${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

/**
 * Replaces the local config dir in every string (either slash, any case on
 * Windows and macOS) with the runner's, and the rest of each such path's
 * backslashes with slashes: `node C:\Users\me\.claude\hooks\a.ts` becomes
 * `node /opt/nimbalyst/claude-home/hooks/a.ts`.
 */
export function rewriteConfigPaths(value: unknown, configDir: string, caseInsensitive = process.platform !== 'linux'): unknown {
  const parts = configDir.split(/[\\/]+/).filter(Boolean).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (parts.length === 0) return value;
  const sep = '[\\\\/]+';
  const lead = /^[\\/]/.test(configDir) ? sep : '';
  const pattern = new RegExp(`${lead}${parts.join(sep)}(?=$|[\\\\/\\s"'\`])((?:[\\\\/][^\\s"'\`]*)?)`, caseInsensitive ? 'gi' : 'g');
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(pattern, (_m, rest: string) => RUNNER_CLAUDE_HOME + rest.replace(/[\\/]+/g, '/'));
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)]));
    return v;
  };
  return visit(value);
}
