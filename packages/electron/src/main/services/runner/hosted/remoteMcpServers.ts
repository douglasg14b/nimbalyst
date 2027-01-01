import type { RemoteMcpServer } from '@nimbalyst/runner/protocol';

/**
 * Of the MCP servers a Claude here would get, those that a session's VM can connect to by
 * itself: the ones with a web address. Programs, and servers on this computer, are not there.
 */
export function remoteMcpServers(servers: Record<string, unknown>): Record<string, RemoteMcpServer> {
  const out: Record<string, RemoteMcpServer> = {};
  for (const [name, config] of Object.entries(servers)) {
    const { type, url, headers } = (config ?? {}) as Partial<RemoteMcpServer>;
    if ((type !== 'http' && type !== 'sse') || typeof url !== 'string' || !URL.canParse(url) || isHere(new URL(url).hostname)) continue;
    out[name] = { type, url, ...(headers ? { headers } : {}) };
  }
  return out;
}

function isHere(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || hostname === '0.0.0.0' || hostname.startsWith('127.');
}
