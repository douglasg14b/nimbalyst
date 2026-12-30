// @vitest-environment node
import { copyFile, mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { posix, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionRepoSpec } from '../../protocol/messages.ts';
import type { CommandResult, CommandRunner } from '../command.ts';
import { noopLogger, type Logger } from '../../log/logger.ts';
import {
  RUNNER_COREPACK_VERSION, RUNNER_DEFAULT_DEV_DOCKERFILE, RUNNER_DEV_CONTAINER_FEATURES, RUNNER_NODE_VERSION,
} from '../../protocol/claudeConfig.ts';
import {
  BUILTIN_DEFAULT_IMAGE,
  ContainerManager,
  DEFAULT_SESSION_VM_LIMITS,
  GH_IN_CONTAINER,
  HOST_GH_BINARY,
  buildSetupArg,
  sessionHostRunArgs,
  sessionVmSize,
  setupFromParams,
  setupTimings,
  type Isolation,
} from '../containers.ts';
import { TOOLS_BIN_IN_CONTAINER } from '../exec.ts';
import { DiskStore, ext4NeedsRecovery, parseFilefragExclusive, parseLoopInodes } from '../diskStore.ts';
import { parseHostRequirements, stripJsonc } from '../hostRequirements.ts';
import { buildSessions } from '../inventory.ts';
import net from 'node:net';
import {
  FAILURE_OUTPUT_CHARS, MIRROR_RELAY_PORT, RUNNER_ENV, SetupError, binaryMounts, devMirrorUrl, devcontainerFailure, devcontainerProgress, devcontainerUpArgs, devcontainerUserCommandsArgs,
  featureFailureSummary, mergeDaemonJson, mirrorUrl, missingFeatures, progressStep, startMirrorRelay, timed, upWithFeatureFallback, validateSpec,
} from '../../../docker/nim-session-setup.mjs';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr = 'no', code = 1): CommandResult => ({ code, stdout: '', stderr });
const SHA = 'a'.repeat(40);

/** filefrag -v -b1 output: one exclusive extent of `own` bytes and one shared extent of `shared` bytes. */
function filefrag(file: string, own: number, shared = 0): string {
  const lines = [
    'Filesystem type is: 58465342',
    `File size of ${file} is 68719476736 (68719476736 blocks of 1 bytes)`,
    ' ext:     logical_offset:        physical_offset: length:   expected: flags:',
    `   0:        0..  ${own - 1}:  1048576..  ${1048576 + own - 1}:  ${own}:             unwritten`,
  ];
  let n = 1;
  if (shared) {
    lines.push(`   1: ${own}..  ${own + shared - 1}: 9000000..  ${9000000 + shared - 1}:  ${shared}:    ${1048576 + own}: last,shared,eof`);
    n++;
  }
  lines.push(`${file}: ${n} extents found`);
  return lines.join('\n');
}

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface HarnessOptions {
  hosts?: Record<string, { state: 'running' | 'exited' | 'paused'; layout?: string }>;
  volumes?: string[];
  stuckVolumes?: string[];
  reflink?: boolean;
  setup?: (spec: Record<string, unknown>) => CommandResult;
  devContainers?: string;
  losetup?: (dir: string) => CommandResult;
  dumpe2fs?: CommandResult;
  defaultImage?: string;
  isolation?: Isolation;
  runcLimits?: boolean;
  readDevcontainerConfig?: (repo: SessionRepoSpec) => Promise<string | null>;
  vmMemory?: () => Promise<{ totalBytes: number; freeBytes: number } | null>;
  overbook?: { since: number; share: number };
  vmHeld?: (sessionId: string) => number | undefined;
  onLowMemory?: (nothingFree: boolean) => void;
  logger?: Logger;
  onProgress?: (sessionId: string, step: string) => void;
  /** Runs while the setup script does, before its result. */
  runSetup?: (onStderr: ((chunk: string) => void) | undefined) => Promise<void>;
  /** Holds up a docker command before it does anything. */
  before?: (args: string[]) => Promise<void> | undefined;
  /** Holds up the answer of a docker command that is done. */
  after?: (args: string[]) => Promise<void> | undefined;
  /** Answers a docker command in place of the harness. */
  answer?: (args: string[]) => CommandResult | undefined;
  /** Holds up a copy-on-write clone. */
  beforeClone?: () => Promise<void> | undefined;
}

/** Something to wait for, and what ends the wait. */
function hold(): { until: Promise<void>; release: () => void } {
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  return { until, release };
}

async function harness(opts: HarnessOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nim-store-'));
  dirs.push(dir);
  const hosts = new Map(Object.entries(opts.hosts ?? {}).map(([sid, h]) => [sid, { id: h.layout === undefined ? `host-${sid}` : `legacy-${sid}`, state: h.state, layout: h.layout ?? 'disk1' }]));
  const volumes = new Set(opts.volumes ?? []);
  const calls: string[][] = [];
  const setupSpecs: Record<string, unknown>[] = [];
  const run: CommandRunner = async (cmd, args, options) => {
    calls.push([cmd, ...args]);
    await opts.before?.(args);
    const result = opts.answer?.(args) ?? (await answer(cmd, args, options));
    await opts.after?.(args);
    return result;
  };
  const answer: CommandRunner = async (cmd, args, options) => {
    if (cmd === 'filefrag') {
      const file = args.at(-1)!;
      return ok(filefrag(file, file.endsWith('docker.img') ? 3000 : 1000, 5000));
    }
    if (cmd === 'losetup') return opts.losetup ? opts.losetup(dir) : ok('');
    if (cmd === 'dumpe2fs') return opts.dumpe2fs ?? ok('Filesystem volume name:   <none>\nFilesystem features:      has_journal ext_attr extent 64bit\n');
    const [a0, a1, a2] = args;
    const line = args.join(' ');
    if (a0 === 'ps') return ok([...hosts].map(([sid, h]) => `${h.id}\t${sid}\t${h.state}\t${h.layout}`).join('\n'));
    // As the strictest Docker version does: only `unpause` works on a paused container.
    const target = [...hosts.values()].find((host) => ['exec', 'start', 'stop', 'pause', 'unpause', 'rm'].includes(a0) && args.includes(host.id));
    if (target && (target.state === 'paused') !== (a0 === 'unpause')) {
      if (target.state === 'paused' || a0 === 'unpause') return fail(`container ${target.id} is ${target.state}`);
    }
    if (target && (a0 === 'pause' || a0 === 'unpause')) {
      if (target.state === 'exited') return fail('container is not running');
      target.state = a0 === 'pause' ? 'paused' : 'running';
      return ok();
    }
    if (a0 === 'system' && a1 === 'df') {
      return ok(JSON.stringify({
        Volumes: [...volumes].map((Name) => ({ Name, Size: '2MB' })),
        Images: [{ UniqueSize: '3MB', SharedSize: '1MB' }, { UniqueSize: '2MB', SharedSize: '1MB' }],
      }));
    }
    if (a0 === 'volume' && a1 === 'ls') {
      // Docker's name filter matches any part of a name.
      const part = args.find((a) => a.startsWith('name='))?.slice('name='.length) ?? '';
      return ok([...volumes].filter((v) => v.includes(part)).join('\n'));
    }
    if (a0 === 'volume' && a1 === 'inspect') return volumes.has(args.at(-1)!) ? ok(args.at(-1)) : fail();
    if (a0 === 'volume' && a1 === 'create') return (volumes.add(args.at(-1)!), ok());
    if (a0 === 'volume' && a1 === 'rm') {
      if (opts.stuckVolumes?.includes(a2)) return fail('volume is in use');
      return volumes.delete(a2) ? ok() : fail('no such volume');
    }
    if (a0 === 'rm' && a1 === '-f') {
      for (const [sid, h] of [...hosts]) if (args.at(-1) === h.id || args.at(-1) === `nim-host-${sid}`) hosts.delete(sid);
      return ok();
    }
    if (a0 === 'run') {
      const sid = args[args.indexOf('--name') + 1].replace(/^nim-host-/, '');
      hosts.set(sid, { id: `host-${sid}`, state: 'running', layout: 'disk1' });
      return ok(`host-${sid}\n`);
    }
    if (a0 === 'start') {
      for (const h of hosts.values()) if (h.id === a1) h.state = 'running';
      return ok();
    }
    if (a0 === 'stop') {
      for (const h of hosts.values()) if (h.id === args.at(-1)) h.state = 'exited';
      return ok();
    }
    if (a0 === 'exec' && args[2] === '/usr/local/bin/nim-session-setup') {
      const spec = JSON.parse(args[3]) as Record<string, unknown>;
      setupSpecs.push(spec);
      await opts.runSetup?.(options?.onStderr);
      return opts.setup ? opts.setup(spec) : ok('progress line\n{"devId":"dev-1","user":"node","workspaceDir":"/workspaces/project"}\n');
    }
    if (a0 === 'exec' && line.includes('docker ps -a') && line.includes('label=nimbalyst.devcontainer=1')) return ok(opts.devContainers ?? '');
    if (a0 === 'exec' && line.includes('stat -c %U')) return ok('node\n');
    return ok();
  };
  const disks = new DiskStore({
    dir,
    dockerDiskBytes: 4096,
    wsDiskBytes: 2048,
    homeDiskBytes: 1024,
    run,
    clone: opts.reflink === false ? async () => { throw new Error('EOPNOTSUPP'); } : async (src, dst) => {
      await opts.beforeClone?.();
      await copyFile(src, dst);
    },
  });
  await disks.init();
  const manager = new ContainerManager({
    run, disks, defaultImage: opts.defaultImage ?? BUILTIN_DEFAULT_IMAGE, isolation: opts.isolation ?? 'runc', sessionHostImage: 'nim-session-host:x', retryDelayMs: 0, hostReadyTimeoutMs: 1000,
    ...(opts.readDevcontainerConfig ? { readDevcontainerConfig: opts.readDevcontainerConfig } : {}),
    ...(opts.vmMemory ? { vmMemory: opts.vmMemory } : {}),
    ...(opts.overbook ? { overbook: opts.overbook } : {}),
    ...(opts.vmHeld ? { vmHeld: opts.vmHeld } : {}),
    ...(opts.onLowMemory ? { onLowMemory: opts.onLowMemory } : {}),
    ...(opts.runcLimits !== undefined ? { runcLimits: opts.runcLimits } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.onProgress ? { onProgress: opts.onProgress, progressIntervalMs: 20 } : {}),
  });
  const sessionFile = (sid: string, img: string) => posix.join(dir, 'sessions', sid, img);
  const baseFile = (bid: string, img: string) => posix.join(dir, 'bases', bid, img);
  /** A base on disk, as base.snapshot would leave it; without a home when its builder had its Claude files in a volume. */
  const makeBase = async (bid: string, home = true) => {
    await mkdir(posix.join(dir, 'bases', bid), { recursive: true });
    await writeFile(baseFile(bid, 'docker.img'), 'base-docker');
    await writeFile(baseFile(bid, 'ws.img'), 'base-ws');
    if (home) await writeFile(baseFile(bid, 'home.img'), 'base-home');
    await writeFile(baseFile(bid, 'meta.json'), JSON.stringify({ baseId: bid, createdAt: '2026-12-06T01:00:00.000Z', fromSessionId: 'pb' }));
  };
  const index = (pred: (args: string[]) => boolean) => calls.findIndex(pred);
  return { dir, manager, disks, calls, hosts, volumes, setupSpecs, sessionFile, baseFile, makeBase, index };
}

describe('session host', () => {
  it('mounts the session\'s disk directory through its labelled volume, never a runner path, and carries the layout label', () => {
    const args = sessionHostRunArgs({ sessionId: 's1', image: 'nim-session-host:abc', isolation: 'kata', kataRuntime: 'io.containerd.kata.v2', homeVolume: true, registryMirror: 'http://10.0.0.5:5000' });
    expect(args).toEqual([
      'run', '-d', '--init', '--name', 'nim-host-s1',
      // Never --privileged under Kata: Docker would pass the runner's devices into the VM.
      '--runtime', 'io.containerd.kata.v2',
      '--cap-add', 'ALL',
      '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--security-opt', 'systempaths=unconfined',
      '--device-cgroup-rule', 'b *:* rwm', '--device-cgroup-rule', 'c *:* rwm',
      '--label', 'nimbalyst.session=s1', '--label', 'nimbalyst.managed=1', '--label', 'nimbalyst.layout=disk1',
      '--stop-timeout', '30',
      '--mount', 'type=volume,src=nim-disk-s1,dst=/nim/disks',
      '-v', 'nim-home-s1:/nim/claude-home',
      '--mount', 'type=volume,src=nim-mirrors,dst=/mirrors,readonly',
      '-e', 'NIM_REGISTRY_MIRROR=http://10.0.0.5:5000',
      'nim-session-host:abc',
    ]);
    const runc = sessionHostRunArgs({ sessionId: 's1', image: 'img', isolation: 'runc', kataRuntime: 'k', homeVolume: false });
    expect(runc.join(' ')).not.toContain('claude-home');
    expect(runc).not.toContain('--runtime');
    expect(runc).toContain('--privileged');
  });

  it('sizes the session VM itself under Kata only, never with container limits Kata would add to its default VM', () => {
    const size = { cpus: 3, memoryMb: 7168 };
    const kata = sessionHostRunArgs({ sessionId: 's1', image: 'img', isolation: 'kata', kataRuntime: 'k', homeVolume: false, size });
    expect(kata.filter((a, i) => kata[i - 1] === '--annotation')).toEqual([
      'io.katacontainers.config.hypervisor.default_vcpus=3',
      'io.katacontainers.config.hypervisor.default_memory=7168',
    ]);
    expect(kata).not.toContain('--cpus');
    expect(kata).not.toContain('--memory');
    expect(kata.at(-1)).toBe('img');
    // Kata ignores runcLimits: still only the annotations.
    expect(sessionHostRunArgs({ sessionId: 's1', image: 'img', isolation: 'kata', kataRuntime: 'k', homeVolume: false, size, runcLimits: true })).toEqual(kata);
    // Under runc the host is a container on the runner itself; no size applies unless opted in.
    const runc = sessionHostRunArgs({ sessionId: 's1', image: 'img', isolation: 'runc', kataRuntime: 'k', homeVolume: false, size });
    expect(runc).not.toContain('--annotation');
    expect(runc).not.toContain('--cpus');
    expect(runc).not.toContain('--memory');
  });

  it('limits a runc session host with --cpus and --memory when opted in (SESSION_LIMITS_RUNC)', () => {
    const runc = sessionHostRunArgs({ sessionId: 's1', image: 'img', isolation: 'runc', kataRuntime: 'k', homeVolume: false, size: { cpus: 2.5, memoryMb: 7168.4 }, runcLimits: true });
    expect(runc.filter((a, i) => runc[i - 1] === '--cpus' || runc[i - 1] === '--memory')).toEqual(['2.5', '7169m']);
    expect(runc).toContain('--privileged');
    expect(runc).not.toContain('--annotation');
    expect(runc.at(-1)).toBe('img');
  });

  it('takes the requested size per dimension, else the default, capped at the maximum', () => {
    const limits = DEFAULT_SESSION_VM_LIMITS;
    expect(sessionVmSize({ cpus: 3, memoryMb: 6144 }, limits)).toEqual({ cpus: 3, memoryMb: 6144 });
    expect(sessionVmSize(undefined, limits)).toEqual({ cpus: 2, memoryMb: 4096 });
    expect(sessionVmSize({ cpus: 4 }, limits)).toEqual({ cpus: 4, memoryMb: 4096 });
    expect(sessionVmSize({ cpus: 32, memoryMb: 65536 }, limits)).toEqual({ cpus: 6, memoryMb: 12288 });
    expect(sessionVmSize({ cpus: 0, memoryMb: -1 }, limits)).toEqual({ cpus: 2, memoryMb: 4096 });
    expect(sessionVmSize({ cpus: 'many', memoryMb: Number.NaN } as never, limits)).toEqual({ cpus: 2, memoryMb: 4096 });
    expect(sessionVmSize({ memoryMb: 3000.2 }, limits).memoryMb).toBe(3001);
    // Below the minimum of 1 CPU and 2048 MiB a request is raised to it.
    expect(sessionVmSize({ cpus: 0.5, memoryMb: 512 }, limits)).toEqual({ cpus: 1, memoryMb: 2048 });
    // A default above the maximum is capped too.
    expect(sessionVmSize(undefined, { defaultCpus: 8, defaultMemoryMb: 4096, maxCpus: 6, maxMemoryMb: 2048 })).toEqual({ cpus: 6, memoryMb: 2048 });
  });

  it('reads hostRequirements from devcontainer.json, which may have comments and trailing commas', () => {
    expect(parseHostRequirements([
      '\uFEFF{',
      '  // the image "x" // not a string',
      '  "image": "mcr.microsoft.com/devcontainers/base", /* block, with "quotes" */',
      '  "postCreateCommand": "echo \\"//not a comment\\", /* nor this */",',
      '  "hostRequirements": { "cpus": 3, "memory": "6gb", "storage": "32gb", },',
      '}',
    ].join('\n'))).toEqual({ cpus: 3, memoryMb: 6144 });
    // Strings are kept verbatim: comment markers, escaped quotes and ",}" inside them are content.
    const value = 'see https://x.test/a, }  /* c */ \\"q\\" ,]';
    expect(JSON.parse(stripJsonc(`{"cmd": "${value}", // c\n"n": [1, 2,],}`))).toEqual({ cmd: JSON.parse(`"${value}"`), n: [1, 2] });
    const memory = (value: unknown) => parseHostRequirements(JSON.stringify({ hostRequirements: { memory: value } }))?.memoryMb;
    expect(memory('512mb')).toBe(512);
    expect(memory('1.5 GB')).toBe(1536);
    expect(memory('1tb')).toBe(1024 * 1024);
    expect(memory('2048kb')).toBe(2);
    expect(memory(String(3 * 1024 * 1024 * 1024))).toBe(3072); // a bare number is bytes
    expect(memory('lots')).toBeUndefined();
    expect(memory(8)).toBeUndefined();
    expect(parseHostRequirements('{"hostRequirements": {"cpus": 0, "gpu": true}}')).toBeUndefined();
    expect(parseHostRequirements('{"image": "node"}')).toBeUndefined();
    expect(parseHostRequirements('{ not json')).toBeUndefined();
  });
});

describe('setup spec', () => {
  it('fills the default image and its Dockerfile, and host facts win over anything the spec says', () => {
    const arg = buildSetupArg({ repo: { repoId: SHA, baseSha: SHA, branch: 'b' }, workspaceDir: '/etc', idLabel: 'x=y' } as never, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: true });
    expect(arg).toMatchObject({
      repo: { repoId: SHA, baseSha: SHA, branch: 'b' },
      defaultImage: BUILTIN_DEFAULT_IMAGE,
      defaultDockerfile: RUNNER_DEFAULT_DEV_DOCKERFILE,
      retarget: true,
      workspaceDir: '/workspaces/project',
      idLabel: 'nimbalyst.devcontainer=1',
      mirrorsDir: '/mirrors',
      claudeHome: '/nim/claude-home',
      claudeHomeMount: '/opt/nimbalyst/claude-home',
      cliBinary: '/opt/claude/claude',
      cliInContainer: '/usr/local/bin/claude',
      ghBinary: '/opt/gh/gh',
      ghInContainer: '/opt/nimbalyst/bin/gh',
      additionalFeatures: RUNNER_DEV_CONTAINER_FEATURES,
    });
    expect(RUNNER_DEFAULT_DEV_DOCKERFILE).toMatch(/install .*\bgit\b/);
    // The default image runs the runner's Node and Corepack itself (no Features), at the pins the
    // Features use; its tag is a hash of its Dockerfile, so a new pin builds a new image.
    expect(RUNNER_DEFAULT_DEV_DOCKERFILE.split('\n')[0]).toBe(`FROM node:${RUNNER_NODE_VERSION}-bookworm-slim`);
    expect(RUNNER_DEFAULT_DEV_DOCKERFILE).toContain(`npm install -g corepack@${RUNNER_COREPACK_VERSION} `);
    expect(RUNNER_DEFAULT_DEV_DOCKERFILE).toMatch(/&& corepack enable\n$/);
    expect(BUILTIN_DEFAULT_IMAGE).toMatch(/^nim-default-dev:[0-9a-f]{12}$/);
    expect(buildSetupArg({ additionalFeatures: {} } as never, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }).additionalFeatures).toBe(RUNNER_DEV_CONTAINER_FEATURES);
    // An operator-chosen image is used as is: nothing to build.
    expect(buildSetupArg({}, { defaultImage: 'ops/dev:1', retarget: false })).not.toHaveProperty('defaultDockerfile');
    expect(buildSetupArg({ defaultImage: 'ops/dev:2' }, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }).defaultImage).toBe('ops/dev:2');
  });

  it('the setup script accepts what the daemon builds and refuses repo fields and paths that could reach git or docker as options', () => {
    const arg = buildSetupArg({ repo: { repoId: SHA, baseSha: SHA, branch: 'runner/fix-1', checkpointSha: SHA } }, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: true });
    expect(validateSpec(arg)).toMatchObject({ retarget: true, repo: { branch: 'runner/fix-1', checkpointSha: SHA }, workspaceDir: '/workspaces/project', idLabel: 'nimbalyst.devcontainer=1' });
    expect(validateSpec(buildSetupArg({}, { defaultImage: 'ops/dev:1', retarget: false })).repo).toBeUndefined();
    const refused = (patch: Record<string, unknown>) => {
      try {
        validateSpec({ ...arg, ...patch });
        return null;
      } catch (err) {
        return err instanceof SetupError ? err.exitCode : -1;
      }
    };
    for (const branch of ['-x', 'a..b', 'a b', 'x.lock', 'a//b', 'a/', 'a@{1}', '']) expect(refused({ repo: { repoId: SHA, baseSha: SHA, branch } })).toBe(2);
    expect(refused({ repo: { repoId: 'HEAD', baseSha: SHA, branch: 'b' } })).toBe(2);
    expect(refused({ repo: { repoId: SHA, baseSha: SHA, branch: 'b', checkpointSha: '--all' } })).toBe(2);
    expect(refused({ defaultImage: '--privileged' })).toBe(2);
    expect(refused({ workspaceDir: '/workspaces/../etc' })).toBe(2);
    expect(refused({ idLabel: '--rm' })).toBe(2);
    // Features: pinned references with string or boolean options only.
    expect(refused({ additionalFeatures: undefined })).toBe(2);
    expect(refused({ additionalFeatures: { 'ghcr.io/devcontainers/features/node': {} } })).toBe(2);
    expect(refused({ additionalFeatures: { '--privileged': {} } })).toBe(2);
    expect(refused({ additionalFeatures: { 'ghcr.io/devcontainers/features/node:2.1.2': { version: 26 } } })).toBe(2);
    expect(refused({ additionalFeatures: { 'ghcr.io/devcontainers/features/node:2.1.2': { 'a b': 'x' } } })).toBe(2);
    expect(refused({ additionalFeatures: {} })).toBeNull();
  });

  it('adds the runner\'s Features to devcontainer up, and only there', () => {
    const spec = validateSpec(buildSetupArg({}, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }));
    const up = devcontainerUpArgs(spec);
    expect(JSON.parse(up[up.indexOf('--additional-features') + 1])).toEqual(RUNNER_DEV_CONTAINER_FEATURES);
    // Pinned by digest, so the key never equals a repo's own `node:<tag>` (the CLI would skip ours).
    const [nodeRef] = Object.keys(RUNNER_DEV_CONTAINER_FEATURES);
    expect(nodeRef).toMatch(/^ghcr\.io\/devcontainers\/features\/node@sha256:[0-9a-f]{64}$/);
    expect(RUNNER_DEV_CONTAINER_FEATURES[nodeRef]).toMatchObject({ version: RUNNER_NODE_VERSION });
    expect(devcontainerUpArgs(spec, false)).not.toContain('--additional-features');
    expect(devcontainerUpArgs({ ...spec, additionalFeatures: {} })).not.toContain('--additional-features');
    expect(devcontainerUserCommandsArgs(spec, 'dev-1')).not.toContain('--additional-features');
    // Corepack is the only pnpm, and the node Feature puts yarn in with apt so Corepack's install does not clash.
    expect(RUNNER_DEV_CONTAINER_FEATURES[nodeRef]).toMatchObject({ pnpmVersion: 'none', installYarnUsingApt: true });
    const corepack = Object.keys(RUNNER_DEV_CONTAINER_FEATURES).find((ref) => ref.includes('/corepack@'))!;
    expect(corepack).toMatch(/^ghcr\.io\/devcontainers-extra\/features\/corepack@sha256:[0-9a-f]{64}$/);
    expect(RUNNER_DEV_CONTAINER_FEATURES[corepack].version).toBe(RUNNER_COREPACK_VERSION);
  });

  it('builds without the Features once when the build with them fails, and reports why only when that worked', async () => {
    const spec = validateSpec(buildSetupArg({}, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }));
    // Shape captured from @devcontainers/cli 0.92.0 building the node Feature on node:24-alpine, trimmed.
    const featureFail = {
      code: 1,
      stdout: '{"outcome":"error","message":"Command failed: docker buildx build --load --build-arg BUILDKIT_INLINE_CACHE=1","description":"An error occurred setting up the container."}',
      stderr: [
        '{"type":"raw","level":3,"text":"#13 0.528 Feature       : Node.js (via nvm), yarn and pnpm.\\n"}',
        '{"type":"raw","level":3,"text":"#13 0.529 ./devcontainer-features-install.sh: line 34: ./install.sh: not found\\n#13 0.529 ERROR: Feature \\"Node.js (via nvm), yarn and pnpm.\\" (ghcr.io/devcontainers/features/node) failed to install!\\n"}',
        '{"type":"raw","level":3,"text":"#13 ERROR: process \\"/bin/sh -c cp -ar /tmp/build-features-src/node_0\\" did not complete successfully: exit code: 127\\n"}',
      ].join('\n'),
    };
    const success = { code: 0, stdout: '{"outcome":"success","containerId":"dev-1"}', stderr: '' };
    const runUp = (...results: Array<{ code: number; stdout: string; stderr: string }>) => {
      const calls: string[][] = [];
      return { calls, fn: async (args: string[]) => { calls.push(args); return results[calls.length - 1]; } };
    };
    const withFeatures = (args: string[]) => args.includes('--additional-features');

    // The Feature builds: one call.
    const good = runUp(success);
    expect(await upWithFeatureFallback(spec, good.fn)).toEqual({ up: success, featuresFailed: '' });
    expect(good.calls.map(withFeatures)).toEqual([true]);

    // It fails (Alpine): one retry without it, which succeeds and carries the first failure's reason.
    const alpine = runUp(featureFail, success);
    const fellBack = await upWithFeatureFallback(spec, alpine.fn);
    expect(alpine.calls.map(withFeatures)).toEqual([true, false]);
    expect(fellBack.up).toBe(success);
    expect(fellBack.featuresFailed).toBe('./devcontainer-features-install.sh: line 34: ./install.sh: not found | ERROR: Feature "Node.js (via nvm), yarn and pnpm." (ghcr.io/devcontainers/features/node) failed to install!');
    // No outcome line (the CLI was killed): the Feature's ERROR line is still found.
    expect(featureFailureSummary('', featureFail.stderr)).toBe(fellBack.featuresFailed);

    // Any other failure is not retried: the repo's own build, or a Feature that could not be fetched.
    const broken = { ...featureFail, stderr: '{"type":"raw","level":3,"text":"Dockerfile parse error\\n"}' };
    const fetchFail = { code: 1, stdout: '{"outcome":"error","description":"Failed to fetch ghcr.io/devcontainers/features/node"}', stderr: '{"type":"raw","level":3,"text":"connect ETIMEDOUT\\n"}' };
    for (const failure of [broken, fetchFail]) {
      const once = runUp(failure, success);
      expect(await upWithFeatureFallback(spec, once.fn)).toEqual({ up: failure, featuresFailed: '' });
      expect(once.calls).toHaveLength(1);
    }

    // The retry fails too: that failure is reported, nothing about Features.
    const both = runUp(featureFail, broken);
    expect(await upWithFeatureFallback(spec, both.fn)).toEqual({ up: broken, featuresFailed: '' });
    expect(both.calls).toHaveLength(2);

    // No Features: no retry.
    const none = runUp(featureFail);
    expect(await upWithFeatureFallback({ ...spec, additionalFeatures: {} }, none.fn)).toEqual({ up: featureFail, featuresFailed: '' });
    expect(none.calls).toHaveLength(1);
  });

  it('mounts the Claude binary and the GitHub CLI from the session host into every dev container, gh in the dir PATH ends with', () => {
    const spec = validateSpec(buildSetupArg({}, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }));
    expect(binaryMounts(spec)).toEqual([
      { source: '/opt/claude/claude', target: '/usr/local/bin/claude' },
      { source: '/opt/gh/gh', target: '/opt/nimbalyst/bin/gh' },
    ]);
    expect(GH_IN_CONTAINER).toBe(`${TOOLS_BIN_IN_CONTAINER}/gh`);
    // The session host image carries gh where the daemon says it is.
    const dockerfile = readFileSync(new URL('../../../docker/session-host.Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain(`COPY gh ${HOST_GH_BINARY}`);
  });

  it('reports why devcontainer up failed: the outcome line plus the failing command\'s output, not the stack trace', () => {
    // Shapes captured from @devcontainers/cli 0.92.0 (`up --log-format json`) with a failing postCreateCommand.
    const stdout = '{"outcome":"error","message":"Command failed: /bin/sh -c bash .devcontainer/post-create.sh","description":"postCreateCommand from devcontainer.json failed.","containerId":"589d680105ae"}';
    const stderr = [
      '{"type":"text","level":3,"timestamp":1,"text":"@devcontainers/cli 0.92.0. Node.js v24.13.0."}',
      '{"type":"start","level":2,"timestamp":2,"text":"Run in container: /bin/sh -c bash .devcontainer/post-create.sh","channel":"postCreate"}',
      '{"type":"text","level":1,"timestamp":2,"text":"LifecycleCommandExecutionMap: {}"}',
      '{"type":"raw","level":3,"timestamp":3,"text":"\\u001b[1mRunning the postCreateCommand from devcontainer.json...\\u001b[0m\\r\\n\\r\\n","channel":"postCreate"}',
      '{"type":"raw","level":3,"timestamp":4,"text":"=== Nimbalyst Dev Container Setup ===\\n","channel":"postCreate"}',
      '{"type":"raw","level":3,"timestamp":5,"text":"ERROR: 7 node_modules directories could not be isolated!\\n","channel":"postCreate"}',
      '{"type":"text","level":3,"timestamp":6,"text":"\\u001b[1m\\u001b[31mpostCreateCommand from devcontainer.json failed with exit code 1. Skipping any further user-provided commands.\\u001b[39m\\u001b[22m\\r\\n","channel":"postCreate"}',
      'Error: Command failed: /bin/sh -c bash .devcontainer/post-create.sh',
      '    at async kg (/cli.js:253:4013)',
      '    at async Cg (/cli.js:253:3217)',
    ].join('\n');
    expect(devcontainerFailure(stdout, stderr)).toBe([
      'postCreateCommand from devcontainer.json failed. Command failed: /bin/sh -c bash .devcontainer/post-create.sh',
      '',
      'Output:',
      '@devcontainers/cli 0.92.0. Node.js v24.13.0.',
      'Running the postCreateCommand from devcontainer.json...',
      '',
      '=== Nimbalyst Dev Container Setup ===',
      'ERROR: 7 node_modules directories could not be isolated!',
      'postCreateCommand from devcontainer.json failed with exit code 1. Skipping any further user-provided commands.',
    ].join('\n'));
    // Long output keeps its end, where the failure is.
    const noisy = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: 'raw', level: 3, text: `line ${i}\n`, channel: 'postCreate' })).join('\n');
    const long = devcontainerFailure(stdout, noisy);
    expect(long).toContain('line 1999');
    expect(long).not.toContain('line 0\n');
    expect(long.length).toBeLessThan(FAILURE_OUTPUT_CHARS + 300);
    // No JSON log records: stderr without the stack frames.
    expect(devcontainerFailure('', 'pull access denied for x\nError: Command failed\n    at async kg (/cli.js:253:4013)')).toBe('pull access denied for x\nError: Command failed');
  });

  it('runs the lifecycle commands after up, in the same container, and tells them they run on a runner', () => {
    const spec = validateSpec(buildSetupArg({}, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }));
    const up = devcontainerUpArgs(spec);
    expect(up).toContain('--skip-post-create');
    const cmds = devcontainerUserCommandsArgs(spec, 'dev-1');
    expect(cmds[0]).toBe('run-user-commands');
    expect(cmds[cmds.indexOf('--container-id') + 1]).toBe('dev-1');
    expect(cmds[cmds.indexOf('--workspace-folder') + 1]).toBe(up[up.indexOf('--workspace-folder') + 1]);
    expect(cmds[cmds.indexOf('--id-label') + 1]).toBe(up[up.indexOf('--id-label') + 1]);
    // --remote-env reaches onCreate/updateContent/postCreate/postStart commands (checked against @devcontainers/cli 0.92.0).
    expect(cmds[cmds.indexOf('--remote-env') + 1]).toBe(`${RUNNER_ENV}=1`);
    expect(RUNNER_ENV).toBe('NIMBALYST_RUNNER');
  });

  it('reports the steps of a build, never its output', () => {
    // Captured from @devcontainers/cli 0.93.0 `up` and `run-user-commands` with `--log-format json`, trimmed.
    const stderr = [
      '{"type":"start","level":3,"timestamp":1,"text":"Run: docker buildx build --load --build-arg SECRET=x -t vsc-ws"}',
      '{"type":"raw","level":3,"timestamp":2,"text":"#3 [internal] load .dockerignore\\n#3 DONE 0.0s\\n\\n#4 [dev_container_auto_added_stage_label 1/3] FROM docker.io/library/node:24@sha256:b1bd\\n#4 DONE 0.1s\\n\\n#5 [dev_contain"}',
      '{"type":"raw","level":3,"timestamp":3,"text":"er_auto_added_stage_label 2/3] RUN echo one && sleep 1\\n"}',
      '{"type":"raw","level":3,"timestamp":4,"text":"#5 0.190 one\\n#5 DONE 1.2s\\n\\n#6 [3/3] COPY . .\\n\\n#7 exporting to image\\n#7 exporting layers 0.0s done\\n"}',
      '{"type":"raw","level":3,"timestamp":5,"text":"\\u001b[1mRunning the postCreateCommand from devcontainer.json...\\u001b[0m\\r\\n\\r\\n","channel":"postCreate"}',
      '{"type":"raw","level":3,"timestamp":6,"text":"hello\\n","channel":"postCreate"}',
      '',
    ].join('\n');
    const steps: string[] = [];
    const read = devcontainerProgress((step) => steps.push(step));
    // stderr arrives in arbitrary chunks.
    for (let i = 0; i < stderr.length; i += 37) read(stderr.slice(i, i + 37));
    expect(steps).toEqual([
      'step 1/3: FROM docker.io/library/node:24@sha256:b1bd', 'step 2/3: RUN echo one && sleep 1', 'step 3/3: COPY . .',
      'saving the image', 'running postCreateCommand',
    ]);
    expect(progressStep(`#8 [2/2] RUN ${'x'.repeat(500)}`)).toHaveLength(200);
  });

  it('passes on the latest step of a running setup, and nothing for a quick one', async () => {
    const steps: string[] = [];
    const h = await harness({
      onProgress: (sessionId, step) => { steps.push(`${sessionId} ${step}`); },
      runSetup: async (onStderr) => {
        onStderr?.('[nim-session-setup] progress: step 1/3: FROM x\n[nim-session-setup] progress: step 2/3: RUN a\n[nim-session-setup] other\n[nim-ses');
        await vi.waitFor(() => expect(steps).toEqual(['s1 step 2/3: RUN a']));
        onStderr?.('sion-setup] progress: step 3/3: RUN b\n');
      },
    });
    await h.manager.create({ sessionId: 's1' });
    expect(steps).toEqual(['s1 step 2/3: RUN a']);
  });

  it('reports a failing postCreateCommand from run-user-commands the way up reported it', () => {
    // Captured from @devcontainers/cli 0.92.0 `run-user-commands --log-format json` (exit 1), trimmed.
    const stdout = '{"outcome":"error","message":"Command failed: /bin/sh -c echo boom-output; exit 3","description":"postCreateCommand from devcontainer.json failed."}';
    const stderr = [
      '{"type":"text","level":3,"timestamp":1,"text":"@devcontainers/cli 0.92.0. Node.js v26.13.1. linux 6.18.58.1-microsoft-standard-WSL2 x64."}',
      '{"type":"text","level":2,"timestamp":2,"text":"29.10.1\\r\\n"}',
      '{"type":"raw","level":3,"timestamp":3,"text":"\\u001b[1mRunning the postCreateCommand from devcontainer.json...\\u001b[0m\\r\\n\\r\\n","channel":"postCreate"}',
      '{"type":"progress","name":"Running postCreateCommand...","status":"running","stepDetail":"echo boom-output; exit 3","channel":"postCreate"}',
      '{"type":"raw","level":3,"timestamp":4,"text":"boom-output\\n","channel":"postCreate"}',
      '{"type":"text","level":3,"timestamp":5,"text":"\\u001b[1m\\u001b[31mpostCreateCommand from devcontainer.json failed with exit code 3. Skipping any further user-provided commands.\\u001b[39m\\u001b[22m\\r\\n","channel":"postCreate"}',
      'Error: Command failed: /bin/sh -c echo boom-output; exit 3',
      '    at async Cg (/usr/local/lib/node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js:253:3217)',
      '    at async tQ (/usr/local/lib/node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js:690:2864)',
    ].join('\n');
    expect(devcontainerFailure(stdout, stderr)).toBe([
      'postCreateCommand from devcontainer.json failed. Command failed: /bin/sh -c echo boom-output; exit 3',
      '',
      'Output:',
      '@devcontainers/cli 0.92.0. Node.js v26.13.1. linux 6.18.58.1-microsoft-standard-WSL2 x64.',
      'Running the postCreateCommand from devcontainer.json...',
      '',
      'boom-output',
      'postCreateCommand from devcontainer.json failed with exit code 3. Skipping any further user-provided commands.',
    ].join('\n'));
  });

  it('hands the runner\'s registry mirror to the setup as a host fact a spec cannot override', () => {
    const arg = buildSetupArg({ registryMirror: 'http://evil:1' } as never, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false, registryMirror: 'http://172.17.0.1:5000' });
    expect(validateSpec(arg).registryMirror).toBe('http://172.17.0.1:5000');
    expect(validateSpec(buildSetupArg({ registryMirror: 'http://evil:1' } as never, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false })).registryMirror).toBe('');
  });

  it('merges the mirror into a dev container\'s daemon.json, keeping everything else, idempotently', () => {
    const relay = `http://172.18.0.1:${MIRROR_RELAY_PORT}`;
    const fresh = mergeDaemonJson(null, relay);
    expect(fresh.changed).toBe(true);
    expect(JSON.parse(fresh.text!)).toEqual({ 'registry-mirrors': [relay], 'insecure-registries': [`172.18.0.1:${MIRROR_RELAY_PORT}`] });
    expect(mergeDaemonJson(fresh.text!, relay)).toMatchObject({ changed: false });
    // Existing keys and entries stay; a trailing slash counts as the same mirror.
    const theirs = JSON.stringify({ 'log-driver': 'local', 'registry-mirrors': ['https://mirror.example/', `${relay}/`], 'insecure-registries': ['10.0.0.5:5000'] });
    const kept = mergeDaemonJson(theirs, relay);
    expect(JSON.parse(kept.text!)).toEqual({ 'log-driver': 'local', 'registry-mirrors': ['https://mirror.example/', `${relay}/`], 'insecure-registries': ['10.0.0.5:5000', `172.18.0.1:${MIRROR_RELAY_PORT}`] });
    // A relay address from an earlier run (another gateway) is replaced, not kept beside the new one.
    const moved = mergeDaemonJson(fresh.text!, `http://172.19.0.1:${MIRROR_RELAY_PORT}`);
    expect(JSON.parse(moved.text!)).toEqual({ 'registry-mirrors': [`http://172.19.0.1:${MIRROR_RELAY_PORT}`], 'insecure-registries': [`172.19.0.1:${MIRROR_RELAY_PORT}`] });
    // An https mirror needs no insecure entry; an empty file is no config.
    expect(JSON.parse(mergeDaemonJson('  ', 'https://m.example').text!)).toEqual({ 'registry-mirrors': ['https://m.example'] });
    // A file dockerd could not read either is left alone.
    expect(mergeDaemonJson('{ "a": 1, }', relay).error).toMatch(/not valid JSON/);
    expect(mergeDaemonJson('[]', relay).error).toMatch(/not a JSON object/);
    expect(mergeDaemonJson('{"registry-mirrors": "x"}', relay).error).toMatch(/not a list/);
  });

  it('points a nested dockerd at the session host\'s relay unless it shares the session host\'s network', () => {
    expect(mirrorUrl('http://172.17.0.1:5000/')).toBe('http://172.17.0.1:5000');
    expect(mirrorUrl('ftp://x')).toBeNull();
    expect(mirrorUrl('http://u:p@x:5000')).toBeNull();
    expect(devMirrorUrl('http://172.17.0.1:5000', { networkMode: 'bridge', gateway: '172.18.0.1' })).toBe(`http://172.18.0.1:${MIRROR_RELAY_PORT}`);
    expect(devMirrorUrl('http://172.17.0.1:5000', { networkMode: 'host', gateway: '' })).toBe('http://172.17.0.1:5000');
    expect(devMirrorUrl('https://m.example', { networkMode: 'bridge', gateway: '172.18.0.1' })).toBe('https://m.example');
  });

  it('the session host\'s relay carries bytes both ways to the mirror', async () => {
    const mirror = net.createServer((s) => s.on('data', (d) => s.write(`mirror:${d}`)));
    await new Promise<void>((r) => mirror.listen(0, '127.0.0.1', r));
    const relay = startMirrorRelay(`http://127.0.0.1:${(mirror.address() as net.AddressInfo).port}`, 0);
    await new Promise((r) => relay.once('listening', r));
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const c = net.connect((relay.address() as net.AddressInfo).port, '127.0.0.1', () => c.write('GET /v2/'));
        c.on('data', (d) => { resolve(String(d)); c.end(); });
        c.on('error', reject);
      });
      expect(reply).toBe('mirror:GET /v2/');
    } finally {
      relay.close();
      mirror.close();
    }
  });

  it('the relay drops the dev container\'s connection when the mirror cannot be reached, so its dockerd falls back', async () => {
    // TEST-NET-1 is never routed: the connect is dropped (or refused) rather than answered.
    const relay = startMirrorRelay('http://192.0.2.1:5000', 0, 200);
    await new Promise((r) => relay.once('listening', r));
    try {
      const started = Date.now();
      await new Promise<void>((resolve) => {
        const c = net.connect((relay.address() as net.AddressInfo).port, '127.0.0.1', () => c.write('GET /v2/ HTTP/1.1\r\n\r\n'));
        c.on('error', () => {});
        c.on('close', () => resolve());
      });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      relay.close();
    }
  });

  it('the setup script prints its whole failure reason as a JSON line on stdout', () => {
    const script = fileURLToPath(new URL('../../../docker/nim-session-setup.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [script, JSON.stringify({ workspaceDir: 'relative' })], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim().split('\n').pop()!)).toEqual({ error: 'workspaceDir must be an absolute path' });
  });

  it.skipIf(process.platform === 'win32').each(['clone', 'retarget'])('starts a rebuilt session at its last commit when its branch in the mirror is behind (%s)', async (how) => {
    const dir = await mkdtemp(join(tmpdir(), 'nim-setup-'));
    try {
      const git = (cwd: string, ...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      const commit = async (text: string) => {
        await writeFile(join(dir, 'src', 'file.txt'), text);
        git(join(dir, 'src'), 'add', '.');
        git(join(dir, 'src'), 'commit', '-q', '-m', text);
        return git(join(dir, 'src'), 'rev-parse', 'HEAD');
      };
      git(dir, 'init', '-q', '-b', 'main', 'src');
      const [baseSha, first, last, checkpointSha] = [await commit('base'), await commit('first turn'), await commit('last turn'), await commit('uncommitted')];
      git(join(dir, 'src'), 'branch', 'runner/x', first);
      const mirror = join(dir, 'mirrors', `${baseSha}.git`);
      git(dir, 'clone', '-q', '--bare', 'src', mirror);
      const ws = join(dir, 'ws');
      if (how === 'retarget') git(dir, 'clone', '-q', mirror, ws);
      const spec = {
        workspaceDir: ws, mirrorsDir: join(dir, 'mirrors'), claudeHome: join(dir, 'home'), claudeHomeMount: '/home', cliBinary: '/cli', cliInContainer: '/opt/cli', ghBinary: '/gh', ghInContainer: '/opt/gh',
        additionalFeatures: {}, idLabel: 'nimtest=1', defaultImage: 'none', retarget: how === 'retarget', repo: { repoId: baseSha, baseSha, branch: 'runner/x', checkpointSha },
      };
      // No Docker behind it, so the setup ends right after the workspace.
      const script = fileURLToPath(new URL('../../../docker/nim-session-setup.mjs', import.meta.url));
      spawnSync(process.execPath, [script, JSON.stringify(spec)], { env: { ...process.env, DOCKER_HOST: 'unix:///nonexistent' } });
      expect(git(ws, 'rev-parse', 'HEAD', 'runner/x').split('\n')).toEqual([last, last]);
      expect(await readFile(join(ws, 'file.txt'), 'utf8')).toBe('uncommitted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes a rev 3 control server\'s repo and image on as the spec and refuses a non-object setup', () => {
    const repo = { repoId: SHA, baseSha: SHA, branch: 'b' };
    expect(setupFromParams({ sessionId: 's', repo, image: 'img' } as never)).toEqual({ repo, defaultImage: 'img' });
    expect(setupFromParams({ sessionId: 's', setup: { repo } })).toEqual({ repo });
    expect(() => setupFromParams({ sessionId: 's', setup: 'x' } as never)).toThrow(/setup must be an object/);
  });
});

describe('session.create', () => {
  it('creates the disks sparse at their configured sizes, binds the session dir as nim-disk and runs setup', async () => {
    const h = await harness();
    const rec = await h.manager.create({ sessionId: 's1', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/x' } } });

    expect(rec).toMatchObject({ freshWorkspace: true, devId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project', state: 'running' });
    expect(rec.fromBase).toBeUndefined();
    expect((await stat(h.sessionFile('s1', 'docker.img'))).size).toBe(4096);
    expect((await stat(h.sessionFile('s1', 'ws.img'))).size).toBe(2048);
    expect((await stat(h.sessionFile('s1', 'home.img'))).size).toBe(1024);
    const volCreate = h.calls.find((c) => c[1] === 'volume' && c[2] === 'create' && c.at(-1) === 'nim-disk-s1')!;
    expect(volCreate).toContain(`device=${posix.join(h.dir, 'sessions', 's1')}`);
    expect(volCreate).toContain('o=bind');
    expect(h.setupSpecs).toHaveLength(1);
    expect(h.setupSpecs[0]).toMatchObject({ retarget: false, repo: { branch: 'runner/x' }, defaultImage: BUILTIN_DEFAULT_IMAGE });
    expect(h.manager.execTarget('s1')).toEqual({ hostId: 'host-s1', containerId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project' });
  });

  describe('Claude files', () => {
    const homeMount = (calls: string[][], sid: string) => calls.filter((c) => c[1] === 'run' && c.includes(`nim-host-${sid}`)).at(-1)!.find((a) => a.endsWith(':/nim/claude-home'));

    it('of a new session go on its own disk, whatever volumes other sessions have', async () => {
      const h = await harness({ volumes: ['nim-home-s10', 'nim-home-old'] });
      await h.manager.create({ sessionId: 's1' });
      expect(homeMount(h.calls, 's1')).toBeUndefined();
      expect(h.volumes.has('nim-home-s1')).toBe(false);
      expect(existsSync(h.sessionFile('s1', 'home.img'))).toBe(true);
    });

    it('of a session that has them in a volume stay there, also after a slim and with a base', async () => {
      const h = await harness({ volumes: ['nim-home-s1'] });
      await h.makeBase('b1');
      await h.manager.create({ sessionId: 's1' });
      await h.manager.stop('s1');
      await h.manager.slim('s1');
      await h.manager.create({ sessionId: 's1', fromBase: 'b1' });
      expect(h.calls.filter((c) => c[1] === 'run')).toHaveLength(2);
      expect(homeMount(h.calls, 's1')).toBe('nim-home-s1:/nim/claude-home');
      expect(existsSync(h.sessionFile('s1', 'home.img'))).toBe(false);
    });

    it('are not touched when a stopped host starts again with the mounts it has', async () => {
      const h = await harness({ hosts: { s1: { state: 'exited' } }, volumes: ['nim-home-s1'], devContainers: 'dev-9\texited\n' });
      await h.manager.create({ sessionId: 's1' });
      expect(h.calls.some((c) => c[1] === 'run')).toBe(false);
      expect(existsSync(h.sessionFile('s1', 'home.img'))).toBe(false);
    });

    it('survive a slim on their disk', async () => {
      const h = await harness();
      await h.manager.create({ sessionId: 's1' });
      await writeFile(h.sessionFile('s1', 'home.img'), 'conversation');
      await h.manager.stop('s1');
      await h.manager.slim('s1');
      await h.makeBase('b1');
      await h.manager.create({ sessionId: 's1', fromBase: 'b1' });
      expect(await readFile(h.sessionFile('s1', 'home.img'), 'utf8')).toBe('conversation');
    });

    it('come from the base; a base without them gives a session an empty disk', async () => {
      const h = await harness();
      await h.makeBase('b1');
      await h.makeBase('b2', false);
      await h.manager.create({ sessionId: 's1', fromBase: 'b1' });
      await h.manager.create({ sessionId: 's2', fromBase: 'b2' });
      expect(await readFile(h.sessionFile('s1', 'home.img'), 'utf8')).toBe('base-home');
      expect(await readFile(h.sessionFile('s2', 'ws.img'), 'utf8')).toBe('base-ws');
      expect((await stat(h.sessionFile('s2', 'home.img'))).size).toBe(1024);
    });

    it('are not given a new disk when Docker cannot say whether they are in a volume', async () => {
      const h = await harness({ volumes: ['nim-home-s1'], answer: (args) => (args[0] === 'volume' && args[1] === 'ls' ? fail('Cannot connect to the Docker daemon') : undefined) });
      await expect(h.manager.create({ sessionId: 's1' })).rejects.toThrow(/Cannot connect to the Docker daemon/);
      expect(existsSync(h.sessionFile('s1', 'home.img'))).toBe(false);
    });

    it('are never written to a session host whose image does not mount their disk', async () => {
      const h = await harness({ answer: (args) => (args[0] === 'exec' && args.includes('/proc/mounts') ? fail('') : undefined) });
      await expect(h.manager.create({ sessionId: 's1' })).rejects.toThrow(/image nim-session-host:x did not mount the disk for the Claude files/);
      expect(h.setupSpecs).toEqual([]);
      expect(h.hosts.has('s1')).toBe(false);
    });
  });

  describe('session VM size', () => {
    const repo = (branch: string): SessionRepoSpec => ({ repoId: SHA, baseSha: SHA, branch, checkpointSha: 'c'.repeat(40) });
    const runOf = (calls: string[][], sid: string) => calls.find((c) => c[1] === 'run' && c.includes(`nim-host-${sid}`))!;
    const flags = (args: string[]) => args.filter((a, i) => args[i - 1] === '--annotation').map((a) => a.slice(a.indexOf('=') + 1));

    it('creates a Kata session host at the size the repo\'s devcontainer.json asks for, capped at the maximum', async () => {
      const read: SessionRepoSpec[] = [];
      const h = await harness({
        isolation: 'kata',
        readDevcontainerConfig: async (r) => (read.push(r), '{\n  // sized\n  "image": "node:24",\n  "hostRequirements": { "cpus": 3, "memory": "64gb", },\n}\n'),
      });
      const created = await h.manager.create({ sessionId: 's1', setup: { repo: repo('runner/s1') } });
      expect(created.state).toBe('running');
      expect(read).toEqual([repo('runner/s1')]);
      expect(flags(runOf(h.calls, 's1'))).toEqual(['3', '12288']);
    });

    it('creates a Kata session host at the default size when the config is missing, unreadable or sets no hostRequirements, or there is no repo', async () => {
      const configs: Record<string, () => Promise<string | null>> = {
        'runner/none': async () => null,
        'runner/fails': async () => { throw new Error('the mirror lacks it'); },
        'runner/plain': async () => '{ "image": "node:24" }',
      };
      const read: string[] = [];
      const h = await harness({ isolation: 'kata', readDevcontainerConfig: (r) => (read.push(r.branch), configs[r.branch]()) });
      for (const [i, branch] of Object.keys(configs).entries()) {
        expect((await h.manager.create({ sessionId: `s${i}`, setup: { repo: repo(branch) } })).state).toBe('running');
        expect(flags(runOf(h.calls, `s${i}`))).toEqual(['2', '4096']);
      }
      expect((await h.manager.create({ sessionId: 'no-repo', setup: {} })).state).toBe('running');
      expect(flags(runOf(h.calls, 'no-repo'))).toEqual(['2', '4096']);
      expect(read).toEqual(Object.keys(configs));
    });

    it('never reads the repo under runc, where no size is applied', async () => {
      let reads = 0;
      const h = await harness({ readDevcontainerConfig: async () => (reads++, '{ "hostRequirements": { "cpus": 4 } }') });
      await h.manager.create({ sessionId: 's1', setup: { repo: repo('runner/s1') } });
      expect(reads).toBe(0);
      expect(runOf(h.calls, 's1')).not.toContain('--annotation');
      expect(runOf(h.calls, 's1')).not.toContain('--cpus');
      expect(runOf(h.calls, 's1')).not.toContain('--memory');
    });

    it('creates a runc session host at the requested size with --cpus/--memory when opted in', async () => {
      const read: SessionRepoSpec[] = [];
      const h = await harness({
        runcLimits: true,
        readDevcontainerConfig: async (r) => (read.push(r), '{ "hostRequirements": { "cpus": 3, "memory": "6gb" } }'),
      });
      await h.manager.create({ sessionId: 's1', setup: { repo: repo('runner/s1') } });
      await h.manager.create({ sessionId: 's2', setup: {} });
      expect(read).toEqual([repo('runner/s1')]);
      const sized = (sid: string) => { const args = runOf(h.calls, sid); return args.filter((a, i) => args[i - 1] === '--cpus' || args[i - 1] === '--memory'); };
      expect(sized('s1')).toEqual(['3', '6144m']);
      expect(sized('s2')).toEqual(['2', '4096m']);
      expect(runOf(h.calls, 's1')).not.toContain('--annotation');
    });
  });

  describe('memory for session VMs', () => {
    const GIB = 1024 ** 3;
    const memory = (total: number, free = total) => async () => ({ totalBytes: total * GIB, freeBytes: free * GIB });
    /** A repo whose devcontainer.json asks for this many GB, in its branch. */
    const setup = (gb: number) => ({ repo: { repoId: SHA, baseSha: SHA, branch: `${gb}gb` } });
    const kata = (opts: HarnessOptions) => harness({ isolation: 'kata', readDevcontainerConfig: async (r) => `{ "hostRequirements": { "memory": "${r.branch}" } }`, ...opts });
    const ANNOTATION = 'io.katacontainers.config.hypervisor.default_memory';
    /** What Docker says of hosts this daemon did not make. */
    const inspected = (gb: Record<string, number>) => (args: string[]): CommandResult | undefined => (args[0] === 'inspect' && args[1] !== '--format'
      ? ok(JSON.stringify(args.slice(1).map((id) => ({ Id: id, HostConfig: { Annotations: { [ANNOTATION]: String(gb[id.replace('host-', '')] * 1024) } } }))))
      : undefined);

    it('refuses a session that does not fit next to what the running ones may use, says so in GB, and leaves nothing of it behind', async () => {
      const h = await kata({ vmMemory: memory(16) });
      await h.manager.create({ sessionId: 'a', setup: setup(8) });
      await h.manager.create({ sessionId: 'b', setup: setup(4) });
      await expect(h.manager.create({ sessionId: 'c', setup: setup(6) })).rejects.toMatchObject({
        code: 'runner_full',
        message: "The runner is low on memory: 4 GB of its 16 GB is left, and this session's VM needs 6 GB. 2 other sessions are running. This session can start once there is room.",
      });
      expect(existsSync(h.sessionFile('c', 'ws.img'))).toBe(false);
      expect(h.hosts.has('c')).toBe(false);
      expect(await h.manager.get('c')).toBeNull();
      await h.manager.stop('a');
      expect((await h.manager.create({ sessionId: 'c', setup: setup(6) })).state).toBe('running');
    });

    it('counts VMs from before a daemon restart, paused ones too, and checks a stopped session that starts again or has to be saved', async () => {
      const h = await kata({
        vmMemory: memory(16), answer: inspected({ up: 7, frozen: 4, old: 6 }), devContainers: 'dev-1\trunning',
        hosts: { up: { state: 'running' }, frozen: { state: 'paused' }, old: { state: 'exited' } },
      });
      const low = { code: 'runner_full', message: expect.stringContaining('5 GB of its 16 GB is left') };
      await expect(h.manager.create({ sessionId: 'old', setup: setup(2) })).rejects.toMatchObject(low);
      await expect(h.manager.start('old')).rejects.toMatchObject(low);
      expect(h.hosts.get('old')!.state).toBe('exited');
      await h.manager.stop('up');
      expect((await h.manager.create({ sessionId: 'old', setup: setup(2) })).state).toBe('running');
    });

    it('lets one of two sessions that start at once have the last room', async () => {
      const h = await kata({ vmMemory: memory(16) });
      await h.manager.create({ sessionId: 'a', setup: setup(8) });
      const both = await Promise.allSettled(['b', 'c'].map((sessionId) => h.manager.create({ sessionId, setup: setup(6) })));
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('goes by what is really free when that is less', async () => {
      const h = await kata({ vmMemory: memory(56, 3) });
      await h.manager.create({ sessionId: 'a', setup: setup(4) });
      await expect(h.manager.create({ sessionId: 'b', setup: setup(4) })).rejects.toMatchObject({ message: expect.stringContaining('3 GB of its 56 GB is left') });
    });

    it('never keeps a session from starting that is alone, or when the memory cannot be read', async () => {
      const alone = await kata({ vmMemory: memory(8, 5) });
      expect((await alone.manager.create({ sessionId: 'a', setup: setup(12) })).state).toBe('running');
      const blind = await kata({ vmMemory: async () => { throw new Error('ENOENT'); } });
      for (const sessionId of ['a', 'b']) expect((await blind.manager.create({ sessionId, setup: setup(12) })).state).toBe('running');
    });

    describe('when VMs give memory back', () => {
      const SINCE = Date.parse('2026-12-27T12:00:00Z');
      /** Docker's word on when each VM started; those not named started after the runner was set up for it. */
      const started = (before: string[] = []) => (args: string[]): CommandResult | undefined => (args[0] === 'inspect' && args[1] !== '--format'
        ? ok(JSON.stringify(args.slice(1).map((id) => ({
          Id: id, State: { StartedAt: before.includes(id.replace('host-', '')) ? '2026-12-27T11:00:00.123456789Z' : '2026-12-27T13:00:00.123456789Z' },
          HostConfig: { Annotations: { [ANNOTATION]: '12288' } },
        })))) : undefined);
      const create = (h: Awaited<ReturnType<typeof kata>>, sessionId: string) => h.manager.create({ sessionId, setup: setup(12) });

      it('counts each with half its size, and always leaves room for one to grow to its full size', async () => {
        const low: boolean[] = [];
        const h = await kata({ vmMemory: memory(24), overbook: { since: SINCE, share: 0.5 }, answer: started(), onLowMemory: (nothingFree) => low.push(nothingFree) });
        for (const sessionId of ['a', 'b', 'c']) expect((await create(h, sessionId)).state).toBe('running');
        expect(low).toEqual([]);
        await expect(create(h, 'd')).rejects.toMatchObject({ code: 'runner_full', message: expect.stringContaining("0 GB of its 24 GB is left, and this session's VM needs 6 GB to start.") });
        expect(low).toEqual([false]);
        expect(h.hosts.has('d')).toBe(false);
      });

      it('counts one that holds more than half with what it holds', async () => {
        const h = await kata({ vmMemory: memory(24), overbook: { since: SINCE, share: 0.5 }, answer: started(), vmHeld: (id) => (id === 'a' ? 10 * GIB : 2 * GIB) });
        await create(h, 'a');
        await create(h, 'b');
        await expect(create(h, 'c')).rejects.toMatchObject({ message: expect.stringContaining('2 GB of its 24 GB is left') });
        expect(await h.manager.vms()).toEqual([
          { sessionId: 'a', containerId: 'host-a', startedAt: '2026-12-27T13:00:00.123Z', limitBytes: 12 * GIB, minReservedBytes: 6 * GIB, givesBack: true },
          { sessionId: 'b', containerId: 'host-b', startedAt: '2026-12-27T13:00:00.123Z', limitBytes: 12 * GIB, minReservedBytes: 6 * GIB, givesBack: true },
        ]);
      });

      it('counts a VM from before that with its full size', async () => {
        const h = await kata({ vmMemory: memory(24), overbook: { since: SINCE, share: 0.5 }, answer: started(['old']), hosts: { old: { state: 'running' } } });
        await expect(create(h, 'a')).resolves.toMatchObject({ state: 'running' });
        await expect(create(h, 'b')).rejects.toMatchObject({ message: expect.stringContaining('0 GB of its 24 GB is left') });
      });
    });

    it('says at once that a VM died while it started', async () => {
      const h = await kata({
        vmMemory: memory(56, 0.4),
        answer: (args) => (args[0] === 'exec' && args.includes('info') ? fail('Error response from daemon: container host-a is not running')
          : args[0] === 'inspect' ? ok('137 true\n') : undefined),
      });
      await expect(h.manager.create({ sessionId: 'a', setup: setup(4) })).rejects.toMatchObject({
        message: "the session's VM stopped while it was starting (exit code 137, out of memory); the runner has 0.4 GB of memory free",
      });
      expect(h.calls.filter((c) => c[1] === 'exec' && c.includes('info'))).toHaveLength(1);
    });
  });

  it('clones both disks from a base, retargets the workspace once and reports the base it used', async () => {
    const h = await harness();
    await h.makeBase('b1');
    const rec = await h.manager.create({ sessionId: 's2', fromBase: 'b1', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/y' } } });

    expect(rec).toMatchObject({ freshWorkspace: true, fromBase: 'b1' });
    expect(await readFile(h.sessionFile('s2', 'ws.img'), 'utf8')).toBe('base-ws');
    expect(await readFile(h.sessionFile('s2', 'docker.img'), 'utf8')).toBe('base-docker');
    expect(h.setupSpecs[0]).toMatchObject({ retarget: true });
    expect(existsSync(h.sessionFile('s2', 'retarget'))).toBe(false);
  });

  it('keeps the retarget pending when setup fails after the clone, so the retry still retargets', async () => {
    let failSetup = true;
    const h = await harness({ setup: () => (failSetup ? fail('devcontainer up failed') : ok('{"devId":"dev-2","user":"node"}')) });
    await h.makeBase('b1');
    const params = { sessionId: 's2', fromBase: 'b1', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/y' } } };
    await expect(h.manager.create(params)).rejects.toMatchObject({ code: 'internal' });
    expect(h.hosts.has('s2')).toBe(false);
    failSetup = false;
    const rec = await h.manager.create(params);
    expect(h.setupSpecs.map((s) => s.retarget)).toEqual([true, true]);
    expect(rec.freshWorkspace).toBe(false);
    expect(existsSync(h.sessionFile('s2', 'retarget'))).toBe(false);
  });

  it('retargets a host left running by an interrupted create even though the base\'s dev container is there', async () => {
    const h = await harness({ hosts: { s2: { state: 'running' } }, devContainers: 'dev-base\trunning\n' });
    await mkdir(posix.join(h.dir, 'sessions', 's2'), { recursive: true });
    await writeFile(h.sessionFile('s2', 'retarget'), 'b1\n');
    const rec = await h.manager.create({ sessionId: 's2', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/y' } } });
    expect(h.setupSpecs.map((s) => s.retarget)).toEqual([true]);
    expect(rec).toMatchObject({ devId: 'dev-1', freshWorkspace: false });
    expect(existsSync(h.sessionFile('s2', 'retarget'))).toBe(false);
  });

  it('refuses fromBase when the base is missing or the store has no reflink, before making anything', async () => {
    const h = await harness();
    await expect(h.manager.create({ sessionId: 's1', fromBase: 'nope' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/base nope does not exist/) });
    const flat = await harness({ reflink: false });
    await flat.makeBase('b1');
    await expect(flat.manager.create({ sessionId: 's1', fromBase: 'b1' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no reflink/) });
    expect(existsSync(flat.sessionFile('s1', 'ws.img'))).toBe(false);
    await expect(h.manager.create({ sessionId: 's1', fromBase: '../x' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('a slim session clones only its docker disk from the base and keeps its own workspace', async () => {
    const h = await harness();
    await h.makeBase('b1');
    await mkdir(posix.join(h.dir, 'sessions', 's3'), { recursive: true });
    await writeFile(h.sessionFile('s3', 'ws.img'), 'own-ws');
    const rec = await h.manager.create({ sessionId: 's3', fromBase: 'b1' });
    expect(rec).toMatchObject({ freshWorkspace: false, fromBase: 'b1' });
    expect(await readFile(h.sessionFile('s3', 'ws.img'), 'utf8')).toBe('own-ws');
    expect(await readFile(h.sessionFile('s3', 'docker.img'), 'utf8')).toBe('base-docker');
    expect(h.setupSpecs[0]).toMatchObject({ retarget: false });
  });

  it('restarts a stopped session as it is, ignoring fromBase', async () => {
    const h = await harness({ hosts: { s1: { state: 'exited' } }, devContainers: 'dev-9\texited\n' });
    const rec = await h.manager.create({ sessionId: 's1', fromBase: 'missing-base' });
    expect(rec).toMatchObject({ freshWorkspace: false, devId: 'dev-9', state: 'running' });
    expect(rec.fromBase).toBeUndefined();
    expect(h.setupSpecs).toHaveLength(0);
    expect(h.calls.some((c) => c[1] === 'start' && c[2] === 'host-s1')).toBe(true);
  });

  it('maps the setup script\'s exit 2 to bad_request and exit 3 to not_found', async () => {
    const bad = await harness({ setup: () => fail('repo.branch is not a valid branch name', 2) });
    await expect(bad.manager.create({ sessionId: 's1' })).rejects.toMatchObject({ code: 'bad_request', message: 'repo.branch is not a valid branch name' });
    const missing = await harness({ setup: () => fail('the mirror lacks abc; git.push it first', 3) });
    await expect(missing.manager.create({ sessionId: 's1' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('fails with the setup script\'s whole reason from its {"error"} line, not the last lines of stderr', async () => {
    const reason = `devcontainer up failed (exit 1): postCreateCommand from devcontainer.json failed.\n\nOutput:\n${Array.from({ length: 30 }, (_, i) => `step ${i}`).join('\n')}`;
    const h = await harness({ setup: () => ({ code: 1, stdout: `${JSON.stringify({ error: reason })}\n`, stderr: `[nim-session-setup] cloned\n${reason}\n` }) });
    await expect(h.manager.create({ sessionId: 's1' })).rejects.toMatchObject({ code: 'internal', message: `session setup failed (exit 1): ${reason}` });
    // An older script without the line still fails with its stderr tail.
    const old = await harness({ setup: () => fail('devcontainer up failed') });
    await expect(old.manager.create({ sessionId: 's1' })).rejects.toMatchObject({ code: 'internal', message: 'session setup failed (exit 1): devcontainer up failed' });
  });

  it('warns once when setup had to build the dev container without the Features, and passes what is missing on every setup', async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...noopLogger, warn: (msg) => { warnings.push(msg); } };
    const node = Object.keys(RUNNER_DEV_CONTAINER_FEATURES)[0];
    const result = { devId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project', timings: {}, featuresMissing: [node], featuresFailed: 'An error occurred setting up the container.: bash: not found' };
    const h = await harness({ logger, setup: () => ok(`${JSON.stringify(result)}\n`) });
    const built = await h.manager.create({ sessionId: 's-alpine', setup: {} });
    expect(warnings).toEqual(['session s-alpine: the runner\'s runtimes are not available in this environment; its dev container was built without the runner\'s Dev Container Features, which failed: An error occurred setting up the container.: bash: not found']);
    expect(built).toMatchObject({ featuresMissing: [node], featuresFailed: result.featuresFailed });
    // A clone of that environment reuses its container: no build, no warning, but still missing.
    const reused = await harness({ logger, setup: () => ok(`${JSON.stringify({ ...result, featuresFailed: undefined })}\n`) });
    const clone = await reused.manager.create({ sessionId: 's-clone', setup: {} });
    expect(warnings).toHaveLength(1);
    expect(clone.featuresMissing).toEqual([node]);
    expect(clone.featuresFailed).toBeUndefined();
    // A container with the Features reports nothing.
    const quiet = await harness({ logger, setup: () => ok(`${JSON.stringify({ ...result, featuresMissing: undefined, featuresFailed: undefined })}\n`) });
    const debian = await quiet.manager.create({ sessionId: 's-debian', setup: {} });
    expect(warnings).toHaveLength(1);
    expect(debian.featuresMissing).toBeUndefined();
  });

  it('the setup script reads the Features a dev container lacks from its devcontainer.metadata label', () => {
    const spec = validateSpec(buildSetupArg({}, { defaultImage: BUILTIN_DEFAULT_IMAGE, retarget: false }));
    const refs = Object.keys(RUNNER_DEV_CONTAINER_FEATURES);
    // Shape captured from @devcontainers/cli 0.92.0: one entry per applied Feature, by its exact reference.
    const withAll = JSON.stringify([...refs.map((id) => ({ id })), { remoteUser: 'node' }]);
    expect(missingFeatures(withAll, spec)).toEqual([]);
    expect(missingFeatures(JSON.stringify([{ remoteUser: 'node' }]), spec)).toEqual(refs);
    // A label that cannot be read reports nothing missing: only a known build without them is reported.
    expect(missingFeatures('', spec)).toEqual([]);
    expect(missingFeatures('{"id":1}', spec)).toEqual([]);
  });

  it('reports how long each phase took: disks, the host until dockerd answers, setup and the script\'s own steps', async () => {
    const result = { devId: 'dev-1', user: 'node', workspaceDir: '/workspaces/project', timings: { clone: 1200, devcontainer_up: 45_000, prepare: 300, 'Bad-Name': 1, neg: -5 } };
    const h = await harness({ setup: () => ok(`${JSON.stringify(result)}\n`) });
    await h.makeBase('b1');
    const fresh = await h.manager.create({ sessionId: 's1', setup: { repo: { repoId: SHA, baseSha: SHA, branch: 'runner/x' } } });
    expect(Object.keys(fresh.timings!).sort()).toEqual(['disk_create', 'host_start', 'setup', 'setup.clone', 'setup.devcontainer_up', 'setup.prepare']);
    expect(fresh.timings).toMatchObject({ 'setup.clone': 1200, 'setup.devcontainer_up': 45_000, 'setup.prepare': 300 });
    for (const ms of Object.values(fresh.timings!)) expect(ms).toBeGreaterThanOrEqual(0);
    const cloned = await h.manager.create({ sessionId: 's2', fromBase: 'b1' });
    expect(Object.keys(cloned.timings!)).toContain('disk_clone');
    // A stopped host restarted as it is: only the start (no setup, no disks).
    const h3 = await harness({ hosts: { s3: { state: 'exited' } }, devContainers: 'dev-9\texited\n' });
    expect(Object.keys((await h3.manager.create({ sessionId: 's3' })).timings!)).toEqual(['host_start']);
    // The script's step names are validated and prefixed; the old script without timings gives none.
    expect(setupTimings({ clone: 1.4, 'Bad-Name': 1, neg: -1 })).toEqual({ 'setup.clone': 1 });
    expect(setupTimings(undefined)).toEqual({});
  });

  it('the setup script times a step even when it throws', async () => {
    let t = 0;
    const timings: Record<string, number> = {};
    expect(await timed(timings, 'clone', async () => { t += 250; return 'done'; }, () => t)).toBe('done');
    await expect(timed(timings, 'prepare', async () => { t += 40; throw new SetupError(1, 'boom'); }, () => t)).rejects.toThrow('boom');
    expect(timings).toEqual({ clone: 250, prepare: 40 });
  });

  it('replaces a rev 3 host of the same session and leaves its volumes for purge', async () => {
    const h = await harness({ hosts: { s1: { state: 'exited', layout: '' } }, volumes: ['nim-ws-s1', 'nim-docker-s1', 'nim-home-s1'] });
    expect(await h.manager.get('s1')).toBeNull();
    await h.manager.create({ sessionId: 's1' });
    expect(h.hosts.get('s1')).toMatchObject({ id: 'host-s1', layout: 'disk1' });
    expect([...h.volumes]).toEqual(expect.arrayContaining(['nim-ws-s1', 'nim-docker-s1']));
  });
});

describe('stop, slim, purge', () => {
  it('stops with a 30 s timeout for the clean shutdown', async () => {
    const h = await harness({ hosts: { s1: { state: 'running' } } });
    expect(await h.manager.stop('s1')).toBe(true);
    expect(h.calls).toContainEqual(['docker', 'stop', '-t', '30', 'host-s1']);
  });

  it('slim refuses a running host; on a stopped one it removes the host (with -v) before docker.img and keeps ws.img', async () => {
    const running = await harness({ hosts: { s1: { state: 'running' } } });
    await expect(running.manager.slim('s1')).rejects.toMatchObject({ code: 'bad_request' });

    const h = await harness();
    await h.manager.create({ sessionId: 's1' });
    await h.manager.stop('s1');
    expect(await h.manager.slim('s1')).toBe(3000);
    expect(h.calls).toContainEqual(['docker', 'rm', '-f', '-v', 'host-s1']);
    expect(existsSync(h.sessionFile('s1', 'docker.img'))).toBe(false);
    expect(existsSync(h.sessionFile('s1', 'ws.img'))).toBe(true);
    expect(h.index((c) => c[0] === 'docker' && c[1] === 'rm')).toBeLessThan(h.index((c) => c[0] === 'filefrag' && c.at(-1)!.endsWith('docker.img')));
  });

  describe('a slimmed session that has to be saved', () => {
    const slimmed = async (opts: HarnessOptions = {}) => {
      const h = await harness(opts);
      await h.manager.create({ sessionId: 's1' });
      await h.manager.stop('s1');
      await h.manager.slim('s1');
      h.calls.length = 0;
      return h;
    };
    const runArgs = (h: Awaited<ReturnType<typeof harness>>) => h.calls.find((c) => c[1] === 'run')!;

    it('gets a host on the disks it kept, without a setup, and is slim again afterwards', async () => {
      let present = (): boolean[] => [];
      let disks: boolean[] = [];
      const h = await slimmed({
        before: (args) => {
          if (args[0] === 'run') disks = present();
          return undefined;
        },
      });
      present = () => ['docker.img', 'ws.img', 'home.img'].map((img) => existsSync(h.sessionFile('s1', img)));
      await writeFile(h.sessionFile('s1', 'ws.img'), 'work');
      await writeFile(h.sessionFile('s1', 'home.img'), 'conversation');
      expect(await h.manager.start('s1')).toBe(true);
      expect(disks).toEqual([true, true, true]); // the session host does not start without all of them
      expect(h.manager.host('s1')?.containerId).toBe('host-s1');
      expect(h.setupSpecs).toHaveLength(1); // the one of its creation
      // To the control server it stays slim: a start of it then still takes its Docker disk from a base.
      expect((await h.manager.inventory()).sessions).toMatchObject([{ sessionId: 's1', hostState: 'absent', bytes: { docker: 0 } }]);

      await h.manager.endSaveHost('s1');
      expect(h.hosts.has('s1')).toBe(false);
      expect(existsSync(h.sessionFile('s1', 'docker.img'))).toBe(false);
      expect(await readFile(h.sessionFile('s1', 'ws.img'), 'utf8')).toBe('work');
      expect(await readFile(h.sessionFile('s1', 'home.img'), 'utf8')).toBe('conversation');
    });

    it('gets its Claude files from the volume when they are in one, never an empty disk in front of it', async () => {
      const h = await slimmed({ volumes: ['nim-home-s1'] });
      await h.manager.start('s1');
      expect(runArgs(h)).toContain('nim-home-s1:/nim/claude-home');
      expect(existsSync(h.sessionFile('s1', 'home.img'))).toBe(false);
    });

    it('is set up as ever when it is started meanwhile, and that host stays', async () => {
      const h = await slimmed();
      await h.makeBase('b1');
      await h.manager.start('s1');
      expect(await h.manager.create({ sessionId: 's1', fromBase: 'b1' })).toMatchObject({ fromBase: 'b1', devId: 'dev-1' });
      await h.manager.endSaveHost('s1');
      expect(h.hosts.get('s1')?.state).toBe('running');
      expect(await readFile(h.sessionFile('s1', 'docker.img'), 'utf8')).toBe('base-docker');
    });

    it('leaves nothing behind when its host does not start', async () => {
      let broken = false;
      const h = await slimmed({ answer: (args) => (broken && args[0] === 'run' ? fail('no VM') : undefined) });
      broken = true;
      await expect(h.manager.start('s1')).rejects.toThrow(/no VM/);
      expect(existsSync(h.sessionFile('s1', 'docker.img'))).toBe(false);
      expect(await h.manager.get('s1')).toBeNull();
      expect(await h.manager.start('other')).toBe(false);
      expect(existsSync(posix.join(h.dir, 'sessions', 'other'))).toBe(false);
    });

    it('keeps a Docker disk that is its own when only its host is gone', async () => {
      const h = await harness();
      await h.manager.create({ sessionId: 's1' });
      await writeFile(h.sessionFile('s1', 'docker.img'), 'its images');
      h.hosts.clear();
      expect(await h.manager.start('s1')).toBe(true);
      await h.manager.endSaveHost('s1');
      expect(await readFile(h.sessionFile('s1', 'docker.img'), 'utf8')).toBe('its images');
    });
  });

  it('purge removes the host, its disks, nim-disk, nim-home and rev 3 volumes, and reports the bytes', async () => {
    const h = await harness({ volumes: ['nim-ws-s1', 'nim-docker-s1', 'nim-home-s1', 'nim-home-other'] });
    await h.manager.create({ sessionId: 's1' });
    await writeFile(h.sessionFile('s1', 'home.img'), 'x');
    // The three volumes at 2 MB each (nim-disk is the disks' bind), disks 3000 + 1000 + 1000 exclusive.
    expect(await h.manager.purge('s1')).toBe(3 * 2_000_000 + 5000);
    expect([...h.volumes]).toEqual(['nim-home-other', 'nim-mirrors']);
    expect(existsSync(posix.join(h.dir, 'sessions', 's1'))).toBe(false);
    expect(h.hosts.has('s1')).toBe(false);
  });

  it('purge removes a rev 3 host too', async () => {
    const h = await harness({ hosts: { s1: { state: 'exited', layout: '' } }, volumes: ['nim-ws-s1', 'nim-docker-s1', 'nim-home-s1'] });
    await h.manager.purge('s1');
    expect(h.calls).toContainEqual(['docker', 'rm', '-f', '-v', 'legacy-s1']);
    expect(h.volumes.size).toBe(0);
  });

  it('removes a host whose first removal fails, as Kata\'s does while something still runs in the VM', async () => {
    let refusals = 1;
    const h = await harness({
      hosts: { s1: { state: 'running' } },
      answer: ([command]) => (command === 'rm' && refusals-- > 0 ? fail('PID 7589 is zombie and can not be killed') : undefined),
    });
    await h.manager.purge('s1');
    expect(h.hosts.has('s1')).toBe(false);
  });

  it('retries a volume that will not go away, then fails instead of reporting it removed', async () => {
    const h = await harness({ volumes: ['nim-home-s1'], stuckVolumes: ['nim-home-s1'] });
    await expect(h.manager.purge('s1')).rejects.toThrow(/nim-home-s1 could not be removed: volume is in use/);
    expect(h.calls.filter((c) => c[1] === 'volume' && c[2] === 'rm' && c[3] === 'nim-home-s1').length).toBe(5);
  });

  it('a session that will not stop holds up neither the stop and purge of others nor an inventory', async () => {
    const stuck = hold();
    const h = await harness({
      hosts: { s1: { state: 'running' }, s2: { state: 'running' }, s3: { state: 'exited' } },
      before: (args) => (args[0] === 'stop' && args.at(-1) === 'host-s1' ? stuck.until : undefined),
    });
    let stopped = false;
    const stop = h.manager.stop('s1').then(() => { stopped = true; });
    await vi.waitFor(() => expect(h.calls).toContainEqual(['docker', 'stop', '-t', '30', 'host-s1']));
    expect(h.manager.host('s1')).toBeNull(); // nothing new starts in it
    await h.manager.stop('s2');
    await h.manager.purge('s3');
    expect((await h.manager.inventory()).sessions.map((s) => [s.sessionId, s.hostState])).toEqual([['s1', 'running'], ['s2', 'stopped']]);
    expect(stopped).toBe(false);
    stuck.release();
    await stop;
    expect((await h.manager.get('s1'))?.state).toBe('stopped');
  });

  it('restarts a running host with its dev container, and leaves a stopped one alone', async () => {
    const h = await harness({ hosts: { s1: { state: 'running' }, s2: { state: 'exited' } }, devContainers: 'dev-1\texited' });
    expect(await h.manager.restart('s1')).toBe(true);
    expect(h.index((c) => c[1] === 'stop')).toBeLessThan(h.index((c) => c[1] === 'start'));
    expect(h.manager.execTarget('s1')).toMatchObject({ hostId: 'host-s1', containerId: 'dev-1', user: 'node' });
    expect(await h.manager.restart('s2')).toBe(false);
    expect(h.hosts.get('s2')!.state).toBe('exited');
  });

  it('a listing Docker answered before a stop or a purge does not bring the old state back', async () => {
    for (const step of ['stop', 'purge'] as const) {
      const late = hold();
      let first = true;
      const h = await harness({
        hosts: { s1: { state: 'running' } },
        after: (args) => {
          if (args[0] !== 'ps' || !first) return undefined;
          first = false;
          return late.until;
        },
      });
      const listing = h.manager.list();
      await h.manager[step]('s1');
      late.release();
      expect((await listing).map((rec) => rec.state)).toEqual(step === 'stop' ? ['stopped'] : []);
      expect(h.manager.runningHosts()).toBe(0);
    }
  });
});

describe('paused session hosts', () => {
  const both = { s1: { state: 'running' }, s2: { state: 'running' }, s3: { state: 'exited' } } as const;

  it('are running to the inventory and to a client that reattaches, run nothing new, and resume', async () => {
    const h = await harness({ hosts: both, devContainers: 'dev-1\trunning' });
    await h.manager.rediscover();
    await h.manager.pauseRunning((sessionId) => sessionId === 's2');
    expect([...h.hosts.values()].map((host) => host.state)).toEqual(['paused', 'running', 'exited']);
    expect(h.manager.paused()).toEqual(['s1']);
    expect(h.manager.execTarget('s1')).toBeNull();
    expect((await h.manager.inventory()).sessions.map((s) => s.hostState)).toEqual(['running', 'running', 'stopped']);
    expect(await h.manager.create({ sessionId: 's1' })).toMatchObject({ containerId: 'host-s1', devId: 'dev-1', state: 'running' });
    expect(h.hosts.get('s1')!.state).toBe('paused');

    await h.manager.resumePaused();
    expect(h.hosts.get('s1')!.state).toBe('running');
    expect(h.manager.paused()).toEqual([]);
    expect(h.manager.execTarget('s1')).toMatchObject({ containerId: 'dev-1' });
  });

  it('stay paused when Docker does not resume them, and are resumed the next time', async () => {
    let broken = true;
    const h = await harness({
      hosts: { s1: { state: 'running' } }, devContainers: 'dev-1\trunning',
      answer: (args) => (broken && args[0] === 'unpause' ? { code: 1, stdout: '', stderr: 'timeout' } : undefined),
    });
    await h.manager.pauseRunning(() => false);
    await h.manager.resumePaused();
    expect(h.manager.paused()).toEqual(['s1']);
    expect(h.manager.host('s1')).toBeNull();
    await expect(h.manager.start('s1')).rejects.toThrow(/unpause/);
    broken = false;
    await h.manager.resumePaused();
    expect(h.manager.host('s1')).toMatchObject({ sessionId: 's1' });
  });

  it('can be stopped, purged and started', async () => {
    const h = await harness({ hosts: { s1: { state: 'running' }, s2: { state: 'running' }, s3: { state: 'running' } }, devContainers: 'dev-1\trunning' });
    await h.manager.pauseRunning(() => false);
    expect(h.manager.paused()).toHaveLength(3);
    expect(await h.manager.stop('s1')).toBe(true);
    await h.manager.purge('s2');
    expect(await h.manager.start('s3')).toBe(true);
    expect([...h.hosts].map(([sid, host]) => [sid, host.state])).toEqual([['s1', 'exited'], ['s3', 'running']]);
    expect(h.manager.paused()).toEqual([]);
  });

  it('are found by a restarted daemon, which learns their dev container when it resumes them', async () => {
    const h = await harness({ hosts: { s1: { state: 'paused' } }, devContainers: 'dev-1\trunning' });
    await h.manager.rediscover();
    expect(h.manager.paused()).toEqual(['s1']);
    expect(h.calls.some((c) => c[1] === 'exec')).toBe(false);
    await h.manager.resumePaused();
    expect(h.manager.execTarget('s1')).toMatchObject({ hostId: 'host-s1', containerId: 'dev-1' });
  });

  it('include one that is still being set up, without waiting for its setup', async () => {
    const setup = hold();
    const h = await harness({ runSetup: () => setup.until });
    const create = h.manager.create({ sessionId: 's1' });
    await vi.waitFor(() => expect(h.setupSpecs).toHaveLength(1));
    await h.manager.pauseRunning(() => false);
    expect(h.hosts.get('s1')!.state).toBe('paused');
    await h.manager.resumePaused();
    expect(h.hosts.get('s1')!.state).toBe('running');
    setup.release();
    expect(await create).toMatchObject({ state: 'running', devId: 'dev-1' });
  });

  it('include one whose dev container is being made again', async () => {
    const setup = hold();
    const h = await harness({ hosts: { s1: { state: 'running' } }, runSetup: () => setup.until });
    const create = h.manager.create({ sessionId: 's1' });
    await vi.waitFor(() => expect(h.setupSpecs).toHaveLength(1));
    await h.manager.pauseRunning(() => false);
    expect(h.manager.paused()).toEqual(['s1']);
    await h.manager.resumePaused();
    setup.release();
    await create;
  });
});

describe('bases', () => {
  async function stoppedSession() {
    const h = await harness();
    await h.manager.create({ sessionId: 's1' });
    await h.manager.stop('s1');
    await writeFile(h.sessionFile('s1', 'ws.img'), 'session-ws');
    await writeFile(h.sessionFile('s1', 'home.img'), 'session-home');
    return h;
  }

  it('snapshots a stopped session into a complete base and deletes it again', async () => {
    const h = await stoppedSession();
    const { bytes } = await h.manager.snapshot('s1', 'b1');
    expect(bytes).toBeGreaterThan(0);
    expect(await readFile(h.baseFile('b1', 'ws.img'), 'utf8')).toBe('session-ws');
    expect(await readFile(h.baseFile('b1', 'home.img'), 'utf8')).toBe('session-home');
    expect(JSON.parse(await readFile(h.baseFile('b1', 'meta.json'), 'utf8'))).toMatchObject({ baseId: 'b1', fromSessionId: 's1' });
    const inv = await h.manager.inventory();
    expect(inv.bases).toEqual([{ baseId: 'b1', createdAt: expect.any(String), bytes: 5000 }]);
    await expect(h.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/already exists/) });

    expect(await h.manager.deleteBase('b1')).toBe(5000);
    expect(existsSync(posix.join(h.dir, 'bases', 'b1'))).toBe(false);
    expect(await h.manager.deleteBase('b1')).toBe(0);
  });

  it('snapshots a session whose Claude files are in a volume without them', async () => {
    const h = await harness({ volumes: ['nim-home-s1'] });
    await h.manager.create({ sessionId: 's1' });
    await h.manager.stop('s1');
    await h.manager.snapshot('s1', 'b1');
    expect(existsSync(h.baseFile('b1', 'ws.img'))).toBe(true);
    expect(existsSync(h.baseFile('b1', 'home.img'))).toBe(false);
  });

  it('refuses a running host, an image still attached to a loop, an unreadable losetup and an unclean journal', async () => {
    const running = await harness({ hosts: { s1: { state: 'running' } } });
    await expect(running.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/stop it/) });

    for (const img of ['docker.img', 'home.img']) {
      const attached = await harness({
        losetup: (dir) => ok(`/dev/loop3: [2049]:${statSync(posix.join(dir, 'sessions', 's1', img)).ino} (/nim/disks/${img})\n`),
      });
      await attached.manager.create({ sessionId: 's1' });
      await attached.manager.stop('s1');
      await expect(attached.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: `${img} is still attached to a loop device; stop the session host first` });
      expect(existsSync(posix.join(attached.dir, 'bases', 'b1'))).toBe(false);
    }

    const busybox = await harness({ losetup: () => ok('/dev/loop0: 0 /nim/disks/docker.img\n') });
    await busybox.manager.create({ sessionId: 's1' });
    await busybox.manager.stop('s1');
    await expect(busybox.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'internal' });

    const dirty = await harness({ dumpe2fs: ok('Filesystem features:      has_journal ext_attr needs_recovery extent\n') });
    await dirty.manager.create({ sessionId: 's1' });
    await dirty.manager.stop('s1');
    await expect(dirty.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/needs_recovery/) });
    for (const h of [busybox, dirty]) expect(existsSync(posix.join(h.dir, 'bases', 'b1'))).toBe(false);
  });

  it('refuses a snapshot without reflink and a slim session', async () => {
    const flat = await harness({ reflink: false });
    await flat.manager.create({ sessionId: 's1' });
    await flat.manager.stop('s1');
    await expect(flat.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no reflink/) });

    const h = await stoppedSession();
    await h.manager.slim('s1');
    await expect(h.manager.snapshot('s1', 'b1')).rejects.toMatchObject({ code: 'bad_request', message: expect.stringMatching(/no docker.img/) });
  });

  it('a base is not deleted while a session clones it; another base is', async () => {
    const clone = hold();
    let cloning = false;
    const h = await harness({ beforeClone: () => (cloning ? clone.until : undefined) });
    await h.makeBase('b1');
    await h.makeBase('b2');
    cloning = true;
    const create = h.manager.create({ sessionId: 's1', fromBase: 'b1' });
    await vi.waitFor(() => expect(existsSync(posix.join(h.dir, 'sessions', 's1'))).toBe(true));
    const deleted = h.manager.deleteBase('b1');
    expect(await h.manager.deleteBase('b2')).toBe(5000);
    expect(existsSync(h.baseFile('b1', 'ws.img'))).toBe(true);
    clone.release();
    expect(await create).toMatchObject({ fromBase: 'b1' });
    expect(await deleted).toBe(5000);
    expect(existsSync(posix.join(h.dir, 'bases', 'b1'))).toBe(false);
  });
});

describe('inventory', () => {
  it('reports the store, session disks by exclusive bytes, which homes are on it, and rev 3 sessions as absent with zero bytes', async () => {
    const h = await harness({ hosts: { old: { state: 'running', layout: '' } }, volumes: ['nim-ws-gone', 'nim-home-gone', 'nim-home-orphan', 'nim-home-s0'] });
    await h.manager.create({ sessionId: 's0' });
    await h.manager.create({ sessionId: 's1' });
    const inv = await h.manager.inventory();
    expect(inv.store).toMatchObject({ reflink: true });
    expect(inv.store!.total).toBeGreaterThan(0);
    expect(inv.sessions).toEqual([
      { sessionId: 'gone', hostState: 'absent', homeInStore: false, bytes: { ws: 0, home: 0, docker: 0 } },
      { sessionId: 'old', hostState: 'absent', homeInStore: false, bytes: { ws: 0, home: 0, docker: 0 } },
      { sessionId: 'orphan', hostState: 'absent', homeInStore: false, bytes: { ws: 0, home: 2_000_000, docker: 0 } },
      { sessionId: 's0', hostState: 'running', homeInStore: false, bytes: { ws: 1000, home: 2_000_000, docker: 3000 } },
      { sessionId: 's1', hostState: 'running', homeInStore: true, bytes: { ws: 1000, home: 1000, docker: 3000 } },
    ]);
    // Three home volumes and the mirrors at 2 MB; layers two images share count once.
    expect(inv.system).toEqual({ storeFile: 0, dockerImages: 6_000_000, imageCache: 0, projectHistory: 2_000_000, sessionHomes: 6_000_000 });
  });

  it('measures again after a minute, except for one that has to be quick', async () => {
    const h = await harness();
    await h.manager.create({ sessionId: 's1' });
    await h.makeBase('b1');
    await h.manager.inventory();
    const measured = () => h.calls.filter((c) => c[0] === 'filefrag' || c[2] === 'df').length;
    const before = measured();
    const later = Date.now() + 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    const quick = await h.manager.inventory(true);
    expect(measured()).toBe(before);
    expect(quick.sessions.find((s) => s.sessionId === 's1')).toMatchObject({ hostState: 'running', bytes: { ws: 1000, docker: 3000 } });
    await h.manager.inventory();
    expect(measured()).toBeGreaterThan(before);
    clock.mockRestore();
  });

  it('builds sessions from disks, hosts and volumes', () => {
    const sessions = buildSessions({
      volumes: ['nim-home-a', 'nim-disk-a', 'nim-docker-b', 'nim-mirrors'],
      volumeSizes: new Map([['nim-home-a', 7], ['nim-docker-b', 9]]),
      disks: new Map([['a', { ws: 1, docker: 2 }]]),
      hosts: new Map([['a', 'stopped'], ['c', 'running']]),
      legacyHosts: new Set(),
    });
    expect(sessions).toEqual([
      { sessionId: 'a', hostState: 'stopped', homeInStore: false, bytes: { ws: 1, home: 7, docker: 2 } },
      { sessionId: 'b', hostState: 'absent', homeInStore: false, bytes: { ws: 0, home: 0, docker: 0 } },
      { sessionId: 'c', hostState: 'running', homeInStore: false, bytes: { ws: 0, home: 0, docker: 0 } },
    ]);
  });
});

describe('space freed in the store', () => {
  it('goes back to the system disk with fstrim; a disk that cannot discard is reported once', async () => {
    const warnings: string[] = [];
    const calls: string[][] = [];
    let result = fail('the discard operation is not supported');
    const disks = new DiskStore({
      dir: '/store', dockerDiskBytes: 1, wsDiskBytes: 1, homeDiskBytes: 1, logger: { ...noopLogger, warn: (msg) => { warnings.push(msg); } },
      run: async (cmd, args) => (calls.push([cmd, ...args]), result),
    });
    await disks.trim();
    await disks.trim();
    expect(calls).toEqual([['fstrim', '/store'], ['fstrim', '/store']]);
    expect(warnings).toEqual(['fstrim /store: the discard operation is not supported']);
    result = ok();
    await disks.trim();
    expect(warnings).toHaveLength(1);
  });
});

describe('disk usage parsing', () => {
  it('counts unwritten extents and excludes shared ones from filefrag output', () => {
    expect(parseFilefragExclusive(filefrag('/s/docker.img', 4096, 1_048_576))).toBe(4096);
    const real = [
      'Filesystem type is: 58465342',
      'File size of /store/b/docker.img is 68719476736 (68719476736 blocks of 1 bytes)',
      ' ext:     logical_offset:        physical_offset: length:   expected: flags:',
      '   0:        0..    4095: 2621878272..2621882367:   4096:             shared',
      '   1:     4096.. 1048575: 2621882368..2622926847: 1044480:             unwritten,shared',
      '   2:  1048576.. 2097151:   10485760..  11534335: 1048576: 2622926848: unwritten',
      '   3: 68718428160..68719476735:   20971520..  22020095: 1048576:   11534336: last,eof',
      '/store/b/docker.img: 4 extents found',
    ].join('\n');
    expect(parseFilefragExclusive(real)).toBe(2 * 1048576);
    // Physically contiguous extents are printed apart but counted once in the footer.
    expect(parseFilefragExclusive(real.replace('4 extents found', '3 extents found'))).toBe(2 * 1048576);
    expect(parseFilefragExclusive('/store/x.img: 0 extents found\n')).toBe(0);
    expect(parseFilefragExclusive('filefrag: Operation not supported\n')).toBeNull();
    // A listing that lost lines must not under-report.
    expect(parseFilefragExclusive(real.replace(/\n {3}2:.*\n/, '\n'))).toBeNull();
  });

  it('reads inodes from util-linux losetup -a and rejects listings it cannot read', () => {
    expect(parseLoopInodes('/dev/loop0: [2049]:131 (/nim/disks/docker.img)\n/dev/loop1: [0066]:77 (/nim/disks/ws.img), offset 512\n')).toEqual(new Set([131, 77]));
    expect(parseLoopInodes('')).toEqual(new Set());
    expect(parseLoopInodes('/dev/loop0: 0 /nim/disks/docker.img\n')).toBeNull();
  });

  it('detects an unclean ext4 journal', () => {
    expect(ext4NeedsRecovery('Filesystem features:      has_journal ext_attr needs_recovery extent\n')).toBe(true);
    expect(ext4NeedsRecovery('Filesystem features:      has_journal ext_attr extent\n')).toBe(false);
    expect(ext4NeedsRecovery('dumpe2fs: Bad magic number in super-block\n')).toBeNull();
  });
});

describe('old session host images', () => {
  it('are removed after a purge, keeping the current one and any still in use', async () => {
    const calls: string[][] = [];
    const run: CommandRunner = async (cmd, args) => {
      calls.push(args);
      const line = args.join(' ');
      if (cmd !== 'docker') return ok('');
      if (line.startsWith('ps -a')) return ok('host-a\ts1\texited\tdisk1\n');
      if (line.startsWith('image ls')) return ok('nim-session-host:new\nnim-session-host:old1\nnim-session-host:old2\n');
      if (line === 'image rm nim-session-host:old2') return { code: 1, stdout: '', stderr: 'image is being used by a stopped container' };
      return ok();
    };
    const dir = await mkdtemp(join(tmpdir(), 'nim-store-'));
    dirs.push(dir);
    const disks = new DiskStore({ dir, dockerDiskBytes: 1, wsDiskBytes: 1, homeDiskBytes: 1, run });
    const manager = new ContainerManager({ run, disks, defaultImage: 'x', isolation: 'runc', sessionHostImage: 'nim-session-host:new', retryDelayMs: 0 });
    await manager.purge('s1');
    expect(calls.filter(a => a[0] === 'image' && a[1] === 'rm').map(a => a[2])).toEqual(['nim-session-host:old1', 'nim-session-host:old2']);

    calls.length = 0;
    const untagged = new ContainerManager({
      run: async (cmd, args) => (args[0] === 'image' && args[1] === 'ls' ? ok('ops/session-host:latest\nops/session-host:v1\n') : run(cmd, args)),
      disks, defaultImage: 'x', isolation: 'runc', sessionHostImage: 'ops/session-host', retryDelayMs: 0,
    });
    await untagged.purge('s1');
    expect(calls.filter(a => a[0] === 'image' && a[1] === 'rm').map(a => a[2])).toEqual(['ops/session-host:v1']);
  });
});
