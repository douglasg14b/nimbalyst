/**
 * A small Docker Engine API client for the local runner (localRunner.ts): the
 * calls Nimbalyst needs to create, start, stop and remove the local runner's
 * containers, over the engine's own socket. No `docker` CLI is needed on the
 * machine: Windows uses a named pipe, macOS and Linux a unix socket.
 *
 * Finding the engine (`dockerEndpoints`), first match wins:
 * - `DOCKER_HOST` (npipe://, unix://, or tcp:// without TLS);
 * - the current Docker context (`~/.docker/config.json` `currentContext`, its
 *   endpoint in `~/.docker/contexts/meta/<sha256 of the name>/meta.json`), which
 *   is how Docker Desktop, Rancher Desktop, OrbStack and Colima point the CLI at
 *   their engine;
 * - the platform defaults.
 */

import * as http from 'http';
import { createHash } from 'crypto';
import * as path from 'path';

export type DockerEndpoint =
  | { kind: 'socket'; socketPath: string; label: string }
  | { kind: 'tcp'; host: string; port: number; label: string };

export interface EndpointEnv {
  env: Record<string, string | undefined>;
  homedir: string;
  platform: NodeJS.Platform;
  readFile(filePath: string): string;
}

/** An endpoint from a Docker host URL, or null for one this client cannot use (tcp with TLS, ssh). */
export function endpointFromHost(host: string): DockerEndpoint | null {
  const value = host.trim();
  if (value.startsWith('npipe://')) {
    // npipe:////./pipe/docker_engine -> \\.\pipe\docker_engine
    const pipe = value.slice('npipe://'.length).replace(/\//g, '\\');
    return { kind: 'socket', socketPath: pipe.startsWith('\\\\') ? pipe : `\\\\${pipe.replace(/^\\+/, '')}`, label: value };
  }
  if (value.startsWith('unix://')) return { kind: 'socket', socketPath: value.slice('unix://'.length), label: value };
  if (value.startsWith('tcp://')) {
    const url = new URL(value.replace(/^tcp:/, 'http:'));
    return { kind: 'tcp', host: url.hostname, port: Number(url.port || 2375), label: value };
  }
  return null;
}

/** Candidate endpoints in the order to try them. */
export function dockerEndpoints({ env, homedir, platform, readFile }: EndpointEnv): DockerEndpoint[] {
  const found: DockerEndpoint[] = [];
  const add = (endpoint: DockerEndpoint | null) => {
    if (!endpoint) return;
    const key = endpoint.kind === 'socket' ? endpoint.socketPath : `${endpoint.host}:${endpoint.port}`;
    if (!found.some((e) => (e.kind === 'socket' ? e.socketPath : `${e.host}:${e.port}`) === key)) found.push(endpoint);
  };

  if (env.DOCKER_HOST && !env.DOCKER_TLS_VERIFY) add(endpointFromHost(env.DOCKER_HOST));

  try {
    const config = JSON.parse(readFile(path.join(homedir, '.docker', 'config.json'))) as { currentContext?: unknown };
    const context = typeof config.currentContext === 'string' ? config.currentContext : '';
    if (context && context !== 'default') {
      const metaFile = path.join(homedir, '.docker', 'contexts', 'meta', createHash('sha256').update(context).digest('hex'), 'meta.json');
      const meta = JSON.parse(readFile(metaFile)) as { Endpoints?: { docker?: { Host?: unknown } } };
      const host = meta.Endpoints?.docker?.Host;
      if (typeof host === 'string') add(endpointFromHost(host));
    }
  } catch {
    // No Docker CLI config: fall through to the defaults.
  }

  if (platform === 'win32') {
    add(endpointFromHost('npipe:////./pipe/dockerDesktopLinuxEngine'));
    add(endpointFromHost('npipe:////./pipe/docker_engine'));
  } else {
    if (platform === 'darwin') {
      add(endpointFromHost(`unix://${homedir}/.docker/run/docker.sock`));
      add(endpointFromHost(`unix://${homedir}/.orbstack/run/docker.sock`));
      add(endpointFromHost(`unix://${homedir}/.rd/docker.sock`));
      add(endpointFromHost(`unix://${homedir}/.colima/default/docker.sock`));
    }
    add(endpointFromHost('unix:///var/run/docker.sock'));
    if (env.XDG_RUNTIME_DIR) add(endpointFromHost(`unix://${env.XDG_RUNTIME_DIR}/docker.sock`));
  }
  return found;
}

export class DockerApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'DockerApiError';
  }
}

export interface ContainerDetails {
  name: string;
  running: boolean;
  status: string;
  env: string[];
  labels: Record<string, string>;
  /** Host ports by container port, e.g. `8787/tcp` -> 54321. */
  ports: Record<string, number>;
}

export interface EngineFacts {
  version: string;
  apiVersion: string;
  os: string;
  arch: string;
  operatingSystem: string;
  cpus: number;
  memoryBytes: number;
}

/** What localRunner.ts uses; tests pass a fake. */
export interface DockerEnginePort {
  readonly label: string;
  facts(): Promise<EngineFacts>;
  imageExists(ref: string): Promise<boolean>;
  pullImage(ref: string, onProgress?: (status: string) => void): Promise<void>;
  networkExists(name: string): Promise<boolean>;
  createNetwork(name: string, labels: Record<string, string>): Promise<void>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  removeVolume(name: string): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  createContainer(name: string, spec: Record<string, unknown>): Promise<void>;
  inspectContainer(name: string): Promise<ContainerDetails | null>;
  startContainer(name: string): Promise<void>;
  stopContainer(name: string, timeoutSeconds: number): Promise<void>;
  removeContainer(name: string): Promise<void>;
  containerLogs(name: string, tail: number): Promise<string>;
}

interface RawResponse {
  status: number;
  body: Buffer;
  contentType: string;
}

interface RequestOptions {
  /** 0: no timeout (a pull). */
  timeoutMs?: number;
  /** Each line of a streamed JSON-lines body, as it arrives. */
  onLine?: (line: string) => void;
}

/** The engine's error message: `{"message": ...}`, else the body as text. */
function errorText(res: RawResponse): string {
  const text = res.body.toString('utf8');
  try {
    return ((JSON.parse(text) as { message?: string }).message ?? text).trim() || `HTTP ${res.status}`;
  } catch {
    return text.trim() || `HTTP ${res.status}`;
  }
}

/** Splits a non-TTY container log stream: 8-byte headers (stream, 0, 0, 0, size u32 BE) before each chunk. */
export function demuxLogs(buffer: Buffer): string {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const stream = buffer[offset];
    if (stream > 2 || buffer[offset + 1] !== 0 || buffer[offset + 2] !== 0 || buffer[offset + 3] !== 0) {
      // Not multiplexed (a TTY container): the bytes are the log.
      return buffer.toString('utf8');
    }
    const size = buffer.readUInt32BE(offset + 4);
    parts.push(buffer.subarray(offset + 8, offset + 8 + size));
    offset += 8 + size;
  }
  return Buffer.concat(parts).toString('utf8');
}

export class DockerEngine implements DockerEnginePort {
  readonly label: string;

  constructor(private readonly endpoint: DockerEndpoint, private readonly timeoutMs = 30_000) {
    this.label = endpoint.label;
  }

  private request(method: string, urlPath: string, body?: unknown, options: RequestOptions = {}): Promise<RawResponse> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const target = this.endpoint.kind === 'socket'
      ? { socketPath: this.endpoint.socketPath }
      : { host: this.endpoint.host, port: this.endpoint.port };
    return new Promise((resolve, reject) => {
      const req = http.request({
        ...target,
        path: urlPath,
        method,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      }, (res) => {
        const chunks: Buffer[] = [];
        let pending = '';
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          if (options.onLine) {
            pending += chunk.toString('utf8');
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) if (line.trim()) options.onLine(line);
          }
        });
        res.on('end', () => {
          if (options.onLine && pending.trim()) options.onLine(pending);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), contentType: String(res.headers['content-type'] ?? '') });
        });
        res.on('error', reject);
      });
      const timeoutMs = options.timeoutMs ?? this.timeoutMs;
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`The Docker engine did not answer ${method} ${urlPath} within ${Math.round(timeoutMs / 1000)} s.`)));
      }
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async call(method: string, urlPath: string, body?: unknown, okStatuses: number[] = [], options: RequestOptions = {}): Promise<RawResponse> {
    const res = await this.request(method, urlPath, body, options);
    if (res.status >= 400 && !okStatuses.includes(res.status)) {
      throw new DockerApiError(`Docker ${method} ${urlPath.split('?')[0]}: ${errorText(res)}`, res.status);
    }
    return res;
  }

  private async json<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    const res = await this.call(method, urlPath, body);
    return JSON.parse(res.body.toString('utf8')) as T;
  }

  async facts(): Promise<EngineFacts> {
    const [version, info] = await Promise.all([
      this.json<{ Version: string; ApiVersion: string; Os: string; Arch: string }>('GET', '/version'),
      this.json<{ OperatingSystem: string; NCPU: number; MemTotal: number }>('GET', '/info'),
    ]);
    return {
      version: version.Version,
      apiVersion: version.ApiVersion,
      os: version.Os,
      arch: version.Arch,
      operatingSystem: info.OperatingSystem,
      cpus: info.NCPU,
      memoryBytes: info.MemTotal,
    };
  }

  async imageExists(ref: string): Promise<boolean> {
    const res = await this.call('GET', `/images/${encodeURIComponent(ref)}/json`, undefined, [404]);
    return res.status !== 404;
  }

  async pullImage(ref: string, onProgress?: (status: string) => void): Promise<void> {
    let failure: string | null = null;
    await this.call('POST', `/images/create?fromImage=${encodeURIComponent(ref)}`, undefined, [], {
      timeoutMs: 0,
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { status?: string; progress?: string; error?: string; errorDetail?: { message?: string } };
          if (event.error || event.errorDetail?.message) failure = event.errorDetail?.message ?? event.error ?? 'pull failed';
          else if (event.status) onProgress?.(event.progress ? `${event.status} ${event.progress}` : event.status);
        } catch {
          // not a JSON line
        }
      },
    });
    if (failure) throw new DockerApiError(`Cannot download ${ref}: ${failure}`, 500);
  }

  async networkExists(name: string): Promise<boolean> {
    const res = await this.call('GET', `/networks/${encodeURIComponent(name)}`, undefined, [404]);
    return res.status !== 404;
  }

  async createNetwork(name: string, labels: Record<string, string>): Promise<void> {
    await this.call('POST', '/networks/create', { Name: name, Labels: labels }, [409]);
  }

  async removeNetwork(name: string): Promise<void> {
    await this.call('DELETE', `/networks/${encodeURIComponent(name)}`, undefined, [404]);
  }

  async createVolume(name: string, labels: Record<string, string>): Promise<void> {
    // Idempotent in the engine: an existing volume of that name is returned.
    await this.call('POST', '/volumes/create', { Name: name, Labels: labels });
  }

  async removeVolume(name: string): Promise<void> {
    await this.call('DELETE', `/volumes/${encodeURIComponent(name)}`, undefined, [404]);
  }

  async createContainer(name: string, spec: Record<string, unknown>): Promise<void> {
    await this.call('POST', `/containers/create?name=${encodeURIComponent(name)}`, spec);
  }

  async inspectContainer(name: string): Promise<ContainerDetails | null> {
    const res = await this.call('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, [404]);
    if (res.status === 404) return null;
    const raw = JSON.parse(res.body.toString('utf8')) as {
      Name: string;
      State: { Running: boolean; Status: string };
      Config: { Env?: string[]; Labels?: Record<string, string> };
      NetworkSettings?: { Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> };
    };
    const ports: Record<string, number> = {};
    for (const [key, bindings] of Object.entries(raw.NetworkSettings?.Ports ?? {})) {
      const port = Number(bindings?.[0]?.HostPort);
      if (port) ports[key] = port;
    }
    return {
      name: raw.Name.replace(/^\//, ''),
      running: raw.State.Running,
      status: raw.State.Status,
      env: raw.Config.Env ?? [],
      labels: raw.Config.Labels ?? {},
      ports,
    };
  }

  async startContainer(name: string): Promise<void> {
    await this.call('POST', `/containers/${encodeURIComponent(name)}/start`, undefined, [304]);
  }

  async stopContainer(name: string, timeoutSeconds: number): Promise<void> {
    // 304: already stopped; 404: gone.
    await this.call('POST', `/containers/${encodeURIComponent(name)}/stop?t=${timeoutSeconds}`, undefined, [304, 404], { timeoutMs: (timeoutSeconds + 30) * 1000 });
  }

  async removeContainer(name: string): Promise<void> {
    await this.call('DELETE', `/containers/${encodeURIComponent(name)}?force=true&v=true`, undefined, [404]);
  }

  async containerLogs(name: string, tail: number): Promise<string> {
    const res = await this.call('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`);
    return demuxLogs(res.body);
  }
}

/**
 * The first endpoint whose `/version` and `/info` answer within `timeoutMs`,
 * returned with the default request timeout, or the error of the last one tried.
 */
export async function connectDockerEngine(endpoints: DockerEndpoint[], timeoutMs = 3000): Promise<DockerEngine> {
  let lastError: unknown = new Error('No Docker engine location to try.');
  for (const endpoint of endpoints) {
    const engine = new DockerEngine(endpoint, timeoutMs);
    try {
      await engine.facts();
      return new DockerEngine(endpoint);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
