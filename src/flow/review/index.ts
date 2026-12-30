import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cleanEnv, sweepAsync } from "./git.ts";
import { clearJob, jobState, startJob, tailOf, waitJob, writeAtomically } from "./jobs.ts";

/**
 * The reviewer of a pull request (docs/prd/FLOW_ENGINE_PRD.md §8, ADR-0013). Another company's model than the writer's
 * looks at the change in a temporary worktree and backs each defect with a command; the engine runs each command itself in
 * a fresh worktree, and only one that really fails sends the work back. The rest goes to the CTO as opinions.
 *
 * The daemon only looks at files: `review` writes the request into `dir`, runs the whole review as one detached job
 * (`main.ts`, the steps in `run.ts`) and waits for its outcome there. A daemon that comes back finds the job running or
 * ended; a lost one is started again and resumes from what `dir` holds.
 */

export interface ReviewRequest {
  step: string; repository: { checkout: string; name: string }; pr: number; base: string; head: string;
  request: string; writer: "claude" | "codex" | "unknown";
  previous: ReviewRecord[];            // earlier reviews of this item, oldest first
  dir: string;                         // <state dir>/reviews/<step>, survives a restart
}
/** `repro.dir` holds the reproduction's files at their paths in the repository; `tail` is the end of what it printed. */
export interface Finding { title: string; detail: string; repro: { dir: string; command: string } | null; failed: boolean; tail: string | null }
/**
 * `base` is the merge base the change was measured from. `reviewer` says which CLI and model answered, and why the other
 * one did not when it was used in its place.
 */
export interface ReviewRecord { step: string; head: string; base: string; patchId: string; ranReviewer: boolean; findings: Finding[]; verdict: "pass" | "fail"; reviewer?: string }
export type ReviewOutcome = { done: true; record: ReviewRecord } | { done: false; why: string };   // no verdict: run it again

/** The review job's own limit; every step in it has a shorter one. */
const JOB_MS = 24 * 60 * 60_000;
/** A review job lost this often in one call (its wrapper never ran or kept dying) gives no verdict for now. */
const STARTS = 3;

const mainScript = (): string => {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`./main${extension}`, import.meta.url));
};

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

/** Where the review of this head keeps everything. */
export const workDirOf = (request: Pick<ReviewRequest, "dir" | "head">): string =>
  join(resolve(request.dir), /^[0-9a-f]{7,64}$/i.test(request.head) ? request.head : createHash("sha256").update(request.head).digest("hex"));

const inFlight = new Map<string, Promise<ReviewOutcome>>();

export const review = (request: ReviewRequest): Promise<ReviewOutcome> => {
  const work = workDirOf(request);
  const running = inFlight.get(work);
  if (running) return running;
  const promise = reviewJob(request, work).finally(() => inFlight.delete(work));
  inFlight.set(work, promise);
  return promise;
};

/** Removes the review worktrees a crash left in this checkout, without holding the event loop; for the daemon's start. */
export const sweepReviewWorktrees = (checkout: string): Promise<void> => sweepAsync(checkout);

const reviewJob = async (request: ReviewRequest, work: string): Promise<ReviewOutcome> => {
  const finished = readJson<ReviewRecord>(join(work, "record.json"));
  if (finished) return { done: true, record: finished };
  mkdirSync(work, { recursive: true });
  const requestPath = join(work, "request.json");
  if (!existsSync(requestPath)) writeAtomically(requestPath, JSON.stringify({ ...request, dir: resolve(request.dir) }));
  const job = join(work, "main");
  // The job's children get a clean environment; the job itself keeps this Mac's reviewer settings.
  const settings = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
    entry[0].startsWith("ACP_REVIEW_") && entry[1] !== undefined));
  for (let starts = 0; ; starts += 1) {
    const state = jobState(job);
    if (state.kind === "lost" || state.kind === "new") {
      if (starts === STARTS) return { done: false, why: `the review job was lost ${STARTS} times before it ended` };
      clearJob(job);
      startJob(job, { argv: [process.execPath, mainScript(), work], cwd: work, env: cleanEnv(settings), limitMs: JOB_MS });
    }
    const end = await waitJob(job);
    if (end === "lost") continue;
    const outcome = readJson<ReviewOutcome>(join(job, "outcome.json"));
    // A job that ended without a verdict is forgotten, so that the next call starts it again from what `dir` holds.
    clearJob(job);
    if (outcome) return outcome;
    const why = end.timedOut ? "ran out of time" : end.error ?? `ended with ${end.signal ?? `exit ${end.code}`}`;
    return { done: false, why: `the review job ${why}: ${tailOf(join(job, "out"), 1_000).trim()}` };
  }
};
