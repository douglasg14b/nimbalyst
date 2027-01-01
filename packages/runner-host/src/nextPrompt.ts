// What the next turn is given: the first waiting prompt, with those behind it that can share
// the turn. The rule is the desktop's own, for its local sessions' queue.
import { mergeClaimedRun, selectCoalescibleRun } from '@nimbalyst/runtime/ai/server/services/coalesceQueuedPrompts';
import type { DocumentContext } from '@nimbalyst/runtime/ai/server/types';
import type { QueuedPrompt } from '@nimbalyst/runner/protocol';

export interface NextPrompt {
  prompt: QueuedPrompt;
  /** The ids of the others that are in it. */
  others: string[];
}

export function nextPrompt(queue: QueuedPrompt[], titleOf: (sessionId: string) => string | undefined): NextPrompt {
  const run = selectCoalescibleRun(queue.map((queued) => ({
    id: queued.promptId, prompt: queued.text, createdAt: queued.queuedAt, queued,
    documentContext: { ...queued.context, ...(queued.origin ? { promptOrigin: queued.origin } : {}) } as DocumentContext,
  })));
  const { prompt: text, documentContext } = mergeClaimedRun(run, titleOf);
  const all = run.map(({ queued }) => queued);
  const attachments = all.flatMap((queued) => queued.attachments ?? []);
  const notices = all.flatMap((queued) => queued.notices ?? []);
  return {
    prompt: {
      ...all[0],
      text,
      ...(all.length > 1 ? { context: { ...all[0].context, promptProvenance: documentContext?.promptProvenance } } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(notices.length > 0 ? { notices } : {}),
    },
    others: all.slice(1).map(({ promptId }) => promptId),
  };
}
