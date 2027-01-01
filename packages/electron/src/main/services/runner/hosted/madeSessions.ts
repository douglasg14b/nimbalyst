/**
 * Sessions that another session started on its runner, without this computer: the record
 * each of them gets here, as spawn_session would have made it (MetaAgentService).
 */
import type { MadeSession } from '@nimbalyst/runner/protocol';
import type { CreateSessionPayload, UpdateSessionMetadataPayload } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { broadcastSessionCreated } from '../../session/broadcastSessionCreated';
import { createUnderParentOrBeside } from '../../sessionHierarchy';
import { RUNNER_HOSTED_METADATA_KEY, RUNNER_METADATA_KEY, RUNNER_PROVIDER, RUNNER_SYNC_METADATA_KEY } from '../runnerMetadata';

/**
 * False when the session is not to be here: its record exists (archived), or the session that
 * started it is not on this computer, which is so for sessions of the user's other computers.
 */
export async function createMadeSession(sessionId: string, runnerId: string, made: MadeSession): Promise<boolean> {
  if (await AISessionsRepository.get(sessionId)) return false;
  const { origin, title, hasBeenNamed, model, mode, effortLevel, thinkingMode, providerSessionId, metadata } = made;
  const creator = await AISessionsRepository.get(origin.createdBy);
  if (!creator?.workspacePath) return false;
  const { workspacePath, worktreeId } = creator;
  const besideCreator = creator.parentSessionId ?? null;
  const parentId = await createUnderParentOrBeside((parentSessionId) => AISessionsRepository.create({
    id: sessionId,
    provider: RUNNER_PROVIDER,
    model,
    mode: mode as CreateSessionPayload['mode'],
    title,
    workspaceId: workspacePath,
    ...(worktreeId ? { worktreeId } : {}),
    agentRole: 'standard',
    createdBySessionId: creator.id,
    parentSessionId,
    ...(providerSessionId ? { providerSessionId } : {}),
    hasBeenNamed,
    metadata: {
      ...metadata,
      ...(effortLevel ? { effortLevel } : {}),
      ...(thinkingMode ? { thinkingMode } : {}),
      ...(origin.place === 'top' ? { isolated: true } : {}),
      notifyParent: false, // the runner tells the session that started it
      [RUNNER_METADATA_KEY]: { runnerId },
      [RUNNER_HOSTED_METADATA_KEY]: true,
      [RUNNER_SYNC_METADATA_KEY]: { baseSha: origin.baseSha, branch: origin.branch },
    },
  }), { under: creator.id, beside: besideCreator, top: null }[origin.place], besideCreator);
  if (origin.place === 'beside' && creator.isPinned) await AISessionsRepository.updateMetadata(sessionId, { isPinned: true } as UpdateSessionMetadataPayload);
  broadcastSessionCreated({ workspacePath, sessionId, parentSessionId: parentId, worktreeId });
  return true;
}
