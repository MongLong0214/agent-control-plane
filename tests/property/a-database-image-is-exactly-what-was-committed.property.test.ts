/**
 * Property: the database ACP judges and opens is exactly a committed, intact state. A private snapshot of the live file
 * reads what was committed, WAL frames not yet checkpointed included and a crashed writer's half-written pages rolled back,
 * and leaves the live files byte for byte as they were; and a database whose index disagrees with its table is never opened.
 *
 * Bugs this property covers:
 * - 76144e9f the daemon judges its start from an on-disk snapshot of the database, WAL included
 * - d96afaf6 the private copy recovers a hot rollback journal instead of reading a crashed writer's pages
 * - ac743cfe the daemon start opens its database with the full integrity_check again (#1565)
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { withDatabaseSnapshot } from "../../src/db/database-snapshot.ts";
import { Db } from "../../src/db/database.ts";
import { fullIntegrityCheck } from "../../src/db/full-integrity-check.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { forAll, type Random } from "./random.ts";

afterAll(cleanupTempDirs);

const bytesOf = (path: string): string | null =>
  existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;

const liveFiles = (path: string): Record<string, string | null> =>
  Object.fromEntries(["", "-wal", "-journal", "-shm"].map((suffix) => [suffix, bytesOf(`${path}${suffix}`)]));

/** Random committed changes to `t`, applied to the database and to the model in the same order. */
const commitSome = (rng: Random, raw: Database.Database, model: Map<number, string>, count: number): void => {
  for (let i = 0; i < count; i += 1) {
    raw.transaction(() => {
      for (let j = 0; j < rng.int(1, 20); j += 1) {
        const key = rng.int(1, 300);
        if (rng.bool(0.2) && model.has(key)) {
          raw.prepare("DELETE FROM t WHERE k = ?").run(key);
          model.delete(key);
        } else {
          const value = `v${rng.int(0, 1e9)}`.repeat(rng.int(1, 40));
          raw.prepare("INSERT INTO t (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(key, value);
          model.set(key, value);
        }
      }
    })();
  }
};

describe("a database image is exactly what was committed", () => {
  it("a private snapshot reads the committed state, WAL and hot journal included, and leaves the live files alone", async () => {
    await forAll(16, (rng) => {
      const path = join(tempDir("acp-snapshot-property-"), "live.sqlite");
      const raw = new Database(path);
      const wal = rng.bool();
      raw.pragma(`journal_mode = ${wal ? "WAL" : "DELETE"}`);
      if (wal) raw.pragma("wal_autocheckpoint = 0");
      raw.exec("CREATE TABLE t (k INTEGER PRIMARY KEY, v TEXT NOT NULL)");
      const model = new Map<number, string>();
      commitSome(rng, raw, model, rng.int(1, 6));
      if (wal && rng.bool(0.3)) raw.pragma("wal_checkpoint(PASSIVE)");
      commitSome(rng, raw, model, rng.int(0, 4));
      // A writer that dies mid-transaction: with a tiny cache its uncommitted pages spill to the file (or the WAL).
      const crashed = rng.bool(0.6);
      if (crashed) {
        raw.pragma("cache_size = 2");
        raw.exec("BEGIN IMMEDIATE");
        for (let i = 0; i < rng.int(50, 400); i += 1) {
          raw.prepare("INSERT INTO t (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
            .run(rng.int(1, 600), "uncommitted".repeat(rng.int(1, 60)));
        }
      }
      const before = liveFiles(path);
      const read = withDatabaseSnapshot(path, (copy) => copy.prepare("SELECT k, v FROM t ORDER BY k").all() as { k: number; v: string }[]);
      expect(liveFiles(path), "the snapshot changed a live file").toEqual(before);
      expect(read, `wal=${wal} crashed=${crashed}`).toEqual([...model.entries()].sort(([a], [b]) => a - b).map(([k, v]) => ({ k, v })));
      if (crashed) raw.exec("ROLLBACK");
      raw.close();
    });
  });

  it("a database whose index disagrees with its table is never opened", async () => {
    await forAll(6, async (rng) => {
      const path = join(tempDir("acp-integrity-property-"), "state.sqlite");
      const db = new Db(path);
      for (let i = 0; i < rng.int(3, 60); i += 1) {
        db.run(
          `INSERT INTO audit_events (at, kind, run_id, evidence_json) VALUES (?, ?, ?, '{}')`,
          [`2026-12-0${rng.int(1, 9)}T00:00:00.000Z`, rng.pick(["A_KIND", "B_KIND", "C_KIND"]), `run_${rng.int(1, 5)}`],
        );
      }
      db.close();
      // The index's definition is rewritten under it, so its entries no longer match the rows it claims to index.
      const raw = new Database(path);
      raw.unsafeMode(true);
      raw.pragma("writable_schema = ON");
      const target = rng.pick([
        ["audit_kind", "CREATE INDEX audit_kind ON audit_events(at, kind)"],
        ["audit_kind", "CREATE INDEX audit_kind ON audit_events(kind, run_id)"],
        ["audit_run", "CREATE INDEX audit_run ON audit_events(kind, at)"],
      ] as const);
      raw.prepare("UPDATE sqlite_master SET sql = ? WHERE type = 'index' AND name = ?").run(target[1], target[0]);
      raw.pragma("writable_schema = OFF");
      raw.close();
      const quick = new Database(path, { readonly: true });
      expect(quick.pragma("quick_check", { simple: true }), "the damage is one quick_check cannot see").toBe("ok");
      quick.close();

      expect(() => new Db(path), `${target[0]} rewritten`).toThrowError(/integrity/i);
      expect((await fullIntegrityCheck(path)).ok).toBe(false);
      expect(statSync(path).size).toBeGreaterThan(0);
    });
  });
});
