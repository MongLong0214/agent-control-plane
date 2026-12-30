import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { totalTokens, type Usage } from "./model.ts";
import { readJson } from "./proc.ts";

/**
 * What earlier exam runs found, read from their files under `<state dir>/exam/`: for resting cases that say nothing about a
 * candidate (rule 2 of packet I2) and for what a new run is expected to cost (rule 3).
 */

export interface PastResult {
  run: string;
  /** The digest of the present harness the run measured; null for a run from before it was recorded. */
  harness: string | null;
  model: string | null;
  effort: string | null;
  /** The digest of the case as it was run (`caseDigest`); null for a run from before it was recorded. */
  digest: string | null;
  /** The run reached its verdict. */
  finished: boolean;
  case: string;
  condition: "present" | "candidate";
  passed: boolean;
  minutes: number;
  tokens: number;
}

export const pastResults = (stateDir: string): PastResult[] => {
  const root = join(stateDir, "exam");
  if (!existsSync(root)) return [];
  const out: PastResult[] = [];
  for (const run of readdirSync(root).sort()) {
    const plan = readJson<{ harness?: string; model?: string; effort?: string; digests?: Record<string, string> }>(join(root, run, "plan.json"));
    const units = join(root, run, "units");
    if (plan === null || !existsSync(units)) continue;
    const finished = existsSync(join(root, run, "verdict.json"));
    for (const id of readdirSync(units)) {
      if (!statSync(join(units, id)).isDirectory()) continue;
      for (const file of readdirSync(join(units, id)).filter((name) => name.endsWith(".json"))) {
        const result = readJson<{ case: string; condition: "present" | "candidate"; passed: boolean; minutes: number; usage: Usage }>(join(units, id, file));
        if (result === null) continue;
        out.push({
          run, harness: plan.harness ?? null, model: plan.model ?? null, effort: plan.effort ?? null, digest: plan.digests?.[result.case] ?? null,
          finished, case: result.case, condition: result.condition, passed: result.passed,
          minutes: result.minutes, tokens: totalTokens(result.usage),
        });
      }
    }
  }
  return out;
};

/** How many baseline runs make a case's outcome settled. */
export const BASELINE_RUNS = 3;

/**
 * Cases that always passed or never passed in at least three runs of this present harness, with the same model and effort
 * and the case as it is now, in runs that reached their verdict: they say nothing about a candidate, so they rest.
 * Unfinished runs do not count, so that a run started again keeps the cases it began with.
 */
export const restingCases = (
  past: readonly PastResult[], now: { harness: string; model: string; effort: string; digests: Readonly<Record<string, string>> },
): Map<string, { passed: boolean; runs: number }> => {
  const byCase = new Map<string, boolean[]>();
  for (const one of past) {
    if (!one.finished || one.condition !== "present" || one.harness !== now.harness || one.model !== now.model || one.effort !== now.effort) continue;
    if (one.digest === null || one.digest !== now.digests[one.case]) continue;
    byCase.set(one.case, [...(byCase.get(one.case) ?? []), one.passed]);
  }
  const resting = new Map<string, { passed: boolean; runs: number }>();
  for (const [id, runs] of byCase) {
    if (runs.length >= BASELINE_RUNS && runs.every((passed) => passed === runs[0])) resting.set(id, { passed: runs[0]!, runs: runs.length });
  }
  return resting;
};

/** What the planned model runs are expected to cost: each case's mean from earlier runs, else the mean of all; null with no history. */
export const expectation = (past: readonly PastResult[], cases: readonly string[]): { tokens: number; minutes: number; from: number } | null => {
  if (past.length === 0) return null;
  const mean = (rows: readonly PastResult[], pick: (one: PastResult) => number): number => rows.reduce((sum, one) => sum + pick(one), 0) / rows.length;
  let tokens = 0;
  let minutes = 0;
  for (const id of cases) {
    const own = past.filter((one) => one.case === id);
    const rows = own.length > 0 ? own : past;
    tokens += mean(rows, (one) => one.tokens);
    minutes += mean(rows, (one) => one.minutes);
  }
  return { tokens: Math.round(tokens), minutes, from: past.length };
};
