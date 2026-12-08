/**
 * Invariant: once a database has opened, its on-disk schema version is this build's `SCHEMA_VERSION`; a database at any
 * other version is refused and left unchanged.
 *
 * Proof: `Db.applySchema` (src/db/database.ts:584) bootstraps an empty file to `SCHEMA_VERSION`, accepts only
 * `SCHEMA_VERSION` after its checks, refuses a newer version, a populated version-0 file and anything below
 * `OLDEST_SUPPORTED_SCHEMA_VERSION`, and otherwise migrates only along the registered chain to `SCHEMA_VERSION`. The test
 * is exhaustive over the version classes: empty, populated 0, below the oldest supported, each supported version, newer.
 * The `user_version` write the diagnostic `Db.raw.pragma` admits (database.ts:551) is used only by tests; no product
 * path writes it, so nothing moves the version of an open database.
 */
import Database from "better-sqlite3";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Db, SCHEMA_VERSION } from "../../src/db/database.ts";
import { OLDEST_SUPPORTED_SCHEMA_VERSION } from "../../src/db/migrations.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const statePath = (): string => {
  const root = join(tempDir("acp-invariant-schema-version-"), "state");
  mkdirSync(root);
  chmodSync(root, 0o700);
  return join(root, "state.sqlite");
};

const versionOf = (path: string): number => {
  const raw = new Database(path, { readonly: true });
  try {
    return Number(raw.pragma("user_version", { simple: true }));
  } finally {
    raw.close();
  }
};

/** Opens `path` with the build's Db; true when it opened. */
const opens = (path: string): boolean => {
  try {
    new Db(path).close();
    return true;
  } catch {
    return false;
  }
};

describe("an open database is at the build's schema version", () => {
  it("opens an empty file at SCHEMA_VERSION", () => {
    const path = statePath();
    expect(opens(path)).toBe(true);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
  });

  it("opens a populated file only at a supported version, ending at SCHEMA_VERSION, and leaves any other unchanged", () => {
    const supported = Array.from({ length: SCHEMA_VERSION - OLDEST_SUPPORTED_SCHEMA_VERSION + 1 }, (_, i) => OLDEST_SUPPORTED_SCHEMA_VERSION + i);
    const versions = [0, 1, OLDEST_SUPPORTED_SCHEMA_VERSION - 1, ...supported, SCHEMA_VERSION + 1, SCHEMA_VERSION + 50];
    for (const version of versions) {
      const path = statePath();
      new Db(path).close();
      const raw = new Database(path);
      raw.pragma(`user_version = ${version}`);
      raw.close();
      const opened = opens(path);
      // Only SCHEMA_VERSION itself opens without a migration approval; an older supported one needs an approved chain.
      expect(opened, `user_version ${version}`).toBe(version === SCHEMA_VERSION);
      expect(versionOf(path), `user_version ${version}`).toBe(opened ? SCHEMA_VERSION : version);
    }
  });
});
