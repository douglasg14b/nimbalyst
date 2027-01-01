// What every tool here is made of. Names, inputs and results are those of the desktop's
// tools, since the transcript shows the calls with the same widgets.
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { z } from 'zod';

export type ToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface ToolCall {
  sessionId: string;
  /** Claude's id of the call: the transcript's id of its card. */
  callId: string;
  /** Aborts when Claude no longer waits for the result. */
  signal: AbortSignal;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each tool has a shape of its own
export type HostTool = SdkMcpToolDefinition<any>;

export interface ToolOptions {
  /** Claude always has its description; it looks up the others when it needs them. */
  always?: boolean;
}

/** The result is text, or what `run` makes of it. An error becomes the call's result: Claude can go on. */
export function hostTool<Shape extends z.ZodRawShape>(
  sessionId: string, name: string, description: string, shape: Shape,
  run: (args: z.infer<z.ZodObject<Shape>>, call: ToolCall) => Promise<string | ToolResult> | string | ToolResult,
  { always }: ToolOptions = {},
): HostTool {
  return tool(name, description, shape, async (args, extra) => {
    const { _meta, signal } = extra as { _meta?: Record<string, unknown>; signal?: AbortSignal };
    try {
      const result = await run(args as z.infer<z.ZodObject<Shape>>, {
        sessionId, callId: String(_meta?.['claudecode/toolUseId'] ?? ''), signal: signal ?? new AbortController().signal,
      });
      return typeof result === 'string' ? text(result) : result;
    } catch (error) {
      return { ...text(`Error: ${(error as Error).message}`), isError: true };
    }
  }, { alwaysLoad: always ?? false }) as HostTool;
}

export function text(content: string): ToolResult {
  return { content: [{ type: 'text', text: content }] };
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
