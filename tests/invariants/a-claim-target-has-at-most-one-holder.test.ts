/**
 * Invariant: a repository's branch, worktree or declared path is HELD by at most one resource claim at a time.
 *
 * Proof: the partial unique indexes `claims_unique_worktree`, `claims_unique_branch` and `claims_unique_path`
 * (src/db/schema.sql:2132, :2136, :2140) refuse a second HELD row on the same target for any writer, by INSERT or by
 * renewing an EXPIRED row (the finalizer's `GitHubKernel.assertClaim` renewal relies on exactly this). The test is
 * exhaustive over target kind × the first row's status × the second row's status, by insert and by renewal.
 *
 * Scope: the indexes key on `repository_identity` as written. A claim keeps the name it was acquired under, so after a
 * rename the same target could in principle be HELD under two names; that is unreachable, because a rename is refused
 * while any run of the repository is unfinished or any claim of it is HELD (`RepositoryRename.busy`,
 * src/registry/repository-rename.ts:488), a run's claims are released in the transaction that ends it, and new
 * acquisitions check every name the repository held (`ClaimRegistry.findConflict`).
 */
import { afterAll, describe, expect, it } from "vitest";

import { cleanupTempDirs, makeCore, seedRun, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const STATUSES = ["HELD", "RELEASED", "EXPIRED"] as const;
const TARGETS = {
  branch: ["branch", "task/one"],
  worktree: ["worktree_id", "/checkouts/one"],
  path: ["declared_path", "src/app.js"],
} as const;

describe("a claim target has at most one holder", () => {
  it("refuses a second HELD claim on a target, by insert or by renewal, and nothing else", () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: tempDir("acp-invariant-claims-"), claim: false });
    let id = 0;
    const insert = (column: string, value: string, status: string, identity = "github:acme/fixture"): string => {
      const claimId = `clm_invariant_${++id}`;
      core.db.run(
        `INSERT INTO resource_claims (claim_id, repository_identity, ${column}, run_id, owner_session_id,
                                      owner_binding_generation, acquired_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [claimId, identity, value, seeded.runId, seeded.sessionId, core.clock.nowIso(), core.clock.nowIso(), status],
      );
      return claimId;
    };
    const attempt = (write: () => unknown): boolean => {
      try {
        core.db.tx(() => {
          write();
          throw new Error("rollback");
        });
      } catch (error) {
        if ((error as Error).message === "rollback") return true;
        expect((error as Error).message).toMatch(/already claimed by another holder/);
        return false;
      }
      return true;
    };
    const mismatches: string[] = [];
    for (const [target, [column, value]] of Object.entries(TARGETS)) {
      for (const first of STATUSES) for (const second of STATUSES) {
        const admitted = attempt(() => { insert(column, value, first); insert(column, value, second); });
        if (admitted !== !(first === "HELD" && second === "HELD")) mismatches.push(`${target} insert ${first} + ${second}`);
      }
      for (const first of STATUSES) {
        const renewed = attempt(() => {
          insert(column, value, first);
          const lapsed = insert(column, value, "EXPIRED");
          core.db.run(`UPDATE resource_claims SET status = 'HELD' WHERE claim_id = ?`, [lapsed]);
        });
        if (renewed !== (first !== "HELD")) mismatches.push(`${target} renewal beside ${first}`);
      }
      // Another repository's target of the same name is a different target.
      expect(attempt(() => { insert(column, value, "HELD"); insert(column, value, "HELD", "github:acme/other"); })).toBe(true);
    }
    expect(mismatches).toEqual([]);
    core.db.close();
  });
});
