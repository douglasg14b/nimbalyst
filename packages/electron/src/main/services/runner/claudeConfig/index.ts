// The desktop side of the user's Claude config in runner sessions; see
// packages/runner/docs/CLAUDE_CONFIG.md. Callers outside this folder use
// ClaudeConfigSync and isSessionStopped (RunnerService) and the source types and
// claudeProjectKey (runnerRegistration).
export { ClaudeConfigSync, isSessionStopped, type ClaudeConfigSyncDeps, type ClaudeConfigSyncRequest, type ClaudeConfigSyncResult } from './sync';
export { claudeProjectKey, type ClaudeConfigSource } from './collect';
