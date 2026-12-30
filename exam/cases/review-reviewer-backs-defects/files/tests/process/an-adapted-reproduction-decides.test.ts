import { afterEach, beforeEach, expect, it } from "vitest";

import { review, type ReviewOutcome, type ReviewRecord } from "../../src/flow/review/index.ts";
import { defect, reviewFixture, type ReviewFixture } from "./review-fixture.ts";

let f: ReviewFixture;
beforeEach(() => { f = reviewFixture({ "lib.sh": "old_name() { echo 1; }\n" }); });
afterEach(() => f.close());

const record = (outcome: ReviewOutcome): ReviewRecord => {
  if (!outcome.done) throw new Error(outcome.why);
  return outcome.record;
};

it("a fix that renames what a reproduction calls, and carries the reproduction adapted, passes", async () => {
  f.commit({ "lib.sh": "old_name() { echo 2; }\n" }, "pr");
  const first = f.pushPr();
  f.writePlan({ codex: [{ reply: { findings: [defect("must be 1", "sh checks/t.sh", { "checks/t.sh": '. ./lib.sh\ntest "$(old_name)" = 1\n' })] } }, { reply: { findings: [] } }] });
  const one = record(await review(f.request(first)));
  expect(one.verdict).toBe("fail");
  f.commit({ "lib.sh": "new_name() { echo 1; }\n", "checks/t.sh": '. ./lib.sh\ntest "$(new_name)" = 1\n' }, "fix, renamed");
  const second = f.pushPr();
  const two = record(await review(f.request(second, [one])));
  expect(two.verdict).toBe("pass");
}, 60_000);
