// @vitest-environment node
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCommand } from '../../command.ts';
import type { ExecHandle } from '../../exec.ts';
import { DockerOps } from '../../ops.ts';

const REPO = 'a'.repeat(40);

/**
 * A stand-in docker CLI. `run -i` behaves like the real one around a container
 * whose PID 1 is `sh`: SIGTERM is forwarded and ignored, so only the end of its
 * input or `rm -f <name>` ends it.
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
process.stdin.on('data', () => process.stderr.write('reading\\n')).on('end', () => process.exit(0));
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
    ops = new DockerOps({ run: runCommand, helperImage: async () => 'image', docker });
  });

  afterEach(async () => {
    for (const handle of started.splice(0)) handle.stdin.end();
    rmSync(dir, { recursive: true, force: true });
  });

  function push(): ExecHandle {
    const handle = ops.start({ op: 'git.push', sessionId: 's1', opArgs: { repoId: REPO }, target: null });
    handle.stdout.resume();
    started.push(handle);
    return handle;
  }

  it('ends the helper container, so the next upload of the same repo is not blocked behind it', async () => {
    const first = push();
    const reading = new Promise((resolve) => first.stderr.once('data', resolve));
    first.stdin.write('half a bundle');
    await reading;
    first.killLocal();
    expect(await first.closed).toEqual({ code: null, signal: 'SIGKILL' });

    const second = push();
    second.stderr.resume();
    second.stdin.end('a whole bundle');
    expect(await second.closed).toEqual({ code: 0, signal: null });
  }, 5000);
});
