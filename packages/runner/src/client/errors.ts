import type { RpcError } from '../protocol/messages.ts';

/**
 * Why a control server request (rpc, list_runners, open) did not succeed.
 * `incompatible`: the control server speaks another PROTOCOL_VERSION; the message says what to update.
 */
export type ControlClientErrorCode = RpcError['code'] | 'disconnected' | 'closed' | 'incompatible';

export class ControlClientError extends Error {
  readonly code: ControlClientErrorCode;
  constructor(code: ControlClientErrorCode, message: string) {
    super(message);
    this.name = 'ControlClientError';
    this.code = code;
  }
}

/**
 * Why a RunnerProcess stopped without an `exit` from the runner. Emitted as the
 * process's `error` event; the process emits no `exit` afterwards.
 * - `replaced`: another channel attached to the process; this one no longer owns it.
 * - `process_gone`: reattach found no such process. The runner keeps an ended process's
 *   output and exit for a day, so this means its VM or the runner itself went down.
 * - `spawn_interrupted`: the socket dropped after the spawn `open` was sent but before
 *   `opened` arrived. The open is not resent because that could start a second CLI.
 * - `client_closed`: `ControlClient.close()` was called; the runner process is left running.
 * - `output_gap`: a non-claude op reattached and the runner no longer had all of its
 *   stdout; the output is incomplete. Run the op again.
 * - `interrupted`: a transfer that resumes by offset (save.fetch, blob.put) lost its
 *   channel, which ends it. Open it again from the offset the receiver reached.
 * - anything else: the control server or runner refused the open.
 */
export type RunnerProcessErrorCode =
  | 'replaced'
  | 'process_gone'
  | 'spawn_interrupted'
  | 'client_closed'
  | 'output_gap'
  | 'interrupted'
  | 'incompatible'
  | RpcError['code'];

export class RunnerProcessError extends Error {
  readonly code: RunnerProcessErrorCode;
  constructor(code: RunnerProcessErrorCode, message: string) {
    super(message);
    this.name = 'RunnerProcessError';
    this.code = code;
  }
}
