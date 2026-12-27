// Whether the CLI's turn is over, or waits for its client, read from its stdout (stream-json, one message per line).
// It is for processes nobody is attached to: the desktop decides this for its own.
//
// A turn is over after `result`, until something of a new turn appears, and only while no
// background task runs, since a task that ends starts a turn by itself. Whatever cannot be
// read counts as work, so a doubt never makes a running process look finished.

/**
 * Most lines, and the long ones, start with their type: that much of them is enough. The
 * others are parsed whole: `system`, and those with the type further on, as `result` has it.
 */
const HEAD_BYTES = 64;
const MAX_PARSED_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;
const HEAD = /^\{"type":"([a-z_]+)"/;
/** Come between turns too, and say nothing about whether one runs. */
const NEUTRAL_TYPES = new Set(['keep_alive', 'rate_limit_event', 'prompt_suggestion', 'control_response', 'control_cancel_request']);

export class TurnWatch {
  private ended = false;
  private asked = false;
  private readonly tasks = new Set<string>();
  private line: Buffer[] = [];
  private lineBytes = 0;

  /** The turn that ran is over, and nothing is left that could start another. */
  get over(): boolean {
    return this.ended && this.tasks.size === 0;
  }

  /**
   * It asked its client something and nothing came back. Only for certain once the client is gone:
   * of two questions at once, the answer to one counts for both.
   */
  get waiting(): boolean {
    return this.asked;
  }

  output(chunk: Buffer): void {
    let from = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, from)) {
      this.keep(chunk.subarray(from, nl));
      this.read(Buffer.concat(this.line));
      this.line = [];
      this.lineBytes = 0;
      from = nl + 1;
    }
    this.keep(chunk.subarray(from));
  }

  /** What the client wrote may be a prompt, or the answer. */
  input(chunk: Buffer): void {
    this.asked = false;
    if (chunk.includes('"type":"user"')) this.ended = false;
  }

  private keep(piece: Buffer): void {
    let rest = piece;
    if (this.lineBytes < HEAD_BYTES) rest = this.add(piece, HEAD_BYTES);
    if (rest.length === 0) return;
    // The head may have come in pieces.
    if (this.line[0].length < HEAD_BYTES) this.line = [Buffer.concat(this.line)];
    const type = headType(this.line[0]);
    if (type === undefined || type === 'system') this.add(rest, MAX_PARSED_BYTES);
  }

  /** Up to `limit` bytes of the line; returns what is over that. */
  private add(piece: Buffer, limit: number): Buffer {
    const take = piece.subarray(0, Math.max(0, limit - this.lineBytes));
    if (take.length > 0) this.line.push(Buffer.from(take));
    this.lineBytes += take.length;
    return piece.subarray(take.length);
  }

  private read(line: Buffer): void {
    if (line.length === 0) return;
    let type = headType(line);
    let msg: Message = {};
    if (type === undefined || type === 'system') {
      try {
        msg = JSON.parse(line.toString('utf8')) ?? {};
      } catch {
        // not a message, or a longer one than is kept
      }
      type = typeof msg.type === 'string' ? msg.type : undefined;
    }
    if (type === 'control_request') this.asked = true;
    else if (type === 'control_cancel_request') this.asked = false;
    if (type === 'result') this.ended = true;
    else if (type === 'system') this.system(msg);
    else if (type === undefined || !NEUTRAL_TYPES.has(type)) this.ended = false;
  }

  private system(msg: Message): void {
    if (msg.subtype === 'init') this.ended = false;
    else if (msg.subtype === 'session_state_changed') this.ended = msg.state === 'idle';
    else if (msg.subtype === 'task_started') this.tasks.add(String(msg.task_id));
    else if (msg.subtype === 'task_notification') this.tasks.delete(String(msg.task_id));
    else if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
      this.tasks.clear();
      for (const task of msg.tasks) this.tasks.add(String(task?.task_id));
    }
  }
}

interface Message {
  type?: unknown;
  subtype?: unknown;
  state?: unknown;
  task_id?: unknown;
  tasks?: { task_id?: unknown }[];
}

function headType(line: Buffer | undefined): string | undefined {
  return line && HEAD.exec(line.toString('utf8', 0, HEAD_BYTES))?.[1];
}
