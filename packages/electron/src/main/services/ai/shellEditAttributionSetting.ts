import { getAppSetting } from '../../utils/store';
import { SETTINGS_REGISTRY } from '../../../shared/settings/keys';

/**
 * App setting `agent.shellEditAttribution` (registry key in
 * `shared/settings/keys.ts`). When off, no git snapshot is taken around shell
 * commands: Claude Code falls back to fuzzy watcher attribution and Codex
 * starts no shell hooks, so its shell edits go uncredited by design (#2198).
 * The settings text warns that edited-files lists, diffs, review and commit
 * proposals degrade when this is off. Read per session or turn, so a change applies
 * to the next one without a restart. Absent on existing installs, which means on.
 */
export function isShellEditAttributionEnabled(): boolean {
  return getAppSetting<boolean>(SETTINGS_REGISTRY['agent.shellEditAttribution'].storage.path) !== false;
}
