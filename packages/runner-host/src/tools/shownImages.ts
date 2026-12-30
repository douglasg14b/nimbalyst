// Images that an agent shows. They are files of its workspace, which a desktop does not
// have, so each goes into the log with the call that shows it: the transcript's widget
// takes `image.data` from the call's arguments.
import { extname } from 'node:path';

import type { CreateAgentMessageInput } from '@nimbalyst/runtime/ai/server/types';

const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
/** Every connected desktop is sent every image. */
const MAX_BYTES = 3 * 1024 * 1024;
const TOOL = 'mcp__nimbalyst__display_to_user';

export interface ImageFile {
  data: string;
  mimeType: string;
}

type Block = { type: string; name?: string; id?: string; input?: { items?: Array<{ image?: { path?: string } & Partial<ImageFile> }> } };

export class ShownImages {
  private readonly readFile: (sessionId: string, path: string) => Promise<Buffer>;
  /** By call and path: the call and its row in the log need the same file. */
  private readonly files = new Map<string, Promise<ImageFile>>();

  constructor(readFile: (sessionId: string, path: string) => Promise<Buffer>) {
    this.readFile = readFile;
  }

  read(sessionId: string, callId: string, path: string): Promise<ImageFile> {
    const key = `${callId}\n${path}`;
    let file = this.files.get(key);
    if (!file) {
      file = this.load(sessionId, path);
      file.catch(() => {}); // whoever needs it is told
      this.files.set(key, file);
      while (this.files.size > 32) this.files.delete(this.files.keys().next().value!);
    }
    return file;
  }

  private async load(sessionId: string, path: string): Promise<ImageFile> {
    const mimeType = TYPES[extname(path).toLowerCase()];
    if (!mimeType) throw new Error(`${path} is not an image that can be shown (${Object.keys(TYPES).join(', ')})`);
    const data = await this.readFile(sessionId, path);
    if (data.length > MAX_BYTES) throw new Error(`${path} has ${(data.length / 1024 / 1024).toFixed(1)} MB, and an image can have ${MAX_BYTES / 1024 / 1024} MB. Make it smaller first, for example as a JPEG.`);
    return { data: data.toString('base64'), mimeType };
  }

  /** The message with the images it shows, or null when it shows none. */
  withImages(message: CreateAgentMessageInput): Promise<CreateAgentMessageInput> | null {
    if (message.direction !== 'output' || !message.content.includes(TOOL)) return null;
    const content = JSON.parse(message.content) as { message?: { content?: Block[] } };
    const shown = blocks(content).flatMap(({ type, name, id, input }) =>
      type === 'tool_use' && name === TOOL && id && Array.isArray(input?.items) ? input.items.flatMap(({ image }) => (image?.path ? [{ id, image, path: image.path }] : [])) : []);
    if (shown.length === 0) return null;
    return (async () => {
      // One that cannot be read is an error of the call, which says so.
      await Promise.all(shown.map(async ({ id, image, path }) => Object.assign(image, await this.read(message.sessionId, id, path).catch(() => ({})))));
      return { ...message, content: JSON.stringify(content) };
    })();
  }
}

function blocks({ message }: { message?: { content?: Block[] } }): Block[] {
  return Array.isArray(message?.content) ? message.content : [];
}
