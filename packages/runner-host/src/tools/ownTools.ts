// Tools about the session itself and what the user sees of it. The ones that need the
// user's computer leave a task in the log, for the desktop to do when it copies that.
import { isAbsolute } from 'node:path';
import { z } from 'zod';

import type { DesktopTask, HostConfig, SessionPatch, ToolGroupId } from '@nimbalyst/runner/protocol';

import type { Journal } from '../journal.ts';
import type { Turns } from '../turns.ts';
import { hostTool, json, text, type HostTool } from './toolKit.ts';
import type { ShownImages } from './shownImages.ts';

export const PHASES = ['backlog', 'planning', 'implementing', 'validating', 'complete'] as const;
const MAX_NAME = 100;
/** Kept for the next connection, and said to the agent. */
const LATER = "It is done as soon as the user's computer is connected, which may be later.";

export interface OwnToolDeps {
  journal: Journal;
  turns: Pick<Turns, 'schedule' | 'asks'>;
  images: ShownImages;
}

/** By group and by the server they are on. */
export function ownTools(sessionId: string, app: HostConfig['app'], { journal, turns, images }: OwnToolDeps): { nimbalyst: Partial<Record<ToolGroupId, HostTool[]>>; host: Partial<Record<ToolGroupId, HostTool[]>> } {
  const forDesktop = (task: DesktopTask): void => journal.write(sessionId, [{ kind: 'desktop', task }]);

  const updateSessionMeta = hostTool(sessionId, 'update_session_meta',
    'Update session metadata. Set name, tags, and phase on the first call; update tags/phase on later calls. Do not rename an already-named session unless the user asks. Returns the full current metadata.',
    {
      name: z.string().max(MAX_NAME).optional().describe('Concise session name (2-5 words), descriptive part first (e.g. "Dark mode implementation"). Set on the first call only, unless the user asks for a rename.'),
      add: z.array(z.string()).optional().describe('Tags to add: lowercase hyphen-separated type of work (bug-fix, feature, refactor) and area/module (electron, runtime, ios). Reuse existing workspace tags when known.'),
      remove: z.array(z.string()).optional().describe('Tags to remove from the session'),
      phase: z.enum(PHASES).optional().describe('Kanban phase: "planning" for exploration/design, "implementing" for coding, "validating" for testing/review. Do not set "complete" on your own judgment that the work is finished — but a commit is the user\'s approval, so set it once they have committed the work this session did.'),
    },
    ({ name, add = [], remove = [], phase }) => {
      if (!name && add.length === 0 && remove.length === 0 && !phase) throw new Error('At least one of "name", "add", "remove" or "phase" must be provided.');
      const before = sessionMeta(journal, sessionId);
      const patch: SessionPatch = {
        ...(name ? { title: name, hasBeenNamed: true } : {}),
        metadata: { tags: [...new Set([...before.tags.filter((tag) => !remove.includes(tag)), ...add])], ...(phase ? { phase } : {}) },
      };
      journal.write(sessionId, [{ kind: 'session', patch }]);
      const after = sessionMeta(journal, sessionId);
      const hash = (tags: string[]): string => tags.map((tag) => `#${tag}`).join(', ');
      const summary = [
        ...(name ? [`Set name: "${name}"`] : []),
        ...(add.length > 0 ? [`Added tags: ${hash(add)}`] : []),
        ...(remove.length > 0 ? [`Removed tags: ${hash(remove)}`] : []),
        ...(phase ? [`Set phase: ${phase}`] : []),
        `Name: ${after.name}`, `Tags: ${hash(after.tags)}`, `Phase: ${after.phase ?? 'none'}`,
      ].join('\n');
      return JSON.stringify({ summary, before, after });
    }, { always: true });

  const displayToUser = hostTool(sessionId, 'display_to_user',
    'Display images or charts inline in the conversation. Each item has a description and exactly one content type: "image" (a file in this session\'s workspace or dev container — ABSOLUTE path required; URLs and relative paths are NOT supported; at most 3 MB) or "chart" (data visualization). An image that cannot be shown errors individually; other items still display.',
    {
      items: z.array(z.object({
        description: z.string().describe('Brief description of what this visual content shows'),
        image: z.object({ path: z.string().describe('ABSOLUTE path to an existing image file.') }).optional().describe('An image file to display. Provide this OR chart, not both.'),
        chart: z.object({
          chartType: z.enum(['bar', 'line', 'pie', 'area', 'scatter']),
          data: z.array(z.record(z.string(), z.unknown())).describe('Data objects with keys matching xAxisKey and yAxisKey'),
          xAxisKey: z.string().describe('Key for x-axis labels (or pie segment names)'),
          yAxisKey: z.union([z.string(), z.array(z.string())]).describe('Key(s) for y-axis values; array for multi-series'),
          colors: z.array(z.string()).optional().describe('Optional per-series colors (hex or CSS names)'),
          errorBars: z.object({
            dataKey: z.string().optional().describe('Series to attach error bars to (required when yAxisKey is an array)'),
            errorKey: z.string().optional().describe('Symmetric error values'),
            errorKeyLower: z.string().optional().describe('Asymmetric lower error values'),
            errorKeyUpper: z.string().optional().describe('Asymmetric upper error values'),
            strokeWidth: z.number().optional().describe('Line width (default: 2)'),
          }).optional().describe('Optional error bars (bar, line, area, scatter). Keys name fields in the data objects.'),
        }).optional().describe('A data chart to render. Provide this OR image, not both.'),
      })).min(1),
    },
    async ({ items }, { callId }) => {
      const lines = await Promise.all(items.map(async ({ description, image, chart }, i) => {
        if (!image === !chart) return { problem: `items[${i}] needs exactly one of "image" and "chart"` };
        if (chart) return { line: `- ${chart.chartType} chart: ${description}` };
        if (!isAbsolute(image!.path)) return { problem: `items[${i}]: ${image!.path} is not an absolute path` };
        return images.read(sessionId, callId, image!.path).then(() => ({ line: `- image: ${description}` }), (error: Error) => ({ problem: `items[${i}]: ${error.message}` }));
      }));
      const shown = lines.flatMap((entry) => ('line' in entry ? [entry.line] : []));
      const problems = lines.flatMap((entry) => ('problem' in entry ? [`Error: ${entry.problem}`] : []));
      const said = [...(shown.length > 0 ? [`Displayed ${shown.length} item(s):`, ...shown] : []), ...problems].join('\n');
      return shown.length > 0 ? said : { ...text(said), isError: true };
    }, { always: true });

  const promptForUserInput = hostTool(sessionId, 'PromptForUserInput', `Ask the user for structured input via a composable widget with typed fields; the answer payload is keyed by field id. The "fields" argument is an ARRAY OF OBJECTS ({ type, id, label, ... }), never an array of strings — per-type required properties are documented on the field schema.

Field types: multiSelect (pick a subset), singleSelect (branching choice), reorder (drag-to-reorder with optional delete), editText (edit a seeded draft), confirm (yes/no).

Prefer this tool over AskUserQuestion when input is richer than a flat list of options (order, removal, freeform edits, or multi-field composition). The user may be away: the call then waits until they answer.`,
  {
    title: z.string().optional().describe('Overall prompt title'),
    intro: z.string().optional().describe('1-2 sentences of context above the fields'),
    fields: z.array(FIELD).min(1),
    submitLabel: z.string().optional().describe('Submit button label (default "Confirm")'),
    cancelLabel: z.string().optional().describe('Cancel button label (default "Cancel")'),
  },
  async (args, { callId, signal }) => {
    const ids = new Set<string>();
    for (const { id, type, items, options, initialText } of args.fields) {
      if (ids.has(id)) throw new Error(`two fields have the id "${id}"`);
      ids.add(id);
      if ((type === 'multiSelect' || type === 'reorder') && !items?.length) throw new Error(`field "${id}": ${type} needs items`);
      if (type === 'editText' && initialText === undefined) throw new Error(`field "${id}": editText needs initialText, which may be empty`);
      if (type === 'singleSelect' && !options?.length) throw new Error(`field "${id}": singleSelect needs options`);
    }
    const answer = await turns.asks.form(sessionId, callId, args, signal);
    const at = { respondedBy: 'desktop', respondedAt: Date.now() };
    return answer.kind === 'form'
      ? JSON.stringify({ answers: answer.answers, ...at })
      : { ...text(JSON.stringify({ cancelled: true, ...at })), isError: true };
  }, { always: true });

  const scheduleWakeup = hostTool(sessionId, 'schedule_wakeup',
    "Schedule the current session to be re-invoked with a prompt after a delay. It fires on this session's runner, also while the user's computer is off, and starts the session's VM if that has stopped. Replaces any existing pending wakeup for this session (one wakeup per session at a time).",
    {
      delaySeconds: z.number().min(60).max(604_800).describe('Seconds from now until the wakeup fires. Min 60, max 604800 (7 days).'),
      prompt: z.string().min(1).describe('The prompt to send to the session when the wakeup fires.'),
      reason: z.string().min(1).describe('One short sentence explaining why this wakeup was scheduled. Shown to the user in the sessions UI.'),
    },
    (wish) => {
      const { wakeupId, fireAt } = turns.schedule(sessionId, wish);
      return json({ wakeupId, fireAt, fireAtIso: new Date(fireAt).toISOString(), sessionId, reason: wish.reason });
    });

  const forwardPort = hostTool(sessionId, 'forward_port',
    "Make a TCP port something listens on in your dev container reachable on the user's computer, for example a dev server you started to show a UI change or a prototype. Servers bound to localhost or to all interfaces both work. Start the server so it outlives your turn, for example `nohup setsid npm run dev > /tmp/dev.log 2>&1 < /dev/null &`, and wait until it answers before calling this. It keeps running until the session's VM stops after being idle. The user can also open and stop forwards from the runner chip in the session header.",
    { port: z.number().int().min(1).max(65_535).describe('The port in your dev container.') },
    ({ port }) => {
      forDesktop({ do: 'port', port });
      return `Port ${port} of your dev container is opened on the user's computer at http://localhost:${port}/, or at the next free port if that one is taken there; the runner chip in the session header shows it. ${LATER}`;
    });

  const notifyUser = hostTool(sessionId, 'notify_user',
    "Show a system notification on the user's computer to get their attention. Use it when something needs them and they may not be looking at the chat. When their computer is off, it is shown once that is back.",
    {
      title: z.string().min(1).describe('Short notification title.'),
      body: z.string().min(1).describe('Notification body. Keep it concise and action-oriented.'),
      urgency: z.enum(['normal', 'critical', 'low']).optional().describe("Optional urgency hint. Defaults to normal. 'critical' also sends a push notification to the user's phone, delivered even if they appear to be at their desk -- use it only when the human is genuinely blocking progress."),
    },
    ({ title, body, urgency }) => {
      forDesktop({ do: 'notify', title, body, ...(urgency ? { urgency } : {}) });
      return `The notification is on its way. ${LATER}`;
    });

  const settings = [
    hostTool(sessionId, 'settings_get_overview',
      "Read Nimbalyst's current settings, as the user's computer last sent them to this runner. Read-only.", {},
      () => json({ ok: true, after: app.overview })),
    ...app.tools.map(({ name, description, inputSchema }) =>
      hostTool(sessionId, name, `${description} This session runs on a runner: the change is made when the user's computer is connected.`, shapeOf(inputSchema), (args) => {
        forDesktop({ do: 'setting', tool: name, args });
        return `The change is on its way to the app. ${LATER}`;
      })),
  ];

  return {
    nimbalyst: { session: [updateSessionMeta], display: [displayToUser], forms: [promptForUserInput] },
    host: { sessions: [notifyUser], wakeups: [scheduleWakeup], ports: [forwardPort], settings },
  };
}

export function sessionMeta(journal: Journal, sessionId: string): { name: string | null; tags: string[]; phase: string | null } {
  const { title, metadata } = journal.db.session(sessionId)!;
  return { name: title || null, tags: Array.isArray(metadata.tags) ? metadata.tags as string[] : [], phase: typeof metadata.phase === 'string' ? metadata.phase : null };
}

function shapeOf(schema: Record<string, unknown>): z.ZodRawShape {
  return (z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) as unknown as z.ZodObject).shape;
}

const count = z.number().int().min(0);
const FIELD = z.object({
  type: z.enum(['multiSelect', 'singleSelect', 'reorder', 'editText', 'confirm']).describe('Field type discriminator.'),
  id: z.string().describe("Key for this field's answer in the response payload."),
  label: z.string().describe('Short label shown above the control.'),
  description: z.string().optional().describe('Optional longer explanation.'),
  items: z.array(z.object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string().optional(),
    badge: z.string().optional().describe('multiSelect only: short badge label.'),
    defaultChecked: z.boolean().optional().describe('multiSelect only: pre-check this item.'),
    removable: z.boolean().optional().describe('reorder only: show a delete affordance for this item.'),
  })).optional().describe('For multiSelect and reorder fields.'),
  minSelected: count.optional().describe('multiSelect: floor on selections (default 0).'),
  maxSelected: count.optional().describe('multiSelect: ceiling (default = items.length).'),
  minItems: count.optional().describe('reorder: floor when items have removable: true (default 0).'),
  options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() })).optional().describe('For singleSelect.'),
  allowOther: z.boolean().optional().describe("singleSelect: show an 'Other' textarea fallback."),
  initialText: z.string().optional().describe('editText: the seed text the user will edit.'),
  format: z.enum(['markdown', 'plain']).optional().describe("editText: how to interpret initialText and serialize the answer (default 'markdown')."),
  placeholder: z.string().optional().describe('editText: placeholder text when empty.'),
  minLength: count.optional().describe('editText: minimum length to allow submit.'),
  maxLength: count.optional().describe('editText: maximum length.'),
  defaultValue: z.boolean().optional().describe('confirm: pre-select yes or no. Omitted means unanswered -- submit stays blocked until the user picks.'),
}).describe("One field in a structured prompt. The `type` discriminator determines which other properties apply. Required-by-type: multiSelect: items[]; singleSelect: options[]; reorder: items[]; editText: initialText; confirm: optional defaultValue.");
