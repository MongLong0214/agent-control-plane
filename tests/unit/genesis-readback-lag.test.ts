import { describe, expect, it } from "vitest";

import { READBACK_AFTER_WRITE, readBackAfterWrite } from "../../src/bootstrap/repo-factory-github.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";

/** GitHub's issue list can lag the issues a genesis just created: the readback is asked again, nothing is written again. */
describe("the genesis resources readback after a write", () => {
  it("absent twice, then present, succeeds in one attempt", async () => {
    const answers = [null, null, { issues: 12 }];
    const waits: number[] = [];
    let reads = 0;
    const observed = await readBackAfterWrite(async () => allow(ReasonCode.OK, answers[reads++] ?? null), async (ms) => { waits.push(ms); });
    expect(observed).toMatchObject({ allowed: true, value: { issues: 12 } });
    expect(reads).toBe(3);
    expect(waits).toEqual([READBACK_AFTER_WRITE.gapMs, READBACK_AFTER_WRITE.gapMs]);
  });

  it("still absent after the last try answers absent, so the step refuses REREAD_MISMATCH", async () => {
    let reads = 0;
    const observed = await readBackAfterWrite(async () => { reads += 1; return allow(ReasonCode.OK, null); }, async () => undefined);
    expect(observed).toMatchObject({ allowed: true, value: null });
    expect(reads).toBe(READBACK_AFTER_WRITE.tries);
  });
});
