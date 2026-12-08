/**
 * Invariant: no task joins a run once its work is sealed — from READY_FOR_CEO_REVIEW on, while it waits on a human, and
 * after it ends; a task joins only a QUEUED, ACTIVE, BLOCKED or REVISION_REQUIRED run.
 *
 * Proof: `tasks_run_work_sealed` (src/db/schema.sql:819) refuses the insert for any writer. The test is exhaustive over
 * every run state.
 */
import { afterAll, describe, expect, it } from "vitest";

import { RunState } from "../../src/domain/types.ts";
import { cleanupTempDirs, makeCore } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const OPEN = new Set<string>([RunState.QUEUED, RunState.ACTIVE, RunState.BLOCKED, RunState.REVISION_REQUIRED]);

describe("a sealed run admits no task", () => {
  it("admits a task into a run exactly in the open states", () => {
    const core = makeCore();
    const now = core.clock.nowIso();
    const mismatches: string[] = [];
    for (const state of Object.values(RunState)) {
      const runId = `run_${state.toLowerCase()}`;
      core.db.run(`INSERT INTO runs (run_id, kind, execution_mode, priority, state, goal, contract_digest, created_at)
        VALUES (?, 'STANDARD_WORK', 'STANDARD', 'NORMAL', ?, 'g', 'sha256:c', ?)`, [runId, state, now]);
      let admitted = true;
      try {
        core.db.run(`INSERT INTO tasks (task_id, run_id, title, category, state, spec_json, created_at, updated_at)
          VALUES (?, ?, 't', 'implementation', 'PENDING', '{}', ?, ?)`, [`tsk_${runId}`, runId, now, now]);
      } catch (error) {
        expect((error as Error).message, state).toMatch(/TASK_INSERT_RUN_SEALED|sealed/i);
        admitted = false;
      }
      if (admitted !== OPEN.has(state)) mismatches.push(`${state}: ${admitted ? "admitted" : "refused"}`);
    }
    expect(mismatches).toEqual([]);
    core.db.close();
  });
});
