import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { buildPrompt } from "./brief.ts";
import { caseDigest, checkedOk } from "./check.ts";
import { graderFiles, harnessFiles, harnessLength, loadCases, type BuildCase, type ExamCase, type ReviewCase } from "./case.ts";
import { applyPatch, changesWithoutTests, closedCopy, newRoot, placeFiles, removeCopy, runGrader, runSetup, type Copy } from "./copy.ts";
import {
  modelArgs, modelEnv, prepareSurroundings, readRun, sandboxCheck, totalTokens, type ModelChoice, type Usage,
} from "./model.ts";
import { ExamError, git, readJson, startJob, waitJob, writeAtomically } from "./proc.ts";
import { loadReviewer, removeReviewCopy, runReview, sandboxReviewers } from "./review.ts";
import { expectation, pastResults, restingCases } from "./history.ts";
import { decide, passes, practiceGate, type CaseResult, type Verdict } from "./verdict.ts";

/**
 * `agentctl exam run` (docs/prd/FLOW_ENGINE_PRD.md §10, ADR-0014): every selected case, `times` runs each, with the present
 * harness and, given a candidate, the changed one. Every finished run is a file under `<state dir>/exam/<run>/units/`, so
 * the same command after a stop goes on where it stopped and runs nothing twice; a model run still going from the stopped
 * exam is waited for, not started again. A run that dies for a reason that is not its answer is repeated, never counted.
 */

/** A case fits into this much model time (packet I2, rule 1); what does not fit is split or left out. */
export const DEFAULT_MINUTES = 45;

export interface Candidate {
  text: string;
  problem: string;
  prediction: string;
}

export interface HarnessLogLike {
  begin(run: string, entry: { problem: string; change: string; predicted: string }, at: string): void;
  finish(run: string, observed: unknown, kept: boolean | null): void;
}

export interface RunOptions {
  stateDir: string;
  casesDir: string;
  /** The present harness: the flows and briefs the engine uses now. */
  flowsDir: string;
  candidate: Candidate | null;
  caseIds: string[] | null;
  times: number;
  parallel: number;
  choice: ModelChoice;
  /** How long one model run may take before it counts as died. */
  minutes: number;
  /** How often a run that died is tried before the exam stops without a verdict. */
  attempts: number;
  checkout: (repository: string) => string | null;
  out: (line: string) => void;
  log: HarnessLogLike | null;
  /** Check that the sandbox closes the network before the first model run. */
  checkSandbox: boolean;
  now?: () => Date;
}

export type Condition = "present" | "candidate";

export interface UnitResult {
  case: string;
  condition: Condition;
  n: number;
  passed: boolean;
  minutes: number;
  usage: Usage;
  why: string;
}

export interface RunReport {
  run: string;
  dir: string;
  verdict: Verdict | null;
  results: UnitResult[];
  unfinished: { unit: string; why: string }[];
  skipped: string[];
}

interface Unit {
  examCase: ExamCase;
  condition: Condition;
  n: number;
}

interface Plan {
  id: string;
  digest: string;
  at: string;
  cases: string[];
  times: number;
  model: string;
  effort: string;
  candidate: Candidate | null;
  /** held_out cases run again for a lead of one, with the runs added for them. */
  again: string[] | null;
  /** The digest of the present harness, by which later runs know which results were its baseline. */
  harness: string;
  /** Each case's digest as it was run, so that an edited case does not rest on results of its earlier form. */
  digests: Record<string, string>;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** The paths a diff changes, as `git apply --numstat` reads them. */
const diffPaths = (dir: string, diff: string): string[] =>
  git(dir, ["apply", "--numstat", "-"], { input: diff }).split("\n").filter(Boolean).map((line) => line.split("\t")[2]!);

/** The candidate's harness: the present one with the diff applied. Only `flows/` may change. */
export const candidateHarness = (presentFlows: string, diff: string, into: string): string => {
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  git(into, ["init", "-q"]);
  cpSync(presentFlows, join(into, "flows"), { recursive: true });
  const outside = diffPaths(into, diff).filter((path) => !path.startsWith("flows/"));
  if (outside.length > 0) throw new ExamError(`a candidate changes only flows/ and its briefs; this one changes ${outside.join(", ")}`);
  git(into, ["apply", "--whitespace=nowarn", "-"], { input: diff });
  rmSync(join(into, ".git"), { recursive: true, force: true });
  return join(into, "flows");
};

const harnessDigest = (flowsDir: string): string =>
  sha256(harnessFiles(flowsDir).map((path) => `${path}\0${readFileSync(join(flowsDir, path), "utf8")}`).join("\0"));

const unitName = (unit: { examCase: { id: string }; condition: Condition; n: number }): string => `${unit.examCase.id}/${unit.condition}-${unit.n}`;

const fmtMinutes = (minutes: number): string => `${minutes.toFixed(1)} min`;

export class ExamRun {
  readonly #options: RunOptions;
  readonly #now: () => Date;
  #dir = "";
  #plan: Plan | null = null;
  readonly #harness = new Map<Condition, string>();
  readonly #checkouts = new Map<string, string>();
  #reviewer: Awaited<ReturnType<typeof loadReviewer>> = null;
  readonly #unfinished: { unit: string; why: string }[] = [];

  constructor(options: RunOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
  }

  async run(): Promise<RunReport> {
    const options = this.#options;
    const { cases: all, problems } = loadCases(options.casesDir);
    for (const problem of problems) options.out(`left out: ${problem}`);
    if (options.caseIds !== null) {
      const unknown = options.caseIds.filter((id) => !all.some((one) => one.id === id));
      if (unknown.length > 0) throw new ExamError(`no such case: ${unknown.join(", ")}`);
    }
    this.#reviewer = all.some((one) => one.grade === "review") ? await loadReviewer() : null;
    const skipped: string[] = [];
    const usable = all.filter((one) => options.caseIds === null || options.caseIds.includes(one.id)).filter((one) => {
      const why = one.grade === "review" && one.answer === null ? "its fix is not merged yet"
        : one.grade === "review" && this.#reviewer === null ? "this checkout has no src/flow/review yet"
          : this.checkoutOf(one) === null ? `no checkout of ${one.repository} on this Mac`
            : checkedOk(options.stateDir, one);
      if (why !== null) skipped.push(`${one.id}: ${why}`);
      return why === null;
    });
    for (const line of skipped) options.out(`left out: ${line}`);
    // A case named on the command line runs whatever its history; the others rest once they are settled.
    const past = pastResults(options.stateDir);
    const resting = restingCases(past, {
      harness: harnessDigest(options.flowsDir), model: options.choice.model, effort: options.choice.effort,
      digests: Object.fromEntries(usable.map((one) => [one.id, caseDigest(one)])),
    });
    const cases = usable.filter((one) => {
      const rest = resting.get(one.id);
      if (rest === undefined || options.caseIds?.includes(one.id)) return true;
      options.out(`rests: ${one.id} ${rest.passed ? "passed" : "failed"} all ${rest.runs} runs of this harness, so it says nothing about a candidate`);
      return false;
    });
    if (cases.length === 0) throw new ExamError("no case to run");
    if (options.candidate !== null && !cases.some((one) => one.split === "held_out")) {
      throw new ExamError("a candidate is judged on held_out cases, and none is selected");
    }
    if (options.candidate !== null && !cases.some((one) => one.split === "practice")) {
      const resting = usable.filter((one) => one.split === "practice" && !cases.includes(one)).map((one) => one.id);
      throw new ExamError(`a candidate meets the held_out cases only after it did better on practice ones, and no practice case runs${resting.length > 0 ? `: ${resting.join(", ")} rest${resting.length === 1 ? "s" : ""}` : ""}`);
    }

    this.open(cases, options);
    const plan = this.#plan!;
    const conditions: Condition[] = options.candidate === null ? ["present"] : ["present", "candidate"];
    const unitsOf = (some: ExamCase[], from = 1, to = plan.times): Unit[] => {
      const units: Unit[] = [];
      for (let n = from; n <= to; n += 1) for (const examCase of some) for (const condition of conditions) units.push({ examCase, condition, n });
      return units;
    };
    // A candidate runs on the practice cases first, and on the held_out ones only when it did better there.
    const practice = options.candidate === null ? [] : cases.filter((one) => one.split === "practice");
    const rest = options.candidate === null ? cases : cases.filter((one) => one.split === "held_out");
    const first = practice.length > 0 ? unitsOf(practice) : [];
    const units = [...first, ...unitsOf(rest)];
    options.out(`${units.length} model runs: ${cases.length} cases × ${plan.times} times × ${conditions.length} harness${conditions.length === 1 ? "" : "es"}` +
      `${first.length > 0 ? ` (${first.length} on the practice cases first, the held_out ones only if the candidate does better there)` : ""}, ` +
      `${options.choice.model} (${options.choice.effort}), ${options.parallel} at once${options.checkSandbox ? ", after one short check of the sandbox" : ""}; files in ${this.#dir}`);
    // Only what is still to run: a run that goes on has results already, and the cases measured again add theirs.
    const again = plan.again === null ? [] : unitsOf(cases.filter((one) => plan.again!.includes(one.id)), plan.times + 1, plan.times * 2);
    const expected = expectation(past, [...units, ...again].filter((unit) => !existsSync(this.resultPath(unit))).map((unit) => unit.examCase.id));
    options.out(expected === null
      ? "expected cost: unknown, no earlier run to go by"
      : `expected cost: about ${(expected.tokens / 1e6).toFixed(1)}M tokens and ${(expected.minutes / 60).toFixed(1)} hours of model time ` +
        `(${(expected.minutes / 60 / Math.max(1, options.parallel)).toFixed(1)} hours at ${options.parallel} at once), from ${expected.from} earlier runs`);
    if (options.candidate !== null) {
      options.log?.begin(plan.id, { problem: options.candidate.problem, change: options.candidate.text, predicted: options.candidate.prediction }, plan.at);
    }
    if (cases.some((one) => one.grade === "review")) {
      sandboxReviewers(join(this.#dir, "bin"));
      // The engine's reviewer reads its time limit here: a review case has the exam's minutes, as a build case does.
      process.env["ACP_REVIEW_CLI_MINUTES"] = String(options.minutes);
    }
    if (options.checkSandbox && units.some((unit) => !existsSync(this.resultPath(unit)))) this.checkSandbox();

    let verdict: Verdict | null = null;
    if (first.length > 0) {
      await this.execute(first);
      if (this.#unfinished.length > 0) return this.unfinishedReport(cases, conditions, skipped);
      const gate = practiceGate({ cases: this.perCase(practice, conditions), length: this.lengths() as { present: number; candidate: number } });
      options.out(`practice: ${gate.why}`);
      if (!gate.better) verdict = { ...decide({ cases: this.perCase(practice, conditions), length: this.lengths(), measuredAgain: true }), kept: false, why: gate.why, stage: "practice" };
    }
    if (verdict === null) {
      await this.execute(unitsOf(rest));
      verdict = this.verdict(cases, conditions, plan.again !== null);
      if (verdict?.again) {
        plan.again = verdict.differing;
        writeAtomically(join(this.#dir, "plan.json"), JSON.stringify(plan, null, 2));
        options.out(`${verdict.why}: ${plan.again.join(", ")}`);
      }
      if (plan.again !== null && plan.again.length > 0) {
        await this.execute(unitsOf(cases.filter((one) => plan.again!.includes(one.id)), plan.times + 1, plan.times * 2));
        verdict = this.verdict(cases, conditions, true);
      }
      if (verdict !== null && options.candidate !== null) verdict = { ...verdict, stage: "held_out" };
    }
    if (this.#unfinished.length > 0 || verdict === null) return this.unfinishedReport(cases, conditions, skipped);
    const results = this.results(cases, conditions);
    writeAtomically(join(this.#dir, "verdict.json"), JSON.stringify({ verdict, results }, null, 2));
    if (options.candidate !== null) options.log?.finish(plan.id, { run: plan.id, ...verdict, cases: this.perCase(cases, conditions) }, verdict.kept);
    this.summary(cases, conditions, verdict, results);
    return { run: plan.id, dir: this.#dir, verdict, results, unfinished: [], skipped };
  }

  private unfinishedReport(cases: ExamCase[], conditions: Condition[], skipped: string[]): RunReport {
    this.#options.out(`${this.#unfinished.length} runs did not finish; the same command goes on from here:`);
    for (const one of this.#unfinished) this.#options.out(`  ${one.unit}: ${one.why}`);
    return { run: this.#plan!.id, dir: this.#dir, verdict: null, results: this.results(cases, conditions), unfinished: this.#unfinished, skipped };
  }

  private lengths(): { present: number; candidate: number | null } {
    const candidate = this.#harness.get("candidate");
    return { present: harnessLength(this.#harness.get("present")!), candidate: candidate === undefined ? null : harnessLength(candidate) };
  }

  private checkoutOf(examCase: ExamCase): string | null {
    const known = this.#checkouts.get(examCase.repository);
    if (known !== undefined) return known;
    const found = this.#options.checkout(examCase.repository);
    if (found !== null) this.#checkouts.set(examCase.repository, found);
    return found;
  }

  /** Finds the unfinished run of the same plan, or starts a new one, and fixes its harnesses in its own folder. */
  private open(cases: ExamCase[], options: RunOptions): void {
    const root = join(options.stateDir, "exam");
    mkdirSync(root, { recursive: true });
    const ids = cases.map((one) => one.id).sort();
    const digests = Object.fromEntries(ids.map((id) => [id, caseDigest(cases.find((one) => one.id === id)!)]));
    // A run cut off is resumed only for the same cases in the same form: an edited case starts a new run.
    const digest = sha256(JSON.stringify({
      ids, digests, times: options.times, model: options.choice.model, effort: options.choice.effort,
      harness: harnessDigest(options.flowsDir), candidate: options.candidate?.text ?? null,
    }));
    const earlier = readdirSync(root).sort().reverse().map((id) => join(root, id))
      .find((dir) => readJson<Plan>(join(dir, "plan.json"))?.digest === digest && !existsSync(join(dir, "verdict.json")));
    if (earlier !== undefined) {
      this.#dir = earlier;
      this.#plan = readJson<Plan>(join(earlier, "plan.json"))!;
      options.out(`going on with run ${this.#plan.id}`);
    } else {
      const at = this.#now();
      const id = `${at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(2).toString("hex")}`;
      this.#dir = join(root, id);
      mkdirSync(this.#dir, { recursive: true });
      cpSync(options.flowsDir, join(this.#dir, "harness", "present", "flows"), { recursive: true });
      if (options.candidate !== null) {
        writeFileSync(join(this.#dir, "candidate.diff"), options.candidate.text);
        candidateHarness(options.flowsDir, options.candidate.text, join(this.#dir, "harness", "candidate"));
      }
      this.#plan = {
        id, digest, at: at.toISOString(), cases: ids, times: options.times, model: options.choice.model, effort: options.choice.effort,
        candidate: options.candidate, again: null, harness: harnessDigest(options.flowsDir),
        digests,
      };
      writeAtomically(join(this.#dir, "plan.json"), JSON.stringify(this.#plan, null, 2));
    }
    this.#harness.set("present", join(this.#dir, "harness", "present", "flows"));
    if (options.candidate !== null) this.#harness.set("candidate", join(this.#dir, "harness", "candidate", "flows"));
    // A candidate whose flow does not load is refused before any model runs.
    for (const [condition, dir] of this.#harness) {
      try {
        buildPrompt({ flowsDir: dir, caseId: "x", title: "x", request: "x", project: "x", now: this.#now().toISOString() });
      } catch (error) {
        throw new ExamError(`the ${condition} harness: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private checkSandbox(): void {
    const root = newRoot(true);
    try {
      prepareSurroundings(root);
      const cwd = join(root, "work");
      mkdirSync(cwd);
      git(cwd, ["init", "-q"]);
      const checked = sandboxCheck(this.#options.choice, root, cwd);
      this.#options.out(`sandbox: ${checked.detail}`);
      if (!checked.ok) throw new ExamError(`the sandbox does not close the network (${checked.detail}); scores would not mean anything`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  private resultPath(unit: Unit): string {
    return join(this.#dir, "units", unit.examCase.id, `${unit.condition}-${unit.n}.json`);
  }

  private async execute(units: Unit[]): Promise<void> {
    const queue = units.filter((unit) => !existsSync(this.resultPath(unit)));
    const worker = async (): Promise<void> => {
      for (let unit = queue.shift(); unit !== undefined; unit = queue.shift()) {
        try {
          const result = await this.runUnit(unit);
          if (result === null) continue;
          writeAtomically(this.resultPath(unit), JSON.stringify(result, null, 2));
          this.#options.out(`${unitName(unit)}: ${result.passed ? "passed" : "failed"} in ${fmtMinutes(result.minutes)}, ${totalTokens(result.usage)} tokens${result.passed ? "" : ` (${result.why.split("\n")[0]!.slice(0, 160)})`}`);
        } catch (error) {
          this.#unfinished.push({ unit: unitName(unit), why: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.#options.parallel) }, worker));
  }

  /** One unit to its result; null when every attempt died, which is reported and leaves the unit for the next start. */
  private async runUnit(unit: Unit): Promise<UnitResult | null> {
    const unitDir = join(this.#dir, "units", unit.examCase.id, `${unit.condition}-${unit.n}`);
    const why: string[] = [];
    for (let attempt = 1; attempt <= this.#options.attempts; attempt += 1) {
      const attemptDir = join(unitDir, `attempt-${attempt}`);
      const died = readJson<{ why: string }>(join(attemptDir, "died.json"));
      if (died !== null) {
        why.push(died.why);
        continue;
      }
      mkdirSync(attemptDir, { recursive: true });
      const outcome = unit.examCase.grade === "build"
        ? await this.runBuild(unit, unit.examCase, attemptDir)
        : await this.runReviewUnit(unit, unit.examCase, attemptDir);
      if (outcome.kind === "result") return outcome.result;
      writeAtomically(join(attemptDir, "died.json"), JSON.stringify({ why: outcome.why }));
      this.#options.out(`${unitName(unit)}: attempt ${attempt} died, not counted: ${outcome.why.slice(0, 200)}`);
      why.push(outcome.why);
    }
    this.#unfinished.push({ unit: unitName(unit), why: `died ${why.length} times: ${why.at(-1) ?? ""}` });
    return null;
  }

  private async runBuild(unit: Unit, examCase: BuildCase, attemptDir: string): Promise<{ kind: "result"; result: UnitResult } | { kind: "died"; why: string }> {
    const checkout = this.checkoutOf(examCase)!;
    const name = basename(examCase.repository);
    const modelDir = join(attemptDir, "model");
    const patchPath = join(attemptDir, "changes.patch");
    let finished = readJson<{ minutes: number; usage: Usage }>(join(attemptDir, "finished.json"));
    if (finished === null) {
      let copy = readJson<Copy>(join(attemptDir, "copy.json"));
      if (copy !== null && !existsSync(copy.dir)) return { kind: "died", why: "the work copy is gone (the Mac restarted?)" };
      if (copy === null) {
        const made = closedCopy({ checkout, name, commit: examCase.start, root: newRoot(true) });
        const setupProblem = await runSetup(made, examCase.setup, join(attemptDir, "setup"));
        if (setupProblem !== null) {
          removeCopy(made);
          return { kind: "died", why: setupProblem };
        }
        prepareSurroundings(made.root);
        writeFileSync(join(attemptDir, "prompt.md"), buildPrompt({
          flowsDir: this.#harness.get(unit.condition)!, caseId: examCase.id, title: examCase.title, request: examCase.request,
          project: name, now: this.#now().toISOString(),
        }));
        writeAtomically(join(attemptDir, "copy.json"), JSON.stringify(made));
        copy = made;
      }
      startJob(modelDir, {
        argv: [this.#options.choice.command, ...modelArgs(this.#options.choice, { root: copy.root, cwd: copy.dir }, { last: join(modelDir, "last.txt") })],
        cwd: copy.dir, env: modelEnv(copy.root), stdin: join(attemptDir, "prompt.md"), limitMs: this.#options.minutes * 60_000,
      });
      const end = await waitJob(modelDir);
      if (end === "lost") {
        removeCopy(copy);
        return { kind: "died", why: "the model run stopped without an end" };
      }
      const reading = readRun(this.#options.choice.provider, modelDir, end);
      if (reading.kind === "died") {
        removeCopy(copy);
        return { kind: "died", why: reading.why };
      }
      const pid = readJson<{ startedAt: number }>(join(modelDir, "pid.json"));
      const minutes = pid === null ? 0 : (statSync(join(modelDir, "code")).mtimeMs - pid.startedAt) / 60_000;
      const changes = changesWithoutTests(copy, examCase.grader.files);
      writeFileSync(patchPath, changes.patch);
      finished = { minutes, usage: reading.usage };
      writeAtomically(join(attemptDir, "finished.json"), JSON.stringify({ ...finished, paths: changes.paths, dropped: changes.dropped }));
      removeCopy(copy);
    }
    // The grade: the model's changes to files that are not tests, on a fresh copy, with the grader's own tests.
    const grader = closedCopy({ checkout, name, commit: examCase.start });
    try {
      const refused = applyPatch(grader, readText(patchPath) ?? "");
      if (refused !== null) return { kind: "result", result: { ...this.base(unit, finished), passed: false, why: `the changes do not apply: ${refused}` } };
      placeFiles(grader, graderFiles(examCase));
      const gradeDir = join(attemptDir, `grade-${randomBytes(2).toString("hex")}`);
      const end = await runGrader(grader, examCase.setup, examCase.grader.command, examCase.grader.minutes, gradeDir);
      if (end.broken !== null) throw new ExamError(`the grader could not run: ${end.broken}`);
      return { kind: "result", result: { ...this.base(unit, finished), passed: end.passed, why: end.passed ? "" : end.tail.trim().split("\n").slice(-6).join("\n") } };
    } finally {
      removeCopy(grader);
    }
  }

  private async runReviewUnit(unit: Unit, examCase: ReviewCase, attemptDir: string): Promise<{ kind: "result"; result: UnitResult } | { kind: "died"; why: string }> {
    const started = Date.now();
    try {
      const outcome = await runReview({
        review: this.#reviewer!, examCase: examCase as ReviewCase & { answer: string }, checkout: this.checkoutOf(examCase)!,
        name: basename(examCase.repository), flowsDir: this.#harness.get(unit.condition)!, attempt: attemptDir, readFile: readText,
      });
      if (outcome.kind === "died") return { kind: "died", why: outcome.why };
      return { kind: "result", result: { case: examCase.id, condition: unit.condition, n: unit.n, passed: outcome.passed, minutes: (Date.now() - started) / 60_000, usage: outcome.usage, why: outcome.detail } };
    } finally {
      removeReviewCopy(attemptDir);
    }
  }

  private base(unit: Unit, finished: { minutes: number; usage: Usage }): Omit<UnitResult, "passed" | "why"> {
    return { case: unit.examCase.id, condition: unit.condition, n: unit.n, minutes: finished.minutes, usage: finished.usage };
  }

  private results(cases: ExamCase[], conditions: Condition[]): UnitResult[] {
    const out: UnitResult[] = [];
    for (const examCase of cases) {
      const dir = join(this.#dir, "units", examCase.id);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
        const result = readJson<UnitResult>(join(dir, file));
        if (result !== null && conditions.includes(result.condition)) out.push(result);
      }
    }
    return out;
  }

  private perCase(cases: ExamCase[], conditions: Condition[]): CaseResult[] {
    const results = this.results(cases, conditions);
    const runs = (id: string, condition: Condition): boolean[] =>
      results.filter((one) => one.case === id && one.condition === condition).sort((a, b) => a.n - b.n).map((one) => one.passed);
    return cases.map((examCase) => ({
      id: examCase.id, split: examCase.split, present: runs(examCase.id, "present"),
      candidate: conditions.includes("candidate") ? runs(examCase.id, "candidate") : null,
    }));
  }

  private verdict(cases: ExamCase[], conditions: Condition[], measuredAgain: boolean): Verdict | null {
    if (this.#unfinished.length > 0) return null;
    const plan = this.#plan!;
    const perCase = this.perCase(cases, conditions);
    const expected = (id: string): number => plan.times * (plan.again?.includes(id) ? 2 : 1);
    if (perCase.some((one) => one.present.length < expected(one.id) || (one.candidate !== null && one.candidate.length < expected(one.id)))) return null;
    return decide({ cases: perCase, length: this.lengths(), measuredAgain });
  }

  private summary(cases: ExamCase[], conditions: Condition[], verdict: Verdict, results: UnitResult[]): void {
    const out = this.#options.out;
    for (const one of this.perCase(cases, conditions)) {
      // A held_out case a candidate did not reach was not run, which is not a fail.
      const mark = (runs: readonly boolean[]): string => runs.length === 0 ? "not run" : `${runs.map((run) => (run ? "+" : "-")).join("")} ${passes(runs) ? "pass" : "fail"}`;
      out(`${one.id} (${one.split}): present ${mark(one.present)}${one.candidate === null ? "" : `, candidate ${mark(one.candidate)}`}`);
    }
    const minutes = results.reduce((sum, one) => sum + one.minutes, 0);
    const tokens = results.reduce((sum, one) => sum + totalTokens(one.usage), 0);
    const cost = results.reduce((sum, one) => sum + (one.usage.costUsd ?? 0), 0);
    out(`present: ${verdict.present.held_out} held_out, ${verdict.present.practice} practice passed; length ${verdict.length.present}`);
    if (verdict.candidate !== null) out(`candidate: ${verdict.candidate.held_out} held_out, ${verdict.candidate.practice} practice passed; length ${verdict.length.candidate}`);
    out(`${results.length} runs, ${fmtMinutes(minutes)} of model time, ${tokens} tokens${cost > 0 ? `, $${cost.toFixed(2)}` : ""}`);
    out(verdict.kept === null ? verdict.why : `${verdict.kept ? "kept" : "not kept"}: ${verdict.why}`);
  }
}
