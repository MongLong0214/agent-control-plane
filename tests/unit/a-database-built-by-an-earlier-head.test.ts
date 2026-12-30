import { afterAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { openDb } from "../../src/db/database.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/** A private state directory, because the loader refuses a world-readable one. */
const stateDir = (): string => {
  const root = join(tempDir("acp-earlier-head-"), "state");
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o700);
  return root;
};

describe("a database whose trigger bodies came from an earlier head", () => {
  it("refuses to open when a load-bearing body was replaced, even with the right name and marker", () => {
    // The invariant check once read a name and a denial-marker substring, so a body gutted around a
    // kept marker read as healthy. A stale body always keeps its marker — that is why the substring
    // could never have caught this.
    const path = join(stateDir(), "state.sqlite");
    openDb(path).close();

    const raw = new DatabaseSync(path);
    raw.exec("DROP TRIGGER actor_target_bindings_no_delete");
    raw.exec(
      `CREATE TRIGGER actor_target_bindings_no_delete BEFORE DELETE ON actor_target_bindings
       WHEN 0 BEGIN SELECT RAISE(ABORT, 'ACTOR_TARGET_BINDING_IMMUTABLE'); END`,
    );
    raw.close();

    expect(() => openDb(path)).toThrowError(
      /load-bearing trigger actor_target_bindings_no_delete does not have the body this schema defines/,
    );
  });
});
