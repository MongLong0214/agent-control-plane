import { describe, expect, it } from "vitest";

import { parseCandidate } from "../../src/exam/propose.ts";
import { decide, passes } from "../../src/exam/verdict.ts";

/** The verdict alone (PRD §10, §13.14): majority per case, held_out decides, shorter breaks a tie, a lead of one runs again. */
describe("the exam's verdict", () => {
  const held = (id: string, present: boolean[], candidate: boolean[]) => ({ id, split: "held_out" as const, present, candidate });

  it("takes the majority of a case's runs", () => {
    expect(passes([true, true, false])).toBe(true);
    expect(passes([true, false, false])).toBe(false);
    expect(passes([true, true, true, false, false, false])).toBe(false);
  });

  it("keeps on more held_out cases, on a tie only when shorter, and measures a lead of one again", () => {
    const length = { present: 100, candidate: 100 };
    const two = [held("a", [false, false, false], [true, true, true]), held("b", [false, false, false], [true, true, false])];
    expect(decide({ cases: two, length, measuredAgain: false })).toMatchObject({ kept: true, again: false });
    const tie = [held("a", [true, true, true], [true, true, true])];
    expect(decide({ cases: tie, length, measuredAgain: false })).toMatchObject({ kept: false });
    expect(decide({ cases: tie, length: { present: 100, candidate: 120 }, measuredAgain: false })).toMatchObject({ kept: false });
    expect(decide({ cases: tie, length: { present: 100, candidate: 80 }, measuredAgain: false })).toMatchObject({ kept: true });
    const one = [held("a", [false, false, false], [true, true, true]), held("b", [true, true, true], [true, true, true])];
    expect(decide({ cases: one, length, measuredAgain: false })).toMatchObject({ kept: null, again: true, differing: ["a"] });
    expect(decide({ cases: one, length, measuredAgain: true })).toMatchObject({ kept: true, again: false });
    const behind = [held("a", [true, true, true], [false, false, false])];
    expect(decide({ cases: behind, length: { present: 100, candidate: 10 }, measuredAgain: false })).toMatchObject({ again: true });
    expect(decide({ cases: behind, length: { present: 100, candidate: 10 }, measuredAgain: true })).toMatchObject({ kept: false });
    const practiceOnly = [{ id: "p", split: "practice" as const, present: [false], candidate: [true] }, held("a", [true], [true])];
    expect(decide({ cases: practiceOnly, length, measuredAgain: false })).toMatchObject({ kept: false, candidate: { practice: 1, held_out: 1 } });
  });

  it("reads a candidate's problem and prediction from the text before its diff", () => {
    const parsed = parseCandidate("Problem: builds stop at the first red test\nand say nothing\nPrediction: one more case passes\n\ndiff --git a/flows/x b/flows/x\n");
    expect(parsed).toEqual({ problem: "builds stop at the first red test\nand say nothing", prediction: "one more case passes", text: "diff --git a/flows/x b/flows/x\n" });
  });
});
