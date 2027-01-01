// A stand-in for the Claude Code CLI that a test scripts tool call by tool call. Like the
// real one it calls the SDK's hooks around every tool and asks for permission, and waits
// for each answer. The messages have the shapes of a recorded exchange with 2.1.x
// (`--input-format stream-json`), shortened.
import { randomUUID } from 'node:crypto';

import type { FakeHandle } from './fakes.ts';

type Json = Record<string, any>;
export type ClaudeScript = (claude: ScriptedClaude, prompt: string) => Promise<void>;

export class ScriptedClaude {
  readonly sessionId: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  /** Tools of in-process MCP servers, as the SDK announced them: server -> names. */
  readonly mcpTools: Record<string, string[]> = {};
  /** The MCP servers it would connect to itself. */
  mcpServers: Json = {};
  /** The text the SDK appends to the system prompt. */
  systemPrompt = '';
  /** The last prompt as it arrived, images and files included. */
  content: string | Json[] = '';
  private readonly handle: FakeHandle;
  private hooks: Record<string, Array<{ hookCallbackIds: string[] }>> = {};
  private readonly answers = new Map<string, (response: Json) => void>();
  private buffered = '';
  private failure = '';
  /** Its turns so far are over. */
  private ready: Promise<void> = Promise.resolve();

  constructor(handle: FakeHandle, script: ClaudeScript) {
    this.handle = handle;
    this.args = handle.spec.args;
    this.env = handle.spec.env;
    this.cwd = handle.spec.cwd;
    this.sessionId = this.args.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length)
      ?? (this.args.includes('--resume') ? this.args[this.args.indexOf('--resume') + 1] : randomUUID());
    handle.stdin.on('data', (chunk: Buffer) => {
      this.buffered += chunk.toString('utf8');
      for (let nl = this.buffered.indexOf('\n'); nl !== -1; nl = this.buffered.indexOf('\n')) {
        const line = this.buffered.slice(0, nl);
        this.buffered = this.buffered.slice(nl + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Json;
        if (message.type === 'control_response') this.answers.get(message.response.request_id)?.(message.response);
        else if (message.type === 'control_request') this.control(message);
        else if (message.type === 'user') this.ready = this.ready.then(() => this.turn(script, message.message.content));
      }
    });
    // stdin's end means: finish what you do, then leave.
    handle.stdin.on('end', () => void this.ready.then(() => handle.exit(0)));
  }

  /** Runs a command: hooks, permission when `ask`, and its result. */
  async bash(command: string, options: { output?: string; ask?: boolean } = {}): Promise<Json> {
    return this.tool('Bash', { command }, async () => options.output ?? '', options.ask);
  }

  /** Asks the user, as the real tool does: through the permission request. The answers are in its updatedInput. */
  async askUser(question: string, options: string[]): Promise<Record<string, string>> {
    const input = { questions: [{ question, header: 'Question', multiSelect: false, options: options.map((label) => ({ label, description: label })) }] };
    const decision = await this.tool('AskUserQuestion', input, async (updated) => JSON.stringify(updated.answers), true);
    return decision.updatedInput?.answers ?? {};
  }

  /** Presents a plan. The decision says whether to build it. */
  async exitPlan(plan: string): Promise<Json> {
    return this.tool('ExitPlanMode', { plan, planFilePath: '/tmp/plan.md' }, async () => 'approved', true);
  }

  /** Asks to be started again with this prompt. */
  async wakeMeUp(delaySeconds: number, prompt: string): Promise<Json> {
    return this.tool('ScheduleWakeup', { delaySeconds, prompt, reason: 'to look again' }, async () => 'scheduled');
  }

  /** Starts a command that outlives the turn. The returned function ends it, and Claude tells of it in a turn of its own. */
  async inBackground(command: string): Promise<(news: string) => void> {
    const task_id = `task-${randomUUID().slice(0, 8)}`;
    const about = { task_id, session_id: this.sessionId };
    await this.tool('Bash', { command, run_in_background: true }, async () => {
      this.send({ type: 'system', subtype: 'task_started', task_type: 'local_bash', description: command, uuid: randomUUID(), ...about });
      return `Command running in background with ID: ${task_id}`;
    });
    return (news) => {
      this.send({ type: 'system', subtype: 'task_notification', status: 'completed', summary: command, output_file: `/tmp/${task_id}`, uuid: randomUUID(), ...about });
      this.ready = this.ready.then(() => this.turn(async () => this.say(news), ''));
    };
  }

  /** Calls a tool of one of the SDK's in-process servers; its text result, or why it was not allowed. */
  async mcp(server: string, name: string, args: Json, options: { ask?: boolean } = {}): Promise<string> {
    let text = '';
    const decision = await this.tool(`mcp__${server}__${name}`, args, async (input, id) => {
      const { mcp_response } = await this.request({
        subtype: 'mcp_message', server_name: server,
        message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input, _meta: { 'claudecode/toolUseId': id } } },
      });
      text = (mcp_response.result?.content ?? []).map((part: Json) => part.text ?? `[${part.type}]`).join('\n') || JSON.stringify(mcp_response.error ?? {});
      return text;
    }, options.ask);
    return decision.behavior === 'allow' ? text : decision.message;
  }

  say(text: string): void {
    this.assistant([{ type: 'text', text }]);
  }

  /** The API refused the turn; the CLI reports that as a message of its own and an error result. */
  fail(text: string, extra: Json): void {
    this.failure = text;
    this.send({
      type: 'assistant', parent_tool_use_id: null, session_id: this.sessionId, uuid: randomUUID(), isApiErrorMessage: true, ...extra,
      message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }], stop_reason: 'stop_sequence', usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  /** The process ends in the middle of the turn. */
  exit(code: number): Promise<void> {
    this.handle.exit(code);
    return new Promise(() => {});
  }

  send(message: Json): void {
    this.handle.stdout.write(`${JSON.stringify(message)}\n`);
  }

  private async tool(name: string, input: Json, run: (input: Json, id: string) => Promise<string>, ask = false): Promise<Json> {
    const id = `toolu_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    this.assistant([{ type: 'tool_use', id, name, input }]);
    const decision = await this.hook('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id })
      ?? (ask ? await this.request({ subtype: 'can_use_tool', tool_name: name, input, tool_use_id: id }) : { behavior: 'allow', updatedInput: input });
    const allowed = decision.behavior === 'allow';
    const content = allowed ? await run(decision.updatedInput ?? input, id) : decision.message;
    if (allowed) await this.hook('PostToolUse', { tool_name: name, tool_input: input, tool_use_id: id, tool_response: content });
    this.send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: !allowed }] }, parent_tool_use_id: null, session_id: this.sessionId, uuid: randomUUID() });
    await this.hook('PostToolBatch', { tool_use_ids: [id] });
    return decision;
  }

  /** Calls the SDK's hooks. One can decide about the tool, and then nobody is asked for permission. */
  private async hook(event: string, input: Json): Promise<Json | undefined> {
    let decision: Json | undefined;
    for (const { hookCallbackIds } of this.hooks[event] ?? []) {
      for (const callback_id of hookCallbackIds) {
        const { hookSpecificOutput: out } = await this.request({ subtype: 'hook_callback', callback_id, input: { session_id: this.sessionId, cwd: this.handle.spec.cwd, hook_event_name: event, ...input } });
        if (out?.permissionDecision === 'allow' || out?.permissionDecision === 'deny') {
          decision = { behavior: out.permissionDecision, message: out.permissionDecisionReason, updatedInput: out.updatedInput ?? input.tool_input };
        }
      }
    }
    return decision;
  }

  private request(request: Json): Promise<Json> {
    const request_id = randomUUID();
    return new Promise((resolve) => {
      this.answers.set(request_id, (response) => resolve(response.response ?? { behavior: 'deny', message: response.error }));
      this.send({ type: 'control_request', request_id, request });
    });
  }

  private control(message: Json): void {
    const { subtype } = message.request;
    let response: Json = {};
    if (subtype === 'initialize') {
      this.hooks = message.request.hooks ?? {};
      this.systemPrompt = message.request.appendSystemPrompt ?? '';
      for (const [server, manifest] of Object.entries((message.request.sdkMcpServerManifests ?? {}) as Json)) {
        this.mcpTools[server] = (manifest.toolsListResult?.tools ?? []).map((tool: Json) => tool.name);
      }
      this.mcpServers = message.request.mcpServers ?? {};
      response = { commands: [], agents: [], output_style: 'default', available_output_styles: [], models: [], account: {}, ...(message.request.mcpServers ? { mcp_servers_applied: true } : {}) };
    } else if (subtype === 'mcp_status') response = { mcpServers: [] };
    this.send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
  }

  private async turn(script: ClaudeScript, content: string | Json[]): Promise<void> {
    this.content = content;
    this.send({
      type: 'system', subtype: 'init', session_id: this.sessionId, uuid: randomUUID(), cwd: this.handle.spec.cwd, tools: [], mcp_servers: [], model: 'claude-haiku-5-5',
      permissionMode: 'default', apiKeySource: 'none', slash_commands: [], output_style: 'default', claude_code_version: '2.1.0', skills: [], plugins: [],
    });
    await script(this, typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
    this.send({
      type: 'result', subtype: 'success', is_error: this.failure !== '', duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: this.failure, stop_reason: 'end_turn', terminal_reason: 'completed',
      session_id: this.sessionId, uuid: randomUUID(), total_cost_usd: 0, permission_denials: [],
      usage: { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200_000 } },
    });
  }

  private assistant(content: Json[]): void {
    this.send({
      type: 'assistant', parent_tool_use_id: null, session_id: this.sessionId, uuid: randomUUID(),
      message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content, stop_reason: null, usage: { input_tokens: 2, output_tokens: 3 } },
    });
  }
}
