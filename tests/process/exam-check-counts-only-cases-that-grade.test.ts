import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
      {
        id: "names-nothing", file: "d.mjs", split: "practice", grader: 'import { newThing } from "../src/d.mjs";\nif (newThing !== 1) process.exit(1);\n',
        answerText: "export const value = 0;\nexport const newThing = 1;\n",
      },
    ]);
    const lines: string[] = [];
    const results = await runCheck({ stateDir: world.stateDir, casesDir: world.casesDir, caseId: null, checkout: () => world.repo, out: (line) => lines.push(line) });

    expect(Object.fromEntries(results.map((one) => [one.id, one.ok]))).toEqual({ "fails-on-answer": false, good: true, "names-nothing": false, "passes-at-start": false });
    expect(results.find((one) => one.id === "passes-at-start")!.why).toBe("the grader passes at the start state");
    expect(results.find((one) => one.id === "fails-on-answer")!.why).toMatch(/^the grader fails on the known answer/);
    // A model cannot guess a name its grader imports: the request has to name it.
    expect(results.find((one) => one.id === "names-nothing")!.why).toBe("the request does not name what its grader imports: newThing");
    expect(lines.at(-1)).toBe("1 of 4 cases count");
    expect(Object.keys(readChecks(world.stateDir)).sort()).toEqual(["fails-on-answer", "good", "names-nothing", "passes-at-start"]);

    world.setScript({ rules: ["a.mjs", "b.mjs", "c.mjs", "d.mjs"].map((file) => ({ file, when: [], request: requestOf(file) })) });
    const out: string[] = [];
    const report = await new ExamRun(world.options({ out: (line) => out.push(line) })).run();
    expect(report.results.map((one) => one.case)).toEqual(["good"]);
    expect(report.skipped.map((line) => line.split(":")[0]).sort()).toEqual(["fails-on-answer", "names-nothing", "passes-at-start"]);
    expect(world.callsMade()).toHaveLength(1);
  });

  it("excludes only for a name it is sure of: not for a comment, a part of a word or a local of a namespace's name; yes for an empty module", async () => {
    const world = examWorld([
      { id: "commented", file: "a.mjs", split: "practice", grader: '// import { oldName } from "../src/a.mjs";\nimport { value } from "../src/a.mjs";\nif (value !== 1) process.exit(1);\n' },
      { id: "part-of-a-word", file: "b.mjs", split: "practice", grader: 'import { val } from "../src/b.mjs";\nif (val !== 1) process.exit(1);\n', answerText: "export const value = 1;\nexport const val = 1;\n" },
      { id: "namespace", file: "c.mjs", split: "practice", grader: 'import * as widget from "../src/c.mjs";\nif (widget.guessed !== 1) process.exit(1);\n', answerText: "export const value = 1;\nexport const guessed = 1;\n" },
      // A parameter of the namespace's name: its `count` is no import.
      { id: "shadowed", file: "d.mjs", split: "practice", grader: 'import * as widget from "../src/d.mjs";\nconst expected = [{ count: 1 }].map((widget) => widget.count);\nif (widget.value !== expected[0]) process.exit(1);\n' },
      { id: "empty-module", file: "e.mjs", split: "practice", grader: 'import { hiddenName } from "../src/e.mjs";\nif (hiddenName !== 1) process.exit(1);\n', answerText: "export const hiddenName = 1;\n" },
    ]);
    // `empty-module` starts from a module that exports nothing, written as an ES module.
    const run = (...args: string[]): string => execFileSync("git", ["-C", world.repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
    writeFileSync(join(world.repo, "src", "e.mjs"), "export {};\n");
    run("commit", "-qam", "an empty module");
    const caseFile = join(world.casesDir, "empty-module", "case.yaml");
    writeFileSync(caseFile, readFileSync(caseFile, "utf8").replace(/^start: .*$/m, `start: ${run("rev-parse", "HEAD")}`));

    const results = await runCheck({ stateDir: world.stateDir, casesDir: world.casesDir, caseId: null, checkout: () => world.repo, out: () => undefined });
    expect(Object.fromEntries(results.map((one) => [one.id, one.ok ? "counts" : one.why]))).toEqual({
      commented: "counts",
      "part-of-a-word": "the request does not name what its grader imports: val",
      namespace: "the request does not name what its grader imports: guessed",
      shadowed: "counts",
      "empty-module": "the request does not name what its grader imports: hiddenName",
    });
  });

  it("says a case is ungradeable when a partial clone lacks its objects, and fetches nothing into that checkout", async () => {
    const world = examWorld([{ id: "good", file: "a.mjs", split: "held_out" }]);
    execFileSync("git", ["-C", world.repo, "config", "uploadpack.allowFilter", "true"]);
    const partial = join(world.root, "partial");
    // Blobs of the checked-out start only: the answer's files stay on the remote.
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${world.repo}`, partial], { stdio: "ignore" });
    const missing = (): string[] => execFileSync("git", ["-C", partial, "rev-list", "--objects", "--all", "--missing=print"], { encoding: "utf8" })
      .split("\n").filter((line) => line.startsWith("?"));
    const before = missing();
    expect(before.length).toBeGreaterThan(0);

    const [result] = await runCheck({ stateDir: world.stateDir, casesDir: world.casesDir, caseId: null, checkout: () => partial, out: () => undefined });
    expect(result!.ok).toBe(false);
    expect(result!.why).toMatch(/^ungradeable: .* lacks \d+ objects of the case's commits/);
    expect(missing()).toEqual(before);
  });
});
