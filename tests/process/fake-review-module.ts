import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Finding, ReviewOutcome, ReviewRequest } from "../../src/flow/effects/review-step.ts";

/**
 * A reviewer with the interface of `src/flow/review/index.ts`, for tests. It behaves as the real one must across a restart: it
 * runs as a detached process that writes its verdict into the review's directory by rename, and a call that finds that process
 * still running waits for it instead of starting another. What each new reviewer answers comes from the plan file named by
 * `FAKE_REVIEW_PLAN`, in order; each start is appended to `<plan>.started`.
 */

export interface ReviewPlan {
  /** How long a reviewer takes. */
  ms?: number;
  /** One per reviewer started, the last one repeating: a verdict with findings, or none. */
  answers: ({ verdict: "pass" | "fail"; findings?: Finding[] } | { none: string })[];
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const wait = async (path: string): Promise<void> => {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 50));
};

export const review = async (request: ReviewRequest): Promise<ReviewOutcome> => {
  const planPath = process.env["FAKE_REVIEW_PLAN"];
  if (planPath === undefined) throw new Error("FAKE_REVIEW_PLAN is not set");
  const result = join(request.dir, "result.json");
  const pidFile = join(request.dir, "reviewer.pid");
  if (!existsSync(result)) {
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null;
    if (pid === null || !alive(pid)) {
      const plan = JSON.parse(readFileSync(planPath, "utf8")) as ReviewPlan;
      const started = existsSync(`${planPath}.started`) ? readFileSync(`${planPath}.started`, "utf8").split("\n").filter(Boolean).length : 0;
      const answer = plan.answers[Math.min(started, plan.answers.length - 1)]!;
      appendFileSync(`${planPath}.started`, `${request.step} ${request.head} previous=${request.previous.length}\n`);
      const outcome: ReviewOutcome = "none" in answer
        ? { done: false, why: answer.none }
        : {
          done: true,
          record: {
            step: request.step, head: request.head, base: request.base, patchId: `patch-${request.head}`, ranReviewer: true,
            findings: answer.findings ?? [], verdict: answer.verdict,
          },
        };
      const child = spawn(process.execPath, ["-e", `
        const { writeFileSync, renameSync } = require("node:fs");
        setTimeout(() => { writeFileSync(process.argv[1] + ".tmp", process.argv[2]); renameSync(process.argv[1] + ".tmp", process.argv[1]); }, Number(process.argv[3]));
      `, result, JSON.stringify(outcome), String(plan.ms ?? 50)], { detached: true, stdio: "ignore" });
      child.unref();
      writeFileSync(pidFile, String(child.pid));
    }
  }
  await wait(result);
  const outcome = JSON.parse(readFileSync(result, "utf8")) as ReviewOutcome;
  // No verdict: the next call starts a reviewer again.
  if (!outcome.done) for (const path of [result, pidFile]) rmSync(path, { force: true });
  return outcome;
};
