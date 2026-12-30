// End-to-end check against the running simulation (node sim/up.mjs first).
// Drives a real Agent SDK query() whose Claude Code CLI runs in a dev container
// nested inside the sim runner, reached only through the control server.
//
//   node sim/e2e.mjs                 all phases
//   node sim/e2e.mjs basic reattach  chosen phases
//
//   node sim/e2e.mjs host            the turn host: a turn goes on and ends while no desktop is
//                                    connected and the control server restarts, and a desktop
//                                    then gets all of it. The model is fakeApi.mjs: no token.
//   node sim/e2e.mjs coordinator     a session that starts others on its runner, with no desktop. Same model.
//
// Phases on state and transfers. Without a token a turn is `claude --version`: the
// runner counts and saves that like any other.
//   rebuild    a session's save alone is enough to resume its conversation in a new VM.
//   lifecycle  recreates the sim with tiny idle/tick/size-cache values, PURGES every
//              session on the sim runner, then checks idle stop, slim, the restart from
//              both, the eviction of a copied and of a saved session, save_pending for
//              the second until its save is fetched, and runner_full while a session is
//              working. It restores the default knobs at the end.
//   saves      a session of a local repo with uncommitted files: the save of its turn, a
//              fetch and an upload that are cut off and continue from an offset, purge,
//              and the rebuild from what was fetched.
//   devcontainer  a repo with a real .devcontainer (typescript-node + docker-in-docker):
//              times the cold ensure, runs docker inside it from an agent turn, measures
//              the session's disks, then stops, slims and times the rebuild. Purges only itself.
//
// Phases on prebuilt environments (run against the bases sim: `node sim/up.mjs --bases`, then
// `node sim/e2e.mjs --bases basesquick bases`; --bases selects compose.bases.yaml,
// port 8788 and sim/.secrets-bases/, and never touches the nim-runner-sim project):
//   basesquick  a session without a repo (default image): create, stop, base.snapshot,
//              a second session fromBase reusing the dev container, purge, base.delete.
//   bases      a repo with a real .devcontainer (typescript-node + docker-in-docker):
//              cold create of S1 (timed), stop, base.snapshot, S2 fromBase on another
//              branch and commit (timed), container reuse and workspace checks, a short
//              claude turn in S2 when a token is present, the restore of a conversation made
//              under another cwd, exclusive bytes per disk and base, then purges everything.
//   envflow    the desktop's path through the CONTROL SERVER: env.observe of a repo with a
//              real .devcontainer (prebuild timed via state.bases), session.ensure with
//              repo.envKey (timed, must clone from the base), a short claude turn when a
//              token is present, a second never-used base (repo without a devcontainer), then
//              the control server is recreated with a tiny idle TTL (a restart, so reconciliation
//              runs too) and the policy must delete both once nothing used them for that long.
//              Purges its session and restores the default knobs.
//
// Needs a `claude setup-token` token in ~/.nimbalyst-remote-proof/oauth-token for the claude turns.
// A failed check of rebuild, lifecycle or saves makes the exit code 1.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ControlClient, createRunnerSpawner, HostClient } from '../src/client/index.ts';
import { DEFAULT_ENV_ALLOWLIST } from '../src/protocol/claudeEnv.ts';

const simDir = dirname(fileURLToPath(import.meta.url));
const BASES_SIM = process.argv.includes('--bases');
const SIM = BASES_SIM
  ? { compose: join(simDir, 'compose.bases.yaml'), secrets: '.secrets-bases', port: 8788, runnerId: 'sim-bases-runner-1', runnerContainer: 'nim-runner-bases-runner-1' }
  : { compose: join(simDir, 'compose.yaml'), secrets: '.secrets', port: 8787, runnerId: 'sim-runner-1', runnerContainer: 'nim-runner-sim-runner-1' };
const CONTROL_URL = process.env.CONTROL_URL ?? `ws://localhost:${SIM.port}`;
const RUNNER_ID = SIM.runnerId;
const argPhases = process.argv.slice(2).filter(a => a !== '--bases');
const phases = argPhases.length ? argPhases : ['basic', 'reattach'];
const t0 = Date.now();
const log = (tag, ...rest) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s ${tag}]`, ...rest);
const results = {};
const failures = [];
function check(name, ok, detail = '') {
  log(ok ? 'ok' : 'FAIL', name, detail);
  if (ok) return;
  failures.push(name);
  process.exitCode = 1;
}

const clientToken = readFileSync(join(simDir, SIM.secrets, 'client.token'), 'utf8').trim();
let oauthToken = null;
try {
  oauthToken = readFileSync(join(homedir(), '.nimbalyst-remote-proof', 'oauth-token'), 'utf8').trim();
} catch {
  log('setup', 'no oauth token file; phases that run claude turns will skip them');
}

// Raw session.create through the rpc passthrough may build a dev container for minutes.
const client = new ControlClient(BASES_SIM ? { requestTimeoutMs: 40 * 60_000 } : {});
client.on('disconnected', () => log('client', 'disconnected'));
client.on('connected', () => log('client', 'connected'));
await client.connect(CONTROL_URL, clientToken);
const runners = await client.listRunners();
log('runners', JSON.stringify(runners.map(r => ({ id: r.runnerId, online: r.online }))));
if (!runners.some(r => r.runnerId === RUNNER_ID && r.online)) throw new Error(`${RUNNER_ID} is not online`);

/** As the desktop starts a session: through the control server, which then counts its turns. May wait for space and build a dev container. */
const ensure = params => client.controlRpc('session.ensure', { runnerId: RUNNER_ID, ...params }, { timeoutMs: 30 * 60_000 });
/** Removes the session with its work. */
const purge = (sessionId, reason) => client.controlRpc('session.purge', { sessionId, reason, force: true }, { timeoutMs: 5 * 60_000 });

async function createSession(sessionId) {
  const { session } = await ensure({ sessionId }).catch(async err => {
    if (err.code !== 'save_pending') throw err;
    await purge(sessionId, 'e2e fresh start'); // evicted since an earlier run, whose work nobody needs
    return ensure({ sessionId });
  });
  log('session', `${sessionId} container=${session.containerId.slice(0, 12)} cwd=${session.workspaceDir}`);
  return session;
}

let currentQuery = null;

function runnerExec(script) {
  return execFileSync('docker', ['compose', '-f', SIM.compose, 'exec', '-T', 'runner', 'sh', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}
function sessionContainerPs(sessionId) {
  // Slim images have no ps; read /proc directly.
  const script = 'for p in /proc/[0-9]*; do cat $p/cmdline 2>/dev/null | tr "\\000" " "; echo; done';
  const out = runnerExec(`docker exec $(docker ps -q --filter label=nimbalyst.session=${sessionId}) sh -c '${script}'`);
  log('ps', `${out.split('\n').filter(Boolean).length} processes in container`);
  return out.split('\n').filter(l => /claude|setTimeout/.test(l) && !/proc/.test(l));
}
function restartControl() {
  execFileSync('docker', ['compose', '-f', SIM.compose, 'restart', 'control'], { stdio: 'ignore' });
}

function optionsFor(info, extra = {}) {
  let proc;
  const spawner = createRunnerSpawner({
    client,
    runnerId: RUNNER_ID,
    sessionId: info.sessionId,
    envAllowlist: DEFAULT_ENV_ALLOWLIST,
    extraEnv: oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {},
    cwd: info.workspaceDir,
    onProcess: p => {
      proc = p;
      p.on('opened', o => log('proc', `opened ${o.processId} replayed=${o.replayedBytes}`));
      p.on('detached', d => log('proc', `detached ${d.reason}`));
      p.on('reattached', r => log('proc', `reattached replayed=${r.replayedBytes}`));
      p.on('gap', g => {
        log('proc', `GAP ${JSON.stringify(g)}; calling reinitialize()`);
        results.gaps = (results.gaps ?? 0) + 1;
        currentQuery?.reinitialize()
          .then(r => { log('proc', `reinitialize ok, pending=${r.pending_permission_requests?.length ?? 'n/a'}`); results.reinitialized = true; })
          .catch(e => { log('proc', `reinitialize failed ${e.message}`); results.reinitializeError = e.message; });
      });
      p.on('error', e => log('proc', `error ${e.code ?? ''} ${e.message}`));
      p.stderr?.on('data', d => process.stderr.write(`[cli-stderr] ${d}`));
    },
  });
  return {
    get proc() { return proc; },
    options: {
      cwd: info.workspaceDir,
      spawnClaudeCodeProcess: spawner,
      mcpServersDelivery: 'initialize',
      settingSources: [],
      permissionMode: 'default',
      maxTurns: 12,
      ...extra,
    },
  };
}

async function drive(label, prompt, options, onMessage = () => {}) {
  log('turn', `---- ${label} ----`);
  const q = query({ prompt, options });
  currentQuery = q;
  let result;
  try {
    for await (const m of q) {
      onMessage(m, q);
      const who = m.parent_tool_use_id ? 'subagent' : 'main';
      if (m.type === 'system' && m.subtype === 'init') log('init', `cwd=${m.cwd} cli=${m.claude_code_version} mcp=${JSON.stringify(m.mcp_servers)}`);
      else if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (b.type === 'tool_use') log(who, `tool_use ${b.name}`);
          if (b.type === 'text') log(who, `text ${b.text.slice(0, 160)}`);
        }
      } else if (m.type === 'result') {
        result = m;
        log('result', `${m.subtype} is_error=${m.is_error} ${(m.result ?? '').slice(0, 200)}`);
      }
    }
  } catch (err) {
    log('error', `${label}: ${err?.message ?? err}`);
    results[`${label}:error`] = err?.message ?? String(err);
  }
  return result;
}

// ---------- helpers for state, transfers and disks ----------

const STORE = '/var/lib/nimbalyst-runner/store';
const seconds = since => Math.round((Date.now() - since) / 100) / 10;
const sleep = ms => new Promise(res => setTimeout(res, ms));
async function until(label, fn, timeoutMs = 120_000, everyMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(err => { log('until', `${label}: ${err.message}`); return undefined; });
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(everyMs);
  }
}
const sessionsById = async () => new Map((await client.controlRpc('state.sessions', {})).map(s => [s.sessionId, s]));
const total = s => s.bytes.ws + s.bytes.home + s.bytes.docker;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function inHost(sessionId, script) {
  return runnerExec(`docker exec nim-host-${sessionId} sh -c '${script}'`);
}
/** Whether any disk of the session is left on the runner. */
const hasDisks = sessionId => runnerExec(`ls ${STORE}/sessions/${sessionId}/*.img 2>/dev/null || true`) !== '';

/** Runs a channel op; resolves with its stdout, rejects on a non-zero exit (`exitCode`). */
async function runOp(sessionId, op, opArgs = {}, input) {
  const proc = client.openProcess({ runnerId: RUNNER_ID, sessionId, op, opArgs });
  const chunks = [];
  let stderr = '';
  proc.stdout.on('data', c => chunks.push(c));
  proc.stderr.on('data', d => { stderr += d; });
  const ended = new Promise(res => proc.stdout.once('end', res));
  const exited = new Promise((res, rej) => { proc.once('exit', (code, signal) => res({ code, signal })); proc.once('error', rej); });
  proc.stdin.on('error', () => undefined); // an op may end before it read everything; its exit says why
  proc.stdin.end(input ?? Buffer.alloc(0));
  const { code, signal } = await exited;
  await ended;
  if (code !== 0) throw Object.assign(new Error(`${op} on ${sessionId} ended with ${code ?? signal}: ${stderr.trim()}`), { exitCode: code });
  return Buffer.concat(chunks);
}

/** A second desktop connection, for the transfers whose link is cut. */
async function secondClient() {
  const other = new ControlClient();
  await other.connect(CONTROL_URL, clientToken);
  return other;
}

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const blobHave = async blobId => (await client.rpc(RUNNER_ID, 'blob.have', { blobId })).bytes;
/** Uploads what the runner does not hold of this file yet. */
async function putBlob(sessionId, buffer) {
  const blobId = sha256(buffer);
  const offset = await blobHave(blobId);
  await runOp(sessionId, 'blob.put', { blobId, offset, size: buffer.length }, buffer.subarray(offset));
  return blobId;
}
/** Sends a git bundle into the runner's store for the repo. */
async function pushBundle(sessionId, repoId, bundle) {
  await runOp(sessionId, 'git.push', { repoId, blobId: await putBlob(sessionId, bundle) });
}

/** A turn without a model call: a Claude process that starts and ends. */
async function cliTurn(sessionId) {
  const proc = client.openProcess({ runnerId: RUNNER_ID, sessionId, args: ['--version'] });
  proc.stdout.resume();
  proc.stderr.resume();
  const code = await new Promise((res, rej) => { proc.once('exit', res); proc.once('error', rej); proc.stdin.end(); });
  if (code !== 0) throw new Error(`claude --version in ${sessionId} ended with ${code}`);
}
/** A turn with `prompt` when there is a token, else cliTurn. */
async function turn(label, info, prompt, extra = {}) {
  if (oauthToken) return drive(label, prompt, optionsFor(info, { canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }), ...extra }).options);
  await cliTurn(info.sessionId);
  return undefined;
}

/** The session's record once its last turn is in a save file on the runner. */
const savedRecord = sessionId => until(`the save of ${sessionId}`, async () => {
  const record = (await sessionsById()).get(sessionId);
  if (record?.saveError) log('save', `${sessionId}: ${record.saveError}`);
  return record?.work === 'saved' && record.save?.turn === record.turn ? record : undefined;
}, 5 * 60_000);

/**
 * Waits until the control server has nothing left to save of a session made with a raw session.create. It adopts
 * one as not saved, and would start its VM again to save it after a stop, in the way of a slim or a snapshot.
 */
const adopted = sessionId => until(`the adoption of ${sessionId}`, async () => {
  const record = (await sessionsById()).get(sessionId);
  return record && record.work !== 'unsaved' ? true : undefined;
}, 5 * 60_000);

/** A save file: its manifest line, then two git bundles (an empty one is null). */
function splitSave(file) {
  const start = file.indexOf(0x0a) + 1;
  const manifest = JSON.parse(file.toString('utf8', 0, start));
  const middle = start + manifest.workspaceBytes;
  const part = (from, to) => (to > from ? file.subarray(from, to) : null);
  if (middle + manifest.conversationBytes !== file.length) throw new Error(`the manifest does not fit the save: ${JSON.stringify(manifest)}`);
  return { manifest, workspace: part(start, middle), conversation: part(middle, file.length) };
}
/** Tells the control server that this computer has the save; the runner then deletes it. */
const confirmCopied = (sessionId, { save }, { checkpointSha }) =>
  client.controlRpc('session.copied', { sessionId, turn: save.turn, saveId: save.saveId, ...(checkpointSha ? { checkpointSha } : {}) });
/** Fetches the save of the session's last turn and confirms it. */
async function copySave(sessionId) {
  const record = await savedRecord(sessionId);
  const file = await runOp(sessionId, 'save.fetch', { saveId: record.save.saveId, offset: 0 });
  if (sha256(file) !== record.save.saveId) throw new Error(`the save of ${sessionId} arrived damaged`);
  const parts = splitSave(file);
  await confirmCopied(sessionId, record, parts.manifest);
  return { ...parts, bytes: file.length };
}

// ---------- helpers for the turn host ----------

const API_PORT = 8199;
/** The copy of a session's log: seq -> entry. */
const logOf = (logs, sessionId) => logs.get(sessionId) ?? logs.set(sessionId, new Map()).get(sessionId);
const endsOf = entries => [...entries.values()].filter(e => e.body.kind === 'status' && e.body.end).map(e => e.body.end);
/** A desktop: hands the turn host its configuration and copies the logs of its sessions. */
async function hostDesktop(control, logs, project = {}) {
  const host = new HostClient({
    client: control, runnerId: RUNNER_ID,
    onHello: async hello => {
      await host.request('configure', {
        config: {
          claudeToken: 'sim', githubToken: null, settingsEnv: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${API_PORT}` },
          claudeCode: { projectCommandsEnabled: true, userCommandsEnabled: true, promptSuggestions: false }, resumeAfterUsageLimit: false,
          toolGroups: ['session', 'display', 'forms', 'sessions', 'wakeups', 'browser', 'ports', 'settings'],
          childSessions: { concurrent: 4, lifetime: 50, reports: true }, app: { overview: {}, tools: [] },
        },
        projects: [{ projectPath: '/e2e', trust: { trusted: true, mode: 'bypass-all' }, allowRules: [], localAllowRules: [], cliEnv: {}, ...project }],
      });
      for (const { sessionId } of hello.sessions) {
        const entries = logOf(logs, sessionId);
        for (let more = true; more;) {
          const page = await host.request('log.read', { sessionId, after: Math.max(0, ...entries.keys()) });
          for (const entry of page.entries) entries.set(entry.seq, entry);
          more = page.more;
        }
      }
    },
  });
  host.on('entry', (sessionId, _log, entry) => logOf(logs, sessionId).set(entry.seq, entry));
  host.on('failed', err => log('host', `failed: ${err.message}`));
  await new Promise(resolve => host.once('connected', resolve));
  return host;
}
/** Runs something in the dev container of a session with the default image. */
const inDevOf = (sessionId, flag, command, input) => execFileSync('docker',
  ['exec', '-i', SIM.runnerContainer, 'docker', 'exec', '-i', `nim-host-${sessionId}`, 'docker', 'exec', flag, 'nim-dev', ...command], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
/** The model, until the VM ends. The dev container has a network of its own, so it runs in there. */
const startApiIn = sessionId => until(`the dev container of ${sessionId}`, async () => {
  inDevOf(sessionId, '-i', ['sh', '-c', 'cat > /tmp/fakeApi.mjs'], readFileSync(join(simDir, 'fakeApi.mjs')));
  inDevOf(sessionId, '-d', ['node', '/tmp/fakeApi.mjs', String(API_PORT)]);
  return true;
});

const NEWEST = 'refs/heads/newest';
/** This computer's copy of a conversation: a bare repository that takes the bundle of every save. */
function conversationCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'nim-conv-'));
  git(dir, 'init', '-q', '--bare');
  return {
    dir,
    add({ conversation }) {
      if (!conversation) return; // nothing new since the last save
      writeFileSync(join(dir, 'in.bundle'), conversation);
      git(dir, 'fetch', '-q', 'in.bundle', `+${NEWEST}:${NEWEST}`);
    },
    /** Gives a rebuilt session its conversation back. */
    async restore(sessionId) {
      git(dir, 'bundle', 'create', '-q', 'out.bundle', NEWEST);
      const blobId = await putBlob(sessionId, readFileSync(join(dir, 'out.bundle')));
      await runOp(sessionId, 'conversation.restore', { commit: git(dir, 'rev-parse', NEWEST), blobId });
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const PROJECTS = '/nim/claude-home/projects';
/** Stands in for the CLI's conversation file in runs without a token. */
const fakeConversation = sessionId => inHost(sessionId, `mkdir -p ${PROJECTS}/-workspaces-project && echo "{\\"type\\":\\"user\\"}" >> ${PROJECTS}/-workspaces-project/e2e-conversation.jsonl`);
const conversationFiles = sessionId => inHost(sessionId, `ls -A ${PROJECTS}/-workspaces-project 2>/dev/null || true`).split('\n').filter(n => n.endsWith('.jsonl'));

/** Recreates the sim containers whose environment changed, then waits for the runner and an inventory. */
async function reconfigure(env) {
  log('sim', `reconfigure ${JSON.stringify(env)}`);
  execFileSync('docker', ['compose', '-f', SIM.compose, 'up', '-d'], { stdio: 'ignore', env: { ...process.env, ...env } });
  await until('runner online after reconfigure', async () => {
    const runners = await client.controlRpc('state.runners', {});
    return runners.some(r => r.runnerId === RUNNER_ID && r.online) ? true : undefined;
  }, 180_000);
  await sleep(4000); // one inventory interval
}

/** Apparent, allocated and exclusive (non-shared extents, as the daemon counts them) bytes of every disk and base image, plus the store's statfs. */
function measureStore(label) {
  const script = String.raw`sync; for f in ${STORE}/sessions/*/*.img ${STORE}/bases/*/*.img; do [ -f "$f" ] || continue; excl=$(filefrag -v -b1 "$f" | sed 's/\.\. */../g' | awk '$1 ~ /^[0-9]+:$/ { l=$4; sub(":","",l); if ($0 !~ /shared/) s+=l } END { printf "%.0f", s+0 }'); echo "$f $(stat -c %s "$f") $(( $(stat -c %b "$f") * 512 )) $excl"; done; echo "store $(df -B1 --output=used,size ${STORE} | tail -n1)"`;
  const lines = runnerExec(script).split('\n');
  const files = {};
  for (const line of lines.filter(l => l.startsWith('/'))) {
    const [path, apparent, allocated, exclusive] = line.split(' ');
    files[path.slice(STORE.length + 1)] = { apparentMiB: Math.round(Number(apparent) / 2 ** 20), allocatedMiB: Math.round(Number(allocated) / 2 ** 20), exclusiveMiB: Math.round(Number(exclusive) / 2 ** 20) };
  }
  const [used, size] = (lines.find(l => l.startsWith('store ')) ?? 'store 0 0').slice(6).trim().split(/\s+/).map(Number);
  const m = { files, storeUsedMiB: Math.round(used / 2 ** 20), storeSizeGiB: Math.round(size / 2 ** 30) };
  log('store', `${label}: ${JSON.stringify(m)}`);
  return m;
}
const devIdIn = sid => inHost(sid, 'docker ps -a -q --no-trunc --filter label=nimbalyst.devcontainer=1');

// Phase basic: permissions, hooks, sdk MCP, subagent, AskUserQuestion, file write.
if (phases.includes('basic')) {
  const info = await createSession('e2e-basic');
  const seen = { canUseTool: [], hooks: [], mcp: [], ask: 0, subagentMessages: 0 };
  const echo = createSdkMcpServer({
    name: 'desk',
    version: '0.0.1',
    tools: [tool('desk_echo', 'Echo text back from the desktop.', { text: z.string() }, async ({ text }) => {
      seen.mcp.push(text);
      return { content: [{ type: 'text', text: `desktop got ${text.length} chars` }] };
    })],
  });
  const { options } = optionsFor(info, {
    mcpServers: { desk: echo },
    canUseTool: async (name, input) => {
      if (name === 'AskUserQuestion') {
        seen.ask++;
        return { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(input.questions.map(q => [q.question, 'Blue'])) } };
      }
      seen.canUseTool.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
    hooks: { PreToolUse: [{ hooks: [async i => { seen.hooks.push(i.tool_name); return { continue: true }; }] }] },
  });
  const r = await drive('basic', [
    'Connectivity test. Do exactly these steps:',
    '1. Use the Agent tool (subagent_type "general-purpose") to have a subagent run `uname -a && node --version` with Bash and report back.',
    '2. Write hello.txt in the current directory containing "hello from the nested container".',
    '3. Call mcp__desk__desk_echo with the uname output.',
    '4. Use AskUserQuestion to ask "Which color do you prefer?" with options Red and Blue.',
    '5. Reply with one line: "<node version> / <my color>".',
  ].join('\n'), options, m => { if (m.parent_tool_use_id) seen.subagentMessages++; });
  results.basic = { result: r?.result, isError: r?.is_error, ...seen };

  // Phase resume (needs basic): a second CLI process resumes the conversation through the control server.
  if (phases.includes('resume') && r?.session_id) {
    const { options: o2 } = optionsFor(info, { resume: r.session_id, canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }) });
    const r2 = await drive('resume', 'Which color did I pick earlier? Answer with one word.', o2);
    results.resume = { result: r2?.result, isError: r2?.is_error };
  }
}

// Phase rebuild: the conversation in a session's save must be enough to resume in a brand-new VM.
// Turn 1, fetch and confirm its save, purge the session with all its disks, start it again
// (fresh VM, empty disks), restore the conversation, then resume.
if (phases.includes('rebuild')) {
  const sid = 'e2e-rebuild';
  const conv = conversationCopy();
  try {
    await purge(sid, 'e2e rebuild fresh start').catch(() => undefined);
    const info = await createSession(sid);
    if (!oauthToken) fakeConversation(sid);
    const r1 = await turn('rebuild:turn1', info, 'Remember this codeword for later: FALCON-SEVEN. Reply with just OK.');
    const save = await copySave(sid);
    conv.add(save);
    const before = conversationFiles(sid);
    await purge(sid, 'e2e rebuild');
    check('rebuild: no disk is left after the purge', !hasDisks(sid));
    const again = await ensure({ sessionId: sid });
    check('rebuild: the session starts with fresh disks', again.rebuilt && conversationFiles(sid).length === 0);
    await conv.restore(sid);
    const after = conversationFiles(sid);
    check('rebuild: the conversation is back', before.length > 0 && JSON.stringify(after) === JSON.stringify(before), after.join(' '));
    const r2 = await turn('rebuild:resume', again.session, 'What was the codeword I gave you? Reply with just the codeword.', { resume: r1?.session_id });
    if (oauthToken) check('rebuild: Claude remembers the first turn', /FALCON-SEVEN/.test(r2?.result ?? ''), r2?.result);
    results.rebuild = { saveBytes: save.bytes, conversation: r1?.session_id, resumed: r2?.session_id, result: r2?.result };
    await purge(sid, 'e2e rebuild done');
  } catch (err) {
    check('rebuild', false, err?.stack ?? String(err));
  } finally {
    conv.remove();
  }
}

// Phase stop: abort mid-command; nothing may be left running in the nested container.
if (phases.includes('stop')) {
  const info = await createSession('e2e-stop');
  const ac = new AbortController();
  const { options } = optionsFor(info, { abortController: ac, canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }) });
  await drive('stop', 'Run exactly `node -e "setTimeout(()=>{},120000)"` with the Bash tool in the foreground, then say done.', options, m => {
    if (m.type === 'assistant' && m.message.content.some(b => b.type === 'tool_use' && b.name === 'Bash')) {
      setTimeout(() => { log('test', 'aborting'); ac.abort(); }, 4000);
    }
  });
  await new Promise(res => setTimeout(res, 6000));
  results.stopLeftover = sessionContainerPs('e2e-stop');
}

// Phases replay / gap: restart the control server while the CLI streams partial messages.
// gap needs the runner started with a tiny REPLAY_BUFFER_BYTES.
for (const phase of ['replay', 'gap']) {
  if (!phases.includes(phase)) continue;
  const info = await createSession(`e2e-${phase}`);
  const ctx = optionsFor(info, { includePartialMessages: true });
  let partials = 0;
  let restarted = false;
  const reattached = [];
  const r = await drive(phase, 'Write a 700-word story about a lighthouse keeper. Plain prose, no tools.', ctx.options, m => {
    if (m.type === 'stream_event' && ++partials === 25 && !restarted) {
      restarted = true;
      ctx.proc.on('reattached', x => reattached.push(x));
      log('test', `restarting control server mid-stream (partials so far ${partials})`);
      restartControl();
    }
  });
  results[phase] = { isError: r?.is_error, subtype: r?.subtype, resultChars: r?.result?.length, partials, reattached };
}

// Phase bypass: Nimbalyst's bypass mode against the default (root) container image.
if (phases.includes('bypass')) {
  const info = await createSession('e2e-bypass');
  const { options } = optionsFor(info, { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true });
  const r = await drive('bypass', 'Run `id -u` with the Bash tool and reply with only its output.', options);
  results.bypass = { result: r?.result, isError: r?.is_error };
}

// Phase reattach: restart the control server while a permission prompt is pending.
if (phases.includes('reattach')) {
  const info = await createSession('e2e-reattach');
  const ctx = optionsFor(info);
  let restarted = false;
  const r = await drive('reattach', 'Write the file reattach.txt in the current directory containing "survived a control server restart", then reply DONE.', {
    ...ctx.options,
    canUseTool: async (name, input) => {
      if (name === 'Write' && !restarted) {
        restarted = true;
        const pid = ctx.proc?.processId;
        log('test', `pending permission for Write; restarting control server (process ${pid})`);
        const reattached = new Promise(res => ctx.proc.once('reattached', res));
        restartControl();
        const info2 = await reattached;
        log('test', `reattached to ${info2.processId} (same process: ${info2.processId === pid})`);
        results.reattachSameProcess = info2.processId === pid;
      }
      return { behavior: 'allow', updatedInput: input };
    },
  });
  results.reattach = { result: r?.result, isError: r?.is_error, restarted };
  results.reattachFile = execFileSync('docker', ['compose', '-f', SIM.compose, 'exec', '-T', 'runner',
    'sh', '-c', `docker exec $(docker ps -q --filter label=nimbalyst.session=e2e-reattach) cat ${info.workspaceDir}/reattach.txt`], { encoding: 'utf8' }).trim();
}

// Phase host: a turn of the runner's own, with nobody connected.
if (phases.includes('host')) {
  const S = 'e2e-host';
  const logs = new Map();
  const entries = logOf(logs, S);
  const desktop = control => hostDesktop(control, logs);
  const ends = () => endsOf(entries);
  await purge(S, 'e2e fresh start').catch(() => {});
  const info = await createSession(S);
  const inDev = (flag, command, input) => inDevOf(S, flag, command, input);
  const startApi = () => startApiIn(S);
  await startApi();
  const first = await secondClient();
  let host = await desktop(first);
  await host.command('session.create', {
    session: { sessionId: S, projectPath: '/e2e', title: S, hasBeenNamed: true, model: 'claude-code:haiku', mode: 'agent', providerSessionId: null, metadata: {}, cwd: info.workspaceDir, plugins: [] },
  });
  await host.command('session.prompt', {
    sessionId: S,
    prompt: { promptId: 'p1', text: 'RUN 6 sleep 3; date +%s%3N >> times.txt' },
  });
  await until('the first tool call', async () => [...entries.values()].some(e => JSON.stringify(e.body).includes('times.txt') && e.body.message?.direction === 'output'));
  const seen = entries.size;
  host.close();
  await first.close();
  restartControl();
  const left = Date.now();
  log('host', `desktop gone after ${seen} entries, control server restarted`);
  await sleep(25_000);
  const back = Date.now();
  const second = await secondClient();
  host = await desktop(second);
  const during = inDev('-i', ['cat', `${info.workspaceDir}/times.txt`]).split('\n').map(Number).filter(t => t > left && t < back);
  check('the turn goes on without a desktop', during.length >= 5, `${during.length} tool calls while it was gone`);
  check('the turn ends without a desktop', ends().length === 1 && ends()[0].outcome === 'completed', JSON.stringify(ends()[0] ?? null));
  check('the desktop gets every entry', [...entries.keys()].sort((a, b) => a - b).every((seq, i) => seq === i + 1), `${entries.size} entries`);
  await host.command('session.prompt', { sessionId: S, prompt: { promptId: 'p2', text: 'COUNT' } });
  await until('the second turn', async () => ends().length === 2);
  check('the next turn continues the conversation', ends()[1].summary === '6', ends()[1].summary);

  await host.command('session.prompt', { sessionId: S, prompt: { promptId: 'p3', text: 'RUN 40 sleep 3; echo again >> again.txt' } });
  await until('it works again', async () => inDev('-i', ['sh', '-c', `cat ${info.workspaceDir}/again.txt || true`]) !== '');
  log('host', 'restarting the runner in the middle of the turn');
  execFileSync('docker', ['compose', '-f', SIM.compose, 'restart', 'runner'], { stdio: 'ignore' });
  await startApi();
  await until('the turn that was cut off is continued', async () => ends().length === 4, 5 * 60_000);
  check('a restart of the runner does not end the work', ends()[2].outcome === 'interrupted' && ends()[3].outcome === 'completed', JSON.stringify(ends().slice(2)));

  await host.command('session.prompt', { sessionId: S, prompt: { promptId: 'p4', text: 'ASK' } });
  const ask = await until('the question', async () => [...entries.values()].find(e => e.body.kind === 'ask')?.body.ask);
  const { parked } = await client.rpc(RUNNER_ID, 'session.park', { sessionId: S });
  await client.rpc(RUNNER_ID, 'session.stop', { sessionId: S });
  check('the VM of a session that waits for a person can stop', parked && !(await sessionsById()).get(S).processes, `parked=${parked}`);
  await host.command('session.answer', { sessionId: S, askId: ask.askId, answer: { kind: 'question', answers: { 'Which colour?': 'Amber' } } });
  await startApi();
  await until('the answer goes on in a new turn', async () => ends().length === 5, 5 * 60_000);
  check('an answer starts the stopped VM', ends()[4].outcome === 'completed' && [...entries.values()].some(e => JSON.stringify(e.body).includes('Which colour?: Amber')), JSON.stringify(ends()[4]));

  // The real Claude Code calls Nimbalyst's tools, which run in the turn host outside of the VM.
  inDev('-i', ['sh', '-c', `printf not-really-a-png > ${info.workspaceDir}/shot.png`]);
  await host.command('session.prompt', {
    sessionId: S,
    prompt: { promptId: 'p5', text: `CALLS ${JSON.stringify([
      ['mcp__nimbalyst__update_session_meta', { name: 'Named by its agent', add: ['sim'], phase: 'validating' }],
      ['mcp__nimbalyst__display_to_user', { items: [{ description: 'A shot', image: { path: `${info.workspaceDir}/shot.png` } }] }],
      ['mcp__nimbalyst-host__forward_port', { port: 5173 }],
      ['mcp__nimbalyst__PromptForUserInput', { title: 'Release', fields: [{ type: 'confirm', id: 'go', label: 'Go?' }] }],
    ])}` },
  });
  const form = await until('the form', async () => [...entries.values()].find(e => e.body.kind === 'ask' && e.body.ask.kind === 'form')?.body.ask);
  await host.command('session.answer', { sessionId: S, askId: form.askId, answer: { kind: 'form', answers: { go: true } } });
  await until('the turn with the tools', async () => ends().length === 6);
  const bodies = [...entries.values()].map(e => e.body);
  check('the agent names its session', bodies.some(b => b.kind === 'session' && b.patch.title === 'Named by its agent'));
  check('an image of the workspace is in the log', bodies.some(b => b.kind === 'message' && b.message.content.includes(Buffer.from('not-really-a-png').toString('base64'))));
  check('a port is handed to the desktop', bodies.some(b => b.kind === 'desktop' && b.task.port === 5173));
  check('a form is answered within the turn', bodies.some(b => b.kind === 'message' && b.message.content.includes('\\"go\\":true')) && ends()[5].outcome === 'completed', JSON.stringify(ends()[5]));

  await purge(S, 'e2e host done');
  await until('the host forgets the purged session', async () =>
    host.request('log.read', { sessionId: S, after: 0 }).then(() => false, (err) => /does not have session/.test(err.message)));
  host.close();
  await second.close();
}

// Phase coordinator: with nobody connected, a session starts two others on its work, merges what
// they made and starts a third on that. The project does not bypass permissions.
if (phases.includes('coordinator')) {
  const S = 'e2e-coordinator';
  const branch = 'runner/coordinator';
  const repo = mkdtempSync(join(tmpdir(), 'nim-coordinator-'));
  const logs = new Map();
  const desktop = control => hostDesktop(control, logs, {
    trust: { trusted: true, mode: 'ask' }, allowRules: ['Bash', 'mcp__nimbalyst-host__spawn_session', 'mcp__nimbalyst-browser__browser_open_session'],
    cliEnv: { GIT_AUTHOR_NAME: 'sim', GIT_AUTHOR_EMAIL: 'sim@example.invalid', GIT_COMMITTER_NAME: 'sim', GIT_COMMITTER_EMAIL: 'sim@example.invalid' },
  });
  const spawned = () => [...logs.keys()].filter(id => logs.get(id).size > 0 && id !== S && !id.startsWith('e2e-'));
  await purge(S, 'e2e fresh start').catch(() => {});
  for (const [id, record] of await sessionsById()) if (/^runner\/part-/.test(record.branch ?? '')) await purge(id, 'e2e fresh start').catch(() => {});
  try {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'e2e@example.invalid');
    git(repo, 'config', 'user.name', 'e2e');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    const repoId = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-ref', `refs/nimbalyst/bases/${S}`, baseSha);
    git(repo, 'bundle', 'create', '-q', 'base.bundle', `refs/nimbalyst/bases/${S}`);
    await pushBundle(S, repoId, readFileSync(join(repo, 'base.bundle')));
    const { session } = await ensure({ sessionId: S, repo: { repoId, baseSha, branch } });
    // Claude's config, as a desktop gives it to a session it starts.
    const config = join(repo, 'claude');
    mkdirSync(join(config, 'config'), { recursive: true });
    writeFileSync(join(config, 'config', 'CLAUDE.md'), 'Written by the user.\n');
    git(config, 'init', '-q', '-b', 'newest');
    git(config, 'add', '.');
    git(config, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-q', '-m', 'config');
    git(config, 'bundle', 'create', '-q', 'config.bundle', NEWEST);
    await runOp(S, 'config.apply', { storeId: 'e2e-desktop', commit: git(config, 'rev-parse', 'HEAD'), blobId: await putBlob(S, readFileSync(join(config, 'config.bundle'))) });
    await startApiIn(S);

    const first = await secondClient();
    let host = await desktop(first);
    await host.command('session.create', {
      session: { sessionId: S, projectPath: '/e2e', title: S, hasBeenNamed: true, model: 'claude-code:haiku', mode: 'agent', providerSessionId: null, metadata: {}, cwd: session.workspaceDir, plugins: [] },
    });
    const save = (file, content) => `${content} > ${file} && git add ${file} && git commit -q -m ${file}`;
    const worker = (title, command) => ['mcp__nimbalyst-host__spawn_session', { title, reporting: 'final', prompt: `RUN 1 ${command}` }];
    const plan = {
      start: [
        ['Bash', { command: save('plan.txt', 'echo plan'), description: 'Commit the plan' }],
        worker('Part one', save('one.txt', 'ls')),
        worker('Part two', save('two.txt', 'cat ~/.claude/CLAUDE.md')),
      ],
      updates: 2,
      then: [
        ['Bash', { command: "git merge -q --no-edit $(git for-each-ref --format='%(refname)' refs/remotes/nimbalyst)", description: 'Merge both' }],
        worker('Part three', save('three.txt', 'ls')),
        ['Bash', { command: `node -e "require('http').createServer((_, res) => res.end('<!doctype html><meta charset=utf-8><title>Parts</title><body style=background:teal><h1>All parts 🎉</h1>')).listen(5199, '127.0.0.1')" >/dev/null 2>&1 & sleep 1`, description: 'Start a dev server' }],
        ['mcp__nimbalyst-browser__browser_open_session', { url: 'http://localhost:5199/' }],
        ['mcp__nimbalyst-browser__browser_screenshot', { label: 'parts' }],
      ],
    };
    await host.command('session.prompt', { sessionId: S, prompt: { promptId: 'c1', text: `COORDINATE ${JSON.stringify(plan)}` } });
    host.close();
    await first.close();
    log('coordinator', 'desktop gone');
    // The model has to be in each new VM; nothing else of this looks at the runner.
    const served = new Set();
    await until('three sessions of its own', async () => {
      for (const [id, record] of await sessionsById()) {
        if (served.has(id) || record.state !== 'running' || !/^runner\/part-/.test(record.branch ?? '')) continue;
        await startApiIn(id);
        served.add(id);
        log('coordinator', `${record.branch} is up`);
      }
      return served.size === 3;
    }, 5 * 60_000);
    const inCheckout = script => inDevOf(S, '-i', ['sh', '-c', `cd ${session.workspaceDir} && g() { git -c "safe.directory=*" "$@"; } && ${script}`]);
    await until('the last of them', async () => inCheckout('g for-each-ref refs/remotes/nimbalyst').split('\n').length === 3, 60_000);
    const second = await secondClient();
    host = await desktop(second);
    // The last branch is there before the turn that tells of it.
    await until('the coordinator to rest', async () => endsOf(logOf(logs, S)).length === 4, 60_000);
    const third = [...served].at(-1);
    const show = file => inCheckout(`g show $(g for-each-ref --format='%(refname)' 'refs/remotes/nimbalyst/runner/part-three-*'):${file}`);
    check('coordinator: the third works on what the first two made', ['plan.txt', 'one.txt', 'two.txt'].every(file => show('three.txt').split('\n').includes(file)), show('three.txt').replaceAll('\n', ' '));
    check("coordinator: they have the user's Claude config", show('two.txt') === 'Written by the user.', show('two.txt'));
    check('coordinator: it was told of each', endsOf(logOf(logs, S)).length === 4 && endsOf(logOf(logs, S)).every(end => end.outcome === 'completed'), JSON.stringify(endsOf(logOf(logs, S))));
    const results = [...logOf(logs, S).values()].flatMap(({ body }) => (body.kind === 'message' && body.message.content.includes('"tool_result"') ? JSON.parse(body.message.content).message?.content ?? [] : []));
    check('coordinator: the browser opened its dev server', results.some(({ content }) => JSON.stringify(content)?.includes('\\"title\\": \\"Parts\\"')));
    const shot = Buffer.from(results.flatMap(({ content }) => (Array.isArray(content) ? content : [])).find(({ type }) => type === 'image')?.source.data ?? '', 'base64');
    writeFileSync(join(tmpdir(), 'nim-e2e-screenshot.png'), shot);
    check('coordinator: the desktop has its screenshot', shot.toString('latin1', 1, 4) === 'PNG' && shot.readUInt32BE(16) === 1280 && shot.readUInt32BE(20) === 800, `${shot.length} bytes, in ${join(tmpdir(), 'nim-e2e-screenshot.png')}`);
    check('coordinator: nothing is left of the browser', inHost(S, 'pgrep headless-shell || true; grep -c /opt/chromium/ /proc/mounts || true') === '0');
    check('coordinator: nothing waited for a permission', [...logs.values()].every(entries => ![...entries.values()].some(e => e.body.kind === 'ask')));
    check('coordinator: the desktop gets the logs of the new sessions', spawned().length === 3 && endsOf(logOf(logs, third))[0]?.summary === 'finished', String(spawned().length));
    host.close();
    await second.close();
    for (const id of [S, ...served]) await purge(id, 'e2e coordinator done');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

// Phase lifecycle: idle stop -> slim -> eviction, the copied session before the saved one; save_pending; runner_full.
if (phases.includes('lifecycle')) {
  // The low water mark next to the budget itself makes each budget below free what it is meant to and no more.
  const knobs = { CONTROL_IDLE_STOP_MS: '30000', CONTROL_TICK_MS: '2000', CONTROL_LOW_WATER: '0.999', INVENTORY_INTERVAL_MS: '3000', SIZE_CACHE_MS: '2000' };
  const [A, B, C] = ['lc-copied', 'lc-saved', 'lc-admission'];
  const PAYLOAD = 200 * 1024 * 1024;
  const out = (results.lifecycle = {});
  const rest = s => s.bytes.ws + s.bytes.home;
  const usedBytes = async () => (await client.controlRpc('state.runners', {})).find(r => r.runnerId === RUNNER_ID).nimBytes;
  /** The sessions once these are stopped with their sizes known. */
  const stopped = sids => until(`idle stop of ${sids.join(' and ')}`, async () => {
    const m = await sessionsById();
    return sids.every(sid => m.get(sid)?.state === 'stopped' && m.get(sid).bytes.docker > 0 && m.get(sid).bytes.ws >= PAYLOAD) ? m : undefined;
  }, 5 * 60_000);
  try {
    await reconfigure(knobs);
    // Leftovers from other phases count toward the budget, and an evicted one may still have a save: purge everything first.
    for (const s of (await sessionsById()).values()) if (s.state !== 'purged') await purge(s.sessionId, 'e2e lifecycle cleanup');

    const dirs = {};
    for (const sid of [A, B]) {
      const { session, record, rebuilt } = await ensure({ sessionId: sid });
      log('lifecycle', `${sid} ensured: ${record.state} rebuilt=${rebuilt}`);
      dirs[sid] = session.workspaceDir;
      // Workspace data that slimming cannot free.
      inHost(sid, `dd if=/dev/urandom of=${session.workspaceDir}/payload bs=1M count=200 2>/dev/null`);
      if (!oauthToken) fakeConversation(sid);
      await turn(`lifecycle:${sid}`, session, 'Reply with just OK.');
      if (sid === A) await copySave(A);
      else await savedRecord(B);
    }
    const payloadOfB = () => Number(inHost(B, `stat -c %s ${dirs[B]}/payload`));

    let m = await stopped([A, B]);
    check('lifecycle: one session is copied, the other saved', m.get(A).work === 'copied' && m.get(B).work === 'saved', `${m.get(A).work} ${m.get(B).work}`);
    // Over budget even after slimming both; evicting A alone is enough.
    out.firstBudget = Math.floor(await usedBytes() - m.get(A).bytes.docker - m.get(B).bytes.docker - rest(m.get(A)) / 2);
    log('lifecycle', `stopped; A ${total(m.get(A))} B ${total(m.get(B))} bytes; budget ${out.firstBudget}`);
    await reconfigure({ ...knobs, CONTROL_BUDGET_BYTES: String(out.firstBudget) });
    await until('slim of B and eviction of A', async () => {
      m = await sessionsById();
      return m.get(A)?.state === 'evicted' && m.get(B)?.state === 'slim' ? true : undefined;
    }, 3 * 60_000);
    await sleep(8000); // more ticks and an inventory: nothing else may be freed
    check('lifecycle: the copied session was evicted, the saved one only slimmed', !hasDisks(A) && hasDisks(B) && (await sessionsById()).get(B).state === 'slim');

    // Coming back: from slim (new VM, kept workspace and Claude files), then from stopped (same VM restarted).
    await reconfigure(knobs); // default budget: nothing more is slimmed or evicted
    const fromSlim = await ensure({ sessionId: B });
    check('lifecycle: from slim, the workspace is still there', !fromSlim.rebuilt && payloadOfB() === PAYLOAD);
    await turn('lifecycle:from-slim', fromSlim.session, 'Reply with just OK.');
    await savedRecord(B);
    await stopped([B]);
    const fromStopped = await ensure({ sessionId: B });
    check('lifecycle: from stopped, the workspace is still there', !fromStopped.rebuilt && payloadOfB() === PAYLOAD);
    await turn('lifecycle:from-stopped', fromStopped.session, 'Reply with just OK.');
    const { turn: lastTurn } = await savedRecord(B);

    // A saved session goes too when that is what it takes. Its save stays, and it cannot start again before that is fetched.
    m = await stopped([B]);
    out.secondBudget = Math.floor(await usedBytes() - m.get(B).bytes.docker - rest(m.get(B)) / 2);
    await reconfigure({ ...knobs, CONTROL_BUDGET_BYTES: String(out.secondBudget) });
    const evicted = await until('eviction of B', async () => {
      const s = (await sessionsById()).get(B);
      return s?.state === 'evicted' ? s : undefined;
    }, 3 * 60_000);
    check('lifecycle: the saved session was evicted and its save kept', !hasDisks(B) && evicted.save?.turn === lastTurn && evicted.work === 'saved', JSON.stringify(evicted.save));
    await reconfigure(knobs);
    const pending = await ensure({ sessionId: B }).then(() => null, e => ({ code: e.code, message: e.message }));
    check('lifecycle: it does not start while its save is only on the runner', pending?.code === 'save_pending', JSON.stringify(pending));
    await copySave(B);
    const rebuilt = await ensure({ sessionId: B });
    check('lifecycle: it starts, rebuilt, once the save is here', rebuilt.rebuilt === true);

    // Nothing of a working session may be freed, so a new one finds no space.
    const cli = client.openProcess({ runnerId: RUNNER_ID, sessionId: B, args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] });
    const cliEnd = new Promise(res => { cli.once('exit', res); cli.once('error', res); });
    cli.stdout.resume();
    cli.stderr.resume();
    await until('B to be working', async () => ((await sessionsById()).get(B)?.work === 'working' ? true : undefined), 60_000);
    await reconfigure({ ...knobs, CONTROL_BUDGET_BYTES: String(Math.floor(await usedBytes() / 2)) });
    out.admission = await ensure({ sessionId: C }).then(() => null, e => ({ code: e.code, message: e.message }));
    check('lifecycle: runner_full names the working session', out.admission?.code === 'runner_full' && /\b1 session\(s\) are working/.test(out.admission.message), JSON.stringify(out.admission));
    check('lifecycle: the working session was left alone', hasDisks(B) && (await sessionsById()).get(B)?.state === 'running');
    cli.kill();
    await cliEnd;
    out.events = (await client.controlRpc('state.events', { limit: 400 })).filter(e => [A, B, C].includes(e.sessionId)).reverse().map(e => `${e.sessionId}:${e.kind}`);
  } catch (err) {
    check('lifecycle', false, err?.stack ?? String(err));
  } finally {
    await reconfigure({}).catch(e => log('lifecycle', `restore failed ${e.message}`));
    for (const sid of [A, B, C]) await purge(sid, 'e2e lifecycle done').catch(e => log('lifecycle', `purge ${sid}: ${e.message}`));
  }
}

// Phase saves: a turn's save, transfers that continue from an offset, and a session rebuilt from its save.
if (phases.includes('saves')) {
  const sid = 'e2e-saves';
  const branch = 'runner/saves';
  const checkpointRef = `refs/nimbalyst/checkpoints/${sid}`;
  const repo = mkdtempSync(join(tmpdir(), 'nim-saves-'));
  const conv = conversationCopy();
  const out = (results.saves = {});
  /** Takes the refs of a save's workspace bundle into the local repo, as the desktop does. */
  const takeWorkspace = ({ workspace }) => {
    if (!workspace) return [];
    writeFileSync(join(repo, 'save.bundle'), workspace);
    const heads = git(repo, 'bundle', 'list-heads', 'save.bundle').split('\n').filter(Boolean).map(l => l.split(' ')[1]);
    git(repo, 'fetch', '-q', 'save.bundle', ...heads.map(h => `+${h}:${h}`));
    return heads;
  };
  try {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'e2e@example.invalid');
    git(repo, 'config', 'user.name', 'e2e');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    writeFileSync(join(repo, 'b.txt'), 'bee\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'second');
    const repoId = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    await purge(sid, 'e2e saves fresh start').catch(() => undefined);

    const mirrorLacks = async sha => (await client.rpc(RUNNER_ID, 'git.mirrorHas', { repoId, shas: [sha] })).missing.length > 0;
    // As the desktop does: named refs only, the base at refs/nimbalyst/bases/<sessionId>.
    git(repo, 'update-ref', `refs/nimbalyst/bases/${sid}`, baseSha);
    git(repo, 'bundle', 'create', '-q', 'base.bundle', `refs/nimbalyst/bases/${sid}`);
    const lackedBase = await mirrorLacks(baseSha);
    await pushBundle(sid, repoId, readFileSync(join(repo, 'base.bundle')));
    check('saves: git.push brings the base commit to the runner', lackedBase && !(await mirrorLacks(baseSha)));

    const spec = { repoId, baseSha, branch };
    const first = await ensure({ sessionId: sid, repo: spec });
    const ws = first.session.workspaceDir;
    const g = cmd => inHost(sid, `git -c safe.directory=* -C ${ws} ${cmd}`);
    check('saves: the workspace does not depend on the runner\'s store', inHost(sid, `test -e ${ws}/.git/objects/info/alternates && echo yes || echo no`) === 'no');
    // Uncommitted and incompressible, so the save is large enough to cut its fetch off.
    inHost(sid, `head -c 30000000 /dev/urandom > ${ws}/noise.bin && chown $(stat -c %u:%g ${ws}) ${ws}/noise.bin`);
    if (!oauthToken) {
      inHost(sid, `echo two > ${ws}/a.txt && echo fresh > ${ws}/new.txt && chown $(stat -c %u:%g ${ws}) ${ws}/new.txt`);
      fakeConversation(sid);
    }
    const r1 = await turn('saves:edit', first.session, [
      'In the current directory: replace the contents of a.txt with exactly "two", and create new.txt containing exactly "fresh".',
      'Do NOT run git and do not commit. Then reply with just DONE.',
    ].join('\n'));

    // The runner saves the turn by itself. The fetch loses its link after the first bytes, and another one brings the rest.
    const record = await savedRecord(sid);
    const { saveId, bytes: saveBytes } = record.save;
    const cut = await secondClient();
    const head = [];
    await new Promise((res, rej) => {
      const proc = cut.openProcess({ runnerId: RUNNER_ID, sessionId: sid, op: 'save.fetch', opArgs: { saveId, offset: 0 } });
      proc.on('error', rej); // after the first bytes this is the cut itself, and settles nothing
      proc.stdout.once('data', chunk => { head.push(chunk); res(); });
    });
    await cut.close();
    const offset = head[0].length;
    const tail = await runOp(sid, 'save.fetch', { saveId, offset });
    const file = Buffer.concat([...head, tail]);
    check('saves: a fetch that was cut off continues from its offset', offset > 0 && offset < saveBytes && tail.length === saveBytes - offset && sha256(file) === saveId, `${offset} of ${saveBytes} bytes, then ${tail.length}`);

    const save = splitSave(file);
    const heads = takeWorkspace(save);
    conv.add(save);
    const checkpoint = git(repo, 'rev-parse', checkpointRef);
    out.save = { bytes: saveBytes, manifest: save.manifest, heads };
    check('saves: the checkpoint holds the uncommitted files on top of the base',
      checkpoint === save.manifest.checkpointSha && git(repo, 'rev-parse', `${checkpoint}^`) === baseSha && git(repo, 'show', `${checkpoint}:a.txt`) === 'two' && git(repo, 'show', `${checkpoint}:new.txt`) === 'fresh');
    check('saves: the session\'s own branch did not move', g('rev-parse HEAD') === baseSha);
    check('saves: the conversation is in the save', !!save.manifest.conversationSha && !!save.conversation);

    await confirmCopied(sid, record, save.manifest);
    const copied = (await sessionsById()).get(sid);
    const refetch = await until('the save file to be deleted', async () => runOp(sid, 'save.fetch', { saveId, offset: 0 }).then(() => undefined, e => e), 30_000);
    check('saves: once it is copied the runner has deleted it', copied.work === 'copied' && refetch.exitCode === 4, `${copied.work}, exit ${refetch.exitCode}`);

    // A turn that changes nothing: what this computer has is left out.
    await turn('saves:second', first.session, 'Reply with just OK. Use no tools.', { resume: r1?.session_id });
    const next = await copySave(sid);
    takeWorkspace(next);
    conv.add(next);
    const latest = next.manifest.checkpointSha;
    check('saves: the next save leaves out what was copied', next.bytes < 1_000_000 && git(repo, 'show', `${latest}:new.txt`) === 'fresh', `${next.bytes} bytes`);

    // Rebuild from what this computer has. The runner kept the commits, so only the conversation goes up.
    await purge(sid, 'e2e saves rebuild');
    check('saves: no disk is left after the purge', !hasDisks(sid));
    check('saves: the runner\'s store still has the last checkpoint', await until('the checkpoint in the store', async () => !(await mirrorLacks(latest)), 30_000).catch(() => false));
    if (await mirrorLacks(latest)) {
      git(repo, 'bundle', 'create', '-q', 'cp.bundle', checkpointRef, `^${baseSha}`);
      await pushBundle(sid, repoId, readFileSync(join(repo, 'cp.bundle')));
    }
    const second = await ensure({ sessionId: sid, repo: { ...spec, checkpointSha: latest } });
    await conv.restore(sid);
    out.restored = {
      a: inHost(sid, `cat ${ws}/a.txt`),
      new: inHost(sid, `cat ${ws}/new.txt`),
      noiseBytes: Number(inHost(sid, `stat -c %s ${ws}/noise.bin`)),
      headIsBase: g('rev-parse HEAD') === baseSha,
      branch: g('symbolic-ref --short HEAD'),
      status: g('status --short').split('\n'),
      owner: inHost(sid, `stat -c %u ${ws}/.git/HEAD ${ws}/a.txt`).split('\n'),
      conversation: conversationFiles(sid),
    };
    check('saves: the rebuilt session has its files, uncommitted, and its conversation',
      second.rebuilt && out.restored.a === 'two' && out.restored.new === 'fresh' && out.restored.noiseBytes === 30_000_000 && out.restored.headIsBase
        && out.restored.branch === branch && out.restored.status.length === 3 && out.restored.conversation.length > 0, JSON.stringify(out.restored));
    if (oauthToken) {
      const r2 = await turn('saves:resume', second.session, 'Without reading any file: what exact text did you write into a.txt in your first turn? Reply with just that text.', { resume: r1?.session_id });
      check('saves: Claude remembers the first turn', /two/.test(r2?.result ?? ''), r2?.result);
    }

    // An upload larger than ws's default 100 MiB message limit, cut off part of the way.
    git(repo, 'checkout', '-q', '-f', '-b', 'big', 'main');
    writeFileSync(join(repo, 'big.bin'), randomBytes(110 * 1024 * 1024));
    git(repo, 'add', 'big.bin');
    git(repo, 'commit', '-q', '-m', 'big');
    const bigSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'bundle', 'create', '-q', 'big.bundle', 'big', '^main');
    const bigBundle = readFileSync(join(repo, 'big.bundle'));
    const blobId = sha256(bigBundle);
    const lost = await secondClient();
    const upload = lost.openProcess({ runnerId: RUNNER_ID, sessionId: sid, op: 'blob.put', opArgs: { blobId, offset: 0, size: bigBundle.length } });
    upload.on('error', () => undefined);
    upload.stdin.on('error', () => undefined);
    upload.stdin.write(bigBundle.subarray(0, 40 * 1024 * 1024)); // the rest is never sent
    await until('part of the upload on the runner', async () => (await blobHave(blobId)) > 0, 60_000, 100);
    await lost.close();
    let held = -1; // what was on its way may still be written
    await until('the cut upload to settle', async () => held === (held = await blobHave(blobId)), 30_000);
    const started = Date.now();
    await runOp(sid, 'blob.put', { blobId, offset: held, size: bigBundle.length }, bigBundle.subarray(held));
    out.upload = { bytes: bigBundle.length, continuedAt: held, seconds: seconds(started) };
    check('saves: an upload that was cut off continues from its offset', held > 0 && held <= 40 * 1024 * 1024 && (await blobHave(blobId)) === bigBundle.length, JSON.stringify(out.upload));
    await runOp(sid, 'git.push', { repoId, blobId });
    check('saves: the uploaded commits are in the runner\'s store, and the upload is deleted', !(await mirrorLacks(bigSha)) && (await blobHave(blobId)) === 0);
  } catch (err) {
    check('saves', false, err?.stack ?? String(err));
  } finally {
    await purge(sid, 'e2e saves done').catch(e => log('saves', `purge failed ${e.message}`));
    conv.remove();
    rmSync(repo, { recursive: true, force: true });
  }
}

// Phase devcontainer: disk use and start time of a session whose repo has a dev container that needs Docker.
if (phases.includes('devcontainer')) {
  const sid = 'e2e-devcontainer';
  const repo = mkdtempSync(join(tmpdir(), 'nim-devc-'));
  const allow = { canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }) };
  const ensureTimeout = { timeoutMs: 25 * 60_000 };
  const out = (results.devcontainer = {});
  const tryRun = (label, fn) => { try { return fn(); } catch (err) { return `${label} failed: ${err.message}`; } };
  const measure = label => {
    const store = measureStore(label);
    return { disks: Object.fromEntries(Object.entries(store.files).filter(([path]) => path.startsWith(`sessions/${sid}/`))) };
  };
  const measureHost = label => {
    const devId = tryRun('devId', () => inHost(sid, `docker ps -q --filter label=nimbalyst.session=${sid}`));
    const m = {
      ...measure(label),
      hostDriver: tryRun('driver', () => inHost(sid, 'docker info --format "{{.Driver}}"')),
      hostImages: tryRun('images', () => inHost(sid, 'docker images')),
      hostPs: tryRun('ps', () => inHost(sid, 'docker ps -s')),
      hostVolumes: tryRun('volumes', () => inHost(sid, 'docker volume ls')),
      hostDf: tryRun('host df', () => inHost(sid, 'docker system df -v')),
      devId,
      innerDriver: tryRun('inner driver', () => inHost(sid, `docker exec -u root ${devId} docker info --format "{{.Driver}}"`)),
      innerDf: tryRun('inner df', () => inHost(sid, `docker exec -u root ${devId} docker system df -v`)),
    };
    for (const [k, v] of Object.entries(m)) if (k !== 'disks') log('devcontainer', `${label} ${k}:\n${v}`);
    return m;
  };
  try {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'e2e@example.invalid');
    git(repo, 'config', 'user.name', 'e2e');
    mkdirSync(join(repo, '.devcontainer'));
    writeFileSync(join(repo, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      name: 'e2e-devcontainer',
      image: 'mcr.microsoft.com/devcontainers/typescript-node:1-22-bookworm',
      features: { 'ghcr.io/devcontainers/features/docker-in-docker:2': {} },
    }, null, 2));
    writeFileSync(join(repo, 'README.md'), 'devcontainer e2e\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'devcontainer');
    const repoId = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    await purge(sid, 'e2e devcontainer fresh start').catch(() => undefined);
    git(repo, 'update-ref', `refs/nimbalyst/bases/${sid}`, baseSha);
    git(repo, 'bundle', 'create', '-q', 'base.bundle', `refs/nimbalyst/bases/${sid}`);
    await pushBundle(sid, repoId, readFileSync(join(repo, 'base.bundle')));
    const spec = { repoId, baseSha, branch: 'runner/devcontainer' };

    let started = Date.now();
    const first = await client.controlRpc('session.ensure', { sessionId: sid, runnerId: RUNNER_ID, repo: spec }, ensureTimeout);
    out.coldEnsureSeconds = Math.round((Date.now() - started) / 1000);
    log('devcontainer', `cold ensure ${out.coldEnsureSeconds}s state=${first.record.state} rebuilt=${first.rebuilt} cwd=${first.session.workspaceDir}`);

    const r = await drive('devcontainer:turn', [
      'Run exactly this one command with the Bash tool:',
      '`which claude && claude --version && docker run --rm hello-world && git --version`',
      'Then reply with its full output verbatim, followed by one line saying whether every step succeeded.',
    ].join('\n'), optionsFor(first.session, allow).options);
    out.turn = { result: r?.result, isError: r?.is_error };
    log('devcontainer', `agent result:\n${r?.result}`);

    out.afterTurn = measureHost('after-turn');

    await client.rpc(RUNNER_ID, 'session.stop', { sessionId: sid });
    const slim = await client.rpc(RUNNER_ID, 'session.slim', { sessionId: sid });
    out.slimFreedBytes = slim.freedBytes;
    log('devcontainer', `slim freed ${slim.freedBytes} bytes`);
    out.afterSlim = measure('after-slim');

    started = Date.now();
    const second = await client.controlRpc('session.ensure', { sessionId: sid, runnerId: RUNNER_ID, repo: spec }, ensureTimeout);
    out.rebuildEnsureSeconds = Math.round((Date.now() - started) / 1000);
    log('devcontainer', `rebuild ensure ${out.rebuildEnsureSeconds}s state=${second.record.state} rebuilt=${second.rebuilt}`);
    out.afterRebuild = measure('after-rebuild');
  } catch (err) {
    out.error = err?.message ?? String(err);
    log('devcontainer', `FAILED: ${out.error}`);
    out.diagHostPs = tryRun('diag ps', () => inHost(sid, 'docker ps -a'));
    out.diagRunnerLogs = tryRun('diag logs', () => execFileSync('docker', ['logs', '--tail', '80', SIM.runnerContainer], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    log('devcontainer', `diag host ps:\n${out.diagHostPs}\nrunner logs:\n${out.diagRunnerLogs}`);
  } finally {
    await purge(sid, 'e2e devcontainer done').catch(e => log('devcontainer', `purge failed ${e.message}`));
    rmSync(repo, { recursive: true, force: true });
  }
}

// Phase basesquick: the disk mechanics without a repo (default image, no devcontainer build).
if (phases.includes('basesquick')) {
  const [Q1, Q2, QB] = ['e2e-bq-1', 'e2e-bq-2', `e2e-bq-${randomBytes(4).toString('hex')}`];
  const out = (results.basesquick = {});
  try {
    for (const sid of [Q1, Q2]) await client.rpc(RUNNER_ID, 'session.purge', { sessionId: sid }).catch(() => undefined);
    let started = Date.now();
    const q1 = await client.rpc(RUNNER_ID, 'session.create', { sessionId: Q1, setup: {} });
    out.q1 = { seconds: seconds(started), freshWorkspace: q1.freshWorkspace, workspaceDir: q1.workspaceDir };
    const q1Dev = devIdIn(Q1);
    inHost(Q1, 'echo from-q1 > /workspaces/project/marker.txt; mount | grep -E " /workspaces | /var/lib/docker "');
    await adopted(Q1);
    started = Date.now();
    await client.rpc(RUNNER_ID, 'session.stop', { sessionId: Q1 });
    out.stopSeconds = seconds(started);
    started = Date.now();
    out.snapshot = { ...(await client.rpc(RUNNER_ID, 'base.snapshot', { sessionId: Q1, baseId: QB })), seconds: seconds(started) };
    started = Date.now();
    const q2 = await client.rpc(RUNNER_ID, 'session.create', { sessionId: Q2, fromBase: QB, setup: {} });
    out.q2 = { seconds: seconds(started), freshWorkspace: q2.freshWorkspace, fromBase: q2.fromBase };
    out.sameDevContainer = devIdIn(Q2) === q1Dev;
    out.markerInQ2 = inHost(Q2, 'cat /workspaces/project/marker.txt');
    inHost(Q2, 'echo from-q2 > /workspaces/project/q2.txt');
    out.measure = measureStore('basesquick');
    // Slim, then restart from the base: only docker.img is cloned; the session's own workspace stays.
    await adopted(Q2);
    await client.rpc(RUNNER_ID, 'session.stop', { sessionId: Q2 });
    out.slimFreed = (await client.rpc(RUNNER_ID, 'session.slim', { sessionId: Q2 })).freedBytes;
    started = Date.now();
    const q2b = await client.rpc(RUNNER_ID, 'session.create', { sessionId: Q2, fromBase: QB, setup: {} });
    out.q2FromSlim = { seconds: seconds(started), freshWorkspace: q2b.freshWorkspace, fromBase: q2b.fromBase, sameDevContainer: devIdIn(Q2) === q1Dev, q2File: inHost(Q2, 'cat /workspaces/project/q2.txt') };
  } catch (err) {
    out.error = err?.message ?? String(err);
    log('basesquick', `FAILED: ${out.error}`);
  } finally {
    for (const sid of [Q1, Q2]) out[`purge:${sid}`] = await client.rpc(RUNNER_ID, 'session.purge', { sessionId: sid }).then(r => r.freedBytes, e => e.message);
    out.baseDelete = await client.rpc(RUNNER_ID, 'base.delete', { baseId: QB }).then(r => r.freedBytes, e => e.message);
    log('basesquick', JSON.stringify(out));
  }
}

// Phase bases: a prebuilt dev container cloned into a second session on another branch.
if (phases.includes('bases')) {
  const [S1, S2, B1] = ['e2e-bases-s1', 'e2e-bases-s2', `e2e-b-${randomBytes(6).toString('hex')}`];
  const repo = mkdtempSync(join(tmpdir(), 'nim-bases-'));
  const allow = { canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }) };
  const out = (results.bases = {});
  const tryRun = (label, fn) => { try { return fn(); } catch (err) { return `${label} failed: ${err.message}`; } };
  try {
    for (const sid of [S1, S2]) await client.rpc(RUNNER_ID, 'session.purge', { sessionId: sid }).catch(() => undefined);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'e2e@example.invalid');
    git(repo, 'config', 'user.name', 'e2e');
    mkdirSync(join(repo, '.devcontainer'));
    writeFileSync(join(repo, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      name: 'e2e-bases',
      image: 'mcr.microsoft.com/devcontainers/typescript-node:1-22-bookworm',
      features: { 'ghcr.io/devcontainers/features/docker-in-docker:2': {} },
      onCreateCommand: 'echo oncreate >> /tmp/lifecycle.log',
      postStartCommand: 'echo poststart >> /tmp/lifecycle.log',
    }, null, 2));
    writeFileSync(join(repo, 'README.md'), 'base commit\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'devcontainer');
    const c1 = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'README.md'), 'session two commit\n');
    writeFileSync(join(repo, 'two.txt'), 'only on the second commit\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'second');
    const c2 = git(repo, 'rev-parse', 'HEAD');
    const repoId = git(repo, 'rev-list', '--max-parents=0', 'HEAD');
    git(repo, 'update-ref', `refs/nimbalyst/bases/${S1}`, c1);
    git(repo, 'update-ref', `refs/nimbalyst/bases/${S2}`, c2);
    git(repo, 'bundle', 'create', '-q', 'push.bundle', `refs/nimbalyst/bases/${S1}`, `refs/nimbalyst/bases/${S2}`);
    await pushBundle(S1, repoId, readFileSync(join(repo, 'push.bundle')));

    let started = Date.now();
    const s1 = await client.rpc(RUNNER_ID, 'session.create', { sessionId: S1, setup: { repo: { repoId, baseSha: c1, branch: 'nimbalyst/prebuild' } } });
    out.s1ColdSeconds = seconds(started);
    out.s1 = { freshWorkspace: s1.freshWorkspace, fromBase: s1.fromBase ?? null, workspaceDir: s1.workspaceDir };
    log('bases', `S1 cold create ${out.s1ColdSeconds}s`);
    const s1Dev = devIdIn(S1);
    const s1Created = inHost(S1, `docker inspect --format {{.Created}} ${s1Dev}`);
    out.s1Lifecycle = tryRun('lifecycle', () => inHost(S1, `docker exec ${s1Dev} cat /tmp/lifecycle.log`)).split('\n');
    out.afterS1 = measureStore('after S1 cold');

    await adopted(S1);
    started = Date.now();
    await client.rpc(RUNNER_ID, 'session.stop', { sessionId: S1 });
    out.stopSeconds = seconds(started);
    started = Date.now();
    const snap = await client.rpc(RUNNER_ID, 'base.snapshot', { sessionId: S1, baseId: B1 });
    out.snapshot = { bytes: snap.bytes, seconds: seconds(started) };
    log('bases', `snapshot ${JSON.stringify(out.snapshot)} after a ${out.stopSeconds}s stop`);

    started = Date.now();
    const s2 = await client.rpc(RUNNER_ID, 'session.create', { sessionId: S2, fromBase: B1, setup: { repo: { repoId, baseSha: c2, branch: 'runner/bases-s2' } } });
    out.s2CloneSeconds = seconds(started);
    log('bases', `S2 create from base ${out.s2CloneSeconds}s`);
    const s2Dev = devIdIn(S2);
    const ws = s2.workspaceDir;
    const g = cmd => inHost(S2, `git -c safe.directory=* -C ${ws} ${cmd}`);
    out.s2 = {
      freshWorkspace: s2.freshWorkspace,
      fromBase: s2.fromBase ?? null,
      reusedContainer: s2Dev === s1Dev && inHost(S2, `docker inspect --format {{.Created}} ${s2Dev}`) === s1Created,
      lifecycle: tryRun('lifecycle', () => inHost(S2, `docker exec ${s2Dev} cat /tmp/lifecycle.log`)).split('\n'),
      branch: g('symbolic-ref --short HEAD'),
      headIsC2: g('rev-parse HEAD') === c2,
      recordedBranch: g('config --get nimbalyst.branch'),
      branches: g('branch "--format=%(refname:short)"').split('\n'),
      mirrorRefsLeft: Number(inHost(S2, `git -c safe.directory=* -C ${ws} for-each-ref refs/nim-mirror | wc -l`)),
      status: g('status --short'),
      readme: inHost(S2, `cat ${ws}/README.md`),
      alternates: inHost(S2, `test -e ${ws}/.git/objects/info/alternates && echo yes || echo no`),
    };
    log('bases', `S2 ${JSON.stringify(out.s2)}`);

    if (oauthToken) {
      const r = await drive('bases:turn', 'Run `git branch --show-current && cat README.md && docker info --format {{.ServerVersion}}` with the Bash tool and reply with its output verbatim.', optionsFor(s2, allow).options);
      out.turn = { result: r?.result, isError: r?.is_error };
      out.projects = inHost(S2, 'ls /nim/claude-home/projects').split('\n');
    } else {
      out.turn = 'skipped: no oauth token file';
    }

    // A conversation made under another cwd must land under this session's cwd key.
    const old = mkdtempSync(join(tmpdir(), 'nim-conv-old-'));
    try {
      git(old, 'init', '-q', '-b', 'newest');
      mkdirSync(join(old, '-workspaces-e2e-old-session'));
      writeFileSync(join(old, '-workspaces-e2e-old-session', 'conv-old.jsonl'), '{"type":"user"}\n');
      git(old, 'add', '.');
      git(old, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', 'commit', '-q', '-m', 'conversation');
      git(old, 'bundle', 'create', '-q', 'out.bundle', NEWEST);
      const blobId = await putBlob(S2, readFileSync(join(old, 'out.bundle')));
      await runOp(S2, 'conversation.restore', { commit: git(old, 'rev-parse', 'HEAD'), blobId });
      out.conversationRestore = inHost(S2, `ls -A ${PROJECTS}; ls -A ${PROJECTS}/-workspaces-project`).split('\n');
    } finally {
      rmSync(old, { recursive: true, force: true });
    }

    await client.rpc(RUNNER_ID, 'session.stop', { sessionId: S2 });
    out.afterS2 = measureStore('after S2 (stopped)');
    await sleep(6000); // past SIZE_CACHE_MS, then an inventory
    const sessions = await sessionsById();
    out.inventoryBytes = Object.fromEntries([S1, S2].map(sid => [sid, sessions.get(sid)?.bytes ?? null]));
    log('bases', `inventory bytes ${JSON.stringify(out.inventoryBytes)}`);
  } catch (err) {
    out.error = err?.message ?? String(err);
    log('bases', `FAILED: ${out.error}`);
    out.diagRunnerLogs = tryRun('diag logs', () => execFileSync('docker', ['logs', '--tail', '60', SIM.runnerContainer], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    log('bases', `runner logs:\n${out.diagRunnerLogs}`);
  } finally {
    for (const sid of [S1, S2]) out[`purge:${sid}`] = await client.rpc(RUNNER_ID, 'session.purge', { sessionId: sid }).then(r => r.freedBytes, e => e.message);
    out.baseDelete = await client.rpc(RUNNER_ID, 'base.delete', { baseId: B1 }).then(r => r.freedBytes, e => e.message);
    out.leftover = tryRun('leftover', () => runnerExec(`ls ${STORE}/sessions ${STORE}/bases; docker ps -a -q --filter label=nimbalyst.session=${S1} --filter label=nimbalyst.session=${S2} | wc -l`));
    out.afterPurge = tryRun('measure', () => measureStore('after purge'));
    rmSync(repo, { recursive: true, force: true });
  }
}

// Phase envflow: prebuild ahead of time, a session cloned from the base, and base purge, all through the control server.
if (phases.includes('envflow')) {
  const S = 'e2e-envflow-s1';
  const out = (results.envflow = {});
  const repos = [];
  const allow = { canUseTool: async (_n, i) => ({ behavior: 'allow', updatedInput: i }) };
  const tryRun = (label, fn) => { try { return fn(); } catch (err) { return `${label} failed: ${err.message}`; } };
  const baseById = async (baseId, includeDeleted = false) => (await client.controlRpc('state.bases', { runnerId: RUNNER_ID, includeDeleted })).find(b => b.baseId === baseId);
  /** A temp repo pushed to the runner's mirror; envKey computed the way the desktop does. */
  const makeRepo = async (label, devcontainer) => {
    const dir = mkdtempSync(join(tmpdir(), `nim-${label}-`));
    repos.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'e2e@example.invalid');
    git(dir, 'config', 'user.name', 'e2e');
    if (devcontainer) {
      mkdirSync(join(dir, '.devcontainer'));
      writeFileSync(join(dir, '.devcontainer', 'devcontainer.json'), JSON.stringify(devcontainer, null, 2));
    }
    writeFileSync(join(dir, 'README.md'), `${label} ${randomBytes(4).toString('hex')}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', label);
    const commit = git(dir, 'rev-parse', 'HEAD');
    const repoId = git(dir, 'rev-list', '--max-parents=0', 'HEAD');
    // The desktop also appends the runtime key (runnerGit.ts RUNTIME_KEY); the control server only compares keys, so the sim leaves it off.
    const envKey = devcontainer ? `dc2:${git(dir, 'rev-parse', 'HEAD:.devcontainer')}` : 'default2';
    git(dir, 'update-ref', `refs/nimbalyst/bases/${label}`, commit);
    git(dir, 'bundle', 'create', '-q', 'push.bundle', `refs/nimbalyst/bases/${label}`);
    await pushBundle(S, repoId, readFileSync(join(dir, 'push.bundle')));
    return { repoId, commit, envKey };
  };
  /** As the desktop does when a runner is picked: observe, then poll state.bases until the prebuild ends. */
  const prebuild = async (label, env) => {
    const started = Date.now();
    const { base } = await client.controlRpc('env.observe', { runnerId: RUNNER_ID, repoId: env.repoId, envKey: env.envKey, commit: env.commit });
    log('envflow', `${label}: observe -> ${base ? `${base.baseId} ${base.state}` : 'null'}`);
    if (!base) throw new Error(`${label}: env.observe started no prebuild`);
    const done = await until(`${label} prebuild`, async () => {
      const b = await baseById(base.baseId, true);
      return b && b.state !== 'building' ? b : undefined;
    }, 25 * 60_000, 5000);
    const seconds = Math.round((Date.now() - started) / 1000);
    log('envflow', `${label}: base ${done.baseId} ${done.state} after ${seconds}s ${done.lastError ?? ''}`);
    if (done.state !== 'ready') throw new Error(`${label}: prebuild ended ${done.state}: ${done.lastError}`);
    return { base: done, seconds };
  };
  try {
    await purge(S, 'e2e envflow fresh start').catch(() => undefined);
    const env = await makeRepo('envflow', {
      name: 'e2e-envflow',
      image: 'mcr.microsoft.com/devcontainers/typescript-node:1-22-bookworm',
      features: { 'ghcr.io/devcontainers/features/docker-in-docker:2': {} },
    });
    out.envKey = env.envKey;
    const built = await prebuild('devcontainer', env);
    out.prebuildSeconds = built.seconds;
    out.base = { baseId: built.base.baseId, bytes: built.base.bytes };
    out.builderHidden = !(await client.controlRpc('state.sessions', {})).some(s => s.sessionId.startsWith('pb-'));
    out.builderGone = tryRun('builder', () => runnerExec(`ls ${STORE}/sessions`)).split('\n').filter(Boolean);

    let started = Date.now();
    const ensured = await client.controlRpc('session.ensure', { sessionId: S, runnerId: RUNNER_ID, repo: { repoId: env.repoId, baseSha: env.commit, branch: 'runner/envflow', envKey: env.envKey } }, { timeoutMs: 30 * 60_000 });
    out.ensureSeconds = seconds(started);
    out.session = { fromBase: ensured.session.fromBase ?? null, recordBaseId: ensured.record.baseId ?? null, envKey: ensured.record.envKey ?? null, rebuilt: ensured.rebuilt, workspaceDir: ensured.session.workspaceDir };
    out.baseAfterEnsure = await baseById(built.base.baseId).then(b => b && { useCount: b.useCount, lastUsedAt: b.lastUsedAt });
    log('envflow', `ensure from base ${out.ensureSeconds}s ${JSON.stringify(out.session)}`);
    if (oauthToken) {
      const r = await drive('envflow:turn', 'Run `git branch --show-current && docker info --format {{.ServerVersion}}` with the Bash tool and reply with its output verbatim.', optionsFor(ensured.session, allow).options);
      out.turn = { result: r?.result, isError: r?.is_error };
    } else {
      out.turn = 'skipped: no oauth token file';
    }

    // A second environment nobody uses: a repo without a dev container (default image).
    const plain = await makeRepo('envflow-plain', null);
    const unused = await prebuild('default', plain);
    out.unusedBase = { baseId: unused.base.baseId, seconds: unused.seconds, bytes: unused.base.bytes };

    // The idle TTL counts from the ensure above for the used base, and from when it was ready for the never-used one.
    const ttlStart = Date.now();
    await reconfigure({ CONTROL_TICK_MS: '3000', CONTROL_BASE_IDLE_TTL_MS: '420000' });
    const deleted = baseId => async () => ((await baseById(baseId, true))?.state === 'deleted' ? true : undefined);
    await until('used base deleted', deleted(built.base.baseId), 10 * 60_000, 3000);
    out.usedDeletedAfterSeconds = Math.round((Date.now() - ttlStart) / 1000);
    await until('never-used base deleted', deleted(unused.base.baseId), 10 * 60_000, 3000);
    out.unusedDeletedAfterSeconds = Math.round((Date.now() - ttlStart) / 1000);
    out.deleteEvents = (await client.controlRpc('state.events', { limit: 200 })).filter(e => e.kind.startsWith('base.delet')).map(e => `${e.kind} ${e.detail?.baseId} ${e.detail?.reason ?? ''}`).reverse();
    out.storeBasesLeft = tryRun('bases', () => runnerExec(`ls ${STORE}/bases`)).split('\n').filter(Boolean);
    out.sessionStillRuns = (await sessionsById()).get(S)?.state;
  } catch (err) {
    out.error = err?.message ?? String(err);
    log('envflow', `FAILED: ${out.error}`);
    out.events = (await client.controlRpc('state.events', { limit: 40 }).catch(() => [])).map(e => `${e.kind} ${e.sessionId ?? ''} ${JSON.stringify(e.detail ?? {})}`).reverse();
    out.diagRunnerLogs = tryRun('diag logs', () => execFileSync('docker', ['logs', '--tail', '60', SIM.runnerContainer], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    log('envflow', `events:\n${out.events.join('\n')}\nrunner logs:\n${out.diagRunnerLogs}`);
  } finally {
    out.purge = await purge(S, 'e2e envflow done').then(r => r.record.state, e => e.message);
    await reconfigure({}).catch(e => log('envflow', `restore failed ${e.message}`));
    // Anything the TTLs did not reach (a failed run): delete through the runner; the control server marks it vanished later.
    for (const b of await client.controlRpc('state.bases', { runnerId: RUNNER_ID }).catch(() => [])) {
      out[`cleanup:${b.baseId}`] = await client.rpc(RUNNER_ID, 'base.delete', { baseId: b.baseId }).then(r => r.freedBytes, e => e.message);
    }
    out.leftover = tryRun('leftover', () => runnerExec(`ls ${STORE}/sessions ${STORE}/bases`));
    out.afterPurge = tryRun('measure', () => measureStore('after envflow'));
    for (const dir of repos) rmSync(dir, { recursive: true, force: true });
  }
}

log('summary', JSON.stringify(results, null, 2));
if (failures.length) log('summary', `FAILED checks:\n${failures.join('\n')}`);
await client.close();
