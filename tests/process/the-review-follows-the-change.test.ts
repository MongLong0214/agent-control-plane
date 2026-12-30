import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { review, workDirOf, type ReviewOutcome, type ReviewRecord } from "../../src/flow/review/index.ts";
import { defect, reviewFixture, workSettings, type ReviewFixture } from "./review-fixture.ts";

/**
 * How the review fits the rest of the engine (packet M, points 1 to 4): its rules come from the change, what it runs stays
 * off the live ACP, a fix that adapts a reproduction is not sent back for ever, and a reproduction that proves nothing at a
 * new head is told rather than passed in silence.
 */

let f: ReviewFixture;
beforeEach(() => {
  f = reviewFixture({ "value.txt": "1\n", "lib.sh": "old_name() { echo 1; }\n" });
});
afterEach(() => f.close());

const record = (outcome: ReviewOutcome): ReviewRecord => {
  if (!outcome.done) throw new Error(`no verdict: ${outcome.why}`);
  return outcome.record;
};

const mustBeOne = defect("old_name은 1이어야 한다", "sh checks/t.sh", { "checks/t.sh": '. ./lib.sh\ntest "$(old_name)" = 1\n' });

describe("a review", () => {
  it("takes its brief from the head of the change, else ACP's own, never from the checkout", async () => {
    mkdirSync(join(f.checkout, ".agent-control-plane", "flows", "briefs"), { recursive: true });
    writeFileSync(join(f.checkout, ".agent-control-plane", "flows", "briefs", "review.md"), "OLD RULES OF THE CHECKOUT\n");
    f.writePlan({ codex: [{ reply: { findings: [] } }, { reply: { findings: [] } }] });
    f.commit({ "value.txt": "2\n" }, "value 2");
    record(await review(f.request(f.pushPr())));
    f.commit({ ".agent-control-plane/flows/briefs/review.md": "RULES AT THE HEAD\n" }, "own rules");
    record(await review(f.request(f.pushPr())));
    const [shipped, own] = f.calls();
    expect(shipped!.prompt).toContain("같은 종류의 결함은 하나로 모은다");
    expect(own!.prompt).toContain("RULES AT THE HEAD");
    expect(`${shipped!.prompt}${own!.prompt}`).not.toContain("OLD RULES");
  });

  it("runs the setup and each reproduction with ACP's state and temporary files inside its worktree, in the reviewer's sandbox", async () => {
    workSettings(f, 'setup: echo "$ACP_STATE_DIR $TMPDIR" > .setup-saw\n');
    process.env["ACP_STATE_DIR"] = join(f.root, "live-state");
    try {
      f.commit({ "value.txt": "2\n" }, "value 2");
      const request = f.request(f.pushPr());
      f.writePlan({ codex: [{ reply: { findings: [defect("env", 'echo "setup=$(cat .setup-saw) run=$ACP_STATE_DIR $TMPDIR pwd=$(pwd -P)"; exit 1')] } }] });
      const tail = record(await review(request)).findings[0]!.tail!;
      const pwd = /pwd=(\S+)/.exec(tail)![1]!;
      const inside = `${pwd}/.acp-review/state ${pwd}/.acp-review/tmp`;
      expect(tail).toContain(`setup=${inside}`);
      expect(tail).toContain(`run=${inside}`);
      expect(tail).not.toContain("live-state");
      expect(JSON.parse(readFileSync(join(workDirOf(request), "sandbox.json"), "utf8"))).toEqual({ codex: process.env["ACP_REVIEW_CODEX_COMMAND"] });
    } finally {
      delete process.env["ACP_STATE_DIR"];
    }
  });

  it("runs the pull request's own, adapted version of a reproduction it carries after renaming what it calls", async () => {
    f.writePlan({ codex: [{ reply: { findings: [mustBeOne] } }, { reply: { findings: [] } }] });
    f.commit({ "lib.sh": "old_name() { echo 2; }\n" }, "returns 2");
    const first = record(await review(f.request(f.pushPr())));
    expect(first.verdict).toBe("fail");
    f.commit({ "lib.sh": "new_name() { echo 1; }\n", "checks/t.sh": '. ./lib.sh\ntest "$(new_name)" = 1\n' }, "fixed, renamed, with the test");
    const second = record(await review(f.request(f.pushPr(), [first])));
    expect(second).toMatchObject({ verdict: "pass", ranReviewer: true });
    expect(f.calls()).toHaveLength(2);
  });

  it("tells the CTO when an earlier failed reproduction proves nothing at the new head, and asks the reviewer to look again", async () => {
    workSettings(f, "review_minutes: 0.03\n");
    f.writePlan({ codex: [{ reply: { findings: [mustBeOne] } }, { reply: { findings: [] } }] });
    f.commit({ "lib.sh": "old_name() { echo 2; }\n" }, "returns 2");
    const first = record(await review(f.request(f.pushPr())));
    f.commit({ "lib.sh": "old_name() { sleep 60; echo 1; }\n" }, "hangs now");
    const head = f.pushPr();

    const second = record(await review(f.request(head, [first])));
    expect(second).toMatchObject({ verdict: "pass", ranReviewer: true });
    expect(f.calls()[1]!.prompt).toContain("결함이 남아 있으면 이 head에서 실패하는 재현을 다시 낸다");
    const told = (one: ReviewRecord) => one.findings.find((finding) => finding.title === mustBeOne.title);
    expect(told(second)).toMatchObject({ failed: false, detail: expect.stringContaining("ran out of time after 0.03 minutes") });

    // With both reviewer runs used, it still reaches the CTO.
    const third = record(await review(f.request(head, [first, { ...first, ranReviewer: true }])));
    expect(third).toMatchObject({ verdict: "pass", ranReviewer: false });
    expect(told(third)).toMatchObject({ failed: false, detail: expect.stringContaining("이전 리뷰에서 실패한 재현이다") });
    expect(f.calls()).toHaveLength(2);
  });
});
