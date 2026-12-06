// Control server config from environment variables, for deployments configured
// by env (e.g. a Coolify compose stack) instead of a mounted JSON file:
//
//   CONTROL_CLIENT_TOKENS  comma-separated desktop client tokens
//   CONTROL_RUNNER_TOKENS  comma-separated runnerId=token pairs, one per runner
//   CONTROL_PORT           listen port (default 8787)
//
// The numeric knobs and CONTROL_STATE_PATH are read by main.ts for both forms.
import type { ControlServerConfig } from './server.ts';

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
