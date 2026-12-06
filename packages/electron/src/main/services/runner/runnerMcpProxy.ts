/**
 * MCP servers for a runner session's CLI.
 *
 * The CLI runs in a dev container on a runner and cannot reach the servers the
 * desktop hands a local CLI (Nimbalyst's own listen on 127.0.0.1). Each URL
 * server becomes an in-process SDK server that forwards tool calls from this
 * process to the original URL, so the traffic rides the session's existing
 * stdio channel through the control server and nothing new is exposed. The URL
 * (with its sessionId query) and the auth headers stay on the desktop, so a
 * proxied call acts for the calling session exactly as a local one does.
 *
 * Command (stdio) servers are left out: they are local programs working on
 * local paths.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

interface UrlServerConfig {
  type: 'sse' | 'http';
  url: string;
  headers?: Record<string, string>;
}

/** The CLI applies its own tool timeout; the proxy must not cut a long call (e.g. one waiting on the user) short. */
const CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function isUrlServer(config: unknown): config is UrlServerConfig {
  const c = config as Partial<UrlServerConfig> | null;
  return !!c && (c.type === 'sse' || c.type === 'http') && typeof c.url === 'string';
}

export function connectUpstream(config: UrlServerConfig): Transport {
  const url = new URL(config.url);
  const headers = config.headers ?? {};
  if (config.type === 'http') return new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  return new SSEClientTransport(url, {
    requestInit: { headers },
    eventSourceInit: { fetch: (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } }) },
  });
}

/** An in-process server whose tools are the upstream server's, connected on first use and closed with the query. */
export function createProxyServer(name: string, connect: () => Transport): McpServer {
  const proxy = new McpServer({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
  let upstream: Promise<Client> | null = null;
  const client = (): Promise<Client> => {
    if (!upstream) {
      const c = new Client({ name: `nimbalyst-runner-proxy-${name}`, version: '1.0.0' });
      upstream = c.connect(connect()).then(() => c);
      upstream.catch(() => { upstream = null; });
    }
    return upstream;
  };
  proxy.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) =>
    (await client()).listTools(request.params, { signal: extra.signal }));
  proxy.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    (await client()).callTool(request.params, CallToolResultSchema, { signal: extra.signal, timeout: CALL_TIMEOUT_MS }));
  proxy.server.onclose = () => {
    const pending = upstream;
    upstream = null;
    void pending?.then(c => c.close()).catch(() => undefined);
  };
  return proxy;
}

/** Maps the desktop's MCP server config to what a runner CLI can use. */
export function runnerMcpServers(servers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (!isUrlServer(config)) continue;
    out[name] = { type: 'sdk', name, instance: createProxyServer(name, () => connectUpstream(config)) };
  }
  return out;
}
