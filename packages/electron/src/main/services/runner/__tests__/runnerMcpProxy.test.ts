// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createProxyServer, runnerMcpServers } from '../runnerMcpProxy';

describe('runner MCP proxy', () => {
  it('lists and calls the upstream tools, and closes the upstream with the proxy', async () => {
    const upstream = new McpServer({ name: 'up', version: '1' });
    upstream.tool('echo', 'Echo', { text: z.string() }, async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }));
    let upstreamClosed = false;
    let connects = 0;

    const proxy = createProxyServer('nimbalyst-host', () => {
      connects++;
      const [toProxy, toUpstream] = InMemoryTransport.createLinkedPair();
      toUpstream.onclose = () => { upstreamClosed = true; };
      void upstream.connect(toUpstream);
      return toProxy;
    });

    const [cliSide, proxySide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(proxySide);
    const cli = new Client({ name: 'cli', version: '1' });
    await cli.connect(cliSide);

    const tools = await cli.listTools();
    expect(tools.tools.map(t => t.name)).toEqual(['echo']);
    const result = await cli.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: 'echo:hi' }]);
    expect(connects).toBe(1);

    await cli.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(upstreamClosed).toBe(true);
  });

  it('proxies URL servers and leaves command servers out', () => {
    const mapped = runnerMcpServers({
      'nimbalyst-host': { type: 'sse', url: 'http://127.0.0.1:9/mcp/host?sessionId=s1', headers: { Authorization: 'Bearer t' } },
      remote: { type: 'http', url: 'https://example.invalid/mcp' },
      local: { type: 'stdio', command: 'node', args: ['server.js'] },
    });
    expect(Object.keys(mapped)).toEqual(['nimbalyst-host', 'remote']);
    expect(mapped['nimbalyst-host']).toMatchObject({ type: 'sdk', name: 'nimbalyst-host' });
    expect(JSON.stringify(Object.keys(mapped['nimbalyst-host'] as object))).not.toContain('url');
  });
});
