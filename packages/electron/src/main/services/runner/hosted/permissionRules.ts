import type { Ask, AskAnswer } from '@nimbalyst/runner/protocol';

/** The rule that an "always" answer adds to the project's settings here; null for any other. The runner keeps it for its own turns. */
export function ruleOf({ data }: Ask, answer: AskAnswer): { projectPath: string; rule: string } | null {
  if (answer.kind !== 'permission' || answer.decision !== 'allow' || (answer.scope !== 'always' && answer.scope !== 'always-all')) return null;
  const { workspacePath, request } = data as {
    workspacePath?: string;
    request?: { toolName?: string; actionsNeedingApproval?: Array<{ action?: { pattern?: string } }> };
  };
  const pattern = request?.actionsNeedingApproval?.[0]?.action?.pattern;
  if (!workspacePath || !pattern || pattern.startsWith('Bash:compound:')) return null;
  return { projectPath: workspacePath, rule: answer.scope === 'always-all' && request?.toolName === 'WebFetch' ? 'WebFetch' : pattern };
}
