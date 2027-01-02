import Database from "better-sqlite3";

import { openForReading } from "../db/open-for-reading.ts";
import { ExamError } from "./proc.ts";

/**
 * `harness_log` (docs/prd/FLOW_ENGINE_PRD.md §11): every candidate the exam measured, kept or not, with its problem, change,
 * prediction and observed scores, so that the next proposal reads what was tried. A candidate's row is written when its run
 * starts and finished when the verdict is in, one row per run whatever stops in between.
 */

export interface HarnessLogEntry {
  id: number;
  at: string;
  problem: string;
  change: string;
  predicted: string;
  observed: unknown;
  kept: boolean | null;
  run: string | null;
}

interface Row {
  id: number;
  at: string;
  problem: string;
  change: string;
  predicted: string;
  observed: string | null;
  kept: number | null;
  run: string | null;
}

export class HarnessLog {
  readonly #db: Database.Database;

  constructor(path: string, { readonly = false }: { readonly?: boolean } = {}) {
    try {
      this.#db = readonly ? openForReading(path) : new Database(path, { fileMustExist: true });
    } catch (error) {
      throw new ExamError(`the database ${path} cannot be opened: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#db.pragma("busy_timeout = 10000");
    const table = this.#db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'harness_log'").get();
    if (table === undefined) {
      this.#db.close();
      throw new ExamError(`the database ${path} has no harness_log yet: start the daemon of this version once`);
    }
  }

  begin(run: string, entry: { problem: string; change: string; predicted: string }, at: string): void {
    this.#db.prepare(`INSERT INTO harness_log (at, problem, change, predicted, run) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(run) DO NOTHING`).run(at, entry.problem, entry.change, entry.predicted, run);
  }

  finish(run: string, observed: unknown, kept: boolean | null): void {
    this.#db.prepare("UPDATE harness_log SET observed = ?, kept = ? WHERE run = ?")
      .run(JSON.stringify(observed), kept === null ? null : kept ? 1 : 0, run);
  }

  list(): HarnessLogEntry[] {
    return (this.#db.prepare("SELECT id, at, problem, change, predicted, observed, kept, run FROM harness_log ORDER BY id").all() as Row[])
      .map((row) => ({
        ...row,
        observed: row.observed === null ? null : JSON.parse(row.observed) as unknown,
        kept: row.kept === null ? null : row.kept === 1,
      }));
  }

  close(): void {
    this.#db.close();
  }
}
