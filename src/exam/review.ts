import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { projectPath } from "../flow/project-path.ts";
import { closedCopy, newRoot, removeCopy, runSetup, type Copy } from "./copy.ts";
import type { ReviewCase } from "./case.ts";
import { readRun, type Provider, type Usage } from "./model.ts";
import { cleanEnv, git, readJson, runJob, tail } from "./proc.ts";

/**
 * A review case through the engine's reviewer (`src/flow/review`, docs/prd/FLOW_ENGINE_PRD.md §8), reached by its interface
 * at run time, so that the exam builds and runs its build cases without it. The reviewer CLI is started through a stand-in
 * that puts it in the exam's sandbox (`review-cli.ts`). The reviewer is right when one of its reproductions fails at the
 * change, which the reviewer itself checks, and passes at the fix, which is checked here.
 */

interface Finding { title: string; detail: string; repro: { dir: string; command: string } | null; failed: boolean; tail: string | null }
interface ReviewRecord { findings: Finding[]; verdict: "pass" | "fail"; reviewer?: string }
type ReviewOutcome = { done: true; record: ReviewRecord } | { done: false; why: string };
type Review = (request: {
  step: string; repository: { checkout: string; name: string }; pr: number; base: string; head: string;
  request: string; writer: "claude" | "codex" | "unknown"; previous: never[]; dir: string;
}) => Promise<ReviewOutcome>;

const here = (name: string): string => fileURLToPath(new URL(`${name}.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url));

/** The engine's reviewer, or null when this checkout does not have it yet. */
export const loadReviewer = async (): Promise<Review | null> => {
  const path = here("../flow/review/index");
  if (!existsSync(path)) return null;
  const module = await import(path) as { review?: unknown };
  return typeof module.review === "function" ? module.review as Review : null;
};

/** Points the reviewer's CLIs at stand-ins in `binDir` that start the real ones in the exam's sandbox. */
export const sandboxReviewers = (binDir: string): void => {
  mkdirSync(binDir, { recursive: true });
  for (const provider of ["codex", "claude"] as const) {
    const key = `ACP_REVIEW_${provider.toUpperCase()}_COMMAND`;
    const real = process.env[`ACP_EXAM_${provider.toUpperCase()}_COMMAND`]?.trim() || process.env[key]?.trim() || provider;
    if (real.startsWith(binDir)) continue;
    const stub = join(binDir, provider);
    writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(here("review-cli"))} ${provider} ${JSON.stringify(real)} "$@"\n`);
    chmodSync(stub, 0o755);
    process.env[key] = stub;
  }
};

/**
 * ACP's state and temporary files for what runs in a review's worktree, inside it, as the engine sets them there
 * (`src/flow/review/run.ts`). The stand-in gives them to every call it starts, so a reproduction at the fix gets exactly
 * what one at the change gets, and neither reaches the live state.
 */
export const isolation = (dir: string): Record<string, string> => {
  const state = join(dir, ".acp-review", "state");
  const temporary = join(dir, ".acp-review", "tmp");
  mkdirSync(state, { recursive: true });
  mkdirSync(temporary, { recursive: true });
  return { ACP_STATE_DIR: state, TMPDIR: temporary };
};

/** What the engine starts in a worktree is given: its PATH and the isolation; here for what runs at the fix. */
const engineEnv = (dir: string): Record<string, string> => cleanEnv({ PATH: projectPath(), ...isolation(dir) });

/** A reproduction as the engine runs one at the change: through the stand-in's `codex sandbox`, which builds its environment. */
const reproductionArgv = (command: string): string[] => [process.env["ACP_REVIEW_CODEX_COMMAND"]!, "sandbox", "--", "/bin/sh", "-c", command];

/** Tokens of every reviewer run under a review's directory. */
export const reviewUsage = (dir: string): Usage => {
  const total: Usage = { input: 0, cachedInput: 0, output: 0, costUsd: null };
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(at, entry.name);
      const provider = (["codex", "claude"] as Provider[]).find((name) => at.endsWith(`/${name}`));
      if (provider && /^run-\d+$/.test(entry.name) && existsSync(join(path, "out"))) {
        const reading = readRun(provider, path, { code: 0, timedOut: false });
        total.input += reading.usage.input;
        total.cachedInput += reading.usage.cachedInput;
        total.output += reading.usage.output;
        if (reading.usage.costUsd !== null) total.costUsd = (total.costUsd ?? 0) + reading.usage.costUsd;
      } else {
        walk(path);
      }
    }
  };
  walk(dir);
  return total;
};

/** The files a review case's copy carries in both of its commits: the setup the reviewer runs, the condition's brief. */
export const reviewExtras = (examCase: ReviewCase, flowsDir: string, readFile: (path: string) => string | null) => {
  const brief = readFile(join(flowsDir, "briefs", "review.md"));
  return [
    ...(examCase.setup === null ? [] : [{ path: ".agent-control-plane/work.yaml", content: `setup: ${JSON.stringify(examCase.setup)}\n` }]),
    ...(brief === null ? [] : [{ path: ".agent-control-plane/flows/briefs/review.md", content: brief }]),
  ];
};

export type ReviewRun =
  | { kind: "finished"; passed: boolean; usage: Usage; detail: string }
  | { kind: "died"; why: string; usage: Usage };

/** One review of the case's change in `attempt`; graded at the fix. */
export const runReview = async (input: {
  review: Review; examCase: ReviewCase & { answer: string }; checkout: string; name: string; flowsDir: string; attempt: string;
  readFile: (path: string) => string | null;
}): Promise<ReviewRun> => {
  const { examCase, attempt } = input;
  // Without codex's sandbox the engine runs reproductions bare, where they could reach this Mac's home: no review then.
  const [codex, ...probeArgs] = reproductionArgv("exit 0");
  const probe = spawnSync(codex!, probeArgs, { cwd: attempt, env: engineEnv(attempt), stdio: "ignore", timeout: 60_000 });
  if (probe.error !== undefined || probe.status !== 0) {
    return { kind: "died", why: "codex sandbox does not run here, so a reproduction could reach this Mac's home", usage: { input: 0, cachedInput: 0, output: 0, costUsd: null } };
  }
  const extra = reviewExtras(examCase, input.flowsDir, input.readFile);
  let copy = readJson<Copy>(join(attempt, "copy.json"));
  if (copy === null || !existsSync(copy.dir)) {
    copy = closedCopy({ checkout: input.checkout, name: input.name, commit: examCase.start, base: examCase.base, extra });
    writeFileSync(join(attempt, "copy.json"), JSON.stringify(copy));
  }
  const base = git(copy.dir, ["rev-parse", "HEAD~1"]).trim();
  const outcome = await input.review({
    step: "w1.1", repository: { checkout: copy.dir, name: input.name }, pr: examCase.pr ?? 1, base, head: copy.head,
    request: examCase.request, writer: "claude", previous: [], dir: join(attempt, "review"),
  });
  const usage = reviewUsage(join(attempt, "review"));
  if (!outcome.done) return { kind: "died", why: outcome.why, usage };
  const failing = outcome.record.findings.filter((finding) => finding.failed && finding.repro !== null);
  for (const [at, finding] of failing.entries()) {
    const fix = closedCopy({ checkout: input.checkout, name: input.name, commit: examCase.answer, extra, root: newRoot() });
    try {
      const jobDir = join(attempt, `at-fix-${at + 1}`);
      const setupProblem = await runSetup(fix, examCase.setup, join(jobDir, "setup"), 30, engineEnv(fix.dir));
      if (setupProblem !== null) return { kind: "died", why: setupProblem, usage };
      cpSync(finding.repro!.dir, fix.dir, { recursive: true });
      const end = await runJob(join(jobDir, "run"), {
        argv: reproductionArgv(finding.repro!.command), cwd: fix.dir, env: engineEnv(fix.dir), limitMs: examCase.grader.minutes * 60_000,
      });
      if (end !== "lost" && !end.timedOut && end.code === 0) {
        return { kind: "finished", passed: true, usage, detail: `"${finding.title}" fails at the change and passes at the fix` };
      }
    } finally {
      removeCopy(fix);
    }
  }
  return {
    kind: "finished", passed: false, usage,
    detail: failing.length === 0 ? `no reproduction failed at the change (${outcome.record.findings.length} findings)` : `none of ${failing.length} failing reproductions passes at the fix: ${tail(join(attempt, "at-fix-1", "run", "out"), 300)}`,
  };
};

export const removeReviewCopy = (attempt: string): void => {
  const copy = readJson<Copy>(join(attempt, "copy.json"));
  if (copy !== null) removeCopy(copy);
};
