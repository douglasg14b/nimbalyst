/**
 * App start, around the boot sweep of the prompt queue: a prompt whose runner
 * start still waited for memory when the app ended was never given to Claude,
 * although its transcript has rows (the prompt and the lines about the wait)
 * that the sweep takes for an answer. It goes back into the queue, and with it
 * the prompts behind it; the boot drive then starts the session in its old place.
 */

import { randomUUID } from 'crypto';
import type { QueuedPromptsStore } from '../PGLiteQueuedPromptsStore';

type Store = Pick<QueuedPromptsStore, 'listQueuedOnRunner' | 'sweepExecutingOnBoot' | 'returnToPending' | 'create'>;

export async function sweepExceptQueuedOnRunner(store: Store): Promise<{ completed: number; failed: number; rolledBack: number; requeued: number }> {
  const waiting = await store.listQueuedOnRunner();
  const swept = await store.sweepExecutingOnBoot();
  await store.returnToPending(waiting.flatMap((session) => session.promptIds));
  let requeued = 0;
  for (const { sessionId, promptIds, prompt } of waiting) {
    if (promptIds.length === 0 && prompt) {
      // Sent from the composer, which has no row in the queue.
      await store.create({ id: randomUUID(), sessionId, prompt });
      requeued += 1;
    }
    requeued += promptIds.length;
  }
  return { ...swept, requeued };
}
