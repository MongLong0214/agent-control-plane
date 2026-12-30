/**
 * The exam's verdict (docs/prd/FLOW_ENGINE_PRD.md §10, §13.14; ADR-0014). A case passes on the majority of its runs; the
 * score is the number of cases passed. A candidate stays when it passes more `held_out` cases than the present harness, or
 * as many and is shorter. A lead of exactly one case is measured once more, on the cases that differ, before it counts.
 */

export type Split = "practice" | "held_out";

export interface CaseResult {
  id: string;
  split: Split;
  /** Passed or not, one entry per finished run. */
  present: readonly boolean[];
  candidate: readonly boolean[] | null;
}

export interface Scores {
  practice: number;
  held_out: number;
}

export interface Verdict {
  present: Scores;
  candidate: Scores | null;
  length: { present: number; candidate: number | null };
  /** `held_out` cases whose majority differs between the two harnesses. */
  differing: string[];
  /** The lead is exactly one and has not been measured again yet. */
  again: boolean;
  /** null without a candidate, or while it is to be measured again. */
  kept: boolean | null;
  why: string;
  /** Where a candidate's verdict was reached: on the practice cases when it did no better there. */
  stage?: "practice" | "held_out";
}

export const passes = (runs: readonly boolean[]): boolean => runs.filter(Boolean).length * 2 > runs.length;

const scores = (cases: readonly CaseResult[], side: "present" | "candidate"): Scores => {
  const out: Scores = { practice: 0, held_out: 0 };
  for (const one of cases) {
    const runs = one[side];
    if (runs !== null && passes(runs)) out[one.split] += 1;
  }
  return out;
};

export const decide = (input: {
  cases: readonly CaseResult[];
  length: { present: number; candidate: number | null };
  /** The cases that differed were already run again. */
  measuredAgain: boolean;
}): Verdict => {
  const present = scores(input.cases, "present");
  const withCandidate = input.cases.some((one) => one.candidate !== null) && input.length.candidate !== null;
  if (!withCandidate) {
    return { present, candidate: null, length: input.length, differing: [], again: false, kept: null, why: "measured the present harness" };
  }
  const candidate = scores(input.cases, "candidate");
  const differing = input.cases
    .filter((one) => one.split === "held_out" && one.candidate !== null && passes(one.present) !== passes(one.candidate))
    .map((one) => one.id);
  const lead = candidate.held_out - present.held_out;
  const shorter = input.length.candidate! < input.length.present;
  const base = { present, candidate, length: input.length, differing };
  if (Math.abs(lead) === 1 && !input.measuredAgain) {
    return { ...base, again: true, kept: null, why: `a lead of one ${lead > 0 ? "for" : "against"} the candidate: the cases that differ run again` };
  }
  if (lead > 0) return { ...base, again: false, kept: true, why: `the candidate passes ${lead} more held_out case${lead === 1 ? "" : "s"}` };
  if (lead < 0) return { ...base, again: false, kept: false, why: `the candidate passes ${-lead} fewer held_out case${lead === -1 ? "" : "s"}` };
  return shorter
    ? { ...base, again: false, kept: true, why: `the same held_out score and ${input.length.present - input.length.candidate!} characters shorter` }
    : { ...base, again: false, kept: false, why: "the same held_out score and not shorter" };
};

/**
 * A candidate runs on the practice cases first and goes on to the held_out ones only when it did better there: more practice
 * cases passed, or as many and shorter, the same measure the held_out verdict uses.
 */
export const practiceGate = (input: { cases: readonly CaseResult[]; length: { present: number; candidate: number } }): { better: boolean; why: string } => {
  const practice = input.cases.filter((one) => one.split === "practice");
  const present = scores(practice, "present").practice;
  const candidate = scores(practice, "candidate").practice;
  if (candidate > present) return { better: true, why: `the candidate passes ${candidate - present} more practice case${candidate - present === 1 ? "" : "s"}` };
  if (candidate === present && input.length.candidate < input.length.present) return { better: true, why: "the same practice score and shorter" };
  return {
    better: false,
    why: candidate < present ? `the candidate passes ${present - candidate} fewer practice cases; held_out not run` : "the same practice score and not shorter; held_out not run",
  };
};
