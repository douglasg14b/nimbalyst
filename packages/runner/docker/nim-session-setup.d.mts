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
  retarget: boolean;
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
export declare function devcontainerUpArgs(spec: SetupSpec): string[];
export declare function binaryMounts(spec: SetupSpec): Array<{ source: string; target: string }>;
/** Step names in the result's `timings`: clone, retarget, devcontainer_up, default_container, prepare. */
export type SetupTimings = Partial<Record<'clone' | 'retarget' | 'devcontainer_up' | 'default_container' | 'prepare', number>>;
export interface SetupResult {
  devId: string;
  user: string;
  workspaceDir: string;
  /** Milliseconds per step that ran. */
  timings: SetupTimings;
}
export declare function timed<T>(timings: Record<string, number>, name: string, fn: () => Promise<T>, now?: () => number): Promise<T>;
