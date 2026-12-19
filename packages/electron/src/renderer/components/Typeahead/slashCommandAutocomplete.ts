import type { TypeaheadOption } from './GenericTypeahead';
import type { SlashTypeaheadScope } from './typeaheadUtils';
import { supportsWorkspaceSlashWorkflowProvider } from '../../../shared/agentWorkflowProviders';
import { REMOTE_CONTROL_PROVIDERS } from '../../store/atoms/remoteControl';

export interface SlashCommandEntry {
  name: string;
  description?: string;
  argumentHint?: string;
  source: 'builtin' | 'project' | 'user' | 'plugin';
  kind?: 'command' | 'skill';
  /** Full command body (instructions). Present for project/user/plugin entries. */
  content?: string;
  /** Absolute path to the command/skill source file, when it is file-backed. */
  filePath?: string;
}

export function supportsWorkspaceSlashCommands(provider?: string | null): boolean {
  return supportsWorkspaceSlashWorkflowProvider(provider);
}

export async function fetchSlashCommandEntries(options: {
  workspacePath?: string;
  sessionId?: string;
  provider?: string | null;
  /** Selected model; Gemini's native commands exist only on `agy/*` models. */
  model?: string | null;
  /** Where the session's agent runs, when that differs from `workspacePath` (a worktree). */
  catalogWorkspacePath?: string | null;
}): Promise<SlashCommandEntry[]> {
  const { workspacePath, sessionId, provider, model, catalogWorkspacePath } = options;
  const resolvedProvider = provider ?? 'claude-code';

  if (!workspacePath || !supportsWorkspaceSlashCommands(resolvedProvider)) {
    return [];
  }

  try {
    const workflowResult = await window.electronAPI.invoke('ai:getAgentWorkflows', {
      workspacePath,
      sessionId,
      provider: resolvedProvider,
      ...(model ? { model } : {}),
      ...(catalogWorkspacePath ? { catalogWorkspacePath } : {}),
    });
    if (workflowResult?.success && Array.isArray(workflowResult.workflows)) {
      return withHostSlashCommands(resolvedProvider, workflowResult.workflows);
    }
  } catch (workflowError) {
    console.warn('[slashCommandAutocomplete] Failed to get agent workflows:', workflowError);
  }

  return withHostSlashCommands(resolvedProvider, []);
}

/**
 * Commands the composer handles itself instead of sending to the model
 * (`remoteControlCommand.ts`). No provider catalog lists them, so they are
 * added here for the sessions that intercept them. They replace a provider
 * entry of the same name, since that one would never run.
 */
const REMOTE_CONTROL_SLASH_COMMANDS: SlashCommandEntry[] = [
  {
    name: 'rc',
    description: 'Remote Control: continue this session from claude.ai or the Claude app. /rc off stops it.',
    argumentHint: '[name|off]',
    source: 'builtin',
    kind: 'command',
  },
  {
    name: 'remote-control',
    description: 'Remote Control: continue this session from claude.ai or the Claude app. /remote-control off stops it.',
    argumentHint: '[name|off]',
    source: 'builtin',
    kind: 'command',
  },
];

export function withHostSlashCommands(provider: string | null | undefined, entries: SlashCommandEntry[]): SlashCommandEntry[] {
  if (!provider || !REMOTE_CONTROL_PROVIDERS.has(provider)) return entries;
  const hostNames = new Set(REMOTE_CONTROL_SLASH_COMMANDS.map(command => command.name));
  return [
    ...REMOTE_CONTROL_SLASH_COMMANDS,
    ...entries.filter(entry => entry.kind === 'skill' || !hostNames.has(entry.name)),
  ];
}

function getCommandIcon(command: SlashCommandEntry): string {
  if (command.kind === 'skill') {
    return 'psychology';
  }

  if (command.source === 'builtin') {
    const builtinIcons: Record<string, string> = {
      'compact': 'compress',
      'clear': 'delete_sweep',
      'context': 'info',
      'cost': 'payments',
      'diff': 'difference',
      'init': 'restart_alt',
      'mcp': 'hub',
      'output-style:new': 'palette',
      'pr-comments': 'comment',
      'release-notes': 'description',
      'todos': 'checklist',
      'review': 'rate_review',
      'security-review': 'security',
      'status': 'info',
    };
    return builtinIcons[command.name] || 'bolt';
  }

  if (command.source === 'plugin') {
    return 'extension';
  }

  return 'code';
}

function scoreCommand(name: string, query: string): number {
  const lowerName = name.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (lowerName === lowerQuery) return 100;
  if (lowerName.startsWith(lowerQuery)) return 80;

  const wordBoundaryRegex = new RegExp(`(?:^|[\\s_-])${lowerQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
  if (wordBoundaryRegex.test(lowerName)) return 60;
  if (lowerName.includes(lowerQuery)) return 40;

  return 0;
}

function getCommandSection(command: SlashCommandEntry): string {
  if (command.kind === 'skill') {
    if (command.source === 'project') return 'Project Skills';
    if (command.source === 'plugin') return 'Plugin Skills';
    return 'User Skills';
  }

  if (command.source === 'builtin') return 'Built-in Commands';
  if (command.source === 'project') return 'Project Commands';
  if (command.source === 'plugin') return 'Extension Commands';
  return 'User Commands';
}

export function buildSlashCommandOptions(
  commands: SlashCommandEntry[],
  query: string,
  scope: SlashTypeaheadScope
): TypeaheadOption[] {
  const hasQuery = query.length > 0;

  return commands
    .filter(command => {
      if (scope === 'commands') {
        return true;
      }

      return command.source !== 'builtin';
    })
    .map(command => ({
      command,
      score: scoreCommand(command.name, query),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => hasQuery
      ? b.score - a.score || a.command.name.localeCompare(b.command.name, undefined, { sensitivity: 'base' })
      : b.score - a.score)
    .map(({ command }) => ({
      id: command.name,
      label: command.argumentHint
        ? `/${command.name} ${command.argumentHint}`
        : `/${command.name}`,
      description: command.description || `Execute ${command.name} command`,
      icon: getCommandIcon(command),
      section: hasQuery ? undefined : getCommandSection(command),
      data: command,
    }));
}
