// Types for the daemon's unit tests; the script itself ships as plain JS in the session host image.
export declare const COMMIT_SHA: RegExp;
export declare const BRANCH: RegExp;
export declare const PREPARE_SCRIPT: string;
export declare class SetupError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string);
}
export interface SetupSpec {
  workspaceDir: string;
  mirrorsDir: string;
  claudeHome: string;
  claudeHomeMount: string;
  cliBinary: string;
  cliInContainer: string;
  ghBinary: string;
  ghInContainer: string;
  /** Dev Container Features added to a repo's own config: feature ref to options. */
  additionalFeatures: Record<string, Record<string, string | boolean>>;
  retarget: boolean;
  /** The runner's registry mirror URL, or '' for none. */
  registryMirror: string;
  idLabel: string;
  defaultImage: string;
  defaultDockerfile?: string;
  repo?: { repoId: string; baseSha: string; branch: string; checkpointSha?: string };
}
export declare function validateSpec(raw: unknown): SetupSpec;
export declare const RUNNER_ENV: 'NIMBALYST_RUNNER';
export declare const FAILURE_OUTPUT_CHARS: number;
export declare function errorTail(stderr: string, lines?: number): string;
export declare function devcontainerFailure(stdout: string, stderr: string): string;
export declare function progressStep(line: string): string | null;
export declare function devcontainerProgress(report: (step: string) => void): (chunk: string | Buffer) => void;
export declare function devcontainerUpArgs(spec: SetupSpec, withFeatures?: boolean): string[];
export declare function featureFailureSummary(stdout: string, stderr: string): string;
export interface UpRun { code: number; stdout: string; stderr: string }
export declare function upWithFeatureFallback(spec: SetupSpec, runUp: (args: string[]) => Promise<UpRun>): Promise<{ up: UpRun; featuresFailed: string }>;
export declare function missingFeatures(labelText: string, spec: SetupSpec): string[];
export declare function devcontainerUserCommandsArgs(spec: SetupSpec, devId: string): string[];
export declare const MIRROR_RELAY_PORT: number;
export declare const DOCKERD_PROBE_SCRIPT: string;
export declare const DOCKERD_MIRROR_SCRIPT: string;
export declare function mirrorUrl(raw: unknown): string | null;
export declare function devMirrorUrl(mirror: string, network: { networkMode: string; gateway: string }): string;
export declare function mergeDaemonJson(text: string | null, url: string): { text: string; changed: boolean; error?: undefined } | { error: string; text?: undefined; changed?: undefined };
export declare const MIRROR_CONNECT_TIMEOUT_MS: number;
export declare function startMirrorRelay(mirror: string, port?: number, connectTimeoutMs?: number): import('node:net').Server;
export declare function binaryMounts(spec: SetupSpec): Array<{ source: string; target: string }>;
/** Step names in the result's `timings`: clone, retarget, devcontainer_up, default_container, prepare. */
export type SetupTimings = Partial<Record<'clone' | 'retarget' | 'devcontainer_up' | 'default_container' | 'prepare', number>>;
export interface SetupResult {
  devId: string;
  user: string;
  workspaceDir: string;
  /** Milliseconds per step that ran. */
  timings: SetupTimings;
  /** The runner's Features the dev container lacks (its devcontainer.metadata label); set on every setup, a reused container included. */
  featuresMissing?: string[];
  /** Why `devcontainer up` failed with the runner's Features, when it then succeeded without them. */
  featuresFailed?: string;
}
export declare function timed<T>(timings: Record<string, number>, name: string, fn: () => Promise<T>, now?: () => number): Promise<T>;
