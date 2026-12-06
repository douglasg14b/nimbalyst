import type { RpcError } from '../protocol/messages.ts';

/** An error that maps onto a wire RpcError code. Anything else is reported as `internal`. */
export class DaemonError extends Error {
  readonly code: RpcError['code'];

  constructor(code: RpcError['code'], message: string) {
    super(message);
    this.name = 'DaemonError';
    this.code = code;
  }
}

export function toRpcError(err: unknown): RpcError {
  if (err instanceof DaemonError) return { code: err.code, message: err.message };
  return { code: 'internal', message: err instanceof Error ? err.message : String(err) };
}
