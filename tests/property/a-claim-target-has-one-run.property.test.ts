/**
 * Property: whatever runs acquire, release, hand over and let lapse, a repository's worktree, branch or declared path is
 * held by at most one run; a refused acquisition or release changes nothing; an acquisition whose targets nobody else
 * holds is not refused; a worktree passes from a run's claim to its next one only when nothing of the run can still write
 * it, and then exactly the rows acquired with the earlier claim are released; an approved run's owner may take back only
 * the branch its candidate merges; and nothing but a typed refusal ever comes out of the registry.
 *
 * Bugs this property covers:
 * - ff498b60 a run's next task inherits the checkout claim once no writer of the previous execution can remain
 * - be18227b an unconfirmed process group still holds the checkout; a hand-over releases only its own acquisition (S2-R1)
 * - 44c27778 claim membership is proven from the rows, so a hand-over never releases a same-millisecond neighbour (S2-R2)
 * - 8dfab2f5 a CEO_APPROVED run's owner can recover the claim on the branch its candidate merges (#1414)
 * - a run re-claiming a target it already holds is refused as that, never thrown as "claimed by another holder"
 */
import { realpathSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { ClaimRegistry, type ClaimRequest } from "../../src/claims/claim-registry.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { newAssignmentId, newRepositoryId, newRunId, newSessionId } from "../../src/core/ids.ts";
import { cleanupTempDirs, makeCore, tempDir } from "../helpers/fixtures.ts";
import { forAll, type Random } from "./random.ts";

afterAll(cleanupTempDirs);

interface Row {
  claim_id: string;
  run_id: string;
  branch: string | null;
  worktree_id: string | null;
  declared_path: string | null;
  status: string;
}

const PATHS = ["a.ts", "src/b.ts", "./a.ts", "src//b.ts", "src/c/../b.ts", "docs/x.md", "../escape.ts", "/abs.ts", ""];
const normalized = (path: string): string | null => {
  if (path === "" || path.startsWith("/")) return null;
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(segment);
  }
  return out.length > 0 ? out.join("/") : null;
};

const seed = (core: ReturnType<typeof makeCore>, checkout: string, runs: number) => {
  const { db, clock } = core;
  const now = clock.nowIso();
  const projectId = "prj_claims";
  const identity = "github:acme/claims";
  const roleKey = `PRIMARY_CTO:${projectId}`;
  const sessionId = newSessionId();
  const repositoryId = newRepositoryId();
  db.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, 'claims', ?)`, [projectId, now]);
  db.run(
    `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at)
     VALUES (?, ?, ?, ?, 'primary', ?)`,
    [repositoryId, identity, checkout, projectId, now],
  );
  db.run(
    `INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at)
     VALUES (?, 'inc-1', 'claude', 'opus', 'READY', ?, ?)`,
    [sessionId, now, now],
  );
  const actorId = `actor:${newAssignmentId()}`;
  db.run(
    `INSERT INTO conversational_actors (actor_id, kind, current_session_id, current_session_incarnation, created_at)
     VALUES (?, 'PRIMARY_CTO', ?, 'inc-1', ?)`,
    [actorId, sessionId, now],
  );
  db.run(
    `INSERT INTO assignments (assignment_id, role_key, role, project_id, run_id, actor_id, session_id, session_incarnation,
                              binding_generation, mode, status, created_at)
     VALUES (?, ?, 'PRIMARY_CTO', ?, NULL, ?, ?, 'inc-1', 1, 'PREFERRED', 'ACTIVE', ?)`,
    [newAssignmentId(), roleKey, projectId, actorId, sessionId, now],
  );
  const ids: { runId: string; state: string }[] = [];
  for (let i = 0; i < runs; i += 1) {
    const runId = newRunId();
    // The last run is approved: its candidate merges `merge-me`.
    const state = i === runs - 1 ? "CEO_APPROVED" : "ACTIVE";
    db.run(
      `INSERT INTO runs (run_id, project_id, kind, execution_mode, priority, state, goal, contract_digest, owner_session_id,
                         owner_binding_generation, owner_session_incarnation, owner_role_key, created_at)
       VALUES (?, ?, 'STANDARD_WORK', 'STANDARD', 'NORMAL', ?, 'claims', 'sha256:contract', ?, 1, 'inc-1', ?, ?)`,
      [runId, projectId, state, sessionId, roleKey, now],
    );
    db.run(`INSERT INTO run_repositories (run_id, repository_id, repository_role, base_branch) VALUES (?, ?, 'primary', 'dev')`, [runId, repositoryId]);
    ids.push({ runId, state });
  }
  return { identity, roleKey, sessionId, runs: ids };
};

describe("a claim target belongs to one run at a time", () => {
  it("keeps every target exclusive, refuses without effect, and hands a worktree over only with its own acquisition", async () => {
    await forAll(20, (rng: Random) => {
      const core = makeCore();
      const checkout = realpathSync(tempDir("acp-claims-"));
      const world = seed(core, checkout, 3);
      const writers = new Set<string>();
      const registry = new ClaimRegistry(core.db, core.clock, core.audit, core.bindings, {
        checkoutWriter: (runId) => (writers.has(runId) ? { reason: "a turn of the run may still write", evidence: { runId } } : null),
        candidateBranches: (runId) => new Map(world.runs.find((run) => run.runId === runId)?.state === "CEO_APPROVED"
          ? [[world.identity, ["merge-me"]]] : []),
      });
      const rows = (): Row[] =>
        core.db.all<Row>(`SELECT claim_id, run_id, branch, worktree_id, declared_path, status FROM resource_claims ORDER BY claim_id`);
      const held = (): Row[] => rows().filter((row) => row.status === "HELD");
      const targetOf = (row: Row): string =>
        row.worktree_id !== null ? `w:${row.worktree_id}` : row.branch !== null ? `b:${row.branch}` : `p:${row.declared_path}`;

      for (let step = 0; step < 30; step += 1) {
        const op = rng.int(0, 9);
        const run = rng.pick(world.runs);
        // Every operation starts by letting overdue leases lapse; doing it first makes "changes nothing" exact.
        registry.expireOverdue();
        const before = rows();
        if (op < 6) {
          const request: ClaimRequest = {
            runId: run.runId,
            ownerSessionId: world.sessionId,
            ownerBindingGeneration: 1,
            ownerRoleKey: world.roleKey,
            repositoryIdentity: world.identity,
            ...(rng.bool(0.4) ? { worktreeId: rng.bool(0.9) ? checkout : `${checkout}/elsewhere` } : {}),
            ...(rng.bool(0.4) ? { branch: rng.pick(["b1", "b2", "merge-me"]) } : {}),
            ...(rng.bool(0.5) ? { declaredPaths: Array.from({ length: rng.int(1, 3) }, () => rng.pick(PATHS)) } : {}),
            ...(rng.bool(0.3) ? { ttlMs: rng.int(1, 5) * 60_000 } : {}),
          };
          if (rng.bool(0.3)) writers.add(run.runId);
          else if (rng.bool(0.5)) writers.delete(run.runId);
          const heldBefore = held();
          // Answered, never thrown: a run re-claiming a target it holds is refused by the registry before the unique
          // indexes (the database's own backstop) are reached.
          const decision = registry.acquire(request);
          const after = rows();
          if (!decision.allowed) expect(after, `refused ${decision.reasonCode} changed rows`).toEqual(before);

          // What the request asks for, read independently of the registry.
          const paths = (request.declaredPaths ?? []).map(normalized);
          const wanted = [
            ...(request.worktreeId !== undefined ? [`w:${request.worktreeId}`] : []),
            ...(request.branch !== undefined ? [`b:${request.branch}`] : []),
            ...new Set(paths.filter((p): p is string => p !== null).map((p) => `p:${p}`)),
          ];
          const valid = wanted.length > 0 && !paths.includes(null) && (request.worktreeId === undefined || request.worktreeId === checkout);
          const approvedOk = run.state === "ACTIVE" ||
            (request.branch === "merge-me" && request.worktreeId === undefined && (request.declaredPaths ?? []).length === 0);
          const takenByOther = heldBefore.some((row) => row.run_id !== run.runId && wanted.includes(targetOf(row)));
          const ownEarlier = heldBefore.find((row) => row.run_id === run.runId && row.worktree_id !== null);
          // The run's own held rows on a wanted target that stay held: all of them but the hand-over's own acquisition.
          const handedOver = request.worktreeId !== undefined && ownEarlier !== undefined ? ownEarlier.claim_id.split(".")[0]! : null;
          const ownHeld = heldBefore.filter((row) => row.run_id === run.runId && row.worktree_id === null &&
            wanted.includes(targetOf(row)) && !(handedOver !== null && row.claim_id.startsWith(`${handedOver}.`)));
          const writerBlocks = request.worktreeId !== undefined && ownEarlier !== undefined && writers.has(run.runId);
          const conflicts = [ReasonCode.CLAIM_WORKTREE_CONFLICT, ReasonCode.CLAIM_BRANCH_CONFLICT, ReasonCode.CLAIM_PATH_CONFLICT];

          if (!valid || !approvedOk || takenByOther || writerBlocks) {
            expect(decision.allowed, `${JSON.stringify(request)} must be refused`).toBe(false);
            if (takenByOther && valid && approvedOk && !writerBlocks) expect(conflicts).toContain(decision.reasonCode);
          } else if (ownHeld.length > 0) {
            // A re-claim of what the run holds is refused as that, naming the run's own claim, never as another holder's.
            expect(decision.allowed, `${JSON.stringify(request)} re-claims what the run holds`).toBe(false);
            if (!decision.allowed) {
              expect(conflicts).toContain(decision.reasonCode);
              expect(decision.message).toMatch(/already held by this run's claim/);
              expect(decision.evidence["heldByRun"]).toBe(run.runId);
              expect(ownHeld.map((row) => row.claim_id)).toContain(decision.evidence["claimId"]);
            }
          } else {
            expect(decision.allowed, `${JSON.stringify(request)} refused with ${decision.reasonCode}: ${decision.allowed ? "" : decision.message}`).toBe(true);
          }
          if (decision.allowed) {
            const released = after.filter((row) => row.status === "RELEASED" && before.find((b) => b.claim_id === row.claim_id)?.status === "HELD");
            if (ownEarlier !== undefined && request.worktreeId !== undefined) {
              // Exactly the earlier worktree claim's own acquisition is released, all of it.
              const acquisition = ownEarlier.claim_id.split(".")[0]!;
              expect(released.map((row) => row.claim_id).sort()).toEqual(
                heldBefore.filter((row) => row.claim_id.startsWith(`${acquisition}.`)).map((row) => row.claim_id).sort());
            } else {
              expect(released, "an acquisition without a hand-over releases nothing").toEqual([]);
            }
          }
        } else if (op < 8) {
          const target = rng.bool(0.8) ? before.filter((row) => row.status === "HELD") : before;
          if (target.length === 0) continue;
          const row = rng.pick(target);
          const runId = rng.bool(0.7) ? row.run_id : run.runId;
          const decision = registry.release(row.claim_id, runId, { keepMergedBranch: rng.bool(0.5) });
          const after = rows();
          if (!decision.allowed) {
            expect(after, `refused release ${decision.reasonCode} changed rows`).toEqual(before);
            if (runId !== row.run_id) expect(decision.reasonCode).toBe(ReasonCode.WRITE_TARGET_OUTSIDE_RUN_SCOPE);
          } else {
            expect(runId).toBe(row.run_id);
            const changed = after.filter((r) => before.find((b) => b.claim_id === r.claim_id)?.status !== r.status && r.status === "RELEASED");
            expect(changed.map((r) => r.claim_id)).toEqual([row.claim_id]);
          }
        } else {
          core.clock.advance(rng.pick([0, 0, 1, 30_000, 3 * 60_000, 3 * 60 * 60_000]));
        }

        // Exclusivity, always: no target is held by two runs.
        const owners = new Map<string, string>();
        for (const row of held()) {
          const key = targetOf(row);
          const other = owners.get(key);
          expect(other === undefined || other === row.run_id, `${key} held by ${other} and ${row.run_id}`).toBe(true);
          owners.set(key, row.run_id);
        }
      }
      core.db.close();
    });
  });
});
