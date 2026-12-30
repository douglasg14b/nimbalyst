// Nimbalyst's tools for one session's Claude, as servers in this process. The session's
// tool groups decide which there are.
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { HostConfig } from '@nimbalyst/runner/protocol';

import type { SessionState } from '../db.ts';
import { browserTools, type BrowserToolDeps } from './browserTools.ts';
import { ownTools, type OwnToolDeps } from './ownTools.ts';
import { sessionTools, type SessionToolDeps } from './sessionTools.ts';
import type { HostTool } from './toolKit.ts';

/** They ask the user themselves, or only look: no permission is needed for them. */
export const ALLOWED_TOOLS: readonly string[] = [
  'mcp__nimbalyst__PromptForUserInput',
  ...['settings_get_overview', 'list_spawned_sessions', 'get_session_status', 'get_session_result', 'get_session_summary'].map((name) => `mcp__nimbalyst-host__${name}`),
  ...['browser_list_sessions', 'browser_get_page_info', 'browser_screenshot'].map((name) => `mcp__nimbalyst-browser__${name}`),
];

export function toolServers({ sessionId, cwd, toolGroups }: SessionState, app: HostConfig['app'], deps: OwnToolDeps & SessionToolDeps & BrowserToolDeps): Record<string, ReturnType<typeof createSdkMcpServer>> {
  const own = ownTools(sessionId, app, deps);
  const servers: Record<string, HostTool[]> = {
    nimbalyst: toolGroups.flatMap((group) => own.nimbalyst[group] ?? []),
    'nimbalyst-host': toolGroups.flatMap((group) => [...(group === 'sessions' ? sessionTools(sessionId, deps) : []), ...(own.host[group] ?? [])]),
    'nimbalyst-browser': toolGroups.includes('browser') ? browserTools(sessionId, cwd, deps) : [],
  };
  return Object.fromEntries(Object.entries(servers).filter(([, tools]) => tools.length > 0)
    .map(([name, tools]) => [name, createSdkMcpServer({ name, version: '1', tools })]));
}
