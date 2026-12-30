// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (fromRunner: string) => readFileSync(new URL(`../../${fromRunner}`, import.meta.url), 'utf8');

/**
 * The desktop's Agent SDK drives the runner's Claude Code, but each takes its version from
 * its own file. An older CLI on the runner brings back bugs already fixed on the desktop.
 */
describe('the Claude Code version of a runner', () => {
  const desktop = JSON.parse(read('../runtime/package.json')).dependencies['@anthropic-ai/claude-agent-sdk'];

  it.each([
    ['versions.env', /^CLAUDE_SDK_VERSION=(\S+)$/m],
    ['docker/runner.Dockerfile', /^ARG CLAUDE_SDK_VERSION=(\S+)$/m],
    ['installer/install-runner.sh', /\$\{pin\[CLAUDE_SDK_VERSION\]:-([\d.]+)\}/],
  ])('is the desktop\'s in %s', (file, pin) => {
    expect(pin.exec(read(file))?.[1]).toBe(desktop);
  });
});
