// Nimbalyst's tools in a runner session, in groups that the user can turn off in
// Settings > Runners. A session keeps the groups it started with: another list of tools
// would make Claude read the whole conversation again.

export interface ToolGroup {
  id: string;
  /** In Settings. */
  label: string;
  description: string;
}

export const TOOL_GROUPS = [
  { id: 'session', label: 'Title, tags and phase', description: 'The agent names its session and keeps its tags and phase up to date.' },
  { id: 'display', label: 'Charts and images', description: 'The agent shows charts, and images from its workspace, in the transcript.' },
  { id: 'forms', label: 'Forms', description: 'The agent asks for several things at once in one form. Its single questions work without this.' },
  { id: 'sessions', label: 'Other sessions', description: 'The agent starts sessions on the same runner, gives them prompts and reads their results. It can also send you a notification.' },
  { id: 'wakeups', label: 'Wakeups', description: 'The agent has itself started again at a later time.' },
  { id: 'browser', label: 'Browser and screenshots', description: 'The agent opens pages in a browser in its own VM, for example its dev server, and shows screenshots of them.' },
  { id: 'ports', label: 'Dev servers', description: 'The agent opens a port of its dev container on your computer.' },
  { id: 'settings', label: 'App settings', description: "The agent reads Nimbalyst's settings and changes them when you ask for it." },
] as const satisfies readonly ToolGroup[];

export type ToolGroupId = (typeof TOOL_GROUPS)[number]['id'];

export const DEFAULT_TOOL_GROUPS: readonly ToolGroupId[] = TOOL_GROUPS.map(({ id }) => id);

/** The groups among these names; one that this version does not know is left out. */
export function knownToolGroups(names: readonly string[]): ToolGroupId[] {
  return DEFAULT_TOOL_GROUPS.filter((id) => names.includes(id));
}
