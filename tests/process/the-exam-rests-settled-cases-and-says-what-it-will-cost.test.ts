import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

  it("rests a case only on runs of the same case with the same model and effort", async () => {
    const world = examWorld([{ id: "a", file: "a.mjs", split: "practice" }]);
    await world.check();
    expect((await new ExamRun(world.options({ times: 3, parallel: 1 })).run()).results).toHaveLength(3);
    await expect(new ExamRun(world.options()).run()).rejects.toThrow("no case to run");

    const lowEffort = await new ExamRun(world.options({ choice: { ...world.choice, effort: "low" } })).run();
    expect(lowEffort.results).toHaveLength(1);
    const file = join(world.casesDir, "a", "case.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("instead of 0.", "instead of 0. Do not change any other file."));
    await world.check();
    expect((await new ExamRun(world.options()).run()).results).toHaveLength(1);
  });

  it("goes on with a stopped run only when no case changed, so an edited case's runs never count for its earlier form", async () => {
    const world = examWorld([{ id: "a", file: "a.mjs", split: "practice" }]);
    await world.check();
    const file = join(world.casesDir, "a", "case.yaml");
    const original = readFileSync(file, "utf8");
    world.setScript({ rules: [], dieFirst: 3 });
    const stopped = await new ExamRun(world.options({ times: 3, attempts: 1, parallel: 1 })).run();
    expect(stopped.unfinished).toHaveLength(3);

    writeFileSync(file, original.replace("instead of 0.", "instead of 0. Keep the file to one line."));
    await world.check();
    const lines: string[] = [];
    const edited = await new ExamRun(world.options({ times: 3, attempts: 1, parallel: 1, out: (line) => lines.push(line) })).run();
    expect(lines.filter((line) => line.startsWith("going on"))).toEqual([]);
    expect(edited.run).not.toBe(stopped.run);
    expect(edited.results).toHaveLength(3);

    // The original form has no finished run, so it does not rest.
    writeFileSync(file, original);
    await world.check();
    expect((await new ExamRun(world.options()).run()).results).toHaveLength(1);
  });

  it("expects the cost of only the runs still to go when it goes on after a stop", async () => {
    const world = examWorld([{ id: "a", file: "a.mjs", split: "practice" }]);
    await world.check();
    // A model whose first call dies and whose others use a million tokens each.
    const command = join(world.root, "model");
    writeFileSync(command, [
      "#!/bin/sh", "cat >/dev/null", `if mkdir ${JSON.stringify(join(world.root, "first"))} 2>/dev/null; then exit 1; fi`,
      `echo '{"type":"result","subtype":"success","result":"done","usage":{"input_tokens":1000000}}'`, "",
    ].join("\n"), { mode: 0o755 });
    const options = world.options({ choice: { ...world.choice, command }, times: 2, parallel: 1, attempts: 1 });
    const first = await new ExamRun(options).run();
    expect(first.results).toHaveLength(1);

    const lines: string[] = [];
    const resumed = await new ExamRun({ ...options, attempts: 2, out: (line) => lines.push(line) }).run();
    expect(resumed.run).toBe(first.run);
    expect(resumed.results).toHaveLength(2);
    expect(lines.find((line) => line.startsWith("expected cost:"))).toMatch(/^expected cost: about 1\.0M tokens /);
  });
});
