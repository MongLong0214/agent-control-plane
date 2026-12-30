import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { failedPractice, propose, readCandidate } from "../../src/exam/propose.ts";
import { ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * `agentctl exam propose`: one model run over the failed practice cases, the reported problems and the earlier candidates
 * writes one change as a diff with its problem and prediction; it never sees a held_out case or its result.
 */
describe("exam propose", () => {
  it("writes one candidate from the failed practice cases and sees no held_out case", async () => {
    const world = examWorld([
      { id: "kept-back", file: "a.mjs", split: "held_out" },
      { id: "to-learn-from", file: "c.mjs", split: "practice" },
    ]);
    await world.check();
    world.setScript({ rules: [] });
    const measured = await new ExamRun(world.options()).run();
    expect(measured.verdict).toMatchObject({ present: { held_out: 0, practice: 0 } });

    const inputs = { failedPractice: failedPractice(world.stateDir, world.casesDir), problems: ["build: the login does not work"], moves: [], earlier: [] };
    expect(inputs.failedPractice.map((one) => one.id)).toEqual(["to-learn-from"]);
    const file = await propose({ stateDir: world.stateDir, flowsDir: world.flowsDir, inputs, choice: world.choice, minutes: 1, out: () => undefined });

    const seen = JSON.parse(readFileSync(world.seen, "utf8").trim().split("\n").at(-1)!) as { notes: string; prompt: string };
    expect(seen.notes).toContain(requestOf("c.mjs"));
    expect(seen.notes).toContain("the login does not work");
    expect(`${seen.notes}${seen.prompt}`).not.toMatch(/kept-back|a\.mjs|held_out/);
    const candidate = readCandidate(file);
    expect(candidate).toMatchObject({ problem: "builds miss nearby tests", prediction: "one more case passes" });
    expect(candidate.text).toMatch(/^diff --git a\/flows\/briefs\/build\.md b\/flows\/briefs\/build\.md/);
    expect(readFileSync(`${world.flowsDir}/briefs/build.md`, "utf8")).not.toContain("Run the tests nearby first.");
  });
});
