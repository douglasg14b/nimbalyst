// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCommand } from '../../command.ts';
import type { ExecHandle } from '../../exec.ts';
import { DockerOps } from '../../ops.ts';
import { BlobStore } from '../blobs.ts';
import { SaveFiles } from '../saveFiles.ts';

const REPO = 'a'.repeat(40);

const BLOB = 'b'.repeat(64);

/**
 * A stand-in docker CLI. `run -i` behaves like the real one around a container
 * whose PID 1 is `sh`: SIGTERM is forwarded and ignored, so only the end of its
 * work (never, while a file `hang` is there) or `rm -f <name>` ends it.
 */
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const removed = (name) => path.join(__dirname, name + '.removed');
if (args[0] === 'rm') { fs.writeFileSync(removed(args.at(-1)), ''); process.exit(0); }
if (args[0] !== 'run') process.exit(0);
const at = args.indexOf('--name');
const name = at < 0 ? 'unnamed' : args[at + 1];
process.on('SIGTERM', () => {});
process.stdin.on('data', () => process.stderr.write('reading\\n')).on('end', () => { if (!fs.existsSync(path.join(__dirname, 'hang'))) process.exit(0); });
setInterval(() => { if (fs.existsSync(removed(name))) process.exit(137); }, 20);
`;

describe.skipIf(process.platform === 'win32')('stopping a transfer', () => {
  let dir: string;
  let ops: DockerOps;
  const started: ExecHandle[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nim-helper-'));
    const docker = join(dir, 'docker.cjs');
    writeFileSync(docker, FAKE_DOCKER);
    chmodSync(docker, 0o755);
    const blobs = new BlobStore({ dir });
    ops = new DockerOps({ run: runCommand, helperImage: async () => 'image', docker, blobs, saves: new SaveFiles({ dir }) });
    writeFileSync(join(dir, BLOB), 'a bundle');
  });

  afterEach(() => {
    for (const handle of started.splice(0)) handle.killLocal();
    rmSync(dir, { recursive: true, force: true });
  });

  function push(): ExecHandle {
    const handle = ops.start({ op: 'git.push', sessionId: 's1', opArgs: { repoId: REPO, blobId: BLOB }, target: null });
    handle.stdout.resume();
    started.push(handle);
    return handle;
  }

  it('ends the helper container, so the next push to the same repo is not blocked behind it, and keeps the file for it', async () => {
    writeFileSync(join(dir, 'hang'), '');
    const first = push();
    await new Promise((resolve) => first.stderr.once('data', resolve));
    first.stderr.resume();
    first.killLocal();
    expect(await first.closed).toEqual({ code: null, signal: 'SIGKILL' });
    expect(existsSync(join(dir, BLOB))).toBe(true);

    rmSync(join(dir, 'hang'));
    const second = push();
    second.stderr.resume();
    expect(await second.closed).toEqual({ code: 0, signal: null });
    expect(existsSync(join(dir, BLOB))).toBe(false);
  }, 5000);
});
