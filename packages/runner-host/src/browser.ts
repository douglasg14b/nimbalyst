// The agent's browser: headless Chromium in the session's VM (docker/nim-browser.sh in
// packages/runner), driven over the DevTools protocol. It starts with the first page and
// ends with the turn (Turns), so that a waiting session does not pay for it.
import { extname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { clearEventsFor, clickEvents, focusScript, keyEventsForText, PAGE_INFO_SCRIPT, targetPointScript, type CdpParams, type PageTarget } from '@nimbalyst/runtime/ai/server/browserPage';

import type { SessionProcess } from './daemonLink.ts';

const COMMAND_MS = 30_000;
/** A page that loads longer than this is used as it is. */
const LOAD_MS = 15_000;
/** What a click sets off, such as a page of its own. */
const AFTER_CLICK_MS = 100;
/** Files of the dev container, which the browser does not have: requests to here are answered with them. */
const FILES_ORIGIN = 'http://workspace-files.localhost';
const FILE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.mp4': 'video/mp4',
};

const NO_PAGE = 'no page is open. Open one with browser_open_session; pages are open until your turn ends';
const NOT_FOUND = 'there is no such element on the page';

export interface Viewport {
  width: number;
  height: number;
}

const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800 };

export interface BrowsersOptions {
  spawn: (sessionId: string) => SessionProcess;
  /** A file of the session's dev container. */
  readFile: (sessionId: string, path: string) => Promise<Buffer>;
}

export class Browsers {
  private readonly options: BrowsersOptions;
  private readonly open = new Map<string, Browser>();

  constructor(options: BrowsersOptions) {
    this.options = options;
  }

  /** The session's browser; started when there is none. */
  of(sessionId: string): Browser {
    let browser = this.open.get(sessionId);
    if (!browser) {
      const process = this.options.spawn(sessionId);
      const started = browser = new Browser(process, (path) => this.options.readFile(sessionId, path));
      this.open.set(sessionId, started);
      const drop = (): void => {
        if (this.open.get(sessionId) === started) this.open.delete(sessionId);
      };
      process.stdin.once('finish', drop); // the turn has ended
      void process.ended.then(drop);
    }
    return browser;
  }

  /** Without starting one. */
  running(sessionId: string): Browser | undefined {
    return this.open.get(sessionId);
  }
}

type Listener = (method: string, params: CdpAnswer) => void;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the protocol's own shapes
type CdpAnswer = Record<string, any>;

/** The DevTools protocol on a process's stdin and stdout: JSON, each message ended by a NUL byte. */
class DevTools {
  private readonly process: SessionProcess;
  private readonly waiting = new Map<number, { resolve: (result: CdpAnswer) => void; reject: (error: Error) => void }>();
  /** By the protocol's session, which is a page; '' is the browser itself. */
  private readonly listeners = new Map<string, Listener>();
  private lastId = 0;
  private over = false;

  constructor(process: SessionProcess) {
    this.process = process;
    let buffered = Buffer.alloc(0);
    process.stdout.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let end = buffered.indexOf(0); end !== -1; end = buffered.indexOf(0)) {
        this.hear(JSON.parse(buffered.toString('utf8', 0, end)) as CdpAnswer);
        buffered = buffered.subarray(end + 1);
      }
    });
    void process.ended.then(() => {
      this.over = true;
      for (const { reject } of this.waiting.values()) reject(this.failure());
      this.waiting.clear();
    });
  }

  call(method: string, params: CdpParams = {}, page = ''): Promise<CdpAnswer> {
    if (this.over) return Promise.reject(this.failure());
    const id = ++this.lastId;
    let timer: ReturnType<typeof setTimeout>;
    return new Promise<CdpAnswer>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`the browser did not answer within ${COMMAND_MS / 1000} s (${method})`)), COMMAND_MS);
      this.waiting.set(id, { resolve, reject });
      this.process.stdin.write(`${JSON.stringify({ id, method, params, ...(page ? { sessionId: page } : {}) })}\0`);
    }).finally(() => {
      clearTimeout(timer);
      this.waiting.delete(id);
    });
  }

  listen(page: string, listener: Listener): void {
    this.listeners.set(page, listener);
  }

  private hear({ id, result, error, method, params, sessionId = '' }: CdpAnswer): void {
    if (id === undefined) return this.listeners.get(sessionId)?.(method, params);
    if (error) this.waiting.get(id)?.reject(new Error(error.message));
    else this.waiting.get(id)?.resolve(result);
  }

  private failure(): Error {
    const { exitCode, complaint } = this.process;
    // The shell's codes for a command that is not there.
    if (exitCode === 126 || exitCode === 127) return new Error("this session's VM was started before the runner had a browser; it has one after its next start");
    return new Error(`the browser ended${complaint.trim() ? `: ${complaint.trim().split('\n').at(-1)}` : ''}`);
  }
}

export class Browser {
  private readonly devtools: DevTools;
  private readonly readFile: (path: string) => Promise<Buffer>;
  /** In the order they were opened. */
  private readonly pages = new Map<string, Page>();
  private current: string | undefined;
  private named = 0;
  /** Pages that a page opened, on their way into `pages`. */
  private readonly arriving = new Set<Promise<void>>();

  constructor(process: SessionProcess, readFile: (path: string) => Promise<Buffer>) {
    this.devtools = new DevTools(process);
    this.readFile = readFile;
    this.devtools.listen('', (method, params) => {
      if (method === 'Target.targetCreated' && params.targetInfo.type === 'page' && params.targetInfo.openerId) this.arrive(params.targetInfo.targetId);
      if (method === 'Target.targetDestroyed') this.forget(params.targetId);
    });
    this.devtools.call('Target.setDiscoverTargets', { discover: true }).catch(() => {}); // the next call says what is wrong
  }

  /** Opens a page, or goes on in the one with this id. Its id. */
  async open(url: string, { id, viewport }: { id?: string; viewport?: Viewport } = {}): Promise<string> {
    const known = id === undefined ? undefined : this.pages.get(id);
    if (known) {
      if (viewport) await known.resize(viewport);
      await known.navigate(url);
      this.current = known.id;
      return known.id;
    }
    const page = await this.create(id, viewport);
    try {
      await page.navigate(url);
    } catch (error) {
      await this.close(page.id);
      throw error;
    }
    return page.id;
  }

  /** Opens a file of the dev container. What it refers to by a relative path comes from there too. */
  async openFile(path: string): Promise<string> {
    await this.readFile(path); // says what is wrong with it
    const page = await this.create();
    await page.serveFiles(this.readFile);
    await page.navigate(FILES_ORIGIN + path.split('/').map(encodeURIComponent).join('/'));
    return page.id;
  }

  /** The page with this id, or the one that was used last. */
  page(id?: string): Page {
    const wanted = id ?? this.current;
    const page = wanted === undefined ? undefined : this.pages.get(wanted);
    if (!page) throw new Error(id === undefined ? NO_PAGE : `there is no page ${id}; ${this.pages.size > 0 ? `open are ${[...this.pages.keys()].join(', ')}` : NO_PAGE}`);
    this.current = page.id;
    return page;
  }

  /** A click, and the ids of the pages it opened. */
  async click(page: Page, target: PageTarget & { x?: number; y?: number }): Promise<string[]> {
    const before = new Set(this.pages.keys());
    await page.click(target);
    await sleep(AFTER_CLICK_MS);
    await Promise.all(this.arriving);
    return [...this.pages.keys()].filter((id) => !before.has(id));
  }

  async list(): Promise<Array<{ sessionId: string; url: string; title: string }>> {
    const { targetInfos } = await this.devtools.call('Target.getTargets');
    return [...this.pages.values()].flatMap((page) => {
      const target = targetInfos.find(({ targetId }: CdpAnswer) => targetId === page.targetId);
      return target ? [{ sessionId: page.id, url: target.url, title: target.title }] : [];
    });
  }

  async close(id: string): Promise<void> {
    const { targetId } = this.page(id);
    await this.devtools.call('Target.closeTarget', { targetId });
    this.forget(targetId);
  }

  private async create(id?: string, viewport?: Viewport): Promise<Page> {
    const { targetId } = await this.devtools.call('Target.createTarget', { url: 'about:blank' });
    return this.add(targetId, id, viewport);
  }

  private async add(targetId: string, id = `page-${++this.named}`, viewport = DEFAULT_VIEWPORT): Promise<Page> {
    const { sessionId } = await this.devtools.call('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(id, targetId, (method, params) => this.devtools.call(method, params, sessionId));
    this.devtools.listen(sessionId, (method, params) => page.heard(method, params));
    await page.prepare(viewport);
    this.pages.set(id, page);
    this.current = id;
    return page;
  }

  private arrive(targetId: string): void {
    const added = this.add(targetId).then(() => {}, () => {}); // it may be gone already
    this.arriving.add(added);
    void added.then(() => this.arriving.delete(added));
  }

  private forget(targetId: string): void {
    for (const page of this.pages.values()) if (page.targetId === targetId) this.pages.delete(page.id);
    if (this.current !== undefined && !this.pages.has(this.current)) this.current = [...this.pages.keys()].at(-1);
  }
}

export class Page {
  readonly id: string;
  readonly targetId: string;
  private readonly call: (method: string, params?: CdpParams) => Promise<CdpAnswer>;
  private loaded: () => void = () => {};
  private readFile: ((path: string) => Promise<Buffer>) | undefined;

  constructor(id: string, targetId: string, call: (method: string, params?: CdpParams) => Promise<CdpAnswer>) {
    this.id = id;
    this.targetId = targetId;
    this.call = call;
  }

  /** Focus emulation: without it a page in the background does not take typed text. */
  async prepare(viewport: Viewport): Promise<void> {
    await Promise.all([this.call('Page.enable'), this.call('Emulation.setFocusEmulationEnabled', { enabled: true }), this.resize(viewport)]);
  }

  async resize({ width, height }: Viewport): Promise<void> {
    await this.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }

  heard(method: string, params: CdpAnswer): void {
    switch (method) {
      case 'Page.loadEventFired':
      case 'Page.navigatedWithinDocument':
        this.loaded();
        return;
      case 'Page.frameNavigated':
        if (params.type === 'BackForwardCacheRestore') this.loaded();
        return;
      case 'Page.javascriptDialogOpening':
        // An open dialog would stop the page, and everything asked of it.
        this.call('Page.handleJavaScriptDialog', { accept: params.type === 'alert' || params.type === 'beforeunload' }).catch(() => {});
        return;
      case 'Fetch.requestPaused':
        this.answerFile(params).catch(() => {}); // the page is gone
    }
  }

  async navigate(url: string): Promise<void> {
    await this.untilLoaded(async () => {
      const { errorText, loaderId } = await this.call('Page.navigate', { url });
      if (errorText) throw new Error(`${url} did not open: ${errorText}`);
      return loaderId !== undefined; // without one, only the part after # is new
    });
  }

  async reload(): Promise<void> {
    await this.untilLoaded(async () => {
      await this.call('Page.reload');
      return true;
    });
  }

  /** Goes back (-1) or forward (1) in the page's history. */
  async go(step: -1 | 1): Promise<void> {
    const { currentIndex, entries } = await this.call('Page.getNavigationHistory');
    const entry = entries[currentIndex + step];
    if (!entry) throw new Error(`there is nothing to go ${step < 0 ? 'back' : 'forward'} to`);
    await this.untilLoaded(async () => {
      await this.call('Page.navigateToHistoryEntry', { entryId: entry.id });
      return true;
    });
  }

  /** The script's value; a promise is waited for. */
  async evaluate(script: string): Promise<unknown> {
    const { result, exceptionDetails } = await this.call('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  info(): Promise<unknown> {
    return this.evaluate(PAGE_INFO_SCRIPT);
  }

  async click({ x, y, ...target }: PageTarget & { x?: number; y?: number }): Promise<void> {
    const point = x !== undefined && y !== undefined ? { x, y } : await this.show(target);
    for (const event of clickEvents(Math.round(point.x), Math.round(point.y))) await this.call('Input.dispatchMouseEvent', event);
  }

  /** Into the target, or into what has the focus. */
  async type(text: string, target: PageTarget, clear = false): Promise<void> {
    const events = keyEventsForText(text);
    if (target.selector === undefined && target.index === undefined) {
      if (clear) events.unshift(...clearEventsFor('linux'));
    } else if (!await this.evaluate(focusScript(target, clear))) throw new Error(NOT_FOUND);
    await Promise.all(events.map((event) => this.call('Input.dispatchKeyEvent', event)));
  }

  /** Scrolls the target into view. */
  async show(target: PageTarget): Promise<{ x: number; y: number }> {
    const point = await this.evaluate(targetPointScript(target)) as { x: number; y: number } | null;
    if (!point) throw new Error(NOT_FOUND);
    return point;
  }

  async screenshot(format: 'png' | 'jpeg'): Promise<Buffer> {
    const { data } = await this.call('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 80 } : {}) });
    return Buffer.from(data, 'base64');
  }

  /** From now on what this page requests from FILES_ORIGIN is read with this. */
  async serveFiles(readFile: (path: string) => Promise<Buffer>): Promise<void> {
    this.readFile = readFile;
    await this.call('Fetch.enable', { patterns: [{ urlPattern: `${FILES_ORIGIN}/*` }] });
  }

  private async answerFile({ requestId, request }: CdpAnswer): Promise<void> {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const file = await this.readFile!(path).catch(() => null);
    await this.call('Fetch.fulfillRequest', {
      requestId,
      responseCode: file ? 200 : 404,
      responseHeaders: [
        { name: 'Content-Type', value: FILE_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream' },
        // A page from elsewhere cannot use them.
        { name: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
      ],
      body: (file ?? Buffer.from('')).toString('base64'),
    });
  }

  /** start: false when nothing is loaded. */
  private async untilLoaded(start: () => Promise<boolean>): Promise<void> {
    const loaded = new Promise<void>((resolve) => (this.loaded = resolve));
    if (await start()) await Promise.race([loaded, sleep(LOAD_MS, undefined, { ref: false })]);
  }
}
