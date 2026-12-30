import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { graderFiles, loadCases, type ExamCase } from "./case.ts";
import { applyPatch, closedCopy, isTestPath, placeFiles, removeCopy, runGrader, type Copy } from "./copy.ts";
import { ExamError, git, readJson, writeAtomically } from "./proc.ts";

/**
 * `agentctl exam check [<case>]`: a case counts only when its grader fails at the start state and passes on the known
 * answer, run the way a run grades (a closed copy, the answer's changes to files that are not tests, the grader's files).
 * The outcome is kept in `<state dir>/exam/checks.json` by the case's digest; `exam run` uses only cases that passed.
 */

export interface CheckResult {
  id: string;
  ok: boolean;
  why: string;
  digest: string;
  at: string;
}

/** The digest of a case: its case.yaml and its grader's files, so that an edited case is checked again. */
export const caseDigest = (examCase: ExamCase): string => {
  const hash = createHash("sha256").update(readFileSync(join(examCase.dir, "case.yaml")));
  for (const file of graderFiles(examCase)) hash.update(`\0${file.path}\0`).update(readFileSync(file.source));
  return hash.digest("hex");
};

const checksPath = (stateDir: string): string => join(stateDir, "exam", "checks.json");

export const readChecks = (stateDir: string): Record<string, CheckResult> => readJson<Record<string, CheckResult>>(checksPath(stateDir)) ?? {};

/** Whether the case's current form passed its check; the reason when not. */
export const checkedOk = (stateDir: string, examCase: ExamCase): string | null => {
  const found = readChecks(stateDir)[examCase.id];
  if (found === undefined || found.digest !== caseDigest(examCase)) return `not checked in this form: agentctl exam check ${examCase.id}`;
  return found.ok ? null : `its check failed: ${found.why}`;
};

/** The answer's changes to files that are not tests, as a run applies a model's. */
const answerPatch = (checkout: string, from: string, to: string, graderPaths: readonly string[]): string => {
  const paths = git(checkout, ["diff", "--name-only", "--no-renames", from, to]).split("\n").filter((path) => path && !isTestPath(path, graderPaths));
  return paths.length === 0 ? "" : git(checkout, ["diff", "--binary", "--no-renames", from, to, "--", ...paths]);
};

export const checkCase = async (examCase: ExamCase, checkout: string, workDir: string, now: () => Date = () => new Date()): Promise<CheckResult> => {
  const digest = caseDigest(examCase);
  const result = (ok: boolean, why: string): CheckResult => ({ id: examCase.id, ok, why, digest, at: now().toISOString() });
  if (examCase.answer === null) return result(false, "its fix is not merged yet");
  // A check always runs afresh: the job files of an earlier one would otherwise answer for it.
  rmSync(join(workDir, examCase.id), { recursive: true, force: true });
  const name = basename(examCase.repository);
  const grade = async (label: string, copy: Copy) => {
    try {
      placeFiles(copy, graderFiles(examCase));
      return await runGrader(copy, examCase.setup, examCase.grader.command, examCase.grader.minutes, join(workDir, examCase.id, label));
    } finally {
      removeCopy(copy);
    }
  };
  const start = await grade("start", closedCopy({ checkout, name, commit: examCase.start }));
  if (start.broken !== null) return result(false, `at the start the grader cannot run: ${start.broken}`);
  if (start.passed) return result(false, "the grader passes at the start state");
  let answerCopy: Copy;
  if (examCase.grade === "build") {
    answerCopy = closedCopy({ checkout, name, commit: examCase.start });
    const refused = applyPatch(answerCopy, answerPatch(checkout, examCase.start, examCase.answer, examCase.grader.files));
    if (refused !== null) {
      removeCopy(answerCopy);
      return result(false, `the answer does not apply to the start: ${refused}`);
    }
  } else {
    answerCopy = closedCopy({ checkout, name, commit: examCase.answer });
  }
  const answer = await grade("answer", answerCopy);
  if (answer.broken !== null) return result(false, `on the answer the grader cannot run: ${answer.broken}`);
  if (!answer.passed) return result(false, `the grader fails on the known answer: ${answer.tail.trim().split("\n").slice(-4).join(" / ").slice(0, 400)}`);
  return result(true, `fails at the start, passes on the answer (${start.seconds + answer.seconds} s)`);
};

export const runCheck = async (input: {
  stateDir: string; casesDir: string; caseId: string | null; checkout: (repository: string) => string | null; out: (line: string) => void;
}): Promise<CheckResult[]> => {
  const { cases, problems } = loadCases(input.casesDir);
  for (const problem of problems) input.out(`left out: ${problem}`);
  const chosen = input.caseId === null ? cases : cases.filter((one) => one.id === input.caseId);
  if (chosen.length === 0) throw new ExamError(input.caseId === null ? "no cases" : `no such case: ${input.caseId}`);
  const workDir = join(input.stateDir, "exam", "checks");
  mkdirSync(workDir, { recursive: true });
  const results: CheckResult[] = [];
  for (const examCase of chosen) {
    const checkout = input.checkout(examCase.repository);
    const result = checkout === null
      ? { id: examCase.id, ok: false, why: `no checkout of ${examCase.repository} on this Mac`, digest: caseDigest(examCase), at: new Date().toISOString() }
      : await checkCase(examCase, checkout, workDir).catch((error: unknown) => ({
        id: examCase.id, ok: false, why: error instanceof Error ? error.message : String(error), digest: caseDigest(examCase), at: new Date().toISOString(),
      }));
    // Recorded case by case, so that a stopped check keeps what it found.
    writeAtomically(checksPath(input.stateDir), JSON.stringify({ ...readChecks(input.stateDir), [examCase.id]: result }, null, 2));
    input.out(`${examCase.id}: ${result.ok ? "counts" : "left out"}: ${result.why}`);
    results.push(result);
  }
  input.out(`${results.filter((one) => one.ok).length} of ${results.length} cases count`);
  return results;
};

