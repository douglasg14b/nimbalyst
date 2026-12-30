// Nimbalyst's tools for one session's Claude, as servers in this process. The session's
// tool groups decide which there are.
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { HostConfig } from '@nimbalyst/runner/protocol';

import type { SessionState } from '../db.ts';
import { ownTools, type OwnToolDeps } from './ownTools.ts';
import type { HostTool } from './toolKit.ts';

/** They ask the user themselves, or only look: no permission is needed for them. */
export const ALLOWED_TOOLS: readonly string[] = ['mcp__nimbalyst__PromptForUserInput', 'mcp__nimbalyst-host__settings_get_overview'];

export function toolServers({ sessionId, toolGroups }: SessionState, app: HostConfig['app'], deps: OwnToolDeps): Record<string, ReturnType<typeof createSdkMcpServer>> {
  const own = ownTools(sessionId, app, deps);
  const servers: Record<string, HostTool[]> = {
    nimbalyst: toolGroups.flatMap((group) => own.nimbalyst[group] ?? []),
    'nimbalyst-host': toolGroups.flatMap((group) => own.host[group] ?? []),
  };
  return Object.fromEntries(Object.entries(servers).filter(([, tools]) => tools.length > 0)
    .map(([name, tools]) => [name, createSdkMcpServer({ name, version: '1', tools })]));
}
