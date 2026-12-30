// The desktops that are connected: answers their requests (protocol/host.ts) and tells them
// what happens in the sessions.
import { HOST_LOG_PAGE, JsonLines, type DesktopToHost, type HostMethod, type HostMethods, type HostToDesktop, type LiveUpdate, type LogEntry } from '@nimbalyst/runner/protocol';
import type { Logger } from '@nimbalyst/runner/log';

export type Handlers = { [M in Exclude<HostMethod, 'watch'>]: (params: HostMethods[M]['params']) => HostMethods[M]['result'] | Promise<HostMethods[M]['result']> };

/** An error the desktop shows as it is; anything else is the host's own fault, and `internal`. */
export class RequestError extends Error {
  readonly code: 'bad_request' | 'not_found';

  constructor(message: string, code: 'bad_request' | 'not_found' = 'bad_request') {
    super(message);
    this.code = code;
  }
}

interface Client {
  lines: JsonLines<DesktopToHost>;
  /** It said hello, so it knows what the entries it is sent belong to. */
  ready: boolean;
  watched: Set<string>;
}

export class Clients {
  private readonly clients = new Map<string, Client>();
  /** The last request of each session that has one. */
  private readonly busy = new Map<string, Promise<void>>();
  private readonly write: (clientId: string, data: Uint8Array) => void;
  private readonly handlers: Handlers;
  private readonly log: Logger;

  constructor(options: { write: (clientId: string, data: Uint8Array) => void; handlers: Handlers; logger: Logger }) {
    this.write = options.write;
    this.handlers = options.handlers;
    this.log = options.logger;
  }

  open(clientId: string): void {
    this.clients.set(clientId, { lines: new JsonLines(), ready: false, watched: new Set() });
  }

  close(clientId: string): void {
    this.clients.delete(clientId);
  }

  data(clientId: string, data: Uint8Array): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    for (const request of client.lines.push(data)) {
      const { params } = request;
      this.inOrder('session' in params ? params.session.sessionId : 'sessionId' in params ? params.sessionId : null, () => this.request(clientId, client, request));
    }
  }

  /** What is asked of one session is done one after the other: some of it takes a while. */
  private inOrder(sessionId: string | null, work: () => Promise<void>): void {
    const before = sessionId === null ? undefined : this.busy.get(sessionId);
    const done = before ? before.then(work) : work();
    if (sessionId === null) return;
    this.busy.set(sessionId, done);
    void done.then(() => {
      if (this.busy.get(sessionId) === done) this.busy.delete(sessionId);
    });
  }

  entries(sessionId: string, logId: string, entries: LogEntry[]): void {
    for (const [clientId, client] of this.clients) {
      if (client.ready) for (const entry of entries) this.send(clientId, { event: 'entry', sessionId, logId, entry });
    }
  }

  live(sessionId: string, live: LiveUpdate): void {
    for (const [clientId, client] of this.clients) {
      if (client.watched.has(sessionId)) this.send(clientId, { event: 'live', sessionId, live });
    }
  }

  private async request(clientId: string, client: Client, { id, method, params }: DesktopToHost): Promise<void> {
    try {
      let result: unknown = {};
      if (method === 'watch') {
        if (params.on) client.watched.add(params.sessionId);
        else client.watched.delete(params.sessionId);
      } else {
        const handler = this.handlers[method] as ((params: unknown) => unknown) | undefined;
        if (!handler) throw new RequestError(`unknown method ${String(method)}`);
        result = await handler(params);
        if (method === 'hello') client.ready = true;
      }
      this.send(clientId, { id, ok: true, result });
    } catch (err) {
      const { message, code = 'internal' } = err as Error & { code?: string };
      this.log.warn(`${String(method)} failed: ${message}`, { method, code });
      this.send(clientId, { id, ok: false, error: { code: code as 'internal', message } });
    }
  }

  private send(clientId: string, msg: HostToDesktop): void {
    if (this.clients.has(clientId)) this.write(clientId, Buffer.from(`${JSON.stringify(msg)}\n`));
  }
}

export function page(entries: LogEntry[], limit: number): { entries: LogEntry[]; more: boolean } {
  return { entries, more: entries.length === limit };
}

export function pageSize(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? HOST_LOG_PAGE), HOST_LOG_PAGE);
}
