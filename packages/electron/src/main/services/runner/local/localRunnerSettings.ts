/**
 * The local runner's options (Settings > Runners > Local runner), kept in the
 * app settings under `localRunner`. Pure: the store is injected.
 *
 * The images default to the ones published with the runner release this app
 * version pins (`.github/workflows/runner-release.yml`). Overriding them is for
 * development, for example with images built by `node packages/runner/sim/up.mjs`.
 */

import type { LocalRunnerOptions } from './localRunner';

export const LOCAL_RUNNER_SETTING = 'localRunner';

/**
 * The runner release whose images this app version uses. Bump it with a runner
 * release that local runners should get; that release's `local-images.json`
 * asset (runner-release.yml) names the images' digests. An app update with a new
 * value recreates the local runner on its next start or idle turn. It has to speak
 * this app's PROTOCOL_VERSION: the app connects to no control server of another one.
 */
export const LOCAL_RUNNER_RELEASE = '0.1.18';
export const DEFAULT_LOCAL_RUNNER_IMAGES = {
  control: `ghcr.io/douglasg14b/nimbalyst-runner-control:${LOCAL_RUNNER_RELEASE}`,
  runner: `ghcr.io/douglasg14b/nimbalyst-runner:${LOCAL_RUNNER_RELEASE}`,
} as const;

const GB = 1_000_000_000;
export const DEFAULT_LOCAL_BUDGET_GB = 60;
const MIN_BUDGET_GB = 10;
const MAX_BUDGET_GB = 10_000;

interface StoredLocalRunnerSettings {
  controlImage?: string;
  runnerImage?: string;
  budgetGb?: number;
  registryCache?: boolean;
}

/** What the renderer edits; empty image fields mean the defaults. */
export interface LocalRunnerSettingsView {
  controlImage: string;
  runnerImage: string;
  defaultControlImage: string;
  defaultRunnerImage: string;
  budgetGb: number;
  registryCache: boolean;
}

export type LocalRunnerSettingsUpdate = Partial<Pick<LocalRunnerSettingsView, 'controlImage' | 'runnerImage' | 'budgetGb' | 'registryCache'>>;

export interface LocalRunnerSettingsStorePort {
  get(): unknown;
  set(value: StoredLocalRunnerSettings): void;
}

function stored(store: LocalRunnerSettingsStorePort): StoredLocalRunnerSettings {
  const value = store.get();
  return value && typeof value === 'object' ? value as StoredLocalRunnerSettings : {};
}

export function localRunnerSettingsView(store: LocalRunnerSettingsStorePort): LocalRunnerSettingsView {
  const s = stored(store);
  return {
    controlImage: typeof s.controlImage === 'string' ? s.controlImage : '',
    runnerImage: typeof s.runnerImage === 'string' ? s.runnerImage : '',
    defaultControlImage: DEFAULT_LOCAL_RUNNER_IMAGES.control,
    defaultRunnerImage: DEFAULT_LOCAL_RUNNER_IMAGES.runner,
    budgetGb: typeof s.budgetGb === 'number' && Number.isFinite(s.budgetGb) ? s.budgetGb : DEFAULT_LOCAL_BUDGET_GB,
    // On by default: every session's own Docker engine pulls through it.
    registryCache: typeof s.registryCache === 'boolean' ? s.registryCache : true,
  };
}

export function localRunnerOptions(store: LocalRunnerSettingsStorePort): LocalRunnerOptions {
  const view = localRunnerSettingsView(store);
  return {
    controlImage: view.controlImage.trim() || view.defaultControlImage,
    runnerImage: view.runnerImage.trim() || view.defaultRunnerImage,
    budgetBytes: view.budgetGb * GB,
    registryCache: view.registryCache,
  };
}

/** Validates and saves; throws a message for the settings panel. */
export function updateLocalRunnerSettings(store: LocalRunnerSettingsStorePort, update: LocalRunnerSettingsUpdate): LocalRunnerSettingsView {
  const next = { ...stored(store) };
  for (const key of ['controlImage', 'runnerImage'] as const) {
    if (update[key] === undefined) continue;
    const value = String(update[key]).trim();
    if (value && /\s/.test(value)) throw new Error(`${key === 'controlImage' ? 'Control server' : 'Runner'} image must be an image reference without spaces.`);
    next[key] = value;
  }
  if (update.budgetGb !== undefined) {
    const budget = Number(update.budgetGb);
    if (!Number.isFinite(budget) || budget < MIN_BUDGET_GB || budget > MAX_BUDGET_GB) {
      throw new Error(`Disk budget must be between ${MIN_BUDGET_GB} and ${MAX_BUDGET_GB} GB.`);
    }
    next.budgetGb = Math.round(budget);
  }
  if (update.registryCache !== undefined) next.registryCache = !!update.registryCache;
  store.set(next);
  return localRunnerSettingsView(store);
}
