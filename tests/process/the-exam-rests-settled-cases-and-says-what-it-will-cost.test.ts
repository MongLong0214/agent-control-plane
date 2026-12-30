import { afterAll, describe, expect, it } from "vitest";

import { EXAM_USAGE } from "../../src/cli/exam-command.ts";
import { DEFAULT_MINUTES, ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Packet I2's rules, with a fake model over real git and real processes: a case fits into 45 minutes, and a run that takes
 * longer is not counted; a case that passed or failed in all of three runs of this harness rests, and the run says so; the
 * run says what it expects to cost from earlier runs before it starts. (A candidate that runs on the practice cases first is
 * in the-exam-keeps-a-harness-change-only-when-it-does-better.)
 */
describe("the exam's rules", () => {
  it("gives a case 45 minutes by default, and a run that takes longer is not counted", async () => {
    expect(DEFAULT_MINUTES).toBe(45);
    expect(EXAM_USAGE).toContain("--minutes 45");
    const world = examWorld([{ id: "slow", file: "a.mjs", split: "practice" }]);
    await world.check();
    world.setScript({ rules: [{ file: "a.mjs", when: [], request: requestOf("a.mjs") }], slow: { request: requestOf("a.mjs"), ms: 30_000 } });

    const report = await new ExamRun(world.options({ minutes: 0.03, attempts: 1 })).run();

    expect(report.verdict).toBeNull();
    expect(report.results).toEqual([]);
    expect(report.unfinished).toHaveLength(1);
    expect(report.unfinished[0]).toMatchObject({ unit: "slow/present-1" });
    expect(report.unfinished[0]!.why).toMatch(/ran out of time/);
  });

  it("rests a case settled in three runs, says so and what the next run should cost, and runs it when it is named", async () => {
    const world = examWorld([
      { id: "a", file: "a.mjs", split: "held_out" },
      { id: "b", file: "b.mjs", split: "held_out" },
      { id: "c", file: "c.mjs", split: "practice" },
    ]);
    await world.check();
    world.setScript({
      rules: ["a.mjs", "c.mjs"].map((file) => ({ file, when: [], request: requestOf(file) })),
      alternate: [requestOf("c.mjs")],
    });

    const first: string[] = [];
    const baseline = await new ExamRun(world.options({ times: 3, out: (line) => first.push(line) })).run();
    expect(baseline.verdict).toMatchObject({ present: { held_out: 1, practice: 1 } });
    expect(first).toContain("expected cost: unknown, no earlier run to go by");

    const second: string[] = [];
    const next = await new ExamRun(world.options({ out: (line) => second.push(line) })).run();
    expect(second.filter((line) => line.startsWith("rests:"))).toEqual([
      "rests: a passed all 3 runs of this harness, so it says nothing about a candidate",
      "rests: b failed all 3 runs of this harness, so it says nothing about a candidate",
    ]);
    expect(next.results.map((one) => one.case)).toEqual(["c"]);
    const expected = second.find((line) => line.startsWith("expected cost:"))!;
    expect(expected).toMatch(/^expected cost: about [\d.]+M tokens and [\d.]+ hours of model time \([\d.]+ hours at 2 at once\), from 9 earlier runs$/);
    // The cost comes before any model runs.
    expect(second.indexOf(expected)).toBeLessThan(second.findIndex((line) => line.startsWith("c/present-1:")));

    const named = await new ExamRun(world.options({ caseIds: ["a"] })).run();
    expect(named.results.map((one) => one.case)).toEqual(["a"]);
  });
});
