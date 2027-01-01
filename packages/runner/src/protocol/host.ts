// Desktop <-> turn host: JSON lines over a channel with op `host`. The control server
// and the daemon forward it unread.
//
// The host writes everything that happens in a session to that session's log, and to disk,
// before it tells anyone. A desktop reads the log from the number it has and is sent what
// follows. What a desktop wants done is a command with an id of its own choosing: the host
// carries out each id once and gives the same answer again when it is asked again.
import type { RpcError } from './messages.ts';

// ---------- the log ----------

/** A transcript row, as the provider writes it; the desktop stores it as it is. */
export interface LogMessage {
  source: string;
  direction: 'input' | 'output';
  content: string;
  metadata?: Record<string, unknown>;
  hidden?: boolean;
  /** Of the row a prompt makes: the prompt's id. */
  providerMessageId?: string;
  searchable?: boolean;
  searchableText?: string | null;
  messageKind?: 'user' | 'assistant' | 'tool' | 'system' | 'meta';
}

export type AskKind = 'question' | 'permission' | 'plan' | 'form';

/** Something the agent waits for a person to answer. Open until an `answered` entry names it. */
export interface Ask {
  askId: string;
  kind: AskKind;
  /** What to show; its shape belongs to the kind. */
  data: Record<string, unknown>;
}

export type AskAnswer =
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'permission'; decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }
  | { kind: 'plan'; approved: boolean; clearContext?: boolean; feedback?: string }
  /** By field id. */
  | { kind: 'form'; answers: Record<string, unknown> }
  /** Closed without an answer. */
  | { kind: 'dismissed' };

/**
 * waiting: the session has an open ask. Its turn waits for the answer, or was parked to
 * free its VM, and then the answer starts a new one.
 */
export type HostedStatus = 'idle' | 'running' | 'waiting';

/** How a turn ended. interrupted: the runner restarted or the host ended; the host continues it by itself. */
export type TurnOutcome = 'completed' | 'failed' | 'stopped' | 'interrupted' | 'usage_limit';

export interface TurnEnd {
  outcome: TurnOutcome;
  /** failed, usage_limit: what to show. */
  error?: string;
  isAuthError?: boolean;
  /** usage_limit: which one, as Claude names it, and when it ends (epoch ms), when known. */
  limitType?: string;
  resetsAtMs?: number;
  /** The last text Claude wrote, shortened, for a notification. */
  summary?: string;
  /** What Claude reported of the turn; the desktop adds it up. */
  usage?: TurnUsage;
}

/** The usage fields of the provider's `complete` chunk. */
export interface TurnUsage {
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, unknown>;
  contextFillTokens?: number;
  contextCompacted?: boolean;
}

/** A turn the host will start by itself at a time. A session has one at most. */
export interface Wakeup {
  wakeupId: string;
  /** agent: Claude asked for it. usage_limit: the session goes on when the limit that stopped it is over; its other prompts wait for that too. */
  kind: 'agent' | 'usage_limit';
  prompt: string;
  reason: string;
  /** Epoch ms. */
  fireAt: number;
}

/** The parts of a session that change; absent means unchanged, null cleared. `metadata` is merged key by key. */
export interface SessionPatch {
  title?: string;
  hasBeenNamed?: boolean;
  model?: string;
  mode?: string;
  /** As the desktop resolved them from the session and its settings. */
  effortLevel?: string;
  thinkingMode?: string;
  providerSessionId?: string | null;
  metadata?: Record<string, unknown>;
}

export type LogBody =
  | { kind: 'message'; message: LogMessage }
  /** commandId: the session.update it comes from. */
  | { kind: 'session'; patch: SessionPatch; commandId?: string }
  /** promptId: a turn started with this prompt, and has those of `others` in it too. end: a turn ended. */
  | { kind: 'status'; status: HostedStatus; promptId?: string; others?: string[]; end?: TurnEnd }
  | { kind: 'ask'; ask: Ask }
  /** answer: null when the turn ended before there was one. */
  | { kind: 'answered'; askId: string; answer: AskAnswer | null }
  /** The whole queue, in order. */
  | { kind: 'queue'; prompts: QueuedPrompt[] }
  /** null: it was carried out or cancelled. */
  | { kind: 'wakeup'; wakeup: Wakeup | null }
  /** For the desktop to do when it copies this entry, which can be much later. */
  | { kind: 'desktop'; task: DesktopTask };

/** Something an agent wants that only the user's computer can do. Doing it twice must not matter, or its id has to prevent that. */
export type DesktopTask =
  | { do: 'notify'; title: string; body: string; urgency?: 'normal' | 'critical' | 'low' }
  /** Makes a port of the session's dev container reachable on the user's computer. */
  | { do: 'port'; port: number }
  /** Calls one of the tools the desktop described in HostConfig.app. */
  | { do: 'setting'; tool: string; args: Record<string, unknown> }
  /** Gives a prompt to a session that this runner does not have. */
  | { do: 'prompt'; sessionId: string; text: string; messageKind: string };

export interface LogEntry {
  /** 1, 2, 3, ... in each session. */
  seq: number;
  /** Epoch ms. */
  at: number;
  body: LogBody;
}

// ---------- sessions, prompts and configuration ----------

export interface HostedSession {
  sessionId: string;
  /** Made with the session: a log with another id is not a continuation of the one before. */
  logId: string;
  /** The desktop's path of the project: the key of its settings here. Nothing is read from it. */
  projectPath: string;
  title: string;
  hasBeenNamed: boolean;
  /** As Nimbalyst names it, e.g. `claude-code:opus`. */
  model: string;
  mode: string;
  effortLevel?: string;
  thinkingMode?: string;
  /** Claude's own id of the conversation. */
  providerSessionId: string | null;
  metadata: Record<string, unknown>;
  /** Working directory in the dev container. */
  cwd: string;
  /** Folders of the plugins that were copied to the session. */
  plugins: string[];
}

/** How a session came to be that another one on the same runner started, without any desktop. */
export interface SessionOrigin {
  /** The session that started it. */
  createdBy: string;
  /** Where it belongs in the tree of sessions: under that one, beside it, or on its own. */
  place: 'under' | 'beside' | 'top';
  /** Whether the session that started it is told when it ends a turn, waits for an answer or fails. */
  reports: boolean;
  /** Its own branch, and the commit that starts at. */
  branch: string;
  baseSha: string;
}

/** What a desktop needs to have such a session too. */
export type MadeSession = Omit<HostedSession, 'sessionId' | 'logId' | 'cwd' | 'plugins'> & { origin: SessionOrigin };

export interface QueuedPrompt {
  promptId: string;
  text: string;
  /** Epoch ms; the host's own clock when absent. */
  queuedAt?: number;
  /** Who wrote it and why: shown with the prompt, and given to the provider as its origin. */
  origin?: string;
  /** Files of the runner, uploaded before. */
  attachments?: PromptAttachment[];
  /** The rest of what the desktop's composer gives a turn, e.g. a text selection. */
  context?: Record<string, unknown>;
  /** Problems of the setup that do not stop the turn, one line each; shown after the prompt. */
  notices?: string[];
  /** The host made it itself, e.g. for news of a background task: no desktop knows it. */
  own?: true;
}

export interface PromptAttachment {
  /** SHA-256 of the file, uploaded with `blob.put`. */
  blobId: string;
  /** The desktop's own record of it, which the transcript shows. Its file path means nothing on the runner. */
  shown: { filename: string; [field: string]: unknown };
}

/** What the host needs of the user's settings. The host works with the last one it was given. */
export interface HostConfig {
  /** null: cleared in Settings. */
  claudeToken: string | null;
  githubToken: string | null;
  /** The `env` of the user's Claude settings that a runner session gets. */
  settingsEnv: Record<string, string>;
  /** Nimbalyst's settings for Claude Code sessions. */
  claudeCode: { projectCommandsEnabled: boolean; userCommandsEnabled: boolean; promptSuggestions: boolean };
  /** Sessions that a usage limit stopped go on by themselves when it is over. */
  resumeAfterUsageLimit: boolean;
  /** Ids of TOOL_GROUPS that are on, for sessions made from now on. */
  toolGroups: string[];
  /** For sessions that a session starts: how many of them may be at work at once and be made in all, and whether what they do is reported to it by itself. */
  childSessions: { concurrent: number; lifetime: number; reports: boolean };
  /** Nimbalyst's settings as an agent may see them, and the desktop's tools that change them. */
  app: { overview: Record<string, unknown>; tools: AppTool[] };
}

export interface AppTool {
  name: string;
  description: string;
  /** JSON Schema of an object. */
  inputSchema: Record<string, unknown>;
}

export interface ProjectConfig {
  projectPath: string;
  trust: { trusted: boolean; mode: 'ask' | 'allow-all' | 'bypass-all' | null; allowAllUsesClassifier?: boolean };
  /** Claude Code permission rules that allow something in this project, from all of the user's settings. */
  allowRules: string[];
  /** Those of them that "always allow" saved for this project. */
  localAllowRules: string[];
  /** For every Claude process: git identity, the GitHub origin (NIM_GIT_ORIGIN). No tokens. */
  cliEnv: Record<string, string>;
  /** The user's MCP servers that Claude connects to from the VM, by name. */
  mcpServers: Record<string, RemoteMcpServer>;
}

export interface RemoteMcpServer {
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
}

// ---------- requests ----------

export interface HostMethods {
  /** First on every connection; also to be asked again after a `made` event. */
  hello: { params: Record<string, never>; result: HostHello };
  configure: { params: { config?: HostConfig; projects?: ProjectConfig[] }; result: Record<string, never> };
  /** Entries after `after`, oldest first. `more`: ask again from the last one. */
  'log.read': { params: { sessionId: string; after: number; limit?: number }; result: { logId: string; entries: LogEntry[]; more: boolean } };
  /** The desktop has everything up to `seq`. */
  'log.confirm': { params: { sessionId: string; seq: number }; result: Record<string, never> };

  // Commands: each has a commandId and is carried out once.
  /** The session is up on the runner. From now on this host drives it. */
  'session.create': { params: Command & { session: Omit<HostedSession, 'logId'> }; result: { logId: string } };
  /** Runs the prompt, or puts it behind the ones before it. Fails with `not_found` when one of its files is not uploaded. */
  'session.prompt': { params: Command & { sessionId: string; prompt: QueuedPrompt }; result: Record<string, never> };
  /** The waiting prompts become these, in this order; one that is not named is dropped. Leaves prompts of the host's own alone. */
  'session.queue': { params: Command & { sessionId: string; promptIds: string[] }; result: Record<string, never> };
  /** accepted: false when it is no longer open. */
  'session.answer': { params: Command & { sessionId: string; askId: string; answer: AskAnswer }; result: { accepted: boolean } };
  /** Ends the turn and drops the waiting prompts. keepQueue: the next of them runs instead. stopped: false when nothing ran. */
  'session.stop': { params: Command & { sessionId: string; keepQueue?: boolean }; result: { stopped: boolean } };
  'session.update': { params: Command & { sessionId: string; patch: SessionPatch; cwd?: string; plugins?: string[] }; result: Record<string, never> };
  /**
   * cancel, run: the wakeup with this id, dropped or carried out now; nothing when the session
   * does not have it any more. resume: the session goes on after its usage limit, whatever the setting.
   */
  'session.wakeup': {
    params: Command & { sessionId: string; action: { do: 'cancel' | 'run'; wakeupId: string } | { do: 'resume'; resetsAtMs: number } };
    result: Record<string, never>;
  };
  // No command removes a session: the host forgets one, its log too, when the runner purges it.
}
export type HostMethod = keyof HostMethods;
export type HostCommand = { [M in HostMethod]: HostMethods[M]['params'] extends Command ? M : never }[HostMethod];

export interface Command {
  commandId: string;
}

/** Where a session stands, for a desktop that was away. */
export interface HostedSummary {
  sessionId: string;
  logId: string;
  lastSeq: number;
  status: HostedStatus;
  /** The prompt of the turn that runs. */
  promptId: string | null;
  /** The desktops' prompts that wait, by id, in order. */
  queue: string[];
  asks: Ask[];
  wakeup: Wakeup | null;
  /** Of a session that another one started. */
  made?: MadeSession;
}

export interface HostHello {
  /** Made with the host's database. */
  hostId: string;
  sessions: HostedSummary[];
}

// ---------- the wire ----------

export type DesktopToHost = { [M in HostMethod]: { id: string; method: M; params: HostMethods[M]['params'] } }[HostMethod];

/** What is only worth showing while it happens; the log has the finished text. */
export type LiveUpdate =
  /** The answer's text from this position on; 0 is a new one. */
  | { type: 'text'; from: number; text: string }
  | { type: 'suggestion'; text: string }
  | { type: 'retry'; retry: Record<string, unknown> | null }
  | { type: 'context'; contextFillTokens: number };

export type HostToDesktop =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: RpcError }
  | { event: 'entry'; sessionId: string; logId: string; entry: LogEntry }
  | { event: 'live'; sessionId: string; live: LiveUpdate }
  /** A session started this one. */
  | { event: 'made'; sessionId: string };

/** `sessionId` of a channel with op `host`, which belongs to no session. */
export const HOST_CHANNEL_SESSION = 'turn-host';

/** Entries in one answer of log.read, at most. */
export const HOST_LOG_PAGE = 500;

/** Splits a byte stream into the JSON messages of its lines. A line that is no JSON is dropped. */
export class JsonLines<T> {
  private readonly pieces: Buffer[] = [];

  push(chunk: Uint8Array): T[] {
    const out: T[] = [];
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      const line = Buffer.concat([...this.pieces.splice(0), rest.subarray(0, nl)]).toString('utf8');
      rest = rest.subarray(nl + 1);
      try {
        if (line.trim()) out.push(JSON.parse(line) as T);
      } catch {
        // not a message
      }
    }
    // A copy: the caller may reuse its buffer.
    if (rest.length > 0) this.pieces.push(Buffer.from(rest));
    return out;
  }
}
