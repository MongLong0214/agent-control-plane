import type BetterSqlite3 from "better-sqlite3";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * ACP's database, opened to be read by a process that is not the daemon.
 *
 * With no daemon the database stands without its -wal and -shm files. A read-only connection would make them and leave
 * them, and the next offline step refuses a database that has them; a writable one removes them when it closes.
 * `query_only` keeps the writable connection from changing any data.
 */
export const openForReading = (path: string): BetterSqlite3.Database => {
  // Loaded here, so a command that never reads the database does not load the native module.
  const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
  const db = new Database(path, { readonly: existsSync(`${path}-wal`), fileMustExist: true });
  db.pragma("query_only = ON");
  return db;
};
