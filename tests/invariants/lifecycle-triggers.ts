import Database from "better-sqlite3";

import type { Lifecycle } from "../../src/domain/lifecycles.ts";

/**
 * Installs, on the database file at `path`, a trigger per lifecycle that aborts any UPDATE moving the column along an
 * edge its table does not list. The control plane's own connection sees them on its next statement, so every write a
 * model check drives through the real modules is held to the tables in `src/domain/lifecycles.ts`, whoever wrote it.
 */
export const enforceLifecycles = (path: string, lifecycles: ReadonlyArray<Lifecycle<string>>): void => {
  const raw = new Database(path);
  try {
    for (const { table, column, moves } of lifecycles) {
      const quote = (state: string) => `'${state.replace(/'/g, "''")}'`;
      const legal = Object.entries(moves as Record<string, readonly string[]>)
        .filter(([, targets]) => targets.length > 0)
        .map(([from, targets]) => `(OLD.${column} = ${quote(from)} AND NEW.${column} IN (${targets.map(quote).join(", ")}))`);
      raw.exec(`CREATE TRIGGER IF NOT EXISTS invariant_${table}_${column}_edges
        BEFORE UPDATE OF ${column} ON ${table}
        WHEN NEW.${column} <> OLD.${column} AND NOT (${legal.join(" OR ") || "0"})
        BEGIN SELECT RAISE(ABORT, 'INVARIANT_LIFECYCLE_EDGE ${table}.${column}'); END`);
    }
  } finally {
    raw.close();
  }
};
