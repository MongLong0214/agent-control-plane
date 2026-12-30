import { basename } from "node:path";
import { describe, expect, it } from "vitest";

import { defaultCasesDir, loadCases } from "../../src/exam/case.ts";

/** The cases shipped under exam/cases read, and no request gives the exam, the pull request or the grader's files away. */
describe("the exam's cases", () => {
  it("read, and their requests name no pull request, no grader file and no exam", () => {
    const { cases, problems } = loadCases(defaultCasesDir());
    expect(problems).toEqual([]);
    expect(cases.filter((one) => one.grade === "build").length).toBeGreaterThanOrEqual(12);
    for (const one of cases) {
      expect(one.request, one.id).not.toMatch(/#\d+|\bpull request \d+|\bPR \d+|\bexam\b/i);
      for (const file of one.grader.files) expect(one.request, one.id).not.toContain(basename(file));
    }
  });
});
