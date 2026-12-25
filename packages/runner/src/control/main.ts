// Control server entry point: `CONTROL_CONFIG=/path/to/config.json node src/control/main.ts`.
// Without CONTROL_CONFIG the tokens come from the environment (envConfig.ts),
// which suits hosts like Coolify where a compose stack is configured by env.
//
// Environment overrides for the config file (used by the sim and e2e):
// CONTROL_STATE_PATH (statePath), CONTROL_IDLE_STOP_MS (idleStopMs), CONTROL_SLIM_AFTER_MS (slimAfterMs),
// CONTROL_TICK_MS (tickIntervalMs), CONTROL_BUDGET_BYTES (defaultBudgetBytes),
// CONTROL_LOW_WATER (lowWater), CONTROL_BASE_UNUSED_TTL_MS (baseUnusedTtlMs),
// CONTROL_BASE_IDLE_TTL_MS (baseIdleTtlMs), CONTROL_STORE_FLOOR (storeFloor),
// CONTROL_CLEANUP_START (cleanupStart), CONTROL_CLEANUP_STOP (cleanupStop),
// CONTROL_TLS_CERT + CONTROL_TLS_KEY (tls).
// Metrics: CONTROL_OTLP_METRICS_URL, CONTROL_OTLP_AUTH or CONTROL_OTLP_AUTH_FILE,
// CONTROL_OTLP_METRICS_INTERVAL_MS (envConfig.ts).
//
// Logging: every line on stdout is one JSON object (time, level, service, msg and
// fields; src/log/logger.ts) for Coolify's log drain. LOG_LEVEL: debug, info (default), warn, error.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createLogger, errorMessage, isLogLevel, jsonLineSink } from '../log/logger.ts';
import { configFromEnv, metricsFromEnv } from './envConfig.ts';
import type { ControlServerConfig } from './server.ts';

const rawLevel = process.env.LOG_LEVEL || 'info';
const logger = createLogger({ sink: jsonLineSink({ service: 'nimbalyst-control' }), level: isLogLevel(rawLevel) ? rawLevel : 'info' });
if (!isLogLevel(rawLevel)) logger.warn(`LOG_LEVEL must be debug, info, warn or error, got ${rawLevel}; using info`, { logLevel: rawLevel });

// Node prints its own warnings (node:sqlite is experimental) and crashes as plain
// text on stderr; route them through the JSON sink instead. server.ts is imported
// dynamically below so that node:sqlite loads after this listener is in place.
process.removeAllListeners('warning');
process.on('warning', (warning) => logger.warn(warning.message, { warning: warning.name }));
process.on('uncaughtException', (err) => {
  logger.error('uncaught exception', { err: errorMessage(err), stack: err instanceof Error ? err.stack : undefined });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled rejection', { err: errorMessage(reason), stack: reason instanceof Error ? reason.stack : undefined });
  process.exit(1);
});

const configPath = process.env.CONTROL_CONFIG;
let config: ControlServerConfig;
try {
  config = configPath
    ? JSON.parse(readFileSync(configPath, 'utf8')) as ControlServerConfig
    : configFromEnv(process.env);
} catch (err) {
  logger.error(errorMessage(err), { err: errorMessage(err), configPath });
  process.exit(1);
}
if (!Array.isArray(config.clientTokens) || !config.runnerTokens || typeof config.runnerTokens !== 'object') {
  logger.error('config needs clientTokens (array) and runnerTokens (object)', { configPath });
  process.exit(1);
}

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    logger.error(`${name} must be a non-negative number, got ${raw}`, { name, value: raw });
    process.exit(1);
  }
  return value;
}

const overrides: Partial<ControlServerConfig> = {};
if (process.env.CONTROL_STATE_PATH) overrides.statePath = process.env.CONTROL_STATE_PATH;
// CONTROL_TLS_CERT / CONTROL_TLS_KEY: PEM files; serve https/wss. The image's
// entrypoint sets both to a self-signed pair when CONTROL_TLS_SELF_SIGNED=1.
const tlsCert = process.env.CONTROL_TLS_CERT;
const tlsKey = process.env.CONTROL_TLS_KEY;
if (tlsCert || tlsKey) {
  if (!tlsCert || !tlsKey) {
    logger.error('CONTROL_TLS_CERT and CONTROL_TLS_KEY must be set together');
    process.exit(1);
  }
  overrides.tls = { cert: readFileSync(tlsCert, 'utf8'), key: readFileSync(tlsKey, 'utf8') };
}
type NumberKey = 'idleStopMs' | 'slimAfterMs' | 'tickIntervalMs' | 'defaultBudgetBytes' | 'lowWater' | 'baseUnusedTtlMs' | 'baseIdleTtlMs' | 'storeFloor' | 'cleanupStart' | 'cleanupStop';
const envNumbers: [string, NumberKey][] = [
  ['CONTROL_IDLE_STOP_MS', 'idleStopMs'],
  ['CONTROL_SLIM_AFTER_MS', 'slimAfterMs'],
  ['CONTROL_TICK_MS', 'tickIntervalMs'],
  ['CONTROL_BUDGET_BYTES', 'defaultBudgetBytes'],
  ['CONTROL_LOW_WATER', 'lowWater'],
  ['CONTROL_BASE_UNUSED_TTL_MS', 'baseUnusedTtlMs'],
  ['CONTROL_BASE_IDLE_TTL_MS', 'baseIdleTtlMs'],
  ['CONTROL_STORE_FLOOR', 'storeFloor'],
  ['CONTROL_CLEANUP_START', 'cleanupStart'],
  ['CONTROL_CLEANUP_STOP', 'cleanupStop'],
];
for (const [name, key] of envNumbers) {
  const value = numberFromEnv(name);
  if (value !== undefined) overrides[key] = value;
}

if (!(overrides.statePath ?? config.statePath)) logger.warn('no statePath configured; state is kept in memory and lost on exit');

// Metrics (envConfig.ts metricsFromEnv): off unless CONTROL_OTLP_METRICS_URL is set.
try {
  const metrics = metricsFromEnv(process.env, (path) => readFileSync(path, 'utf8'));
  if (metrics) overrides.metrics = { ...metrics, resource: { 'service.version': packageVersion(), 'host.name': hostname() } };
} catch (err) {
  logger.error(`${errorMessage(err)}; metrics export is off`, { err: errorMessage(err) });
}

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const { startControlServer } = await import('./server.ts');
const control = await startControlServer({
  ...config,
  ...overrides,
  port: config.port ?? 8787,
  logger,
});

const shutdown = (signal: string): void => {
  logger.info(`${signal}, shutting down`, { signal });
  void control.close().then(() => process.exit(0));
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
