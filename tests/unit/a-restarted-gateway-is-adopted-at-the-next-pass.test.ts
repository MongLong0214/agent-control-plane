import { afterEach, expect, it } from "vitest";

import { createHermesAutoAdoption } from "../../src/ceo/hermes-auto-adoption.ts";
import { INCUMBENT_NOT_ESTABLISHED } from "../../src/ceo/hermes-incumbent-adoption.ts";
import { CONTINUITY_RUNTIME_LOST_REVOCATION_REASON } from "../../src/continuity/revocation-reasons.ts";
import { allow, deny } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

/**
 * 12-30 22:26-22:31: the Gateway restarted, three passes could not reach it, the first one that did was refused while it
 * started (the target not yet confirmed), and the next try came 150 s later although a pass runs every 30 s. Tries that
 * could not reach the Gateway count toward no backoff, so the pass after that refusal tries again.
 */

let h: Harness | undefined;
afterEach(() => h?.cp.close());

it("adopts a restarted Gateway at the pass after its first refusal, however long it could not be reached", async () => {
  h = makeHarness();
  bindCeo(h);
  expect(h.cp.bindings.revoke(roleKeyFor(Role.CEO), CONTINUITY_RUNTIME_LOST_REVOCATION_REASON).allowed).toBe(true);
  const start = h.clock.now().getTime();
  const up = start + 90_000;
  let answered = false;
  const pass = createHermesAutoAdoption(h.cp, {
    liveness: () => "DEAD",
    adopt: async () => {
      if (h!.clock.now().getTime() < up) return deny(ReasonCode.CONFLICT, INCUMBENT_NOT_ESTABLISHED, {});
      if (!answered) {
        answered = true;
        return deny(ReasonCode.CONFLICT, "authenticated target did not confirm the claimed target", {});
      }
      return allow(ReasonCode.OK, null);
    },
  });
  const outcomes = [];
  for (let at = 0; at <= 120_000; at += 30_000) {
    h.clock.set(start + at);
    outcomes.push(await pass.tick(at === 0 ? "ceo_revoked" : "periodic"));
  }
  expect(outcomes.map((outcome) => outcome.attempted && outcome.decision.allowed)).toEqual([false, false, false, false, true]);
  expect(outcomes.every((outcome) => outcome.attempted)).toBe(true);
});

it("counts an adoption that threw, which may have written a session, toward the wait", async () => {
  h = makeHarness();
  bindCeo(h);
  expect(h.cp.bindings.revoke(roleKeyFor(Role.CEO), CONTINUITY_RUNTIME_LOST_REVOCATION_REASON).allowed).toBe(true);
  const start = h.clock.now().getTime();
  let calls = 0;
  const pass = createHermesAutoAdoption(h.cp, {
    liveness: () => "DEAD",
    adopt: async () => {
      calls += 1;
      throw new Error("the session row was written, then the database failed");
    },
  });
  const outcomes = [];
  for (let at = 0; at <= 90_000; at += 30_000) {
    h.clock.set(start + at);
    outcomes.push(await pass.tick("periodic"));
  }
  // 15 s after the first, 30 s after the second, 60 s after the third: the fourth pass waits.
  expect(calls).toBe(3);
  expect(outcomes.at(-1)).toEqual({ attempted: false, skipped: "BACKING_OFF" });
});
