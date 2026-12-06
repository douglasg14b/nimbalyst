// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { configFromEnv } from '../envConfig.ts';

describe('configFromEnv', () => {
  it('reads client tokens and runnerId=token pairs', () => {
    expect(configFromEnv({
      CONTROL_CLIENT_TOKENS: ' c1 , c2 ',
      CONTROL_RUNNER_TOKENS: 'proxmox-1=tok-a,lab=tok=b',
      CONTROL_PORT: '9000',
    })).toEqual({
      clientTokens: ['c1', 'c2'],
      runnerTokens: { 'tok-a': { runnerId: 'proxmox-1' }, 'tok=b': { runnerId: 'lab' } },
      port: 9000,
    });
  });

  it('refuses a missing client token, a malformed runner entry, or no runner', () => {
    expect(() => configFromEnv({ CONTROL_RUNNER_TOKENS: 'r=t' })).toThrow(/CONTROL_CLIENT_TOKENS/);
    expect(() => configFromEnv({ CONTROL_CLIENT_TOKENS: 'c', CONTROL_RUNNER_TOKENS: 'no-equals' })).toThrow(/runnerId=token/);
    expect(() => configFromEnv({ CONTROL_CLIENT_TOKENS: 'c' })).toThrow(/at least one/);
  });
});
