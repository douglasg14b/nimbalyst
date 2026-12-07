// Control server config from environment variables, for deployments configured
// by env (e.g. a Coolify compose stack) instead of a mounted JSON file:
//
//   CONTROL_CLIENT_TOKENS  comma-separated desktop client tokens
//   CONTROL_RUNNER_TOKENS  comma-separated runnerId=token pairs, one per runner
//   CONTROL_PORT           listen port (default 8787)
//
// The numeric knobs and CONTROL_STATE_PATH are read by main.ts for both forms,
// and so are the metrics settings (metricsFromEnv):
//
//   CONTROL_OTLP_METRICS_URL  OTLP/HTTP metrics endpoint (OpenObserve: https://<host>/api/<org>/v1/metrics); empty or unset: off
//   CONTROL_OTLP_AUTH         the whole Authorization header value (e.g. "Basic <base64>"); never logged
//   CONTROL_OTLP_AUTH_FILE    a file holding that value, used when CONTROL_OTLP_AUTH is empty
//   CONTROL_OTLP_METRICS_INTERVAL_MS  export interval (default 60000)
import type { ControlMetricsConfig, ControlServerConfig } from './server.ts';

function list(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function configFromEnv(env: Record<string, string | undefined>): ControlServerConfig {
  const clientTokens = list(env.CONTROL_CLIENT_TOKENS);
  if (!clientTokens.length) throw new Error('set CONTROL_CONFIG, or CONTROL_CLIENT_TOKENS and CONTROL_RUNNER_TOKENS');
  const runnerTokens: ControlServerConfig['runnerTokens'] = {};
  for (const pair of list(env.CONTROL_RUNNER_TOKENS)) {
    const eq = pair.indexOf('=');
    const runnerId = eq > 0 ? pair.slice(0, eq).trim() : '';
    const token = eq > 0 ? pair.slice(eq + 1).trim() : '';
    if (!runnerId || !token) throw new Error(`CONTROL_RUNNER_TOKENS entries must be runnerId=token, got "${pair.slice(0, 20)}"`);
    runnerTokens[token] = { runnerId };
  }
  if (!Object.keys(runnerTokens).length) throw new Error('CONTROL_RUNNER_TOKENS must name at least one runnerId=token');
  const port = env.CONTROL_PORT ? Number(env.CONTROL_PORT) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) throw new Error(`CONTROL_PORT must be a port number, got ${env.CONTROL_PORT}`);
  return { clientTokens, runnerTokens, ...(port ? { port } : {}) };
}

/**
 * The metrics export from the environment, or null when CONTROL_OTLP_METRICS_URL
 * is empty or unset. Throws on a URL that does not parse, an unreadable or empty
 * auth file, or a bad interval.
 */
export function metricsFromEnv(env: Record<string, string | undefined>, readFile: (path: string) => string): ControlMetricsConfig | null {
  const url = (env.CONTROL_OTLP_METRICS_URL ?? '').trim();
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('CONTROL_OTLP_METRICS_URL is not a URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('CONTROL_OTLP_METRICS_URL must be http(s)');
  let authorization = (env.CONTROL_OTLP_AUTH ?? '').trim();
  const authFile = (env.CONTROL_OTLP_AUTH_FILE ?? '').trim();
  if (!authorization && authFile) {
    try {
      authorization = readFile(authFile).trim();
    } catch (err) {
      throw new Error(`cannot read CONTROL_OTLP_AUTH_FILE: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!authorization) throw new Error('CONTROL_OTLP_AUTH_FILE is empty');
  }
  const rawInterval = (env.CONTROL_OTLP_METRICS_INTERVAL_MS ?? '').trim();
  const intervalMs = rawInterval ? Number(rawInterval) : undefined;
  if (intervalMs !== undefined && (!Number.isInteger(intervalMs) || intervalMs < 1000)) throw new Error(`CONTROL_OTLP_METRICS_INTERVAL_MS must be an integer of at least 1000, got ${rawInterval}`);
  return { url, ...(authorization ? { authorization } : {}), ...(intervalMs ? { intervalMs } : {}) };
}
