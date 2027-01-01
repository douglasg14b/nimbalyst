// @vitest-environment node
// A session on a runner has tools of its own (packages/runner-host/src/tools) with the names
// and inputs of this app's. What differs between the two is written down here, so that a
// change on one side is noticed on the other.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseChildSessionUpdate } from '@nimbalyst/runtime/ui/AgentTranscript/utils/parseChildSessionUpdate';

import { aiTools } from '../../../../../../../extensions/browser/src/aiTools';
import { updatePrompt } from '../../../../../../../runner-host/src/childReports';
import { browserTools } from '../../../../../../../runner-host/src/tools/browserTools';
import { ownTools } from '../../../../../../../runner-host/src/tools/ownTools';
import { sessionTools } from '../../../../../../../runner-host/src/tools/sessionTools';
import { META_AGENT_TOOL_DEFS } from '../../../../mcp/metaAgentServer';
import { SESSION_CONTEXT_TOOL_SCHEMAS } from '../../../../mcp/sessionContextServer';
import { buildSessionMetaToolSchemas } from '../../../../mcp/sessionNamingServer';
import { settingsToolSchemas } from '../../../../mcp/settingsServer';
import { displayToolSchemas } from '../../../../mcp/tools/displayToolHandler';
import { getInteractiveToolSchemas } from '../../../../mcp/tools/interactiveToolHandlers';

interface Schema {
  type?: string;
  description?: string;
  enum?: string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
}
interface Tool { description: string; inputSchema: Schema }

/** Each input by its path: what it takes, and the words that explain it. */
function inputs(schema: Schema, path = '', into = new Map<string, { takes: string; words: string }>()): Map<string, { takes: string; words: string }> {
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const at = path ? `${path}.${name}` : name;
    into.set(at, { takes: `${kind(property)}${schema.required?.includes(name) ? '' : '?'}`, words: property.description ?? '' });
    inputs(property.items ?? property, at, into);
  }
  return into;
}

function kind({ type, enum: values, items, oneOf, anyOf }: Schema): string {
  const either = oneOf ?? anyOf;
  if (either) return either.map(kind).join(' | ');
  if (values) return values.join(' | ');
  return items ? `${kind(items)}[]` : type === 'integer' ? 'number' : type ?? 'anything';
}

const wordsOf = ({ description, inputSchema }: Tool, paths: string[]): string =>
  JSON.stringify([description, ...paths.map((path) => inputs(inputSchema).get(path)?.words)]);

async function desktopTools(): Promise<Map<string, Tool>> {
  const all = [
    ...META_AGENT_TOOL_DEFS, ...SESSION_CONTEXT_TOOL_SCHEMAS, ...settingsToolSchemas, ...displayToolSchemas,
    ...getInteractiveToolSchemas('s1'), ...await buildSessionMetaToolSchemas('s1'),
    ...aiTools.map((tool) => ({ ...tool, name: tool.name.replace('.', '_') })),
  ] as Array<Tool & { name: string }>;
  return new Map(all.map((tool) => [tool.name, tool]));
}

function runnerTools(): Map<string, Tool> {
  const own = ownTools('s1', { overview: {}, tools: [] }, {} as never);
  const all = [
    ...Object.values(own.nimbalyst).flat(), ...Object.values(own.host).flat(),
    ...sessionTools('s1', { journal: {} } as never), ...browserTools('s1', '/workspaces/s1', {} as never),
  ];
  return new Map(all.map(({ name, description, inputSchema }) => [name, { description, inputSchema: z.toJSONSchema(z.object(inputSchema)) as Schema }]));
}

describe('the tools of a session on a runner', () => {
  it('take what the desktop\'s take, but for what makes no sense there', async () => {
    const desktop = await desktopTools();
    const differences = [...runnerTools()].flatMap(([name, tool]) => {
      const here = inputs(desktop.get(name)?.inputSchema ?? {});
      const there = inputs(tool.inputSchema);
      return [...new Set([...here.keys(), ...there.keys()])]
        .filter((path) => here.get(path)?.takes !== there.get(path)?.takes)
        .map((path) => `${name} ${path}: ${here.get(path)?.takes ?? '-'} => ${there.get(path)?.takes ?? '-'}`);
    });
    expect(differences.sort()).toEqual([
      // Its pages are in no tab.
      'browser_open_local_preview headless: boolean? => -',
      'browser_open_session foreground: boolean? => -',
      'browser_open_session headless: boolean? => -',
      // The desktop shows it, maybe later, and decides how.
      'notify_user bypassFocusCheck: boolean? => -',
      'notify_user sessionId: string? => -',
      'notify_user silent: boolean? => -',
      // Forms can be answered too.
      'respond_to_prompt promptType: permission_request | ask_user_question_request | exit_plan_mode_request => ask_user_question_request | permission_request | exit_plan_mode_request | form_request',
      // Always on this runner, in a checkout and on a branch of its own, with Claude; the caller's model is the default.
      'spawn_session branch: string? => -',
      'spawn_session effortLevel: low | medium | high | xhigh | max | ultra? => low | medium | high | xhigh | max?',
      'spawn_session inheritModel: boolean? => -',
      'spawn_session notifyOnComplete: boolean? => -',
      'spawn_session runner: string? => -',
      'spawn_session useWorktree: boolean? => -',
      // For meta-agents, which do not run on a runner.
      'update_session_meta workflowPreset: default | implement-review-test | research? => -',
    ]);
  });

  it('are explained in the desktop\'s words, or in words that were checked against them', async () => {
    const desktop = await desktopTools();
    const own = Object.fromEntries([...runnerTools()].flatMap(([name, tool]) => {
      const counterpart = desktop.get(name);
      if (!counterpart) return [[name, 'not on the desktop']];
      const paths = [...inputs(tool.inputSchema).keys()].filter((path) => inputs(counterpart.inputSchema).has(path));
      const words = wordsOf(counterpart, paths);
      return words === wordsOf(tool, paths) ? [] : [[name, createHash('sha256').update(words).digest('hex').slice(0, 8)]];
    }));
    // Another value: the desktop's words changed. See whether the runner's have to, then take the new value.
    expect(own).toEqual({
      PromptForUserInput: 'c336b653',
      browser_click: '0a953951',
      browser_close_session: 'c22fa298',
      browser_evaluate: '9d76d25c',
      browser_get_page_info: 'a7656a6d',
      browser_go_back: '4a4a907e',
      browser_go_forward: '999cd68c',
      browser_list_sessions: '9e9c002d',
      browser_navigate: '27c0ae4d',
      browser_open_local_preview: '68938987',
      browser_open_session: '17c394ad',
      browser_reload: 'c0738ec4',
      browser_screenshot: 'a8bc854c',
      browser_scroll: 'dc2e1ca8',
      browser_type: 'cbcbb93a',
      display_to_user: '8e213d7a',
      forward_port: 'b2104d2a',
      get_session_result: '92d430f7',
      get_session_status: '599ebfcd',
      get_session_summary: '2ee1f2c2',
      list_spawned_sessions: '6cb6f2ab',
      notify_user: '52821e68',
      respond_to_prompt: 'b1a4af9a',
      schedule_wakeup: '15a229ca',
      send_prompt: '6741b70d',
      settings_get_overview: 'f7b8f36e',
      spawn_session: '4f159889',
    });
  });

  it('report to the session that started it in a text that the transcript shows as a card', () => {
    const child = { sessionId: 'c1', title: 'Worker', asks: [{ askId: 'q1', kind: 'question', data: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } }] };
    const { text } = updatePrompt(child as never, { reportId: 'r', event: 'session:waiting' }, [{ by: 'agent', text: 'done so far' }] as never, 'Work: branch x');
    expect(parseChildSessionUpdate(text, 'agent')).toMatchObject({
      kind: 'single',
      segments: [{ report: { title: 'Worker', sessionId: 'c1', status: 'waiting_for_input', event: 'session:waiting', before: expect.stringContaining('promptId: "q1"') } }],
    });
  });
});
