// Linux implementation for the fork scripts. See ./platform.mjs for the contract.
//
// The fork ships as an AppImage and replaces the user's existing AppImage in
// place (default ~/Applications/Nimbalyst.AppImage, override with
// NIMBALYST_APPIMAGE). Nothing needs root. The desktop entries that launch the
// app keep working because the file path does not change. Data lives in
// $XDG_CONFIG_HOME/@nimbalyst/electron (default ~/.config/@nimbalyst/electron).
//
// An AppImage keeps its resources inside a squashfs image, so installedResources()
// extracts the few files the verification reads into a temporary folder
// (`--appimage-extract` never starts the app and does not need FUSE).
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { asarAppVersion } from './util.mjs';

export const id = 'linux';
export const displayName = 'Linux x64 (AppImage)';
export const builderScript = 'build:linux';
export const cacheDirNames = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache'];
/** The unpacked test build runs from a user-writable folder, so Chromium's setuid sandbox helper cannot work. */
export const testLaunchArgs = ['--no-sandbox'];

const configHome = () => process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
const cacheHome = () => process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache');
const dataHome = () => process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');

export const defaultOutputDir = () => path.join(cacheHome(), 'NimbalystForkBuild', 'release');
export const installerPath = (out) => path.join(out, 'Nimbalyst-Linux.AppImage');
export const unpackedExe = (out) => path.join(out, 'linux-unpacked', 'nimbalyst');
export const unpackedResources = (out) => path.join(out, 'linux-unpacked', 'resources');
export const installedExe = () => process.env.NIMBALYST_APPIMAGE || path.join(homedir(), 'Applications', 'Nimbalyst.AppImage');
export const installDir = () => path.dirname(installedExe());
export const dataDir = () => path.join(configHome(), '@nimbalyst', 'electron');
export const updaterCacheDir = () => path.join(cacheHome(), '@nimbalystelectron-updater');

const previousCopy = () => `${installedExe()}.pre-fork`;
const desktopFiles = () => ['nimbalyst.desktop', 'nimbalyst-url-handler.desktop'].map((n) => path.join(dataHome(), 'applications', n));

const cleanup = [];
process.on('exit', () => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

/**
 * The installed AppImage's resources folder, extracted to a fresh temporary
 * folder on every call (the install replaces the file, so a cached copy would
 * be stale). Only app.asar, fork-build.json and app-update.yml are extracted.
 */
export function installedResources() {
  const exe = installedExe();
  const work = mkdtempSync(path.join(tmpdir(), 'nimbalyst-appimage-'));
  cleanup.push(work);
  if (existsSync(exe)) {
    for (const pattern of ['resources/app.asar', 'resources/fork-build.json', 'resources/app-update.yml']) {
      spawnSync(exe, ['--appimage-extract', pattern], { cwd: work, stdio: 'ignore' });
    }
  }
  return path.join(work, 'squashfs-root', 'resources');
}

const READ_ARGV0 = /^Nimbalyst.*\.AppImage$/i;

export function listProcesses() {
  const out = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const name = readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
      let exePath = null;
      try { exePath = readlinkSync(`/proc/${entry}/exe`); } catch { /* another user's process */ }
      const argv0 = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0')[0] ?? '';
      out.push({ pid: Number(entry), name, path: exePath, argv0 });
    } catch { /* the process exited while listing */ }
  }
  return out;
}

export function isAppProcess(proc) {
  if (proc.pid === process.pid) return false;
  if (proc.name === 'nimbalyst') return true;
  if (READ_ARGV0.test(path.basename(proc.argv0 ?? ''))) return true;
  return !!proc.path && (proc.path.startsWith('/tmp/.mount_Nimbal') || proc.path.startsWith('/opt/Nimbalyst/'));
}

export const isProcessOf = (proc, exe) => !!proc.path && path.resolve(proc.path) === path.resolve(exe);

/** Variables set for the whole user session (systemd user manager), beyond this process's own environment. */
export function persistentEnv(names) {
  const r = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const [name, ...rest] = line.split('=');
    if (names.includes(name) && rest.join('=')) out.push({ scope: 'Session', name, value: rest.join('=') });
  }
  return out;
}

/** The app's version. ELF files carry none, so read it from the packaged app.asar beside an unpacked build. */
export function fileVersion(file) {
  const asar = path.join(path.dirname(file), 'resources', 'app.asar');
  if (!existsSync(asar)) return null;
  try { return asarAppVersion(asar); } catch { return null; }
}

/** AppImages are unsigned. */
export const signerSubject = () => null;

/** The install is the AppImage file itself. */
export function installedRegistration() {
  const exe = installedExe();
  return existsSync(exe) ? { key: exe, displayName: 'Nimbalyst AppImage', displayVersion: null } : null;
}

/** Record the desktop entries that launch the app, for the rollback record. */
export function exportRegistration(registration, file) {
  if (!registration) return false;
  const body = desktopFiles().filter(existsSync).map((f) => `# ${f}\n${readFileSync(f, 'utf8')}`).join('\n');
  writeFileSync(file, body);
  return true;
}

/**
 * Replace the AppImage. The previous file is kept next to it as
 * Nimbalyst.AppImage.pre-fork (one copy; an older one is overwritten), and the
 * new file is renamed into place so the path is never half-written.
 */
export function runInstaller(installer) {
  const exe = installedExe();
  mkdirSync(path.dirname(exe), { recursive: true });
  const staged = `${exe}.new`;
  try {
    copyFileSync(installer, staged);
    chmodSync(staged, 0o755);
    if (existsSync(exe)) renameSync(exe, previousCopy());
    renameSync(staged, exe);
  } catch (error) {
    console.error(`  ${error.message}`);
    rmSync(staged, { force: true });
    if (!existsSync(exe) && existsSync(previousCopy())) renameSync(previousCopy(), exe);
    return 1;
  }
  return 0;
}

export const rollbackHint = () =>
  `Quit Nimbalyst, then put the previous AppImage back:\n       mv -f "${previousCopy()}" "${installedExe()}"`;

function readProtocolHandler() {
  const r = spawnSync('xdg-mime', ['query', 'default', 'x-scheme-handler/nimbalyst'], { encoding: 'utf8' });
  const value = r.status === 0 ? r.stdout.trim() : '';
  return value || null;
}

/** Save the nimbalyst:// handler and desktop entries before a test launch can re-register them. */
export function saveProtocolHandler(dir) {
  mkdirSync(dir, { recursive: true });
  const files = {};
  for (const f of desktopFiles()) if (existsSync(f)) files[f] = readFileSync(f, 'utf8');
  const before = readProtocolHandler();
  writeFileSync(path.join(dir, 'protocol-nimbalyst.json'), JSON.stringify({ before, files }, null, 2));
  return { before, files };
}

export function restoreProtocolHandler(token) {
  for (const [file, content] of Object.entries(token.files)) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content);
  }
  if (token.before === null) return { ok: false, before: null, after: readProtocolHandler() };
  spawnSync('xdg-mime', ['default', token.before, 'x-scheme-handler/nimbalyst'], { stdio: 'ignore' });
  spawnSync('update-desktop-database', [path.join(dataHome(), 'applications')], { stdio: 'ignore' });
  const after = readProtocolHandler();
  return { ok: after === token.before, before: token.before, after };
}

export function exportProtocolHandler(file) {
  writeFileSync(file, JSON.stringify({ handler: readProtocolHandler() }, null, 2));
  return true;
}

export function requestClose(pid) {
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
}

export function forceKill(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

/** The official updater's pending download, for information only. */
export function pendingOfficialUpdate() {
  const file = path.join(updaterCacheDir(), 'pending', 'update-info.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')).fileName ?? null;
  } catch {
    return null;
  }
}
