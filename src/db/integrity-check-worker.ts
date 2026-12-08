/**
 * The worker thread `fullIntegrityCheck` runs: SQLite's full `integrity_check` of one database file, on a read-only
 * connection of its own, so the daemon's event loop keeps serving while it reads every page and index. In WAL mode the
 * check reads one snapshot and never holds a writer back. Self-contained on purpose: it imports only better-sqlite3
 * and Node built-ins, and runs as `.ts` from source and `.js` from an installed generation.
 */
import Database from "better-sqlite3";
import { parentPort, workerData } from "node:worker_threads";

const { file } = workerData as { file: string };
let result: string;
try {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    result = String(db.pragma("integrity_check", { simple: true }));
  } finally {
    db.close();
  }
} catch (error) {
  result = `the check could not run: ${error instanceof Error ? error.message : String(error)}`;
}
parentPort?.postMessage(result === "ok" ? { ok: true } : { ok: false, result: result.slice(0, 160) });
