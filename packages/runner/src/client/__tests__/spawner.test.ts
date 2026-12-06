// @vitest-environment node
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { query, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { STREAM_STDOUT } from '../../protocol/messages.ts';
import { ControlClient } from '../controlClient.ts';
import type { RunnerProcess } from '../runnerProcess.ts';
import { createRunnerSpawner } from '../spawner.ts';
import { FakeControl, type FakeConnection } from './fakeControl.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const control = await FakeControl.start();
  const client = new ControlClient({ reconnectMinMs: 10, reconnectMaxMs: 40 });
  cleanups.push(() => control.stop(), () => client.close());
  const connected = client.connect(control.url, 'good-token');
  const conn = await control.nextConnection();
  await connected;
  return { client, conn };
}

describe('createRunnerSpawner', () => {
  it('ignores the local command and cwd, passes args unchanged, and forwards only allowlisted env plus extraEnv', async () => {
    const { client, conn } = await setup();
    const seen: RunnerProcess[] = [];
    const spawn = createRunnerSpawner({
      client,
      runnerId: 'runner-1',
      sessionId: 'sess-1',
      envAllowlist: ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION', 'NOT_SET'],
      extraEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CODE_ENTRYPOINT: 'runner' },
      cwd: '/workspaces/sess-1',
      onProcess: (p) => seen.push(p),
    });
    const args = ['--output-format', 'stream-json', '--verbose', '--model', 'a b'];
    const proc = spawn({
      command: 'C:\\local\\claude.exe',
      args,
      cwd: 'C:\\Users\\someone\\project',
      env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_AGENT_SDK_VERSION: '0.3.329', PATH: '/usr/bin', HOME: '/home/me', NOT_SET: undefined },
      signal: new AbortController().signal,
    });
    expect(seen).toEqual([proc]);

    const open = await conn.take('open');
    expect(open.args).toEqual(args);
    expect(open.cwd).toBe('/workspaces/sess-1');
    expect(open.env).toEqual({ CLAUDE_AGENT_SDK_VERSION: '0.3.329', CLAUDE_CODE_ENTRYPOINT: 'runner', CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
    expect(JSON.stringify(open)).not.toContain('claude.exe');
  });

  it('kills the runner process when the forwarded abort signal fires, and at once when it is already aborted', async () => {
    const { client, conn } = await setup();
    const spawn = createRunnerSpawner({ client, runnerId: 'runner-1', sessionId: 'sess-1', envAllowlist: [] });
    const controller = new AbortController();
    spawn({ command: 'claude', args: [], env: {}, signal: controller.signal });
    const open = await conn.take('open');
    conn.opened(open, 1, 'proc-a');
    controller.abort();
    expect((await conn.take('rpc')).params).toEqual({ processId: 'proc-a', signal: 'SIGTERM' });

    const aborted = new AbortController();
    aborted.abort();
    const proc = spawn({ command: 'claude', args: [], env: {}, signal: aborted.signal });
    expect(proc.killed).toBe(true);
    const open2 = await conn.take('open');
    conn.opened(open2, 2, 'proc-b');
    expect((await conn.take('rpc')).params).toEqual({ processId: 'proc-b', signal: 'SIGTERM' });
  });
});

/** Plays a minimal Claude Code CLI over the channel: answers initialize, answers one user turn, exits on eof. */
async function playFakeCli(conn: FakeConnection, channelId: number): Promise<void> {
  const open = await conn.take('open');
  conn.opened(open, channelId, 'proc-sdk');
  const send = (message: object) => conn.sendData(channelId, STREAM_STDOUT, JSON.stringify(message) + '\n');
  const sessionId = '00000000-0000-4000-8000-000000000001';
  let buffered = '';
  const eof = conn.take('eof').then(() => {
    conn.send({ type: 'exit', channelId, processId: 'proc-sdk', code: 0, signal: null });
    return null;
  });
  for (;;) {
    const frame = await Promise.race([conn.takeData(channelId).catch(() => null), eof]);
    if (!frame) break;
    buffered += frame.payload.toString();
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as { type: string; request_id?: string; request?: { subtype: string } };
      if (message.type === 'control_request' && message.request?.subtype === 'initialize') {
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: message.request_id, response: { commands: [], agents: [], output_style: 'default', available_output_styles: [], models: [], account: {} } },
        });
      } else if (message.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
      } else if (message.type === 'user') {
        send({ type: 'system', subtype: 'init', session_id: sessionId, uuid: '00000000-0000-4000-8000-000000000002', tools: [], mcp_servers: [], model: 'fake', permissionMode: 'default', cwd: '/w', apiKeySource: 'none', slash_commands: [], output_style: 'default', claude_code_version: '0', skills: [], plugins: [] });
        send({
          type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'pong', stop_reason: 'end_turn',
          session_id: sessionId, uuid: '00000000-0000-4000-8000-000000000003', total_cost_usd: 0, modelUsage: {}, permission_denials: [],
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        });
      }
    }
  }
}

describe('Agent SDK query() over the runner spawner', () => {
  it('runs a turn against a fake CLI and ends the session with eof, then exit', async () => {
    const { client, conn } = await setup();
    let remote: RunnerProcess | undefined;
    const spawn = createRunnerSpawner({ client, runnerId: 'runner-1', sessionId: 'sess-1', envAllowlist: [], onProcess: (p) => (remote = p) });
    const spawnClaudeCodeProcess: (options: Parameters<typeof spawn>[0]) => SpawnedProcess = spawn; // RunnerProcess satisfies the SDK type
    const cli = playFakeCli(conn, 1);

    const messages: Array<{ type: string; subtype?: string; result?: string }> = [];
    for await (const message of query({ prompt: 'ping', options: { spawnClaudeCodeProcess, settingSources: [] } })) {
      messages.push(message as { type: string; subtype?: string; result?: string });
    }
    await cli;

    expect(messages.map((m) => `${m.type}/${m.subtype ?? ''}`)).toEqual(['system/init', 'result/success']);
    expect(messages[1].result).toBe('pong');
    expect(conn.sent('eof')).toEqual([{ type: 'eof', channelId: 1 }]);
    if (remote!.exitCode === null) await once(remote!, 'exit');
    expect(remote!.exitCode).toBe(0);
    expect(conn.sent('rpc')).toEqual([]); // a clean end never needed process.kill
  }, 15_000);
});
