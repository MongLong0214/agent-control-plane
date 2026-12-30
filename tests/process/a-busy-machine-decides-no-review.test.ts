import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { freshWorktree, worktreeOf } from "../../src/flow/review/git.ts";
import { review, sweepReviewWorktrees, workDirOf, type ReviewOutcome, type ReviewRecord, type ReviewRequest } from "../../src/flow/review/index.ts";
import { defect, reviewFixture, type ReviewFixture } from "./review-fixture.ts";

/**
 * A verdict says something about the change, never about the machine: a reproduction that ended for a reason of the
 * machine (its worktree taken away by another review's sweep, a kill from outside) is run again, and counts neither as a
 * failure nor as "proves nothing".
 */

let f: ReviewFixture;
beforeEach(() => {
  f = reviewFixture();
});
afterEach(() => f.close());

const record = (outcome: ReviewOutcome): ReviewRecord => {
  if (!outcome.done) throw new Error(`no verdict: ${outcome.why}`);
  return outcome.record;
};

/** The worktree of the review's first reproduction at the head, once its command runs; with its job's wrapper. */
const whenItRuns = async (request: ReviewRequest): Promise<{ worktree: string; wrapper: number }> => {
  const runDir = join(workDirOf(request), "reviewer-1", "repro-1", "head");
  const pidFile = join(runDir, "run", "pid.json");
  while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 20));
  let wrapper = 0;
  while (wrapper === 0) {
    try {
      wrapper = (JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number }).pid;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { worktree: worktreeOf(runDir), wrapper };
};

const childrenOf = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
};

describe("a busy machine", () => {
  it("does not let another review's sweep take a fresh worktree whose work has only begun", async () => {
    f.commit({ "value.txt": "2\n" }, "value 2");
    const head = f.pushPr();
    execFileSync("git", ["-C", f.checkout, "fetch", "--quiet", "origin", "refs/pull/7/head"]);
    // The work's directory is made by the first job it starts; another review sweeps before that.
    const path = freshWorktree(f.checkout, join(f.root, "reviews", "w9", head, "reviewer-1", "repro-1", "head"), head);
    await sweepReviewWorktrees(f.checkout);
    expect(f.reviewWorktrees()).toEqual([path]);
  });

  it("makes each attempt's worktree at a path of its own, so that a git a killed attempt left running is in nobody's way", async () => {
    f.commit({ "value.txt": "2\n" }, "value 2");
    const request = f.request(f.pushPr());
    f.writePlan({ codex: [{ reply: { findings: [defect("value.txt는 3이어야 한다", "sh checks/value.sh", { "checks/value.sh": 'test "$(cat value.txt)" = "3"\n' })] } }] });
    // A killed attempt's `git worktree add`, still writing at its own path: the form every attempt's worktree has (the
    // prefix, its work's hash, "-", 8 hex of the attempt), with no note. Only a path of that form is ever swept.
    const runDir = join(workDirOf(request), "reviewer-1", "repro-1", "head");
    const hash = createHash("sha256").update(runDir).digest("hex").slice(0, 16);
    const former = join(dirname(worktreeOf(runDir)), `acp-review-${hash}-0dead0ff`);
    const writer = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const at = ${JSON.stringify(former)};
      for (;;) { try { fs.mkdirSync(at, { recursive: true }); fs.writeFileSync(at + "/half-written", "x"); } catch {} }`], { stdio: "ignore" });
    try {
      expect(record(await review(request))).toMatchObject({ verdict: "fail", findings: [{ failed: true }] });
    } finally {
      writer.kill("SIGKILL");
      await new Promise((resolve) => (writer.exitCode !== null || writer.signalCode !== null ? resolve(null) : writer.once("exit", resolve)));
    }
    // What it left is swept: a worktree folder with no note is no live one.
    await sweepReviewWorktrees(f.checkout);
    expect(existsSync(former)).toBe(false);
  });

  it("runs a reproduction again when its worktree is taken away while it runs, so that a failure stays a failure", async () => {
    f.commit({ "value.txt": "2\n" }, "value 2");
    const request = f.request(f.pushPr());
    f.writePlan({ codex: [{ reply: { findings: [defect("value.txt는 3이어야 한다", "sleep 1; sh checks/value.sh", { "checks/value.sh": 'test "$(cat value.txt)" = "3"\n' })] } }] });
    const outcome = review(request);
    const { worktree } = await whenItRuns(request);
    rmSync(worktree, { recursive: true, force: true });
    const done = record(await outcome);
    expect(done).toMatchObject({ verdict: "fail", findings: [{ failed: true }] });
  });

  it("runs a reproduction again when something outside kills it, so that a kill is no failure", async () => {
    f.commit({ "value.txt": "2\n" }, "value 2");
    const request = f.request(f.pushPr());
    f.writePlan({ codex: [{ reply: { findings: [defect("passes here", "sleep 1; true")] } }] });
    const outcome = review(request);
    const { wrapper } = await whenItRuns(request);
    let children = childrenOf(wrapper);
    while (children.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      children = childrenOf(wrapper);
    }
    for (const child of children) process.kill(-child, "SIGKILL");
    const done = record(await outcome);
    expect(done).toMatchObject({ verdict: "pass", findings: [{ failed: false }] });
    expect(done.findings[0]!.detail).toContain("통과해 아무것도 증명하지 못한다");
  });
});
