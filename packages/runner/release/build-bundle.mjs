#!/usr/bin/env node
// Builds a Nimbalyst runner release:
//   <out>/nimbalyst-runner-<version>.tar.gz  the runner package with production node_modules
//   <out>/runner-manifest.json               version, commit, bundle URL, sha256 and size (to be signed)
//   <out>/install.sh                         the bootstrap installer with the release key embedded
//
//   node packages/runner/release/build-bundle.mjs --version 0.1.0 [--out DIR]
//        [--base-url URL] [--signers FILE] [--commit SHA] [--min-updater-version X.Y.Z]
//        [--verify-pins]
//   node packages/runner/release/build-bundle.mjs --verify-pins-only
//
// --verify-pins checks every hash in versions.env against what upstream publishes;
// --verify-pins-only does only that (no key, no bundle) and prints any expected hash.
//
// The tarball is written by this script (not the system tar) so file modes, owners,
// order and timestamps are the same on every machine: entries sorted, uid/gid 0,
// mtime = the commit time, scripts 0755, everything else 0644. Dependencies are
// installed with exact versions taken from pnpm-lock.yaml and checked against its
// integrity hashes, so the bundle carries the same `ws` the repository was tested with.
// The turn host (packages/runner-host) is bundled into dist/host.mjs first, which needs
// its dependencies: pnpm install --filter @nimbalyst/runner-host...
// Signing happens in the release workflow, never here.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const RUNNER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(RUNNER_DIR, '..', '..');
const DEFAULT_BASE_URL = 'https://github.com/douglasg14b/nimbalyst/releases/download';
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SIGNERS_MARKER = '__NIMBALYST_RUNNER_RELEASE_SIGNERS__';
const SIGNER_LINE = /^runner-release\s+(namespaces="[^"]*"\s+)?(ssh-ed25519|sk-ssh-ed25519@openssh\.com|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa)\s+[A-Za-z0-9+/]+=*(\s+[^'\\]*)?$/;
const PIN_KEYS = ['NODE_VERSION', 'NODE_SHA256', 'KATA_VERSION', 'KATA_ASSET', 'KATA_SHA256', 'CLAUDE_SDK_VERSION', 'CLAUDE_SDK_INTEGRITY', 'GH_VERSION', 'GH_SHA256', 'GH_SHA256_ARM64'];

function fail(msg) {
  console.error(`build-bundle: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { out: join(RUNNER_DIR, 'release', 'dist'), baseUrl: DEFAULT_BASE_URL, signers: join(RUNNER_DIR, 'installer', 'release-signers'), verifyPins: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--version': opts.version = value(); break;
      case '--out': opts.out = resolve(value()); break;
      case '--base-url': opts.baseUrl = value().replace(/\/+$/, ''); break;
      case '--signers': opts.signers = resolve(value()); break;
      case '--commit': opts.commit = value(); break;
      case '--min-updater-version': opts.minUpdaterVersion = value(); break;
      case '--verify-pins': opts.verifyPins = true; break;
      case '--verify-pins-only': opts.verifyPinsOnly = true; break;
      case '-h': case '--help':
        console.log('usage: build-bundle.mjs --version X.Y.Z [--out DIR] [--base-url URL] [--signers FILE] [--commit SHA] [--min-updater-version X.Y.Z] [--verify-pins]\n       build-bundle.mjs --verify-pins-only');
        process.exit(0);
      default: fail(`unknown option ${arg}`);
    }
  }
  if (opts.verifyPinsOnly) return opts;
  if (!opts.version || !SEMVER.test(opts.version)) fail('--version must be X.Y.Z (digits only, no pre-release suffix)');
  if (opts.minUpdaterVersion !== undefined && !SEMVER.test(opts.minUpdaterVersion)) fail('--min-updater-version must be X.Y.Z');
  if (!/^https:\/\/[^\s'"]+$/.test(opts.baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/[^\s'"]*)?$/.test(opts.baseUrl)) {
    fail('--base-url must be an https URL (or http on localhost for tests)');
  }
  return opts;
}

// ---------- inputs ----------

/** The one key line of an allowed_signers file; refuses the committed placeholder. */
function readSignerLine(file) {
  if (!existsSync(file)) fail(`no release signers file at ${file}`);
  const text = readFileSync(file, 'utf8');
  if (text.includes('\r')) fail(`${file} has CR line endings`);
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (lines.some(l => l.startsWith('PLACEHOLDER'))) {
    fail(`${file} still holds the placeholder, not a release key. Generate the key and put its public half there first; see packages/runner/installer/README.md, "Releases and auto-update".`);
  }
  if (lines.length !== 1) fail(`${file} must hold exactly one key line, found ${lines.length}`);
  if (!SIGNER_LINE.test(lines[0])) fail(`${file}: the key line must look like: runner-release namespaces="nimbalyst-runner-release" ssh-ed25519 AAAA... comment`);
  return lines[0];
}

function readPins() {
  const file = join(RUNNER_DIR, 'versions.env');
  const text = readFileSync(file, 'utf8');
  if (text.includes('\r')) fail('versions.env has CR line endings');
  const pins = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) pins[m[1]] = m[2];
  }
  for (const key of PIN_KEYS) if (!pins[key]) fail(`versions.env has no ${key}`);
  if (!SEMVER.test(pins.NODE_VERSION) || !pins.NODE_VERSION.startsWith('24.')) fail('NODE_VERSION must be an exact 24.x.y');
  if (!SEMVER.test(pins.KATA_VERSION)) fail('KATA_VERSION must be X.Y.Z');
  if (!SEMVER.test(pins.CLAUDE_SDK_VERSION)) fail('CLAUDE_SDK_VERSION must be X.Y.Z');
  if (!SEMVER.test(pins.GH_VERSION)) fail('GH_VERSION must be X.Y.Z');
  if (pins.KATA_ASSET !== `kata-static-${pins.KATA_VERSION}-amd64.tar.zst`) fail('KATA_ASSET must be kata-static-<KATA_VERSION>-amd64.tar.zst');
  for (const key of ['NODE_SHA256', 'KATA_SHA256', 'GH_SHA256', 'GH_SHA256_ARM64']) if (!/^[0-9a-f]{64}$/.test(pins[key])) fail(`${key} must be 64 lowercase hex characters`);
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pins.CLAUDE_SDK_INTEGRITY)) fail('CLAUDE_SDK_INTEGRITY must be an npm sha512- integrity value');
  return { text, pins };
}

async function fetchText(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': 'nimbalyst-runner-release', ...headers } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

/** Cross-checks every pinned hash against what upstream publishes for that version. */
async function verifyPins(pins) {
  const problems = [];
  const check = (key, expected) => {
    if (pins[key] !== expected) problems.push(`${key}: versions.env has ${pins[key]}, upstream publishes ${expected}`);
  };
  const shasums = await fetchText(`https://nodejs.org/dist/v${pins.NODE_VERSION}/SHASUMS256.txt`);
  const nodeLine = shasums.split('\n').find(l => l.endsWith(`  node-v${pins.NODE_VERSION}-linux-x64.tar.xz`));
  if (!nodeLine) problems.push(`NODE_VERSION ${pins.NODE_VERSION}: no linux-x64 tarball in SHASUMS256.txt`);
  else check('NODE_SHA256', nodeLine.split(/\s+/)[0]);

  const ghHeaders = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const release = JSON.parse(await fetchText(`https://api.github.com/repos/kata-containers/kata-containers/releases/tags/${pins.KATA_VERSION}`, ghHeaders));
  const asset = (release.assets ?? []).find(a => a.name === pins.KATA_ASSET);
  if (!asset) problems.push(`KATA_ASSET ${pins.KATA_ASSET} is not an asset of Kata ${pins.KATA_VERSION}`);
  else if (!asset.digest?.startsWith('sha256:')) problems.push(`Kata ${pins.KATA_VERSION}: GitHub reports no sha256 digest for ${pins.KATA_ASSET}`);
  else check('KATA_SHA256', asset.digest.slice('sha256:'.length));

  const meta = JSON.parse(await fetchText(`https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/${pins.CLAUDE_SDK_VERSION}`));
  check('CLAUDE_SDK_INTEGRITY', meta.dist?.integrity);

  const ghSums = await fetchText(`https://github.com/cli/cli/releases/download/v${pins.GH_VERSION}/gh_${pins.GH_VERSION}_checksums.txt`);
  // amd64 for the installer and both images' amd64 build; arm64 for the runner image's arm64 build.
  for (const [key, arch] of [['GH_SHA256', 'amd64'], ['GH_SHA256_ARM64', 'arm64']]) {
    const ghAsset = `gh_${pins.GH_VERSION}_linux_${arch}.tar.gz`;
    const ghLine = ghSums.split('\n').find(l => l.trim().endsWith(`  ${ghAsset}`));
    if (!ghLine) problems.push(`GH_VERSION ${pins.GH_VERSION}: no ${ghAsset} in the release's checksums`);
    else check(key, ghLine.trim().split(/\s+/)[0]);
  }
  // The runner image (local simulation and local runner) carries the same pins as build args.
  const simArgs = readFileSync(join(RUNNER_DIR, 'docker', 'runner.Dockerfile'), 'utf8');
  for (const key of ['CLAUDE_SDK_VERSION', 'GH_VERSION', 'GH_SHA256', 'GH_SHA256_ARM64']) {
    const arg = new RegExp(`^ARG ${key}=(\\S+)$`, 'm').exec(simArgs)?.[1];
    if (arg !== pins[key]) problems.push(`${key}: docker/runner.Dockerfile has ${arg ?? 'no default'}, versions.env has ${pins[key]}`);
  }
  // The turn host drives the pinned Claude Code with the SDK these packages declare.
  for (const name of ['runtime', 'runner-host']) {
    const sdk = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', name, 'package.json'), 'utf8')).dependencies['@anthropic-ai/claude-agent-sdk'];
    if (sdk !== pins.CLAUDE_SDK_VERSION) problems.push(`CLAUDE_SDK_VERSION: packages/${name} uses the SDK ${sdk}, versions.env has ${pins.CLAUDE_SDK_VERSION}`);
  }

  if (problems.length) fail(`pinned versions do not match upstream:\n  ${problems.join('\n  ')}`);
  console.log('build-bundle: pinned hashes match upstream');
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// ---------- dependencies ----------

/** Exact versions and integrity hashes of the runner's production dependencies, from pnpm-lock.yaml. */
function lockedDependencies(pkg) {
  const lines = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8').split(/\r?\n/);
  const indent = l => l.length - l.trimStart().length;
  const unquote = s => s.replace(/^'(.*)'$/, '$1');
  /** Lines under the key at `start`, up to the next line indented at or above it. */
  const block = start => {
    const out = [];
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].trim() && indent(lines[i]) <= indent(lines[start])) break;
      out.push(i);
    }
    return out;
  };
  const importer = lines.indexOf('  packages/runner:');
  if (importer < 0) fail('pnpm-lock.yaml has no importer for packages/runner');
  const depsAt = block(importer).find(i => lines[i] === '    dependencies:');
  const locked = {};
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    const at = depsAt === undefined ? undefined : block(depsAt).find(i => indent(lines[i]) === 6 && unquote(lines[i].trim().replace(/:$/, '')) === name);
    const versionLine = at === undefined ? undefined : block(at).map(i => lines[i].trim()).find(l => l.startsWith('version: '));
    if (!versionLine) fail(`pnpm-lock.yaml does not lock ${name} for packages/runner`);
    const version = versionLine.slice('version: '.length).replace(/\(.*$/, '').trim();
    const pkgAt = lines.findIndex(l => indent(l) === 2 && unquote(l.trim().replace(/:$/, '')) === `${name}@${version}`);
    const resolution = pkgAt < 0 ? undefined : /^resolution: \{integrity: ([^,}]+)/.exec(lines[pkgAt + 1]?.trim() ?? '');
    if (!resolution) fail(`pnpm-lock.yaml has no integrity for ${name}@${version}`);
    locked[name] = { version, integrity: resolution[1].trim() };
  }
  return locked;
}

/** Installs the locked production dependencies into `dir`/node_modules with npm and checks them. */
function installDependencies(pkg, dir) {
  const locked = lockedDependencies(pkg);
  const manifest = { name: 'nimbalyst-runner-bundle', version: '0.0.0', private: true, dependencies: Object.fromEntries(Object.entries(locked).map(([n, l]) => [n, l.version])) };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const npmArgs = ['install', '--omit=dev', '--omit=optional', '--omit=peer', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  // npm is a .cmd shim on Windows, which only cmd.exe can run; the arguments are constants.
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...npmArgs], { cwd: dir, stdio: 'inherit' });
  else execFileSync('npm', npmArgs, { cwd: dir, stdio: 'inherit' });
  const npmLock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(npmLock.packages ?? {})) {
    if (!path) continue;
    const name = path.replace(/^.*node_modules\//, '');
    const want = locked[name];
    if (!want) fail(`npm installed ${name}, which pnpm-lock.yaml does not list as a runner dependency; extend the builder for transitive dependencies`);
    if (entry.version !== want.version || entry.integrity !== want.integrity) {
      fail(`${name}: npm installed ${entry.version} (${entry.integrity}), pnpm-lock.yaml has ${want.version} (${want.integrity})`);
    }
  }
  return locked;
}

// ---------- files ----------

const TEXT_CHECKED = /\.(sh|env|mjs|mts|Dockerfile)$|(^|\/)release-signers$|(^|\/)Dockerfile$/;

/** Every file of the bundle as { path (posix, relative), data, mode }. */
function collectFiles(opts, signerLine, pinsText, stagingDeps, hostFile) {
  const files = [];
  const add = (path, data, mode) => files.push({ path, data, mode });
  const walk = (absDir, relDir, filter) => {
    for (const name of readdirSync(absDir)) {
      const abs = join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) fail(`${rel} is a symlink; the bundle carries plain files only`);
      if (st.isDirectory()) {
        if (filter(rel, true)) walk(abs, rel, filter);
        continue;
      }
      if (!filter(rel, false)) continue;
      const data = readFileSync(abs);
      if (!rel.startsWith('node_modules/') && TEXT_CHECKED.test(rel) && data.includes(0x0d)) fail(`${rel} has CR (Windows) line endings; scripts must be LF`);
      const executable = rel.endsWith('.sh') || data.subarray(0, 2).toString() === '#!';
      add(rel, data, executable ? 0o755 : 0o644);
    }
  };
  const notTests = rel => !rel.split('/').includes('__tests__');
  walk(join(RUNNER_DIR, 'src'), 'src', notTests);
  walk(join(RUNNER_DIR, 'docker'), 'docker', () => true);
  walk(join(RUNNER_DIR, 'installer'), 'installer', rel => rel !== 'installer/release-signers' && rel !== 'installer/install.sh');
  walk(join(stagingDeps, 'node_modules'), 'node_modules', rel => !rel.split('/').includes('.bin') && rel !== 'node_modules/.package-lock.json');
  add('dist/host.mjs', readFileSync(hostFile), 0o644);
  add('package.json', readFileSync(join(RUNNER_DIR, 'package.json')), 0o644);
  add('README.md', readFileSync(join(RUNNER_DIR, 'README.md')), 0o644);
  add('versions.env', Buffer.from(pinsText), 0o644);
  add('VERSION', Buffer.from(`${opts.version}\n`), 0o644);
  add('installer/release-signers', Buffer.from(`${signerLine}\n`), 0o644);
  add('installer/install.sh', renderInstallSh(signerLine), 0o755);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** installer/install.sh with the release key in place of the marker line. */
function renderInstallSh(signerLine) {
  const src = readFileSync(join(RUNNER_DIR, 'installer', 'install.sh'), 'utf8');
  if (src.includes('\r')) fail('installer/install.sh has CR line endings');
  const lines = src.split('\n');
  const at = lines.findIndex(l => l === SIGNERS_MARKER);
  if (at < 0 || lines.lastIndexOf(SIGNERS_MARKER) !== at) fail(`installer/install.sh must contain the line ${SIGNERS_MARKER} exactly once`);
  lines[at] = signerLine;
  return Buffer.from(lines.join('\n'));
}

// ---------- tar ----------

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function header(name, size, mode, type, mtime) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(mtime, 12), 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  h.write('root', 265);
  h.write('root', 297);
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

function pad(size) {
  return Buffer.alloc((512 - (size % 512)) % 512);
}

/** A pax extended header carrying `path` when it does not fit ustar's 100 bytes. */
function paxPath(path, mtime) {
  const body = (len) => `${len} path=${path}\n`;
  let len = Buffer.byteLength(body(0));
  while (Buffer.byteLength(body(len)) !== len) len = Buffer.byteLength(body(len));
  const data = Buffer.from(body(len));
  return [header('PaxHeader', data.length, 0o644, 'x', mtime), data, pad(data.length)];
}

function tarGz(root, files, mtime) {
  const parts = [];
  const dirs = new Set();
  const entry = (path, type, mode, data) => {
    if (Buffer.byteLength(path) > 100) parts.push(...paxPath(path, mtime));
    parts.push(header(Buffer.byteLength(path) > 100 ? path.slice(0, 99) : path, data ? data.length : 0, mode, type, mtime));
    if (data) parts.push(data, pad(data.length));
  };
  const ensureDirs = (path) => {
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = `${segs.slice(0, i).join('/')}/`;
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      entry(dir, '5', 0o755, null);
    }
  };
  ensureDirs(`${root}/x`);
  for (const f of files) {
    const path = `${root}/${f.path}`;
    ensureDirs(path);
    entry(path, '0', f.mode, f.data);
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { text: pinsText, pins } = readPins();
  if (opts.verifyPinsOnly) return verifyPins(pins);
  const signerLine = readSignerLine(opts.signers);
  if (opts.verifyPins) await verifyPins(pins);

  const commit = opts.commit || git(['rev-parse', 'HEAD']) || 'unknown';
  const epochFromEnv = Number(process.env.SOURCE_DATE_EPOCH);
  const commitEpoch = Number(git(['show', '-s', '--format=%ct', commit]));
  const mtime = Number.isInteger(epochFromEnv) && epochFromEnv > 0 ? epochFromEnv : Number.isInteger(commitEpoch) && commitEpoch > 0 ? commitEpoch : 0;

  const pkg = JSON.parse(readFileSync(join(RUNNER_DIR, 'package.json'), 'utf8'));
  const staging = mkdtempSync(join(tmpdir(), 'nim-runner-bundle-'));
  try {
    const locked = installDependencies(pkg, staging);
    // Imported here: --verify-pins-only runs without any dependency installed.
    const { buildHost } = await import('../../runner-host/build.mjs');
    const files = collectFiles(opts, signerLine, pinsText, staging, await buildHost());
    const name = `nimbalyst-runner-${opts.version}.tar.gz`;
    const bundle = tarGz(`nimbalyst-runner-${opts.version}`, files, mtime);
    mkdirSync(opts.out, { recursive: true });
    writeFileSync(join(opts.out, name), bundle);
    const manifest = {
      version: opts.version,
      commit,
      createdAt: new Date(mtime * 1000).toISOString(),
      bundle: {
        name,
        url: `${opts.baseUrl}/runner-v${opts.version}/${name}`,
        sha256: createHash('sha256').update(bundle).digest('hex'),
        size: bundle.length,
      },
      ...(opts.minUpdaterVersion ? { minUpdaterVersion: opts.minUpdaterVersion } : {}),
    };
    writeFileSync(join(opts.out, 'runner-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(opts.out, 'install.sh'), renderInstallSh(signerLine), { mode: 0o755 });
    const where = relative(process.cwd(), opts.out).split(sep).join('/') || '.';
    console.log(`build-bundle: ${where}/${name} (${files.length} files, ${bundle.length} bytes, sha256 ${manifest.bundle.sha256})`);
    console.log(`build-bundle: dependencies ${Object.entries(locked).map(([n, l]) => `${n}@${l.version}`).join(', ') || 'none'}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

main().catch(err => fail(err instanceof Error ? err.message : String(err)));
