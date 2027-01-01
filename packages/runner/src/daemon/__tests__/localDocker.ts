// A stand-in `docker` that runs the real helper and session-host scripts on
// folders in place of containers and volumes.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RUNNER_CLAUDE_HOME } from '../../protocol/claudeConfig.ts';
import { HOST_CLAUDE_HOME,HOST_MIRRORS, MIRRORS_VOLUME } from '../containers.ts';
import { HOST_CONVERSATION_STORE } from '../transfer/conversation.ts';

/**
 * `docker run` and `docker exec` as a local process: container paths in the
 * command become folders under this script's own, and only declared variables
 * reach it. Every argv is logged, with the variables. HOME is this script's
 * folder, so a .gitconfig there can stand in for GitHub. A session host has its
 * own temp folder and its own file system (host-<name>).
 */
const LOCAL_DOCKER = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const { spawn } = require('child_process');
const args = process.argv.slice(2);
if (args[0] !== 'run' && args[0] !== 'exec') process.exit(0);
const declared = {}, folders = {};
let i = 1, entrypoint = [];
for (; args[i].startsWith('-'); i++) {
  const flag = args[i];
  if (flag === '-i' || flag === '--rm') continue;
  const value = args[++i];
  if (flag === '--entrypoint') entrypoint = [value];
  if (flag === '-e') { const at = value.indexOf('='); if (at < 0) declared[value] = process.env[value] ?? ''; else declared[value.slice(0, at)] = value.slice(at + 1); }
  if (flag === '--mount') { const m = /src=([^,]+),dst=([^,]+)/.exec(value); folders[m[2]] = path.join(__dirname, m[1]); }
}
const name = args[i++];
fs.appendFileSync(path.join(__dirname, 'docker.log'), JSON.stringify({ args, env: declared }) + '\\n');
const env = { PATH: __dirname + path.delimiter + process.env.PATH, HOME: __dirname, ...declared };
if (args[0] === 'exec') {
  folders['${HOST_CLAUDE_HOME}'] = path.join(__dirname, 'home-' + name);
  // A command for the dev container goes through its session host, whose Claude files it has mounted.
  if (args[i] === 'docker') folders['${RUNNER_CLAUDE_HOME}'] = folders['${HOST_CLAUDE_HOME}'];
  folders['/tmp/nimbalyst-attachments'] = path.join(__dirname, 'host-' + name, 'attachments');
  folders['/workspaces/'] = path.join(__dirname, 'ws-');
  folders['${HOST_MIRRORS}'] = path.join(__dirname, '${MIRRORS_VOLUME}');
  folders['${HOST_CONVERSATION_STORE}'] = path.join(__dirname, 'host-' + name, 'conversation.git');
  env.TMPDIR = path.join(__dirname, 'host-' + name, 'tmp');
  fs.mkdirSync(env.TMPDIR, { recursive: true });
}
for (const [from, dir] of Object.entries(folders)) if (from !== '/workspaces/' && !dir.endsWith('.git')) fs.mkdirSync(dir, { recursive: true });
const local = (s) => Object.entries(folders).reduce((out, [from, to]) => out.split(from).join(to), s);
const [cmd, ...rest] = [...entrypoint, ...args.slice(i)].map(local);
const child = spawn(cmd, rest, { stdio: 'inherit', env });
child.on('close', (code) => process.exit(code ?? 1));
child.on('error', () => process.exit(127));
`;

/** Writes the stand-in into `dir`, whose folders are its volumes. Returns its path. */
export function writeLocalDocker(dir: string): string {
  const docker = join(dir, 'docker');
  writeFileSync(docker, LOCAL_DOCKER);
  chmodSync(docker, 0o755);
  return docker;
}
