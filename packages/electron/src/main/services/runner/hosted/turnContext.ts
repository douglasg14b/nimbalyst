/**
 * What a prompt's context adds to a turn that a runner drives. MessageStreamingHandler
 * makes the same for a turn that runs here, with what only this computer has a use for:
 * its paths, and the whole text of the open document.
 */
import type { DocumentContextService } from '@nimbalyst/runtime/ai/services/DocumentContextService';
import type { RawDocumentContext } from '@nimbalyst/runtime/ai/services/types';
import type { DocumentContext, SessionData } from '@nimbalyst/runtime/ai/server/types';

/** Asked once per prompt: the service remembers which document Claude was told about last. */
export function prepareTurnContext(
  service: Pick<DocumentContextService, 'prepareContext'>,
  session: SessionData,
  context: Record<string, unknown> | undefined,
): DocumentContext {
  const raw = context as (Partial<RawDocumentContext> & DocumentContext) | undefined;
  const { documentContext, userMessageAdditions } = service.prepareContext(raw && { ...raw, content: raw.content ?? '' } as RawDocumentContext, session.id, 'claude-code');
  const { filePath, fileType, documentDiff, documentTransition, previousFilePath, textSelection } = documentContext;
  const toolScope = session.metadata?.toolScope;
  const turn = {
    filePath, fileType, documentDiff, documentTransition, previousFilePath, textSelection,
    selection: raw?.selection,
    textSelectionTimestamp: raw?.textSelectionTimestamp,
    cursorPosition: raw?.cursorPosition,
    sessionType: raw?.sessionType ?? session.sessionType,
    mode: raw?.mode ?? session.mode,
    agentToolScope: toolScope === 'read' || toolScope === 'write' ? toolScope : undefined,
    branchedFromSessionId: session.branchedFromSessionId,
    branchedFromProviderSessionId: session.branchedFromProviderSessionId,
    branchPointMessageId: session.branchPointMessageId,
    documentContextPrompt: userMessageAdditions.documentContextPrompt,
    editingInstructions: userMessageAdditions.editingInstructions,
    promptOrigin: raw?.promptOrigin,
    promptProvenance: raw?.promptProvenance,
  };
  return Object.fromEntries(Object.entries(turn).filter(([, value]) => value !== undefined)) as unknown as DocumentContext;
}
