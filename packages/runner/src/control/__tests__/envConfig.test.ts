// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { configFromEnv, metricsFromEnv } from '../envConfig.ts';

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

describe('metricsFromEnv', () => {
  const noFile = (path: string): string => {
    throw new Error(`ENOENT ${path}`);
  };

  it('is off when the URL is unset or empty (the compose file passes an empty string)', () => {
    expect(metricsFromEnv({}, noFile)).toBeNull();
    expect(metricsFromEnv({ CONTROL_OTLP_METRICS_URL: '', CONTROL_OTLP_AUTH: 'Basic x' }, noFile)).toBeNull();
  });

  it('takes the Authorization value from the environment, else from the file, and an interval', () => {
    const url = 'https://logs.example.com/api/default/v1/metrics';
    expect(metricsFromEnv({ CONTROL_OTLP_METRICS_URL: url, CONTROL_OTLP_AUTH: ' Basic abc ' }, noFile)).toEqual({ url, authorization: 'Basic abc' });
    expect(metricsFromEnv({ CONTROL_OTLP_METRICS_URL: url, CONTROL_OTLP_AUTH: '', CONTROL_OTLP_AUTH_FILE: '/run/auth', CONTROL_OTLP_METRICS_INTERVAL_MS: '15000' }, () => 'Basic fromfile\n'))
      .toEqual({ url, authorization: 'Basic fromfile', intervalMs: 15_000 });
    expect(metricsFromEnv({ CONTROL_OTLP_METRICS_URL: url }, noFile)).toEqual({ url });
  });

  it('refuses a bad URL, an unreadable or empty auth file and a bad interval, without echoing the auth value', () => {
    expect(() => metricsFromEnv({ CONTROL_OTLP_METRICS_URL: 'logs.example.com/v1/metrics' }, noFile)).toThrow(/not a URL/);
    expect(() => metricsFromEnv({ CONTROL_OTLP_METRICS_URL: 'ftp://x/v1/metrics' }, noFile)).toThrow(/http/);
    expect(() => metricsFromEnv({ CONTROL_OTLP_METRICS_URL: 'https://x/v1/metrics', CONTROL_OTLP_AUTH_FILE: '/nope' }, noFile)).toThrow(/CONTROL_OTLP_AUTH_FILE/);
    expect(() => metricsFromEnv({ CONTROL_OTLP_METRICS_URL: 'https://x/v1/metrics', CONTROL_OTLP_AUTH_FILE: '/empty' }, () => '  \n')).toThrow(/empty/);
    expect(() => metricsFromEnv({ CONTROL_OTLP_METRICS_URL: 'https://x/v1/metrics', CONTROL_OTLP_METRICS_INTERVAL_MS: '10' }, noFile)).toThrow(/INTERVAL/);
  });
});
