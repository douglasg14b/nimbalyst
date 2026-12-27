// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STREAM_STDERR, STREAM_STDOUT } from '../../protocol/messages.ts';
import { DaemonError } from '../errors.ts';
import type { CommandRunner } from '../command.ts';
import { CREDENTIALS_STEP, DockerExecBackend, buildDockerExec, parseProcStats } from '../exec.ts';
import { parseDockerSize } from '../inventory.ts';
import { NEWEST_REF } from '../../protocol/transfer.ts';
import { CONVERSATION_RESTORE_SCRIPT, cwdProjectKey } from '../transfer/conversation.ts';
import { opHandle } from '../transfer/helper.ts';
import { missingFrom, validateShas } from '../transfer/store.ts';
import { ProcessManager } from '../processManager.ts';
import { FakeBackend, FakeHandle, NodeBackend, RecordingSink, TARGET, flush, waitUntil } from './fakes.ts';

function setup(opts: { ttlMs?: number; cap?: number } = {}) {
  const backend = new FakeBackend();
  const sink = new RecordingSink();
  const pm = new ProcessManager({
    backend,
    sink,
    replayBufferBytes: opts.cap ?? 1024,
    detachedTtlMs: opts.ttlMs ?? 60_000,
  });
  const spawn = (channelId = 1) =>
    pm.spawn({ channelId, sessionId: 's1', target: TARGET, args: ['-p'], env: { A: '1' }, cwd: TARGET.workspaceDir });
  return { backend, sink, pm, spawn };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ProcessManager with real local processes', () => {
  it('eof closes stdin, the process exits by itself, and exit follows its last stdout', async () => {
    const sink = new RecordingSink();
    // Upper-cases stdin; on stdin end prints a final line and exits 7.
    const script = `process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase()));
      process.stdin.on('end', () => { process.stdout.write('BYE\\n'); process.exit(7); });`;
    const pm = new ProcessManager({ backend: new NodeBackend(script), sink, replayBufferBytes: 1024, detachedTtlMs: 60_000 });
    const pid = pm.spawn({ channelId: 4, sessionId: 's1', target: TARGET, args: [], env: {}, cwd: '/' });
    pm.stdin(4, Buffer.from('hello\n'));
    await waitUntil(() => sink.data(4).map(d => d.text).join('') === 'HELLO\n');
    expect(pm.list()[0]).toMatchObject({ processId: pid, attached: true });

    pm.eof(4);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(sink.messages('exit')[0]).toEqual({ type: 'exit', channelId: 4, processId: pid, code: 7, signal: null });
    const lastData = sink.events.findLastIndex(e => e.kind === 'data');
    const exitAt = sink.events.findIndex(e => e.kind === 'msg' && e.msg.type === 'exit');
    expect(sink.data(4).map(d => d.text).join('')).toBe('HELLO\nBYE\n');
    expect(lastData).toBeLessThan(exitAt);
    expect(pm.list()).toEqual([]);
  });
});

describe('ProcessManager channel semantics', () => {
  it('sends opened before any output and forwards stdout and stderr while attached', async () => {
    const { backend, sink, spawn } = setup();
    const pid = spawn(1);
    const h = backend.handle(pid);
    h.stdout.write('{"a":1}\n');
    h.stderr.write('warn\n');
    await flush();
    expect(sink.events[0]).toEqual({ kind: 'msg', msg: { type: 'opened', channelId: 1, processId: pid, replayFromOffset: 0, replayedBytes: 0, gap: false } });
    expect(sink.data(1)).toEqual([
      { channelId: 1, stream: STREAM_STDOUT, text: '{"a":1}\n' },
      { channelId: 1, stream: STREAM_STDERR, text: 'warn\n' },
    ]);
  });

  /** Events from the `opened` for `channelId` onward. */
  const fromOpened = (sink: RecordingSink, channelId: number) =>
    sink.events.slice(sink.events.findIndex(e => e.kind === 'msg' && e.msg.type === 'opened' && e.msg.channelId === channelId));

  it('detach keeps the process and sends nothing; attach without an offset replays from the line in progress at detach, then live', async () => {
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    const h = backend.handle(pid);
    h.stdout.write('{"a":1}\n{"he');
    await flush();
    pm.detach(1);
    h.stdout.write('ad":2}\n{"b":3}\n');
    h.stderr.write('lost\n');
    pm.stdin(1, Buffer.from('dropped'));
    await flush();
    expect(sink.data().map(d => d.text)).toEqual(['{"a":1}\n{"he']);
    expect(h.stdinText).toBe('');
    expect(pm.list()).toEqual([expect.objectContaining({ processId: pid, attached: false })]);
    expect(backend.signals).toEqual([]);

    const info = pm.attach(2, pid, 's1');
    h.stdout.write('{"c":4}\n');
    await flush();
    expect(info).toEqual({ replayFromOffset: 8, replayedBytes: 19, gap: false });
    expect(fromOpened(sink, 2)).toEqual([
      { kind: 'msg', msg: { type: 'opened', channelId: 2, processId: pid, ...info } },
      { kind: 'data', channelId: 2, stream: STREAM_STDOUT, text: '{"head":2}\n{"b":3}\n' },
      { kind: 'data', channelId: 2, stream: STREAM_STDOUT, text: '{"c":4}\n' },
    ]);
    pm.stdin(2, Buffer.from('live'));
    await flush();
    expect(h.stdinText).toBe('live');
  });

  it('resumeFromOffset continues exactly where the client stopped, even mid-line', async () => {
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    const h = backend.handle(pid);
    h.stdout.write('{"a":1}\n{"b":2}\n');
    await flush();
    pm.detach(1);
    h.stdout.write('{"c":3}\n');
    await flush();
    expect(pm.attach(2, pid, 's1', 11)).toEqual({ replayFromOffset: 11, replayedBytes: 13, gap: false });
    expect(sink.data(2).map(d => d.text).join('')).toBe('":2}\n{"c":3}\n');
  });

  it('reports a gap and starts on the oldest retained line when the wanted output was evicted', async () => {
    const { backend, sink, pm, spawn } = setup({ cap: 20 });
    const a = spawn(1);
    const b = spawn(2);
    pm.detach(1);
    pm.detach(2);
    for (const pid of [a, b]) backend.handle(pid).stdout.write('{"n":1}\n{"n":2}\n{"n":3}\n');
    await flush();
    expect(() => pm.attach(3, a, 's1', 25)).toThrow(expect.objectContaining({ code: 'bad_request' }));
    expect(pm.attach(3, a, 's1', 4)).toEqual({ replayFromOffset: 8, replayedBytes: 16, gap: true });
    expect(sink.data(3).map(d => d.text).join('')).toBe('{"n":2}\n{"n":3}\n');
    // Without an offset: the output since the detach (offset 0) was partly evicted too.
    expect(pm.attach(4, b, 's1')).toEqual({ replayFromOffset: 8, replayedBytes: 16, gap: true });
  });

  it('attach to a process bound to another channel silently replaces it and starts on a line boundary', async () => {
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    const h = backend.handle(pid);
    h.stdout.write('{"x":');
    await flush();
    expect(pm.attach(2, pid)).toEqual({ replayFromOffset: 0, replayedBytes: 5, gap: false });
    pm.stdin(1, Buffer.from('old'));
    pm.stdin(2, Buffer.from('new'));
    h.stdout.write('1}\n');
    await flush();
    expect(h.stdinText).toBe('new');
    expect(sink.data(2).map(d => d.text).join('')).toBe('{"x":1}\n');
    expect(sink.data(1).map(d => d.text).join('')).toBe('{"x":');
    expect(sink.messages().filter(m => m.type !== 'opened')).toEqual([]);
  });

  it('rejects attach to an unknown process or one from another session', () => {
    const { pm, spawn } = setup();
    const pid = spawn(1);
    expect(() => pm.attach(2, 'nope')).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => pm.attach(2, pid, 'other-session')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('reports exit with a null channel for a detached process', async () => {
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    pm.detach(1);
    backend.handle(pid).exit(0);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(sink.messages('exit')[0]).toEqual({ type: 'exit', channelId: null, processId: pid, code: 0, signal: null });
    expect(backend.cleaned).toEqual([pid]);
  });

  it('detachAll releases every channel when the control server connection drops', async () => {
    const { backend, sink, pm, spawn } = setup();
    const a = spawn(1);
    const b = spawn(2);
    pm.detachAll();
    backend.handle(a).stdout.write('a\n');
    backend.handle(b).stdout.write('b\n');
    await flush();
    expect(sink.data()).toEqual([]);
    expect(pm.list().map(p => p.attached)).toEqual([false, false]);
    expect(pm.attach(7, b)).toEqual({ replayFromOffset: 0, replayedBytes: 2, gap: false });
  });

  it('refuses an invalid environment variable name without starting anything', () => {
    const { backend, pm } = setup();
    expect(() => pm.spawn({ channelId: 1, sessionId: 's1', target: TARGET, args: [], env: { 'A;rm': 'x' }, cwd: '/' })).toThrow(DaemonError);
    expect(backend.handles).toEqual([]);
    expect(pm.list()).toEqual([]);
  });
});

describe('ProcessManager kill and the detached reaper', () => {
  it('sends SIGTERM, escalates to SIGKILL after graceMs, and reports the signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { backend, sink, pm, spawn } = setup();
    backend.ignoreTerm = true;
    const pid = spawn(1);
    expect(pm.kill(pid, 'SIGTERM', 2000)).toBe(true);
    await flush();
    expect(backend.signals).toEqual([{ processId: pid, signal: 'SIGTERM' }]);
    vi.advanceTimersByTime(1999);
    expect(backend.signals).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(backend.signals.map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(sink.messages('exit')[0]).toMatchObject({ channelId: 1, processId: pid, code: null, signal: 'SIGKILL' });
  });

  it('does not escalate when the process exits on SIGTERM', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    pm.kill(pid);
    await waitUntil(() => sink.messages('exit').length === 1);
    vi.advanceTimersByTime(60_000);
    expect(backend.signals.map(s => s.signal)).toEqual(['SIGTERM']);
    expect(sink.messages('exit')[0]).toMatchObject({ signal: 'SIGTERM', code: null });
    expect(pm.kill(pid)).toBe(false);
  });

  it('kills a process left detached past the TTL, and reattaching cancels the TTL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { backend, sink, pm, spawn } = setup({ ttlMs: 10_000 });
    const kept = spawn(1);
    const reaped = spawn(2);
    pm.detach(1);
    pm.detach(2);
    vi.advanceTimersByTime(5_000);
    pm.attach(3, kept);
    vi.advanceTimersByTime(4_999);
    expect(backend.signals).toEqual([]);
    vi.advanceTimersByTime(1);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(backend.signals).toEqual([{ processId: reaped, signal: 'SIGTERM' }]);
    expect(sink.messages('exit')[0]).toMatchObject({ channelId: null, processId: reaped });
    vi.advanceTimersByTime(60_000);
    expect(pm.list()).toEqual([expect.objectContaining({ processId: kept, attached: true })]);
  });
});

describe('ProcessManager leftovers', () => {
  const line = (msg: object) => `${JSON.stringify(msg)}\n`;
  // The CLI writes the type of its result somewhere in the line, not first (2.1.358).
  const RESULT = line({ duration_api_ms: 0, stop_reason: 'end_turn', result: 'x'.repeat(500), type: 'result', subtype: 'success' });
  const system = (subtype: string, more: object = {}) => line({ type: 'system', subtype, ...more });

  /** What the CLI writes when a PreToolUse hook waits for its client (2.1.358), and what it goes on writing. */
  const QUESTION = line({ type: 'control_request', request_id: 'q1', request: { subtype: 'hook_callback', callback_id: 'hook_0' } });
  const HEARTBEAT = line({ type: 'tool_progress', tool_use_id: 'hook-PreToolUse-toolu_1-heartbeat-0', tool_name: 'PreToolUse', elapsed_time_seconds: 30, heartbeat: true });

  it('are the detached Claude processes, with how long they have had no client, whatever they write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { pm, spawn, backend } = setup();
    const orphan = spawn(1);
    const used = spawn(2);
    pm.stdin(2, Buffer.from('{"type":"user"}\n'));
    expect(pm.leftovers('s1')).toEqual([]);
    pm.detachAll();
    backend.handle(used).stdout.write(QUESTION);
    vi.setSystemTime(Date.now() + 60_000);
    backend.handle(used).stdout.write(HEARTBEAT);
    await flush();
    expect(pm.leftovers('s1')).toEqual([
      { processId: orphan, unattachedMs: 60_000, hadInput: false, superseded: false, turnOver: false, waiting: false },
      { processId: used, unattachedMs: 60_000, hadInput: true, superseded: false, turnOver: false, waiting: true },
    ]);
    pm.attach(3, used);
    expect(pm.leftovers('s1').map((p) => p.processId)).toEqual([orphan]);
    pm.stdin(3, Buffer.from('{"type":"control_response","response":{"request_id":"q1"}}\n'));
    pm.detach(3);
    expect(pm.leftovers('s1')[1]).toMatchObject({ unattachedMs: 0, waiting: false });
  });

  it('are superseded once the session starts another process without them, until a client comes back', () => {
    const { pm, spawn } = setup();
    const superseded = () => pm.leftovers('s1').map((p) => [p.processId, p.superseded]);
    const old = spawn(1);
    const parallel = spawn(2); // started while the first had its client: both may be in use
    pm.detachAll();
    expect(superseded()).toEqual([[old, false], [parallel, false]]);
    spawn(3);
    expect(superseded()).toEqual([[old, true], [parallel, true]]);
    pm.attach(4, old);
    pm.detach(4);
    expect(superseded()).toEqual([[old, false], [parallel, true]]);
  });

  it('have their turn over after its result, also when that arrives in pieces, until something new starts', async () => {
    const { pm, spawn, backend } = setup();
    const pid = spawn();
    pm.stdin(1, Buffer.from('{"type":"user"}\n'));
    const over = async (output: string): Promise<boolean> => {
      for (const piece of output.match(/[^]{1,40}/g) ?? []) backend.handle(pid).stdout.write(piece);
      await flush();
      return pm.leftovers('s1')[0].turnOver;
    };
    pm.detach(1);
    expect(await over(line({ type: 'assistant', message: { content: `{"type":"result"${'x'.repeat(2000)}` } }))).toBe(false);
    expect(await over(RESULT)).toBe(true);
    expect(await over(line({ type: 'rate_limit_event' }) + system('session_state_changed', { state: 'idle' }))).toBe(true);
    expect(await over(system('init'))).toBe(false);
    expect(await over(RESULT + system('session_state_changed', { state: 'running' }))).toBe(false);
    expect(await over(RESULT)).toBe(true);
    expect(await over('something else\n')).toBe(false);
  });

  it('have no turn over while a background task runs, or when a new prompt was sent', async () => {
    const { pm, spawn, backend } = setup();
    const pid = spawn();
    const write = async (output: string) => {
      backend.handle(pid).stdout.write(output);
      await flush();
    };
    const over = () => pm.leftovers('s1')[0].turnOver;
    await write(system('background_tasks_changed', { tasks: [{ task_id: 'a' }, { task_id: 'b' }] }) + RESULT);
    pm.detach(1);
    expect(over()).toBe(false);
    await write(system('task_notification', { task_id: 'a' }));
    expect(over()).toBe(false);
    await write(system('background_tasks_changed', { tasks: [] }));
    expect(over()).toBe(true);
    pm.attach(2, pid);
    pm.stdin(2, Buffer.from('{"type":"user","message":{}}\n'));
    pm.detach(2);
    expect(over()).toBe(false);
  });
});

describe('ProcessManager results and lost VMs', () => {
  const run = (pm: ProcessManager, channelId: number, sessionId = 's1') =>
    pm.spawn({ channelId, sessionId, target: TARGET, args: [], env: {}, cwd: '/' });

  it('gives a client that comes back after the end the rest of the output, then the exit', async () => {
    const { backend, sink, pm, spawn } = setup();
    const pid = spawn(1);
    const h = backend.handle(pid);
    h.stdout.write('{"a":1}\n');
    await flush();
    pm.detachAll();
    h.stdout.write('{"b":2}\n');
    h.exit(3);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(pm.list()).toEqual([]);

    expect(pm.attach(2, pid, 's1', 8)).toEqual({ replayFromOffset: 8, replayedBytes: 8, gap: false });
    expect(sink.data(2).map(d => d.text)).toEqual(['{"b":2}\n']);
    expect(sink.events.at(-1)).toEqual({ kind: 'msg', msg: { type: 'exit', channelId: 2, processId: pid, code: 3, signal: null } });
    // The channel is free again, and a client that lost this answer too may ask once more.
    pm.attach(2, pid, 's1', 8);
    expect(sink.messages('exit')).toHaveLength(3);
    expect(() => pm.attach(3, pid, 'other')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('keeps a result for a day when nobody was there, for minutes when someone was, and the newest ones under the cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { backend, sink, pm, spawn } = setup();
    const [away, attached] = [spawn(1), spawn(2)];
    pm.detach(1);
    for (const pid of [away, attached]) backend.handle(pid).exit(0);
    await waitUntil(() => sink.messages('exit').length === 2);
    vi.advanceTimersByTime(11 * 60_000);
    expect(() => pm.attach(3, attached)).toThrow(expect.objectContaining({ code: 'not_found' }));
    pm.attach(3, away);
    vi.advanceTimersByTime(11 * 60_000); // collected
    expect(() => pm.attach(3, away)).toThrow(expect.objectContaining({ code: 'not_found' }));

    const capped = new ProcessManager({ backend, sink, replayBufferBytes: 1024, detachedTtlMs: 60_000, results: { uncollectedMs: 1000, collectedMs: 1000, totalBytes: 1500 } });
    const pids = [1, 2].map((channel) => run(capped, channel));
    for (const pid of pids) {
      backend.handle(pid).stdout.write(`${'x'.repeat(999)}\n`);
      backend.handle(pid).exit(0);
      await waitUntil(() => capped.list().every((p) => p.processId !== pid));
    }
    expect(() => capped.attach(3, pids[0])).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(capped.attach(3, pids[1], undefined, 0)).toMatchObject({ replayedBytes: 1000 });
  });

  it('killSession counts a process as ended when docker never says so, and ignores what comes later', async () => {
    const backend = new FakeBackend();
    backend.signal = async () => {}; // the VM is gone: nothing arrives, docker exec stays
    const sink = new RecordingSink();
    const ended: string[] = [];
    const pm = new ProcessManager({ backend, sink, replayBufferBytes: 1024, detachedTtlMs: 60_000, killWaitMs: 20, onClaudeExit: (id) => ended.push(id) });
    const pid = run(pm, 1);
    await pm.killSession('s1', 10);
    expect(sink.messages('exit')).toEqual([{ type: 'exit', channelId: 1, processId: pid, code: null, signal: 'SIGKILL' }]);
    expect(backend.handle(pid).localKilled).toBe(true);
    expect(ended).toEqual(['s1']);
    backend.handle(pid).stdout.write('late');
    backend.handle(pid).stderr.write('late');
    backend.handle(pid).exit(0);
    await flush();
    await flush();
    expect(sink.data()).toEqual([]);
    expect(sink.messages('exit')).toHaveLength(1);
  });

  it('ends the processes of sessions whose VM is gone, but not the transfers that need no VM', () => {
    const { sink, pm } = setup();
    const lost = run(pm, 1, 's1');
    const alive = run(pm, 2, 's2');
    const upload = new FakeHandle({ target: TARGET, processId: 'op', args: [], env: {}, cwd: '/' });
    pm.spawnOp({ channelId: 3, sessionId: 's1', op: 'git.push', handle: upload });
    pm.endLost((id) => id === 's2', Date.now() - 1000); // listed before they started
    expect(sink.messages('exit')).toEqual([]);
    pm.endLost((id) => id === 's2');
    expect(sink.messages('exit')).toEqual([expect.objectContaining({ processId: lost })]);
    expect(pm.list().map((p) => p.processId)).toEqual([alive]);
    expect(upload.localKilled).toBe(false);
    expect(pm.running).toBe(2);
  });
});

describe('docker exec invocation', () => {
  it('keeps env values off argv and never lets a client variable steer the docker CLI', () => {
    const { args, env } = buildDockerExec(
      { target: TARGET, processId: 'p-1', args: ['--resume', 'x'], env: { DOCKER_HOST: 'tcp://evil:2375', CLAUDE_CODE_OAUTH_TOKEN: 'sekret' }, cwd: '/w' },
      { DOCKER_HOST: 'unix:///var/run/docker.sock', PATH: '/usr/bin' },
    );
    expect(args.join(' ')).not.toContain('sekret');
    expect(args.join(' ')).not.toContain('evil');
    expect(env.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
    expect(env.NIMENV_DOCKER_HOST).toBe('tcp://evil:2375');
    expect(env.NIMENV_CLAUDE_CODE_OAUTH_TOKEN).toBe('sekret');
    // runner -> session host -> dev container; the env names are passed at both levels.
    const env2 = ['-e', 'NIMENV_DOCKER_HOST', '-e', 'NIMENV_CLAUDE_CODE_OAUTH_TOKEN'];
    const script = args[args.indexOf('-c') + 1];
    expect(args).toEqual([
      'exec', '-i', ...env2, 'host-1',
      'docker', 'exec', '-i', '-u', 'node', '-w', '/w', ...env2, 'ctr-1',
      'sh', '-c', script, 'sh', '--resume', 'x',
    ]);
    expect(script).toBe(
      'export DOCKER_HOST="$NIMENV_DOCKER_HOST"; unset NIMENV_DOCKER_HOST; '
      + 'export CLAUDE_CODE_OAUTH_TOKEN="$NIMENV_CLAUDE_CODE_OAUTH_TOKEN"; unset NIMENV_CLAUDE_CODE_OAUTH_TOKEN; '
      // Runner tools go last on PATH, so a dev container's own gh wins.
      + 'export PATH="$PATH:/opt/nimbalyst/bin"; '
      + CREDENTIALS_STEP
      // The agent's processes know they run on a runner.
      + 'export DISABLE_AUTOUPDATER=1; export NIMBALYST_RUNNER=1; echo $$ > /tmp/nim-claude-p-1.pid; exec claude "$@"',
    );
  });

  it('adds origin from NIM_GIT_ORIGIN only when the client sent it, keeping the URL and GH_TOKEN off argv', () => {
    const url = 'https://github.com/acme/widgets.git';
    const { args, env } = buildDockerExec(
      { target: TARGET, processId: 'p-2', args: [], env: { NIM_GIT_ORIGIN: url, GH_TOKEN: 'github_pat_secret' }, cwd: '/w' },
      {},
    );
    const script = args[args.indexOf('-c') + 1];
    expect(args.join(' ')).not.toContain('github_pat_secret');
    expect(args.join(' ')).not.toContain(url);
    expect(env.NIMENV_GH_TOKEN).toBe('github_pat_secret');
    expect(env.NIMENV_NIM_GIT_ORIGIN).toBe(url);
    // After the exports (so $NIM_GIT_ORIGIN is set), before the CLI starts; only when origin is missing; silent and never fatal.
    const step = script.indexOf('git remote add origin "$NIM_GIT_ORIGIN"');
    expect(step).toBeGreaterThan(script.indexOf('unset NIMENV_NIM_GIT_ORIGIN'));
    expect(step).toBeLessThan(script.indexOf('exec claude'));
    expect(script).toContain('git rev-parse --is-inside-work-tree >/dev/null 2>&1 && ! git remote get-url origin >/dev/null 2>&1; then git remote add origin "$NIM_GIT_ORIGIN" >/dev/null 2>&1 || true; fi;');
    expect(script).toContain('export PATH="$PATH:/opt/nimbalyst/bin";');

    const without = buildDockerExec({ target: TARGET, processId: 'p-3', args: [], env: { GH_TOKEN: 'x' }, cwd: '/w' }, {});
    const plain = without.args[without.args.indexOf('-c') + 1];
    expect(plain).not.toContain('git ');
    expect(plain).not.toContain('credentials');
  });

  // Claude Code removes its token from the environment of what it starts, so a nested `claude` reads this file.
  it.skipIf(process.platform === 'win32')('leaves the Claude token where a nested claude reads it, and never replaces a file the CLI saved itself', () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-cred-'));
    try {
      const shm = join(root, 'shm');
      const bin = join(root, 'bin');
      const file = join(root, '.claude', '.credentials.json');
      for (const dir of [shm, bin, join(root, '.claude')]) mkdirSync(dir);
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "started $*"\n', { mode: 0o755 });
      const start = (token: string) => {
        const { args, env } = buildDockerExec({ target: TARGET, processId: 'p-4', args: ['-p'], env: { CLAUDE_CODE_OAUTH_TOKEN: token }, cwd: '/w' }, {});
        const script = args[args.indexOf('-c') + 1].replaceAll('/dev/shm', shm).replaceAll('/tmp/nim-claude-', join(root, 'pid-'));
        const run = spawnSync('sh', ['-c', script, 'sh', '-p'], { env: { ...env, HOME: root, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
        expect({ stdout: run.stdout, stderr: run.stderr }).toEqual({ stdout: 'started -p\n', stderr: '' });
      };

      start('tok-1');
      expect(JSON.parse(readFileSync(file, 'utf8')).claudeAiOauth.accessToken).toBe('tok-1');
      // Only a link is on the session's volume; the token is in memory, for this user only.
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);

      start('tok-2');
      expect(JSON.parse(readFileSync(file, 'utf8')).claudeAiOauth.accessToken).toBe('tok-2');

      // The CLI replaces the link with a real file when it saves a login or an MCP server's credentials.
      rmSync(file);
      writeFileSync(file, 'saved by the CLI');
      start('tok-3');
      expect(readFileSync(file, 'utf8')).toBe('saved by the CLI');

      // Nowhere to write it: the session still starts.
      rmSync(file);
      rmSync(shm, { recursive: true });
      start('tok-4');
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('killing the CLI process tree inside the container', () => {
  // A real stat line: pid (comm) state ppid pgrp session ... with starttime as field 22.
  const stat = (pid: number, comm: string, state: string, ppid: number, sid: number, start = pid * 10) =>
    `${pid} (${comm}) ${state} ${ppid} ${sid} ${sid} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;

  /** A docker CLI stand-in: answers the snapshot script with `tables[n]` and records every kill. */
  function fakeDocker(tables: string[][], cliPid: number) {
    const kills: string[][] = [];
    let snapshots = 0;
    const run: CommandRunner = async (_cmd, args) => {
      // Every snapshot and kill runs inside the dev container, through the session host.
      expect(args.slice(0, args.indexOf('sh'))).toEqual(['exec', 'host-1', 'docker', 'exec', '-u', 'root', 'ctr-1']);
      const script = args[args.indexOf('-c') + 1];
      const argv = args.slice(args.indexOf('-c') + 3);
      if (script.includes('/proc/[0-9]*/stat')) {
        const rows = tables[Math.min(snapshots++, tables.length - 1)];
        return { code: 0, stdout: `${script.startsWith('rm') ? '' : cliPid}\n${rows.join('\n')}\n`, stderr: '' };
      }
      kills.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    };
    return { run, kills };
  }

  it('parses stat lines whose command name contains spaces and parentheses', () => {
    expect(parseProcStats(`${stat(7, 'node (x) y', 'S', 3, 3, 555)}\n\n${stat(1, 'docker-init', 'S', 0, 1, 2)}`)).toEqual([
      { pid: 7, ppid: 3, sid: 3, state: 'S', startTime: 555 },
      { pid: 1, ppid: 0, sid: 1, state: 'S', startTime: 2 },
    ]);
  });

  const running = [
    stat(1, 'docker-init', 'S', 0, 1),
    stat(520, 'claude', 'S', 0, 520),
    stat(791, 'bash', 'S', 520, 791), // Bash tool: its own session
    stat(792, 'node', 'S', 791, 791),
    stat(793, 'node', 'S', 792, 791),
    stat(800, 'sleep', 'S', 0, 800), // another exec, unrelated
  ];
  const afterExit = [
    stat(1, 'docker-init', 'S', 0, 1),
    stat(792, 'node', 'S', 1, 791), // re-parented to PID 1: only the snapshot still knows it
    stat(793, 'node', 'Z', 1, 791), // already dead
    stat(791, 'other', 'S', 1, 900, 99_999), // pid reused by an unrelated process
    stat(800, 'sleep', 'S', 0, 800),
  ];

  it('SIGTERM goes to the CLI alone; afterwards snapshot survivors are killed, never a reused pid', async () => {
    const { run, kills } = fakeDocker([running, afterExit], 520);
    const backend = new DockerExecBackend({ run });
    await backend.signal(TARGET, 'p-1', 'SIGTERM');
    expect(kills).toEqual([['TERM', '520']]);

    backend.cleanup(TARGET, 'p-1');
    await waitUntil(() => kills.length === 2);
    expect(kills[1]).toEqual(['792']);
  });

  it('SIGKILL goes to the CLI and every descendant', async () => {
    const { run, kills } = fakeDocker([running], 520);
    await new DockerExecBackend({ run }).signal(TARGET, 'p-1', 'SIGKILL');
    expect(kills).toEqual([['KILL', '520', '791', '792', '793']]);
  });

  it('sweeps nothing after exit for a CLI that was never signalled', async () => {
    const { run, kills } = fakeDocker([[stat(792, 'node', 'S', 1, 791)]], 520);
    const backend = new DockerExecBackend({ run });
    backend.cleanup(TARGET, 'p-2');
    await flush();
    await flush();
    expect(kills).toEqual([]);
  });
});

describe('channel ops in the process manager (rev 3)', () => {
  const opHandleFor = () => new FakeHandle({ target: TARGET, processId: 'op', args: [], env: {}, cwd: '/' });

  it('a detach ends an op that the next attempt resumes, and keeps one that works on the runner alone', async () => {
    const { pm, sink, backend } = setup();
    for (const op of ['blob.put', 'save.fetch'] as const) {
      const resumable = opHandleFor();
      pm.spawnOp({ channelId: 1, sessionId: 's1', op, handle: resumable });
      pm.detach(1);
      expect(resumable.localKilled).toBe(true);
    }

    const complete = opHandleFor();
    pm.spawnOp({ channelId: 2, sessionId: 's1', op: 'git.push', handle: complete });
    pm.detach(2);
    expect(complete.localKilled).toBe(false);
    expect(backend.signals).toEqual([]); // ops are never signalled inside a container
    complete.exit(0);
    await waitUntil(() => sink.messages('exit').length === 1);
    expect(backend.cleaned).toEqual([]);
  });

  it('kill() on an op stops its local handle', () => {
    const { pm } = setup();
    const h = opHandleFor();
    const id = pm.spawnOp({ channelId: 1, sessionId: 's1', op: 'config.apply', handle: h });
    expect(pm.kill(id, 'SIGTERM')).toBe(true);
    expect(h.localKilled).toBe(true);
  });

  it('reports each start and exit through onChange', async () => {
    let changes = 0;
    const pm = new ProcessManager({ backend: new FakeBackend(), sink: new RecordingSink(), replayBufferBytes: 1024, detachedTtlMs: 60_000, onChange: () => changes++ });
    const h = opHandleFor();
    pm.spawnOp({ channelId: 1, sessionId: 's1', op: 'config.apply', handle: h });
    expect(changes).toBe(1);
    h.exit(0);
    await waitUntil(() => changes === 2);
  });
});

describe('opHandle', () => {
  it('drains stdout before closing and reports the body\'s exit code', async () => {
    const h = opHandle(async (io) => {
      io.stdout.write('a');
      await new Promise((resolve) => setTimeout(resolve, 5));
      io.stdout.write('b');
      return 3;
    });
    let out = '';
    h.stdout.on('data', (d: Buffer) => (out += d.toString()));
    h.stderr.resume();
    expect(await h.closed).toEqual({ code: 3, signal: null });
    expect(out).toBe('ab');
  });

  it('turns a thrown error into exit 1 with the message on stderr, and killLocal into SIGKILL', async () => {
    const failing = opHandle(async () => {
      throw new Error('no owner');
    });
    let err = '';
    failing.stdout.resume();
    failing.stderr.on('data', (d: Buffer) => (err += d.toString()));
    expect(await failing.closed).toEqual({ code: 1, signal: null });
    expect(err).toBe('no owner\n');

    const killed = opHandle((io) => new Promise((resolve) => io.signal.addEventListener('abort', () => resolve(0))));
    killed.stdout.resume();
    killed.stderr.resume();
    killed.killLocal();
    expect(await killed.closed).toEqual({ code: null, signal: 'SIGKILL' });
  });
});

describe('conversation.restore re-keying', () => {
  const hasShell = spawnSync('sh', ['-c', 'command -v git mktemp stat chown >/dev/null'], { windowsHide: true }).status === 0;

  it('keys a conversation folder by cwd the way the CLI does', () => {
    expect(cwdProjectKey('/workspaces/project')).toBe('-workspaces-project');
    expect(cwdProjectKey('/workspaces/e2e.gitkit_1')).toBe('-workspaces-e2e-gitkit-1');
  });

  it.skipIf(!hasShell)('moves a conversation made under another cwd into the session\'s folder and keeps the previous copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'nim-kit-'));
    try {
      const src = join(root, 'src');
      const home = join(root, 'home');
      // From a rev 3 session: the conversation lives under /workspaces/<sessionId>'s key.
      mkdirSync(join(src, '-workspaces-s1', 'conv-1', 'subagents'), { recursive: true });
      writeFileSync(join(src, '-workspaces-s1', 'conv-1.jsonl'), 'old cwd\n');
      writeFileSync(join(src, '-workspaces-s1', 'conv-1', 'subagents', 'a.jsonl'), 'sub\n');
      mkdirSync(join(home, 'projects', '-workspaces-project'), { recursive: true });
      writeFileSync(join(home, 'projects', '-workspaces-project', 'before.jsonl'), 'before\n');
      const sh = (script: string, args: string[], input?: Buffer) => spawnSync('sh', ['-c', script, 'sh', ...args], { input, windowsHide: true });
      const posixPath = (p: string) => p.replace(/\\/g, '/');
      const made = sh(`cd "$1" && git init -q && git add . && git -c user.name=a -c user.email=a@x.invalid commit -q -m c && git update-ref ${NEWEST_REF} HEAD && git rev-parse HEAD`, [posixPath(src)]);
      expect(made.status).toBe(0);
      const bundle = sh(`cd "$1" && git bundle create -q - ${NEWEST_REF}`, [posixPath(src)]);

      const r = sh(CONVERSATION_RESTORE_SCRIPT, [posixPath(home), cwdProjectKey('/workspaces/project'), made.stdout.toString().trim(), posixPath(join(root, 'store.git'))], bundle.stdout);
      expect(r.stderr.toString()).toBe('');
      expect(r.status).toBe(0);
      const key = join(home, 'projects', '-workspaces-project');
      expect(readFileSync(join(key, 'conv-1.jsonl'), 'utf8')).toBe('old cwd\n');
      expect(readFileSync(join(key, 'conv-1', 'subagents', 'a.jsonl'), 'utf8')).toBe('sub\n');
      expect(existsSync(join(home, 'projects', '-workspaces-s1'))).toBe(false);
      expect(readFileSync(join(home, 'projects.prev', '-workspaces-project', 'before.jsonl'), 'utf8')).toBe('before\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('inventory and repo input parsing', () => {
  it('parses docker\'s decimal human sizes', () => {
    expect(parseDockerSize('31B')).toBe(31);
    expect(parseDockerSize('299.4kB')).toBe(299_400);
    expect(parseDockerSize('1.12GB')).toBe(1_120_000_000);
    expect(parseDockerSize('N/A')).toBe(0);
  });

  it('reads mirror lookups: only shas reported as commits are present', () => {
    const [a, b, c] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
    expect(missingFrom([a, b, c], `${a} commit\n${b} missing\n${c} tree\n`)).toEqual([b, c]);
  });

  it('refuses shas that could reach git as options', () => {
    expect(() => validateShas(['--all'], 'since')).toThrow(DaemonError);
    expect(validateShas(undefined, 'since')).toEqual([]);
  });
});
