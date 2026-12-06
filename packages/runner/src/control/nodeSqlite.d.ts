// Minimal types for Node 24's built-in `node:sqlite`. The repo's @types/node is
// 20.x, which predates the module. Delete this file once @types/node >= 22.5
// is in use (its declaration would collide with this one).
declare module 'node:sqlite' {
  type SQLValue = null | number | bigint | string | Uint8Array;
  interface RunResult {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  }
  class StatementSync {
    run(...params: SQLValue[]): RunResult;
    get(...params: SQLValue[]): Record<string, SQLValue> | undefined;
    all(...params: SQLValue[]): Record<string, SQLValue>[];
  }
  class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
