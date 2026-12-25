/**
 * The folder of everything this computer keeps of a runner session,
 * `<root>/<sessionId>/`: its conversation (transfer/conversation.ts), a save
 * that is being fetched (transfer/save.ts), and for a session that last ran when
 * conversations were saved as tars its kit, `projects.tar`. A kit is never
 * deleted: it can be the only copy of the conversation.
 */

import * as fs from 'fs';
import * as path from 'path';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class RunnerKitStore {
  constructor(private readonly root: () => string) {}

  dir(sessionId: string): string {
    if (!SAFE_ID.test(sessionId)) throw new Error(`[runner] unsafe session id for a kit path: ${sessionId}`);
    return path.join(this.root(), sessionId);
  }

  kitPath(sessionId: string): string {
    return path.join(this.dir(sessionId), 'projects.tar');
  }

  has(sessionId: string): boolean {
    return fs.statSync(this.kitPath(sessionId), { throwIfNoEntry: false })?.isFile() ?? false;
  }
}
