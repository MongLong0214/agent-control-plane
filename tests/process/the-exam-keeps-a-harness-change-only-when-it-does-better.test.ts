import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runExamCommand } from "../../src/cli/exam-command.ts";
import { HarnessLog } from "../../src/exam/log.ts";
import { ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf, type ExamWorld } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * §13.14 with a fake model over real git, real processes and the real database: a harness change that neither passes more
 * held_out cases nor passes as many while shorter is not kept and is in harness_log; one that passes more is kept; one as good
 * and shorter is kept; a lead of one runs the cases that differ again before it counts.
 */

const MARK = "Read the tests nearby first.";

describe("the exam's verdict on a harness candidate", () => {
  let world: ExamWorld;
  beforeAll(async () => {
    world = examWorld([
      { id: "a", file: "a.mjs", split: "held_out" },
      { id: "b", file: "b.mjs", split: "held_out" },
      { id: "c", file: "c.mjs", split: "practice" },
    ]);
    await world.check();
  });

  const measure = async (rules: { file: string; when: string[] }[], edit: (brief: string) => string, lines: string[] = []) => {
    world.setScript({ rules: rules.map((rule) => ({ ...rule, request: requestOf(rule.file) })) });
    const log = new HarnessLog(join(world.stateDir, "state.sqlite"));
    try {
      return await new ExamRun(world.options({ candidate: world.candidate(edit), log, out: (line) => lines.push(line) })).run();
    } finally {
      log.close();
    }
  };

  const logged = () => {
    const log = new HarnessLog(join(world.stateDir, "state.sqlite"), { readonly: true });
    try {
      return log.list();
    } finally {
      log.close();
    }
  };

  const ranHeldOut = (dir: string): boolean => ["a", "b"].some((id) => existsSync(join(dir, "units", id)));

  it("does not keep a candidate with the same practice score and the same length, runs no held_out case for it, and logs it", async () => {
    const lines: string[] = [];
    const report = await measure([{ file: "a.mjs", when: [] }, { file: "c.mjs", when: [] }], (brief) => brief.replace("요청", "부탁"), lines);
    expect(report.verdict).toMatchObject({ present: { practice: 1 }, candidate: { practice: 1 }, kept: false, stage: "practice" });
    expect(report.verdict!.length.candidate).toBe(report.verdict!.length.present);
    expect(ranHeldOut(report.dir)).toBe(false);
    // The held_out cases it did not reach were not run, which is not a fail.
    expect(lines.filter((line) => line.includes("(held_out)"))).toEqual(["a (held_out): present not run, candidate not run", "b (held_out): present not run, candidate not run"]);
    expect(logged().at(-1)).toMatchObject({ kept: false, problem: "a problem", predicted: "a prediction", run: report.run });
  });

  it("does not keep a candidate with the same score that is longer", async () => {
    const report = await measure([{ file: "c.mjs", when: [] }], (brief) => `${brief}\nOne more line.\n`);
    expect(report.verdict).toMatchObject({ kept: false, stage: "practice" });
    expect(report.verdict!.length.candidate).toBeGreaterThan(report.verdict!.length.present);
    expect(ranHeldOut(report.dir)).toBe(false);
    expect(logged().at(-1)).toMatchObject({ kept: false, run: report.run });
  });

  it("keeps a candidate that does better on practice and then passes more held_out cases", async () => {
    const report = await measure([{ file: "a.mjs", when: [MARK] }, { file: "b.mjs", when: [MARK] }, { file: "c.mjs", when: [MARK] }], (brief) => `${brief}\n${MARK}\n`);
    expect(report.verdict).toMatchObject({ present: { held_out: 0 }, candidate: { held_out: 2 }, kept: true, again: false, stage: "held_out" });
    expect(logged().at(-1)).toMatchObject({ kept: true, run: report.run });
  });

  it("keeps a candidate with the same score that is shorter", async () => {
    const report = await measure([{ file: "a.mjs", when: [] }, { file: "c.mjs", when: [] }], (brief) => brief.split("\n").filter((line) => !line.includes("CI만 믿지 않고")).join("\n"));
    expect(report.verdict).toMatchObject({ present: { held_out: 1, practice: 1 }, candidate: { held_out: 1, practice: 1 }, kept: true, stage: "held_out" });
    expect(report.verdict!.length.candidate).toBeLessThan(report.verdict!.length.present);
  });

  it("runs the cases that differ again when the lead is one, then counts it", async () => {
    const report = await measure([{ file: "a.mjs", when: [] }, { file: "b.mjs", when: [MARK] }, { file: "c.mjs", when: [MARK] }], (brief) => `${brief}\n${MARK}\n`);
    expect(report.verdict).toMatchObject({ present: { held_out: 1 }, candidate: { held_out: 2 }, kept: true });
    const units = (id: string) => readdirSync(join(report.dir, "units", id)).filter((name) => name.endsWith(".json")).sort();
    expect(units("b")).toEqual(["candidate-1.json", "candidate-2.json", "present-1.json", "present-2.json"]);
    expect(units("a")).toEqual(["candidate-1.json", "present-1.json"]);
  });

  it("repeats a run that died and does not count it", async () => {
    const before = world.callsMade().length;
    world.setScript({ rules: [{ file: "a.mjs", when: [], request: requestOf("a.mjs") }], dieFirst: before + 1 });
    const report = await new ExamRun(world.options({ caseIds: ["a"], parallel: 1 })).run();
    expect(report.verdict).toMatchObject({ present: { held_out: 1 }, kept: null });
    expect(existsSync(join(report.dir, "units", "a", "present-1", "attempt-1", "died.json"))).toBe(true);
    expect(world.callsMade().length - before).toBe(2);
  });

  it("shows the log through agentctl exam log", async () => {
    const stdout = new PassThrough();
    let text = "";
    stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); });
    expect(await runExamCommand(["log"], { stateDir: world.stateDir, stdout, stderr: new PassThrough() })).toBe(0);
    expect(text).toContain("not kept: a problem");
    expect(text).toContain("kept: a problem");
  });
});

describe("a harness candidate with no practice case to run", () => {
  it("does not meet the held_out cases, and says why", async () => {
    const world = examWorld([{ id: "a", file: "a.mjs", split: "practice" }, { id: "b", file: "b.mjs", split: "held_out" }]);
    await world.check();
    // `a` fails three times and rests.
    expect((await new ExamRun(world.options({ caseIds: ["a"], times: 3, parallel: 1 })).run()).results).toHaveLength(3);
    const before = world.callsMade().length;

    await expect(new ExamRun(world.options({ candidate: world.candidate((brief) => `${brief}\nOne more line.\n`) })).run())
      .rejects.toThrow("a candidate meets the held_out cases only after it did better on practice ones, and no practice case runs: a rests");
    await expect(new ExamRun(world.options({ caseIds: ["b"], candidate: world.candidate((brief) => `${brief}\nOne more line.\n`) })).run())
      .rejects.toThrow(/no practice case runs$/);
    expect(world.callsMade()).toHaveLength(before);
  });
});
