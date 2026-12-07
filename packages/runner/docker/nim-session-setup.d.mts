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
export declare function binaryMounts(spec: SetupSpec): Array<{ source: string; target: string }>;
