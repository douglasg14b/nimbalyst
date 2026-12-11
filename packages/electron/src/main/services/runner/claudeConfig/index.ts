// The desktop side of the user's Claude config in runner sessions; see
// packages/runner/docs/CLAUDE_CONFIG.md. Callers outside this folder use
// ClaudeConfigSync (RunnerService) and the source types and claudeProjectKey
// (runnerRegistration).
export { ClaudeConfigSync, type ClaudeConfigSyncDeps, type ClaudeConfigSyncRequest, type ClaudeConfigSyncResult } from './sync';
export { claudeProjectKey, type ClaudeConfigSource } from './collect';
