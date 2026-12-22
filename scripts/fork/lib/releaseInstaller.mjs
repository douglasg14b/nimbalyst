// Fetch a published fork release's installer for install.mjs. See FORK.md.
//
// A release carries the installer, SHA256SUMS.txt and fork-build.json (written by
// release.mjs or the Fork desktop release workflow). fork-build.json stands in for
// the local build record: it names the installer, its SHA-256, the fork commit and
// the upstream version, which install.mjs needs to check and verify the install.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { FORK_STATE_DIR, capture, info, run, sha256File } from './util.mjs';

const FORK_TAG = /^fork-v\d+\.\d+\.\d+-\d+$/;

/** Newest published fork release tag from `gh release list --json tagName,isDraft,isPrerelease,publishedAt`. */
export function pickForkReleaseTag(releases) {
  const published = releases
    .filter((r) => FORK_TAG.test(r.tagName) && !r.isDraft && !r.isPrerelease && r.publishedAt)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  return published[0]?.tagName ?? null;
}

/** The SHA-256 (lowercase) that SHA256SUMS.txt lists for `name`, or null. */
export function sumFor(sums, name) {
  for (const line of sums.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

/** Why the downloaded release must not be installed, or null when it checks out. */
export function releaseProblem({ tag, record, sums, installerHash, platformId }) {
  if (!record?.installer || !record.sha256 || !record.commit || !record.upstreamVersion) return `fork-build.json of ${tag} is incomplete.`;
  if (record.tag && record.tag !== tag) return `fork-build.json names ${record.tag}, not ${tag}.`;
  if (record.platform !== platformId) return `${tag} is a ${record.platform} build, not ${platformId}.`;
  const expected = record.sha256.toLowerCase();
  const listed = sumFor(sums, record.installer);
  if (listed !== expected) return `SHA256SUMS.txt of ${tag} does not match its fork-build.json.`;
  if (installerHash.toLowerCase() !== expected) return `the downloaded ${record.installer} has SHA-256 ${installerHash}, expected ${expected}. Run again to re-download.`;
  return null;
}

/**
 * Download `tag` (default: the newest fork release) of `repo` and check it.
 * Returns { tag, installer, installerHash, record } or { problem }.
 * Reuses an installer already downloaded with the expected hash.
 */
export async function fetchReleaseInstaller({ repo, tag, platformId }) {
  if (!tag) {
    const list = capture('gh', ['release', 'list', '-R', repo, '--limit', '50', '--json', 'tagName,isDraft,isPrerelease,publishedAt'], { allowFailure: true });
    if (list.status !== 0) return { problem: `cannot list the releases of ${repo} with gh: ${list.stderr || list.stdout}` };
    tag = pickForkReleaseTag(JSON.parse(list.stdout || '[]'));
    if (!tag) return { problem: `${repo} has no published fork release.` };
  }
  info(`Release:   ${tag} (${repo})`);
  const dir = path.join(FORK_STATE_DIR, 'downloads', tag);
  mkdirSync(dir, { recursive: true });
  run('gh', ['release', 'download', tag, '-R', repo, '-p', 'fork-build.json', '-p', 'SHA256SUMS.txt', '-D', dir, '--clobber']);
  const record = JSON.parse(readFileSync(path.join(dir, 'fork-build.json'), 'utf8'));
  const sums = readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8');
  const name = path.basename(record.installer ?? '');
  if (!name) return { problem: `fork-build.json of ${tag} names no installer.` };
  const installer = path.join(dir, name);
  let installerHash = existsSync(installer) ? await sha256File(installer) : null;
  if (installerHash?.toLowerCase() !== record.sha256?.toLowerCase()) {
    info(`Downloading ${name} (${Math.round((record.sizeBytes ?? 0) / 1024 ** 2)} MB)`);
    run('gh', ['release', 'download', tag, '-R', repo, '-p', name, '-D', dir, '--clobber']);
    installerHash = await sha256File(installer);
  } else {
    info(`Already downloaded: ${installer}`);
  }
  const problem = releaseProblem({ tag, record: { ...record, installer: name }, sums, installerHash, platformId });
  return problem ? { problem } : { tag, installer, installerHash, record };
}
