// The real control server, daemon and turn host, with a scripted Claude, and a desktop
// that only has the host's protocol.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_TOOL_GROUPS, type HostConfig, type HostedSession, type HostHello, type LogBody, type LogEntry, type ProjectConfig, type QueuedPrompt } from '@nimbalyst/runner/protocol';
import { buildHost } from '../../build.mjs';
import { ControlClient } from '../../../runner/src/client/controlClient.ts';
import { HostClient } from '../../../runner/src/client/hostClient.ts';
import { createLogger, prettySink } from '../../../runner/src/log/logger.ts';
import type { ClaudeScript } from '../../../runner/src/daemon/__tests__/scriptedClaude.ts';
import { startTransferRig, type TransferRig, type TransferRigOptions } from '../../../runner/src/daemon/__tests__/transferRig.ts';

export const CONFIG: HostConfig = {
  claudeToken: 'sk-ant-oat-test-claude',
  githubToken: 'ghp_test',
  settingsEnv: {},
  claudeCode: { projectCommandsEnabled: true, userCommandsEnabled: true, promptSuggestions: false },
  resumeAfterUsageLimit: false,
  toolGroups: [...DEFAULT_TOOL_GROUPS],
  childSessions: { concurrent: 4, lifetime: 50, reports: true },
  app: {
    overview: { theme: 'dark' },
    tools: [{ name: 'appearance_set_theme', description: 'Set the theme.', inputSchema: { type: 'object', properties: { theme: { type: 'string' } }, required: ['theme'] } }],
  },
};

let built: Promise<string> | undefined;

/** The host as it ships, built once per test run. */
export function hostFile(): Promise<string> {
  return (built ??= buildHost(join(mkdtempSync(join(tmpdir(), 'runner-host-build-')), 'host.mjs')));
}

export class Desktop {
  readonly client: ControlClient;
  readonly host: HostClient;
  /** What it was sent and what it read, by session, without doubles. */
  readonly logs: Map<string, LogEntry[]>;
  readonly runnerId: string;
  hello: HostHello | undefined;

  constructor(client: ControlClient, runnerId: string, projects: ProjectConfig[], logs: Map<string, LogEntry[]>) {
    this.client = client;
    this.logs = logs;
    this.runnerId = runnerId;
    this.host = new HostClient({
      client, runnerId, retryMs: 20,
      onHello: async (hello) => {
        this.hello = hello;
        await this.host.request('configure', { config: CONFIG, projects });
        for (const { sessionId } of hello.sessions) await this.catchUp(sessionId);
      },
    });
    this.host.on('entry', (sessionId, _logId, entry) => this.add(sessionId, [entry]));
  }

  /** logs: what it has from before, when it is one that was there already. */
  static async connect(rig: TransferRig, projects: ProjectConfig[] = [project('/projects/one')], logs = new Map<string, LogEntry[]>()): Promise<Desktop> {
    const client = new ControlClient({ reconnectMinMs: 20, reconnectMaxMs: 100 });
    await client.connect(rig.url, rig.clientToken);
    const desktop = new Desktop(client, rig.runnerId, projects, logs);
    await new Promise<void>((resolve) => desktop.host.once('connected', resolve));
    return desktop;
  }

  /** Reads everything the host has that this desktop does not. */
  async catchUp(sessionId: string): Promise<void> {
    for (let more = true; more;) {
      const page = await this.host.request('log.read', { sessionId, after: this.logs.get(sessionId)?.at(-1)?.seq ?? 0 });
      this.add(sessionId, page.entries);
      more = page.more;
    }
  }

  /** The session runs on the runner, and the host drives it. */
  async create(sessionId: string, extra: Partial<HostedSession> = {}): Promise<void> {
    const { session } = await this.client.controlRpc('session.ensure', { sessionId, runnerId: this.runnerId });
    await this.host.command('session.create', {
      session: {
        sessionId, projectPath: '/projects/one', title: sessionId, hasBeenNamed: true, model: 'claude-code:haiku', mode: 'agent',
        providerSessionId: null, metadata: {}, cwd: session.workspaceDir, plugins: [], ...extra,
      },
    });
  }

  async prompt(sessionId: string, text: string, extra: Partial<QueuedPrompt> = {}): Promise<void> {
    await this.host.command('session.prompt', { sessionId, prompt: { promptId: text, text, ...extra } });
  }

  /** Puts a file on the runner, for a prompt. */
  async upload(sessionId: string, data: Buffer): Promise<string> {
    const blobId = createHash('sha256').update(data).digest('hex');
    const { session } = await this.client.controlRpc('session.ensure', { sessionId, runnerId: this.runnerId });
    const channel = this.client.openProcess({ runnerId: this.runnerId, sessionId: session.sessionId, op: 'blob.put', opArgs: { blobId, offset: 0, size: data.length } });
    channel.stdout.resume();
    channel.stderr.resume();
    channel.stdin.end(data);
    const [code] = await once(channel, 'exit');
    if (code !== 0) throw new Error(`the upload ended with code ${code}`);
    return blobId;
  }

  bodies<K extends LogBody['kind']>(sessionId: string, kind: K): Array<Extract<LogBody, { kind: K }>> {
    return (this.logs.get(sessionId) ?? []).flatMap(({ body }) => (body.kind === kind ? [body as Extract<LogBody, { kind: K }>] : []));
  }

  ends(sessionId: string) {
    return this.bodies(sessionId, 'status').flatMap(({ end }) => (end ? [end] : []));
  }

  async close(): Promise<void> {
    this.host.close();
    await this.client.close();
  }

  private add(sessionId: string, entries: LogEntry[]): void {
    const log = this.logs.get(sessionId) ?? [];
    this.logs.set(sessionId, log);
    for (const entry of entries) if (entry.seq === (log.at(-1)?.seq ?? 0) + 1) log.push(entry);
  }
}

export function project(projectPath: string, extra: Partial<ProjectConfig> = {}): ProjectConfig {
  return { projectPath, trust: { trusted: true, mode: 'bypass-all' }, allowRules: [], localAllowRules: [], cliEnv: { GIT_AUTHOR_NAME: 'Doug' }, mcpServers: {}, ...extra };
}

export async function startHostRig(claude: ClaudeScript, options: Omit<TransferRigOptions, 'claude' | 'hostFile'> = {}): Promise<{ rig: TransferRig; dir: string; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'runner-host-'));
  const logger = process.env.HOST_RIG_LOG ? createLogger({ sink: prettySink(), level: 'debug' }) : undefined;
  const rig = await startTransferRig(join(dir, 'runner'), { ...(logger ? { logger } : {}), ...options, claude, hostFile: await hostFile() });
  return {
    rig, dir,
    stop: async () => {
      await rig.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=A', '-c', 'user.email=a@example.invalid', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

export function commit(checkout: string, file: string): string {
  writeFileSync(join(checkout, file), file);
  git(checkout, 'add', file);
  git(checkout, 'commit', '-q', '-m', file);
  return git(checkout, 'rev-parse', 'HEAD');
}

/** Gives the runner a project with one commit; what session.ensure needs to know of it. */
export function giveProject(rig: TransferRig, dir: string): { repoId: string; baseSha: string } {
  const repoId = 'a'.repeat(40);
  const source = join(dir, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  const baseSha = commit(source, 'first');
  git(dir, 'clone', '-q', '--bare', source, join(rig.volume('nim-mirrors'), `${repoId}.git`));
  return { repoId, baseSha };
}

export async function until(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!await condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
