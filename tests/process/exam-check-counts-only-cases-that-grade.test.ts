import { afterAll, describe, expect, it } from "vitest";

import { readChecks, runCheck } from "../../src/exam/check.ts";
import { ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * `agentctl exam check`: a case counts only when its grader fails at the start state and passes on the known answer, run the
 * way a run grades. One whose grader passes at the start and one whose grader fails on the answer are reported and left out,
 * and `exam run` does not use them.
 */
describe("exam check", () => {
  it("leaves out a grader that passes at the start and one that fails on the answer", async () => {
    const world = examWorld([
      { id: "good", file: "a.mjs", split: "held_out" },
      { id: "passes-at-start", file: "b.mjs", split: "held_out", grader: "process.exit(0);\n" },
      { id: "fails-on-answer", file: "c.mjs", split: "practice", wrongAnswer: true },
    ]);
    const lines: string[] = [];
    const results = await runCheck({ stateDir: world.stateDir, casesDir: world.casesDir, caseId: null, checkout: () => world.repo, out: (line) => lines.push(line) });

    expect(Object.fromEntries(results.map((one) => [one.id, one.ok]))).toEqual({ "fails-on-answer": false, good: true, "passes-at-start": false });
    expect(results.find((one) => one.id === "passes-at-start")!.why).toBe("the grader passes at the start state");
    expect(results.find((one) => one.id === "fails-on-answer")!.why).toMatch(/^the grader fails on the known answer/);
    expect(lines.at(-1)).toBe("1 of 3 cases count");
    expect(Object.keys(readChecks(world.stateDir)).sort()).toEqual(["fails-on-answer", "good", "passes-at-start"]);

    world.setScript({ rules: ["a.mjs", "b.mjs", "c.mjs"].map((file) => ({ file, when: [], request: requestOf(file) })) });
    const out: string[] = [];
    const report = await new ExamRun(world.options({ out: (line) => out.push(line) })).run();
    expect(report.results.map((one) => one.case)).toEqual(["good"]);
    expect(report.skipped.map((line) => line.split(":")[0]).sort()).toEqual(["fails-on-answer", "passes-at-start"]);
    expect(world.callsMade()).toHaveLength(1);
  });
});
