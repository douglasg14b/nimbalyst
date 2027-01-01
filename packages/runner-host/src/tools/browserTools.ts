// The browser tools: the desktop's names and inputs (packages/extensions/browser), for the
// browser beside the session's dev container. Its pages are not the user's to see, so a
// screenshot goes to both: to Claude and, with the call's result in the log, to the user.
import { posix } from 'node:path';
import { z } from 'zod';

import type { Browsers } from '../browser.ts';
import { hostTool, json, text, type HostTool, type ToolResult } from './toolKit.ts';

/** Every connected desktop is sent every screenshot. */
const MAX_PNG_BYTES = 1024 * 1024;
/** In the dev container, outside the checkout: they are not part of the work. */
const SCREENSHOTS_DIR = '/tmp/nimbalyst-screenshots';

export interface BrowserToolDeps {
  browsers: Browsers;
  /** Writes a file in the session's dev container. */
  writeInSession: (sessionId: string, path: string, data: Buffer) => Promise<void>;
}

const page = { sessionId: z.string().optional().describe('Which page, by the id that browser_open_session returned. Omit for the page you used last.') };
const target = {
  selector: z.string().optional().describe('CSS selector of the target element.'),
  index: z.number().int().optional().describe('Index of an element from a prior browser_get_page_info `interactive` list.'),
};

export function browserTools(sessionId: string, cwd: string, { browsers, writeInSession }: BrowserToolDeps): HostTool[] {
  const browser = () => browsers.of(sessionId);
  const where = async (id: string): Promise<string> => {
    const opened = (await browser().list()).find((entry) => entry.sessionId === id);
    return json({ sessionId: id, url: opened?.url, title: opened?.title });
  };

  return [
    hostTool(sessionId, 'browser_open_session',
      'Open a page in the browser beside your dev container and load a URL. `localhost` is your dev container, so it reaches a dev server you started there. Pages and cookies last until your turn ends. Dialogs are answered at once: alerts are closed, confirmations and prompts are cancelled. Returns the sessionId to use with the other browser tools.',
      {
        url: z.string().describe('http(s):// URL to load. For a file, use browser_open_local_preview.'),
        sessionId: z.string().optional().describe('Optional name for this page (e.g. "checkout"); reuse the same name with the other browser tools.'),
        width: z.number().int().positive().optional().describe('Viewport width in CSS px; 1280 by default.'),
        height: z.number().int().positive().optional().describe('Viewport height in CSS px; 800 by default.'),
      },
      async ({ url, sessionId: id, width, height }) => {
        assertWebUrl(url);
        return where(await browser().open(url, { ...(id ? { id } : {}), ...(width && height ? { viewport: { width, height } } : {}) }));
      }),

    hostTool(sessionId, 'browser_open_local_preview',
      'Open an HTML file of your workspace in the browser. Relative assets resolve. Returns the sessionId.',
      { filePath: z.string().describe('Path to an .html/.htm file, absolute or relative to your checkout.') },
      async ({ filePath }) => where(await browser().openFile(posix.resolve(cwd, filePath)))),

    hostTool(sessionId, 'browser_list_sessions', 'List the open pages of the browser.', {},
      async () => json({ sessions: await browsers.running(sessionId)?.list() ?? [] })),

    hostTool(sessionId, 'browser_close_session', 'Close a page of the browser.',
      { sessionId: z.string().describe('Id of the page to close.') },
      async ({ sessionId: id }) => {
        await browser().close(id);
        return `Closed ${id}`;
      }),

    hostTool(sessionId, 'browser_navigate', 'Navigate the page to a URL.',
      { url: z.string().describe('http(s):// URL.'), ...page },
      async ({ url, sessionId: id }) => {
        assertWebUrl(url);
        const current = browser().page(id);
        await current.navigate(url);
        return where(current.id);
      }),

    hostTool(sessionId, 'browser_reload', 'Reload the page.', page, async ({ sessionId: id }) => {
      const current = browser().page(id);
      await current.reload();
      return where(current.id);
    }),

    ...([['browser_go_back', 'back', -1], ['browser_go_forward', 'forward', 1]] as const).map(([name, direction, step]) =>
      hostTool(sessionId, name, `Go ${direction} one entry in the page's navigation history.`, page, async ({ sessionId: id }) => {
        const current = browser().page(id);
        await current.go(step);
        return where(current.id);
      })),

    hostTool(sessionId, 'browser_get_page_info',
      'Read the current page: url, title, visible text (truncated), and an indexed list of interactive elements (links, buttons, inputs). Use the returned `index` values with browser_click / browser_type. Form-field contents are never returned; each field reports `filled` (or `checked`) so you can confirm your input landed.',
      page, async ({ sessionId: id }) => json(await browser().page(id).info())),

    hostTool(sessionId, 'browser_click',
      'Click an element via a real input event. Target by CSS selector, by an index from browser_get_page_info, or by explicit x/y CSS-pixel coordinates.',
      {
        ...target,
        x: z.number().optional().describe('X coordinate in CSS px (alternative to selector/index).'),
        y: z.number().optional().describe('Y coordinate in CSS px (alternative to selector/index).'),
        ...page,
      },
      async ({ sessionId: id, ...at }) => {
        const opened = await browser().click(browser().page(id), at);
        return opened.length > 0 ? `Clicked. It opened a new page, which is now the current one: ${opened.join(', ')}` : 'Clicked.';
      }),

    hostTool(sessionId, 'browser_type',
      'Type text into an element (real character events, safe for controlled inputs). Target by selector or index; omit both to type into the focused element. Set clear=true to empty the field first.',
      { text: z.string().describe('Text to type.'), clear: z.boolean().optional().describe('Clear the field before typing.'), ...target, ...page },
      async ({ text: typed, clear, sessionId: id, ...into }) => {
        await browser().page(id).type(typed, into, clear);
        return 'Typed.';
      }),

    hostTool(sessionId, 'browser_scroll', 'Scroll the page by a delta (dx/dy) or scroll a selector/index element into view.',
      { dx: z.number().optional().describe('Horizontal scroll delta in px.'), dy: z.number().optional().describe('Vertical scroll delta in px.'), ...target, ...page },
      async ({ dx = 0, dy = 0, sessionId: id, ...to }) => {
        const current = browser().page(id);
        if (to.selector !== undefined || to.index !== undefined) await current.show(to);
        else await current.evaluate(`window.scrollBy(${dx}, ${dy})`);
        return 'Scrolled.';
      }),

    hostTool(sessionId, 'browser_evaluate',
      'Run JavaScript in the page and return its (serializable) result. The expression is awaited, so you can return a Promise. Use for reading DOM state or driving interactions selectors can’t express.',
      { script: z.string().describe('JavaScript expression to evaluate in the page.'), ...page },
      async ({ script, sessionId: id }) => json({ result: await browser().page(id).evaluate(script) })),

    hostTool(sessionId, 'browser_screenshot',
      'Take a screenshot of what the page shows in its viewport. You see it, and so does the user, in the conversation. It is also saved as a file in your dev container.',
      { label: z.string().optional().describe('Optional label, also used in the filename.'), ...page },
      async ({ label, sessionId: id }): Promise<ToolResult> => {
        const current = browser().page(id);
        const png = await current.screenshot('png');
        const [image, type] = png.length <= MAX_PNG_BYTES ? [png, 'png'] : [await current.screenshot('jpeg'), 'jpeg'];
        const path = `${SCREENSHOTS_DIR}/${fileName(label ?? current.id)}-${Date.now()}.${type === 'png' ? 'png' : 'jpg'}`;
        await writeInSession(sessionId, path, image);
        return { content: [...text(`Screenshot saved to ${path}`).content, { type: 'image', data: image.toString('base64'), mimeType: `image/${type}` }] };
      }),
  ];
}

function assertWebUrl(url: string): void {
  if (!/^(https?:\/\/|about:|data:)/i.test(url)) throw new Error(`${url} is not an http(s):// URL. For a file of your workspace, use browser_open_local_preview.`);
}

function fileName(label: string): string {
  return label.replace(/[^\w-]+/g, '-').slice(0, 60) || 'page';
}
