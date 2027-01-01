// @vitest-environment node
// Nimbalyst's tools in a runner session, called by a scripted Claude through the SDK's
// in-process servers, with a desktop that copies the log.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ClaudeScript } from '../../../runner/src/daemon/__tests__/scriptedClaude.ts';
import type { TransferRig } from '../../../runner/src/daemon/__tests__/transferRig.ts';
import { CONFIG, Desktop, project, startHostRig, until } from './hostRig.ts';

let rig: TransferRig;
let desktop: Desktop;
let stop: () => Promise<void>;
const scripts: Record<string, ClaudeScript> = {};

beforeAll(async () => {
  ({ rig, stop } = await startHostRig((claude, prompt) => scripts[Object.keys(scripts).find((name) => prompt.includes(name))!](claude, prompt)));
  desktop = await Desktop.connect(rig, [project('/projects/one'), project('/projects/ask', { trust: { trusted: true, mode: 'ask' } })]);
}, 30_000);
afterAll(async () => {
  await desktop?.close();
  await stop?.();
});

const over = (sessionId: string, turns = 1) => until(`turn ${turns} is over`, () => desktop.ends(sessionId).length === turns);

async function run(sessionId: string, prompt: string, script: ClaudeScript, extra: Parameters<Desktop['create']>[1] = {}): Promise<void> {
  scripts[prompt] = script;
  await desktop.create(sessionId, extra);
  await desktop.prompt(sessionId, prompt);
}

describe('the tools of a runner session', () => {
  it('are those of the groups it started with, and its instructions speak of them only', async () => {
    await run('g1', 'list all', async (claude) => claude.say('ok'));
    await over('g1');
    const { mcpTools, systemPrompt } = rig.claudes.at(-1)!;
    expect(mcpTools.nimbalyst).toEqual(['update_session_meta', 'display_to_user', 'PromptForUserInput']);
    expect(mcpTools['nimbalyst-host']).toEqual(expect.arrayContaining(['schedule_wakeup', 'forward_port', 'notify_user', 'settings_get_overview', 'appearance_set_theme']));
    expect(systemPrompt).toContain('on a runner');
    expect(systemPrompt).toContain('update_session_meta');
    expect(systemPrompt).toContain('PromptForUserInput');
    for (const absent of ['developer_git_commit_proposal', 'tracker', 'capture_editor_screenshot', 'excalidraw']) expect(systemPrompt).not.toContain(absent);

    await desktop.host.request('configure', { config: { ...CONFIG, toolGroups: ['display', 'from-a-newer-desktop'] } });
    await run('g2', 'list few', async (claude) => claude.say('ok'));
    await over('g2');
    expect(rig.claudes.at(-1)!.mcpTools).toEqual({ nimbalyst: ['display_to_user'] });
    expect(rig.claudes.at(-1)!.systemPrompt).not.toContain('update_session_meta');
    expect(rig.claudes.at(-1)!.systemPrompt).not.toContain('PromptForUserInput');

    // The first session keeps its own, so Claude's cache of the conversation holds.
    await desktop.prompt('g1', 'list all');
    await over('g1', 2);
    expect(rig.claudes.at(-1)!.mcpTools).toEqual(mcpTools);
    expect(rig.claudes.at(-1)!.systemPrompt).toBe(systemPrompt);
    await desktop.host.request('configure', { config: CONFIG });
  });

  it('leave the instructions alone that the user wrote or turned off', async () => {
    const preference = (value: unknown) => ({ metadata: { claudeInstructionPreferences: { 'claude-code': value } } });
    await run('i1', 'own words', async (claude) => claude.say('ok'), preference({ enabled: true, customText: 'Speak like a pirate.' }));
    await over('i1');
    expect(rig.claudes.at(-1)!.systemPrompt).toContain('Speak like a pirate.');
    expect(rig.claudes.at(-1)!.systemPrompt).not.toContain('on a runner');
    await run('i2', 'no words', async (claude) => claude.say('ok'), preference({ enabled: false }));
    await over('i2');
    expect(rig.claudes.at(-1)!.systemPrompt).not.toContain('on a runner');
  });

  it('name the session and set its tags and phase', async () => {
    const results: Array<{ before: unknown; after: unknown }> = [];
    await run('m1', 'name it', async (claude) => {
      results.push(JSON.parse(await claude.mcp('nimbalyst', 'update_session_meta', { name: 'Dark mode', add: ['feature', 'electron'], phase: 'planning' })));
      results.push(JSON.parse(await claude.mcp('nimbalyst', 'update_session_meta', { add: ['ui'], remove: ['electron'], phase: 'implementing' })));
      claude.say(await claude.mcp('nimbalyst', 'update_session_meta', {}));
    }, { title: '', hasBeenNamed: false });
    await over('m1');
    expect(results[0]).toMatchObject({ before: { name: null, tags: [] }, after: { name: 'Dark mode', tags: ['feature', 'electron'], phase: 'planning' } });
    expect(results[1].after).toEqual({ name: 'Dark mode', tags: ['feature', 'ui'], phase: 'implementing' });
    expect(desktop.bodies('m1', 'session').map(({ patch }) => patch)).toEqual(expect.arrayContaining([
      { title: 'Dark mode', hasBeenNamed: true, metadata: { tags: ['feature', 'electron'], phase: 'planning' } },
      { metadata: { tags: ['feature', 'ui'], phase: 'implementing' } },
    ]));
    expect(desktop.ends('m1')[0].summary).toContain('Error: At least one of');
  });

  it('show images from the workspace: the log has them, in the place of the call', async () => {
    mkdirSync(rig.workspace('d1'), { recursive: true });
    const png = Buffer.from('not really a png');
    writeFileSync(join(rig.workspace('d1'), 'shot.png'), png);
    writeFileSync(join(rig.workspace('d1'), 'big.png'), Buffer.alloc(3 * 1024 * 1024 + 1));
    const results: string[] = [];
    await run('d1', 'show it', async (claude) => {
      const show = (...paths: string[]) => claude.mcp('nimbalyst', 'display_to_user', { items: paths.map((path) => ({ description: path, image: { path } })) });
      results.push(await show('/workspaces/d1/shot.png', '/workspaces/d1/none.png'), await show('/workspaces/d1/big.png'), await show('shot.png'));
      claude.say('shown');
    });
    await over('d1');
    expect(results[0]).toContain('Displayed 1 item(s)');
    expect(results[0]).toContain('Error: items[1]');
    expect(results[1]).toContain('an image can have 3 MB');
    expect(results[2]).toContain('not an absolute path');
    const rows = desktop.bodies('d1', 'message').map(({ message }) => message.content);
    const call = rows.findIndex((row) => row.includes('none.png') && row.includes('"tool_use"'));
    const { content } = JSON.parse(rows[call]).message;
    expect(content[0].input.items.map(({ image }: { image: unknown }) => image)).toEqual([
      { path: '/workspaces/d1/shot.png', data: png.toString('base64'), mimeType: 'image/png' },
      { path: '/workspaces/d1/none.png' },
    ]);
    expect(rows.findIndex((row) => row.includes('Displayed 1 item(s)'))).toBeGreaterThan(call);
    expect(rows.findIndex((row) => row.includes('"shown"'))).toBeGreaterThan(rows.findIndex((row) => row.includes('not an absolute path')));
  });

  it('hand to the desktop what only that can do, also when it was away', async () => {
    const results: string[] = [];
    let away = false;
    await run('t1', 'tell the desktop', async (claude) => {
      await until('the desktop is away', () => away);
      results.push(await claude.mcp('nimbalyst-host', 'forward_port', { port: 5173 }));
      results.push(await claude.mcp('nimbalyst-host', 'notify_user', { title: 'Done', body: 'Have a look', urgency: 'critical' }));
      results.push(await claude.mcp('nimbalyst-host', 'appearance_set_theme', { theme: 'light' }));
      results.push(await claude.mcp('nimbalyst-host', 'appearance_set_theme', {}));
      results.push(await claude.mcp('nimbalyst-host', 'settings_get_overview', {}));
    });
    await desktop.close();
    away = true;
    await until('it is over', () => results.length === 5 && rig.processes().length === 0);
    desktop = await Desktop.connect(rig, []);
    await over('t1');
    expect(desktop.bodies('t1', 'desktop').map(({ task }) => task)).toEqual([
      { do: 'port', port: 5173 },
      { do: 'notify', title: 'Done', body: 'Have a look', urgency: 'critical' },
      { do: 'setting', tool: 'appearance_set_theme', args: { theme: 'light' } },
    ]);
    expect(results[0]).toContain('http://localhost:5173/');
    expect(results[4]).toContain('"theme": "dark"');
  });
});

describe('the browser of a runner session', () => {
  /** Speaks as much of the DevTools protocol as the tools need, and notes when it starts, ends and what it is sent. */
  const BROWSER = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const note = (what) => appendFileSync(__dirname + '/browser.log', JSON.stringify(what) + '\\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\0');
note('started ' + process.argv[2]);
let buffered = '', targets = 0;
const loaded = (sessionId) => send({ sessionId, method: 'Page.loadEventFired', params: {} });
const answers = {
  'Target.createTarget': () => ({ targetId: 't' + ++targets }),
  'Target.attachToTarget': ({ targetId }) => ({ sessionId: 's-' + targetId }),
  'Target.getTargets': () => ({ targetInfos: Array.from({ length: targets }, (_, i) => ({ targetId: 't' + (i + 1), url: 'http://localhost/', title: 'Page ' + (i + 1) })) }),
  'Page.navigate': ({ url }, sessionId) => {
    if (url.includes('refused')) return { errorText: 'net::ERR_CONNECTION_REFUSED' };
    if (url.includes('files.localhost')) send({ sessionId, method: 'Fetch.requestPaused', params: { requestId: 'r', request: { url } } });
    else loaded(sessionId);
    return { loaderId: 'l' };
  },
  'Fetch.fulfillRequest': (params, sessionId) => (loaded(sessionId), {}),
  'Input.dispatchMouseEvent': ({ type }) => {
    if (type === 'mouseReleased') send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 't' + ++targets, type: 'page', openerId: 't1' } } });
    return {};
  },
  'Page.captureScreenshot': ({ format }) => ({ data: Buffer.from(format === 'png' ? 'x'.repeat(2 * 1024 * 1024) : 'a jpeg').toString('base64') }),
  'Runtime.evaluate': ({ expression }) => expression.includes('getBoundingClientRect') ? { result: { value: { x: 5, y: 6 } } } : { result: {}, exceptionDetails: { exception: { description: 'ReferenceError: nope' } } },
};
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  for (let end; (end = buffered.indexOf('\\0')) >= 0; buffered = buffered.slice(end + 1)) {
    const { id, method, params, sessionId } = JSON.parse(buffered.slice(0, end));
    note({ method, params });
    send({ id, sessionId, result: answers[method] ? answers[method](params, sessionId) : {} });
  }
});
process.stdin.on('end', () => note('ended'));
`;
  const noted = (): Array<string | { method: string; params: Record<string, unknown> }> =>
    readFileSync(rig.volume('browser.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const install = () => writeFileSync(rig.volume('nim-browser'), BROWSER, { mode: 0o755 });

  it('shows what it sees to Claude and the user, and is gone with the turn', async () => {
    install();
    const results: string[] = [];
    await run('b1', 'look at it', async (claude) => {
      const call = async (name: string, args = {}) => void results.push(await claude.mcp('nimbalyst-browser', name, args));
      await call('browser_screenshot');
      await call('browser_open_session', { url: 'http://localhost:5173/' });
      await call('browser_open_session', { url: 'http://refused/' });
      await call('browser_click', { selector: '#new' });
      await call('browser_evaluate', { script: 'nope' });
      await call('browser_screenshot', { label: 'My page', sessionId: 'page-1' });
      claude.say('seen');
    });
    await over('b1');
    expect(results[0]).toContain('no page is open');
    expect(JSON.parse(results[1])).toEqual({ sessionId: 'page-1', url: 'http://localhost/', title: 'Page 1' });
    expect(results[2]).toContain('ERR_CONNECTION_REFUSED');
    expect(results[3]).toContain('page-3');
    expect(results[4]).toContain('ReferenceError: nope');
    // Too big as a PNG, so it is a JPEG.
    const [, path] = /Screenshot saved to (\/tmp\/nimbalyst-screenshots\/My-page-\d+\.jpg)\n\[image\]/.exec(results[5])!;
    expect(readFileSync(path, 'utf8')).toBe('a jpeg');
    rmSync(path);
    await until('the browser has ended', () => noted().at(-1) === 'ended');
    expect(noted().filter((what) => typeof what === 'string')).toHaveLength(2);
  });

  it('opens files of the workspace, which it does not have itself', async () => {
    install();
    mkdirSync(rig.workspace('b2'), { recursive: true });
    writeFileSync(join(rig.workspace('b2'), 'my page.html'), '<h1>Hello</h1>');
    const results: string[] = [];
    await run('b2', 'open the file', async (claude) => {
      results.push(await claude.mcp('nimbalyst-browser', 'browser_open_local_preview', { filePath: 'my page.html' }));
      results.push(await claude.mcp('nimbalyst-browser', 'browser_open_local_preview', { filePath: '/workspaces/b2/none.html' }));
    });
    await over('b2');
    expect(JSON.parse(results[0])).toMatchObject({ sessionId: 'page-1' });
    expect(results[1]).toContain('Error');
    const [answer] = noted().flatMap((what) => (typeof what === 'object' && what.method === 'Fetch.fulfillRequest' ? [what.params] : []));
    expect(answer).toMatchObject({ responseCode: 200, body: Buffer.from('<h1>Hello</h1>').toString('base64') });
  });

  it('says so when the VM is from before there was one', async () => {
    rmSync(rig.volume('nim-browser'));
    let result = '';
    await run('b3', 'look in vain', async (claude) => void (result = await claude.mcp('nimbalyst-browser', 'browser_open_session', { url: 'http://localhost/' })));
    await over('b3');
    expect(result).toContain('it has one after its next start');
  });
});

describe('a form', () => {
  const FORM = { title: 'Release', fields: [{ type: 'confirm', id: 'go', label: 'Go?' }] };
  const asked = async (sessionId: string) => {
    await until('it asks', () => desktop.bodies(sessionId, 'ask').length === 1 && desktop.bodies(sessionId, 'status').at(-1)?.status === 'waiting');
    return desktop.bodies(sessionId, 'ask')[0].ask;
  };

  it('is shown without a permission, and its answer is the result of the call', async () => {
    let result = '';
    await run('f1', 'ask with a form', async (claude) => {
      result = await claude.mcp('nimbalyst', 'PromptForUserInput', FORM, { ask: true });
      claude.say('thanks');
    }, { projectPath: '/projects/ask' });
    const ask = await asked('f1');
    expect(ask).toMatchObject({ kind: 'form', data: FORM });
    const call = desktop.bodies('f1', 'message').find(({ message }) => message.content.includes('"tool_use"'))!;
    expect(JSON.parse(call.message.content).message.content[0].id).toBe(ask.askId);
    await desktop.host.command('session.answer', { sessionId: 'f1', askId: ask.askId, answer: { kind: 'form', answers: { go: true } } });
    await over('f1');
    expect(JSON.parse(result)).toMatchObject({ answers: { go: true } });
    expect(desktop.bodies('f1', 'status').map(({ status }) => status)).toEqual(['running', 'waiting', 'running', 'idle']);
  });

  it('is refused when a field lacks what its widget needs', async () => {
    let result = '';
    await run('f0', 'ask badly', async (claude) => void (result = await claude.mcp('nimbalyst', 'PromptForUserInput', { fields: [{ type: 'editText', id: 'draft', label: 'Edit it' }] })));
    await over('f0');
    expect(result).toContain('editText needs initialText');
    expect(desktop.bodies('f0', 'ask')).toEqual([]);
  });

  it('stays open when its turn is parked, and the answer goes on with it', async () => {
    const prompts: string[] = [];
    await run('f2', 'ask and leave', async (claude, prompt) => {
      prompts.push(prompt);
      if (prompt === 'ask and leave') await claude.mcp('nimbalyst', 'PromptForUserInput', FORM);
    });
    scripts['Resuming after answering'] = scripts['ask and leave'];
    const ask = await asked('f2');
    expect(await rig.parkSession('f2')).toBe(true);
    expect(desktop.bodies('f2', 'answered')).toEqual([]);
    await desktop.host.command('session.answer', { sessionId: 'f2', askId: ask.askId, answer: { kind: 'form', answers: { go: false } } });
    await over('f2');
    expect(prompts[1]).toContain('The user filled in the form "Release". By field id: {"go":false}');
    const row = desktop.bodies('f2', 'message').map(({ message }) => JSON.parse(message.content)).find(({ type }) => type === 'nimbalyst_tool_result');
    expect(JSON.parse(row.result)).toMatchObject({ answers: { go: false }, respondedBy: 'desktop' });
  });

  it('is closed when the user stops the turn', async () => {
    await run('f3', 'ask in vain', async (claude) => void await claude.mcp('nimbalyst', 'PromptForUserInput', FORM));
    const ask = await asked('f3');
    await desktop.host.command('session.stop', { sessionId: 'f3' });
    await over('f3');
    expect(desktop.ends('f3')[0].outcome).toBe('stopped');
    expect(desktop.bodies('f3', 'answered')).toEqual([{ kind: 'answered', askId: ask.askId, answer: null }]);
  });
});
