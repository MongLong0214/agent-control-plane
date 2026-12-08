/**
 * Invariant: a run in COMPLETED, FAILED or CANCELLED never changes state again, for any kind; and the only edge out of
 * any state in `TERMINAL_RUN_STATES` is BLOCKED_POST_MERGE → POST_MERGE_VERIFYING.
 *
 * Proof: exhaustive over kind × terminal state, against `legalTargets`. The database refuses an edge exactly when
 * `legalTargets` omits it, for every kind × from × to (tests/unit/run-transitions-match-the-database.test.ts), so
 * `runs_state_transition_guard` (src/db/schema.sql:659) refuses every edge out of the three even to an authorized
 * writer. No product path deletes a run, so a run id cannot be inserted again in QUEUED either.
 *
 * Counterexample to the plain form, "a run never leaves a terminal state": `TERMINAL_RUN_STATES`
 * (src/domain/run-state.ts:64) holds BLOCKED_POST_MERGE, and `Finalizer.resumePostMerge` (src/daemon/finalizer.ts)
 * moves it to POST_MERGE_VERIFYING. Reachable, and by design: the terminal transition already released the run's claims
 * and retired its workers (RunEngine.transition), and the resume only re-verifies merges its receipts prove, needing
 * neither. Readers that treat the set as "ended" exclude BLOCKED_POST_MERGE where it matters (`ceo-incident-notices.ts`,
 * `agent-owned-waits.ts`). The test pins the one exit so a second one cannot appear unnoticed.
 */
import { describe, expect, it } from "vitest";

import { TERMINAL_RUN_STATES, legalTargets } from "../../src/domain/run-state.ts";
import { RunKind, RunState } from "../../src/domain/types.ts";

describe("a run never leaves COMPLETED, FAILED or CANCELLED", () => {
  it("lists no edge out of them, and only BLOCKED_POST_MERGE → POST_MERGE_VERIFYING out of any terminal state", () => {
    expect([RunState.COMPLETED, RunState.FAILED, RunState.CANCELLED].every((state) => TERMINAL_RUN_STATES.includes(state))).toBe(true);
    for (const kind of Object.values(RunKind)) {
      const exits = TERMINAL_RUN_STATES.flatMap((from) => legalTargets(from, kind).map((to) => `${from} → ${to}`));
      expect(exits, kind).toEqual([`${RunState.BLOCKED_POST_MERGE} → ${RunState.POST_MERGE_VERIFYING}`]);
    }
  });
});
