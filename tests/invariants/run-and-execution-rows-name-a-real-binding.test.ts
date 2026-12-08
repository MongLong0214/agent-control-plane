/**
 * Invariant: a run's owner pin always names one real binding row (role key, generation, session, incarnation), and a
 * task execution is only ever opened for a session that, at that moment, serves the task's ACTIVE WORKER binding.
 *
 * Proof: the run's composite foreign key onto `assignments_owner_tuple` (src/db/schema.sql:595, deferred to commit)
 * refuses a pin that names no binding and the removal of a binding a pin names, and the binding's tuple cannot change
 * (`assignments_generation_immutable`, :485); `task_executions_worker_binding_required` (:897) refuses an execution
 * whose worker session is not the live runtime of the task's ACTIVE WORKER binding. Both hold for any writer; the test
 * drives each with raw SQL.
 */
import { afterAll, describe, expect, it } from "vitest";

import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { cleanupTempDirs, makeCore, seedRun, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

describe("run and execution rows name a real binding", () => {
  it("refuses an owner pin that names no binding, and removing the binding a pin names", () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: tempDir("acp-invariant-owner-pin-"), claim: false });
    const now = core.clock.nowIso();
    expect(() => core.db.run(
      `INSERT INTO runs (run_id, project_id, kind, execution_mode, priority, state, goal, contract_digest, owner_session_id,
                         owner_binding_generation, owner_session_incarnation, owner_role_key, created_at)
       VALUES ('run_unpinned', ?, 'STANDARD_WORK', 'STANDARD', 'NORMAL', 'ACTIVE', 'g', 'sha256:c', ?, 2, 'inc-1', ?, ?)`,
      [seeded.projectId, seeded.sessionId, seeded.roleKey, now],
    )).toThrow(/FOREIGN KEY|foreign-key authority tuple is invalid/);
    expect(() => core.db.run(`DELETE FROM assignments WHERE role_key = ?`, [seeded.roleKey])).toThrow(/FOREIGN KEY|foreign-key authority tuple is invalid/);
    core.db.close();
  });

  it("opens an execution only for the live runtime of the task's ACTIVE WORKER binding", () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: tempDir("acp-invariant-worker-"), claim: false });
    const now = core.clock.nowIso();
    core.db.run(
      `INSERT INTO tasks (task_id, run_id, title, category, state, spec_json, created_at, updated_at)
       VALUES ('tsk_invariant', ?, 't', 'implementation', 'READY', '{}', ?, ?)`, [seeded.runId, now, now],
    );
    const open = (attempt: number, sessionId: string) => () => core.db.run(
      `INSERT INTO task_executions (execution_id, run_id, task_id, attempt, owner_binding_generation, worker_session_id,
                                    provider, model, started_at, status)
       VALUES (?, ?, 'tsk_invariant', ?, 1, ?, 'scripted', 'test', ?, 'RUNNING')`,
      [`tsk_invariant#${attempt}`, seeded.runId, attempt, sessionId, now],
    );
    const worker = core.sessions.create({ provider: "scripted", model: "test" });
    expect(core.sessions.transition(worker.sessionId, SessionLifecycle.READY, "invariant").allowed).toBe(true);
    // Not the run owner's session, and not a READY session with no WORKER binding.
    expect(open(1, seeded.sessionId)).toThrow(/TASK_EXECUTION_WORKER_BINDING_REQUIRED/);
    expect(open(1, worker.sessionId)).toThrow(/TASK_EXECUTION_WORKER_BINDING_REQUIRED/);
    const bound = core.bindings.bind({ role: Role.WORKER, sessionId: worker.sessionId, taskId: "tsk_invariant" });
    if (!bound.allowed) throw new Error(bound.message);
    expect(open(1, worker.sessionId)).not.toThrow();
    // Once the binding is revoked, the same session opens nothing more.
    expect(core.bindings.revoke(bound.value.roleKey, "invariant").allowed).toBe(true);
    expect(open(2, worker.sessionId)).toThrow(/TASK_EXECUTION_WORKER_BINDING_REQUIRED/);
    core.db.close();
  });
});
