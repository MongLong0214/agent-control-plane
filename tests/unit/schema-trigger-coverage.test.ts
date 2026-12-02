import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Every trigger in schema.sql must have a runtime existence check.
 *
 * A rule-inventory sweep found that 20 of 29 triggers had none. That gap is invisible by
 * construction: nearly every test enters through the application path, which refuses bad writes
 * long before the database layer is reached, so deleting a trigger during a migration rewrite
 * fails nothing at all. The loss surfaces only when someone attempts the raw-SQL bypass the
 * trigger exists to refuse — which is to say, when it is already too late.
 *
 * These reconcile the two lists mechanically rather than by review, because the original list
 * was assembled by hand and drifted for exactly as long as nothing compared it to the schema.
 */
const schema = readFileSync(
  fileURLToPath(new URL("../../src/db/schema.sql", import.meta.url)),
  "utf8",
);

const triggersInSchema = [...schema.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)/g)].map(
  (m) => m[1]!,
);

const freshDatabasePath = (): string => join(tempDir("schema-triggers"), "acp.db");

describe("every schema trigger is load-bearing and checked", () => {

  it("creates every trigger schema.sql declares", () => {
    const path = freshDatabasePath();
    const db = new Db(path);
    db.close();

    const raw = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const live = new Set(
        (
          raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      const absent = triggersInSchema.filter((t) => !live.has(t));
      expect(absent, `declared in schema.sql but never created: ${absent.join(", ")}`).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("refuses to open a database whose load-bearing trigger was dropped", () => {
    // The property under test is that the *check* fires, so this drops one of the twenty that
    // had no existence check. Before REQUIRED_SCHEMA_TRIGGERS, reopening this succeeded.
    const path = freshDatabasePath();
    const db = new Db(path);
    db.close();

    const raw = new Database(path);
    raw.exec("DROP TRIGGER audit_events_append_only");
    raw.close();

    expect(() => new Db(path)).toThrowError(/load-bearing schema invariant/);
  });

});
