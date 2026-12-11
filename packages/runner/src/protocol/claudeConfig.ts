// The contract for the user's Claude config in runner sessions, imported by the
// desktop and the runner. See docs/CLAUDE_CONFIG.md.

/** The CLI's ~/.claude inside a runner session's dev container (the home volume). */
export const RUNNER_CLAUDE_HOME = '/opt/nimbalyst/claude-home';

/**
 * The top-level ~/.claude entries config.import owns: each one in the tar replaces
 * the session's copy, and one missing from the tar is removed. Everything else in
 * the home volume (the CLI's conversations, todos, caches) is left alone.
 */
export const CLAUDE_CONFIG_ENTRIES: readonly string[] = [
  'settings.json', 'settings.local.json', 'CLAUDE.md',
  'rules', 'skills', 'hooks', 'agents', 'commands', 'output-styles',
  'nimbalyst-plugins',
];

/** One user-level command hook that config.import checked in the session's dev container. */
export interface HookCheckResult {
  /** The copied settings file it is in: settings.json or settings.local.json. */
  file: string;
  /** The hook event, e.g. PreToolUse. */
  event: string;
  /** The command, with an exec-form hook's args appended. */
  command: string;
  /** False: it cannot start in the dev container, so it was removed from the session's copy. */
  ok: boolean;
  /** Why it cannot start, when ok is false. */
  reason?: string;
}

/**
 * The hook check's outcome. config.import prints it as its one stdout line,
 * `{"hookCheck":<HookCheckReport>}`; a runner older than the check prints nothing.
 */
export interface HookCheckReport {
  hooks: HookCheckResult[];
  /** The check could not judge some hooks; those were left in place. */
  error?: string;
}
