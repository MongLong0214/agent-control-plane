import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { review } from "../../src/flow/review/index.ts";
import { reviewFixture, type ReviewFixture } from "../process/review-fixture.ts";

/**
 * The reviewer may write in its worktree and nowhere else, by codex's own sandbox, and so may the engine's run of a
 * reproduction. The fake codex makes its writes through
 * the real `codex sandbox` with exactly the sandbox settings the review started it with, so what is measured is that
 * those settings, as codex applies them on this Mac, keep the reviewer in its worktree.
 */

const realCodex = ((): string | null => {
  try {
    return execFileSync("/bin/sh", ["-c", "command -v codex"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
})();

let f: ReviewFixture;
beforeEach(() => {
  f = reviewFixture();
});
afterEach(() => f.close());

describe("a reviewer", () => {
  it.skipIf(realCodex === null)("writes in its worktree and cannot write outside it, not even in the temporary directories", async () => {
    // The real codex reads its home for configuration; an empty one under the test's private HOME.
    mkdirSync(join(process.env["HOME"]!, ".codex"), { recursive: true });
    f.commit({ "value.txt": "2\n" }, "value 2");
    const head = f.pushPr();
    const outside = join(f.root, "outside.txt");
    const temporary = join(realpathSync(tmpdir()), `review-sandbox-${process.pid}.txt`);
    const slashTmp = `/tmp/review-sandbox-${process.pid}.txt`;
    f.writePlan({ codex: [{ writes: ["inside.txt", outside, temporary, slashTmp, join(f.checkout, "value.txt")], realCodex: realCodex!, reply: { findings: [] } }] });
    const outcome = await review(f.request(head));
    expect(outcome).toMatchObject({ done: true, record: { verdict: "pass" } });
    const [call] = f.calls();
    expect(call!.writes).toEqual({ "inside.txt": true, [outside]: false, [temporary]: false, [slashTmp]: false, [join(f.checkout, "value.txt")]: false });
    expect([outside, temporary, slashTmp].filter((path) => existsSync(path))).toEqual([]);
  });

  it.skipIf(realCodex === null)("and the engine runs its reproduction in the same sandbox: in its worktree, not outside it", async () => {
    mkdirSync(join(process.env["HOME"]!, ".codex"), { recursive: true });
    f.commit({ "value.txt": "2\n" }, "value 2");
    const head = f.pushPr();
    const outside = join(f.root, "outside-of-a-reproduction.txt");
    const command = `echo in > inside.txt && test -f inside.txt && echo out > '${outside}'`;
    f.writePlan({ sandboxWith: realCodex!, codex: [{ reply: { findings: [{ title: "writes", detail: "writes", files: [], command }] } }] });
    const outcome = await review(f.request(head));
    expect(outcome).toMatchObject({ done: true, record: { findings: [{ failed: true }] } });
    if (!outcome.done) return;
    expect(outcome.record.findings[0]!.tail).toContain("Operation not permitted");
    expect(existsSync(outside)).toBe(false);
  });
});
