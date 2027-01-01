// The sessions that the runner's turn host drives (packages/runner-host), as the daemon
// serves them: it starts their Claude, brings up their VMs, and moves commits between them.
// What the host asks for arrives over turnHost.ts.
import { randomUUID } from 'node:crypto';

import type { RpcError, RunnerToControl } from '../protocol/messages.ts';
import type { PutHeadResult } from '../protocol/hostIpc.ts';
import { validateSessionId, type SessionStore } from './containers.ts';
import { DaemonError } from './errors.ts';
import type { ExecTarget } from './exec.ts';
import type { OpRunner } from './ops.ts';
import type { ClaudeSpec, LocalClient, ProcessManager } from './processManager.ts';
import type { SessionSaver } from './sessionSaver.ts';

/** How long a VM that was brought up for a turn of the host waits for that turn. */
const TURN_EXPECTED_MS = 60_000;
const CONTROL_AWAY: RpcError = { code: 'runner_offline', message: 'the runner has no connection to its control server' };

export interface HostedSessionsOptions {
  store: Pick<SessionStore, 'execTarget'>;
  processes: Pick<ProcessManager, 'hasClaude' | 'spawnLocal'>;
  saver: SessionSaver;
  ops?: OpRunner;
  send: (msg: RunnerToControl) => boolean | void;
  changed?: () => void;
}

/** What the daemon decides for every session, whoever drives it. */
export interface DaemonGates {
  assertNotStopping(): void;
  assertNotPaused(sessionId: string): void;
  /** Everything in the session's VM is being ended. */
  isEnding(sessionId: string): boolean;
  claudeSpec(sessionId: string, request: { args?: unknown; env?: unknown; cwd?: unknown }): ClaudeSpec;
}

export class HostedSessions {
  private readonly opts: HostedSessionsOptions;
  private readonly gates: DaemonGates;
  /** The control server's answers to `ensure` that are awaited. */
  private readonly ensures = new Map<string, { sessionId: string; settle: (error?: RpcError) => void }>();
  /** Sessions whose VM the turn host was promised for a turn -> until when it has to start. */
  private readonly expected = new Map<string, number>();

  constructor(opts: HostedSessionsOptions, gates: DaemonGates) {
    this.opts = opts;
    this.gates = gates;
  }

  /** The control server's answer to an `ensure`. */
  ensured(id: string, error?: RpcError): void {
    this.ensures.get(id)?.settle(error);
  }

  /** The control server is gone, and with it every answer that is awaited. */
  disconnected(): void {
    for (const { settle } of [...this.ensures.values()]) settle(CONTROL_AWAY);
  }

  /** Its VM was just brought up for a turn that has not started yet. */
  expectsTurn(sessionId: string): boolean {
    return (this.expected.get(sessionId) ?? 0) > Date.now();
  }

  /** The turn host starts Claude in a session it drives. The runner counts the turn, and says so before the inventory does. */
  start(request: { processId: string; sessionId: string; args: string[]; env: Record<string, string>; cwd?: string }, client: LocalClient): void {
    this.gates.assertNotStopping();
    const { saver, processes, send } = this.opts;
    const sessionId = validateSessionId(request.sessionId);
    if (!saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    if (processes.hasClaude(sessionId)) throw new DaemonError('bad_request', `Claude is running in session ${sessionId}`);
    this.gates.assertNotPaused(sessionId);
    const spec = this.gates.claudeSpec(sessionId, request);
    this.expected.delete(sessionId);
    let turn = 0;
    processes.spawnLocal({
      ...spec,
      processId: request.processId,
      client: {
        stdout: client.stdout,
        stderr: client.stderr,
        exit: (status) => {
          send({ type: 'turn', sessionId, turn, state: 'ended' });
          client.exit(status);
        },
      },
    });
    turn = saver.started(sessionId, undefined, []);
    send({ type: 'turn', sessionId, turn, state: 'started' });
  }

  /**
   * The VM of a session the turn host drives is up for its next turn, and is not stopped as
   * idle before that turn starts. One that is not up is the control server's to start: it
   * knows what else needs the runner's memory. `runner_offline` when it cannot be asked now.
   * Resolves with the folder of the checkout.
   */
  async ensure(rawSessionId: string, waitingSince: string): Promise<string> {
    this.gates.assertNotStopping();
    const sessionId = validateSessionId(rawSessionId);
    if (!this.opts.saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    this.gates.assertNotPaused(sessionId);
    const { from, turn, config } = this.opts.saver.state(sessionId)!;
    if (!this.opts.store.execTarget(sessionId) || this.gates.isEnding(sessionId)) {
      const error = await new Promise<RpcError | undefined>((resolve) => {
        const id = randomUUID();
        this.ensures.set(id, { sessionId, settle: (failed) => {
          this.ensures.delete(id);
          resolve(failed);
        } });
        if (this.opts.send({ type: 'ensure', id, sessionId, waitingSince, ...(from ? { from } : {}) }) === false) this.ensures.get(id)!.settle(CONTROL_AWAY);
      });
      if (error) throw new DaemonError(error.code, error.message);
    }
    this.expected.set(sessionId, Date.now() + TURN_EXPECTED_MS);
    const target = this.target(sessionId);
    // A desktop gives a session its config with every start; nobody has given this one any.
    if (from && turn === 0 && config && this.opts.ops) {
      await this.opts.ops.applyStoredConfig(target, sessionId, config);
      this.expected.set(sessionId, Date.now() + TURN_EXPECTED_MS);
    }
    return target.workspaceDir;
  }

  /** The turn host makes a session of its own, for another one it drives. Its VM comes with its first turn. */
  make(rawSessionId: string, from: { sessionId: string; branch: string }): void {
    this.opts.saver.made(validateSessionId(rawSessionId), { sessionId: validateSessionId(from.sessionId), branch: from.branch });
  }

  /** Puts the commit the session's checkout is at into the runner's store, as `branch`. */
  putHead(rawSessionId: string, branch: string): Promise<PutHeadResult> {
    const { commits, host, sessionId, repoId } = this.checkout(rawSessionId);
    return commits.put(host, sessionId, repoId, branch);
  }

  /** Gets a branch out of the runner's store into the session's checkout. */
  fetchBranch(rawSessionId: string, branch: string): Promise<void> {
    const { commits, host, repoId } = this.checkout(rawSessionId);
    return commits.fetch(host, repoId, branch);
  }

  private checkout(rawSessionId: string) {
    const { hostId, workspaceDir } = this.target(rawSessionId);
    const sessionId = validateSessionId(rawSessionId);
    const repoId = this.opts.saver.state(sessionId)?.repoId;
    if (!repoId || !this.opts.ops) throw new DaemonError('bad_request', 'the session has no repository');
    return { commits: this.opts.ops.commits, host: { hostId, workspaceDir }, sessionId, repoId };
  }

  /** The turn that waits for the VM was stopped. */
  cancelEnsure(sessionId: string): void {
    this.expected.delete(sessionId);
    if ([...this.ensures.values()].some((ensure) => ensure.sessionId === sessionId)) this.opts.send({ type: 'cancel_ensure', sessionId });
  }

  /** What the turn host has ahead with a session; the inventory tells the control server. */
  planned(sessionId: string, ahead: boolean, waitingSince: number | undefined): void {
    this.opts.saver.planned(sessionId, ahead, waitingSince);
  }

  /** Where a command of the turn host runs in a session it drives. */
  target(rawSessionId: string): ExecTarget {
    this.gates.assertNotStopping();
    const sessionId = validateSessionId(rawSessionId);
    if (!this.opts.saver.isHosted(sessionId)) throw new DaemonError('bad_request', `session ${sessionId} is not driven by the turn host`);
    this.gates.assertNotPaused(sessionId);
    return this.gates.claudeSpec(sessionId, {}).target;
  }

  /** The turn host takes the session over, once no desktop runs Claude in it. */
  claim(rawSessionId: string): void {
    const sessionId = validateSessionId(rawSessionId);
    const { saver, processes } = this.opts;
    if (!saver.isHosted(sessionId) && processes.hasClaude(sessionId)) throw new DaemonError('bad_request', `Claude is running in session ${sessionId}`);
    saver.claim(sessionId);
    this.opts.changed?.();
  }
}
