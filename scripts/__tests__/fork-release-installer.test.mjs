import assert from 'node:assert/strict';
import test from 'node:test';
import { pickForkReleaseTag, releaseProblem } from '../fork/lib/releaseInstaller.mjs';

const SHA = 'ab'.repeat(32);
const record = { tag: 'fork-v0.86.4-3', platform: 'linux', installer: 'Nimbalyst-Linux.AppImage', sha256: SHA.toUpperCase(), commit: 'c0ffee', upstreamVersion: '0.86.4' };
const sums = `${SHA}  Nimbalyst-Linux.AppImage\n`;
const ok = { tag: 'fork-v0.86.4-3', record, sums, installerHash: SHA, platformId: 'linux' };

test('picks the newest published fork release, skipping runner releases and drafts', () => {
  const releases = [
    { tagName: 'fork-v0.86.4-4', isDraft: true, isPrerelease: false, publishedAt: null },
    { tagName: 'runner-v0.1.14', isDraft: false, isPrerelease: false, publishedAt: '2026-12-22T02:00:00Z' },
    { tagName: 'fork-v0.86.4-2', isDraft: false, isPrerelease: false, publishedAt: '2026-12-21T23:22:30Z' },
    { tagName: 'fork-v0.86.4-3', isDraft: false, isPrerelease: false, publishedAt: '2026-12-22T01:09:13Z' },
  ];
  assert.equal(pickForkReleaseTag(releases), 'fork-v0.86.4-3');
  assert.equal(pickForkReleaseTag(releases.slice(0, 2)), null);
});

test('accepts a release whose installer, SHA256SUMS.txt and fork-build.json agree', () => {
  assert.equal(releaseProblem(ok), null);
});

test('refuses a corrupted download, a mismatched checksum file, or another platform', () => {
  assert.match(releaseProblem({ ...ok, installerHash: 'cd'.repeat(32) }), /re-download/);
  assert.match(releaseProblem({ ...ok, sums: `${'cd'.repeat(32)}  Nimbalyst-Linux.AppImage\n` }), /SHA256SUMS/);
  assert.match(releaseProblem({ ...ok, platformId: 'win32' }), /linux build, not win32/);
  assert.match(releaseProblem({ ...ok, record: { ...record, commit: undefined } }), /incomplete/);
});
