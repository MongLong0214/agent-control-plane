import type { Verdict } from "./advance.ts";

/**
 * The CI table of docs/prd/FLOW_ENGINE_PRD.md §8, read top to bottom, first match wins. Pure: it reads what one pull request
 * shows now and nothing else.
 */

/** A check run on the head commit; a job of a workflow run when `runId` is set. */
export interface CheckRun {
  kind: "check";
  name: string;
  /** COMPLETED, IN_PROGRESS, QUEUED, WAITING, PENDING or REQUESTED. */
  status: string;
  /** SUCCESS, FAILURE, CANCELLED, ...; null until it completes. */
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** The steps the job ran; null when GitHub gave no count. */
  steps: number | null;
  /** The workflow run the job belongs to; null for a check no workflow made. */
  runId: number | null;
  /** The workflow that run is of: two workflows may have a job of the same name. */
  workflowId: number | null;
  /** The app that made the check: two CI apps may each have a check of the same name. */
  appId?: number | null;
  url: string | null;
  /** GitHub's id for the check run itself. */
  id?: string;
}

/** A commit status, set through the statuses API. */
export interface StatusCheck {
  kind: "status";
  context: string;
  /** SUCCESS, PENDING, EXPECTED, ERROR or FAILURE. */
  state: string;
  createdAt: string | null;
  url: string | null;
}

export type Check = CheckRun | StatusCheck;

export interface PullRequest {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  title: string;
  body: string;
  createdAt: string;
  /** When it merged; null or absent when it did not. */
  mergedAt?: string | null;
  /** When the head commit was made (its committer date); null or absent when GitHub did not say. */
  committedAt?: string | null;
  author: string | null;
  /** The checks of the head commit: [] when it has none, null when they could not be read for that commit. */
  checks: Check[] | null;
}

export interface FailedCheck {
  name: string;
  url: string | null;
  runId: number | null;
}

export interface CiReading {
  verdict: Verdict;
  /** The checks that ran and failed. */
  failed: FailedCheck[];
  /** The workflow runs with a job that never got a runner. */
  unstarted: number[];
}

const FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]);
const GOOD = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

type Class = "good" | "failed" | "unstarted" | "cancelled" | "pending";

const at = (time: string | null): number => (time === null ? Number.POSITIVE_INFINITY : Date.parse(time));

/** The latest attempt of each check of each app and workflow: the one started last, one not started yet counting as the latest. */
const latest = (checks: readonly Check[]): Check[] => {
  const kept = new Map<string, Check>();
  for (const check of checks) {
    const key = check.kind === "check" ? `check:${check.appId ?? ""}:${check.workflowId ?? ""}:${check.name}` : `status:${check.context}`;
    const before = kept.get(key);
    const time = check.kind === "check" ? check.startedAt : check.createdAt;
    const beforeTime = before === undefined ? null : before.kind === "check" ? before.startedAt : before.createdAt;
    if (before === undefined || at(time) >= at(beforeTime)) kept.set(key, check);
  }
  return [...kept.values()];
};

const classOf = (check: Check): Class => {
  if (check.kind === "status") {
    if (check.state === "SUCCESS") return "good";
    return check.state === "ERROR" || check.state === "FAILURE" ? "failed" : "pending";
  }
  if (check.status !== "COMPLETED") return "pending";
  const conclusion = check.conclusion ?? "";
  if (GOOD.has(conclusion)) return "good";
  if (FAILED.has(conclusion)) return "failed";
  // A job that never got a runner is cancelled with no step run. Only a workflow's job has steps to count.
  if (conclusion === "CANCELLED") return check.runId !== null && check.steps === 0 ? "unstarted" : "cancelled";
  // STALE, and anything GitHub may add.
  return "pending";
};

/**
 * A job that failed after another job of the same run was cancelled gathers the others' results: it fails because they
 * did not finish, and is not a failure of its own (run 52646150835: `verify` after `vitest` got no runner). A cancelled
 * job that did start counts the same way, since a cancelled run is no failure (§13.7).
 */
const gathers = (check: CheckRun, cancelled: readonly CheckRun[]): boolean =>
  check.runId !== null && check.startedAt !== null &&
  cancelled.some((other) => other.runId === check.runId && other.completedAt !== null && Date.parse(check.startedAt!) >= Date.parse(other.completedAt));

/** The cancelled jobs a verdict hangs on whose steps were not read: did one never get a runner? None when anything else decides. */
export const uncounted = (pr: PullRequest): CheckRun[] => {
  const reading = pr.checks === null ? null : ciVerdict({ ...pr, mergeable: pr.mergeable === "UNKNOWN" ? "MERGEABLE" : pr.mergeable });
  return reading?.verdict !== "pending" ? []
    : latest(pr.checks!).flatMap((check) => (check.kind === "check" && classOf(check) === "cancelled" && check.runId !== null && check.steps === null ? [check] : []));
};

export const ciVerdict = (pr: PullRequest, options: { ciNone?: boolean } = {}): CiReading => {
  const reading = (verdict: Verdict, failed: FailedCheck[] = [], unstarted: number[] = []): CiReading => ({ verdict, failed, unstarted });
  if (pr.state === "MERGED") return reading("merged");
  if (pr.state === "CLOSED") return reading("closed");
  if (pr.mergeable === "CONFLICTING") return reading("conflict");

  const checks = pr.checks === null ? null : latest(pr.checks);
  const classed = (checks ?? []).map((check) => ({ check, cls: classOf(check) }));
  const cancelled = classed.flatMap(({ check, cls }) => (check.kind === "check" && (cls === "unstarted" || cls === "cancelled") ? [check] : []));
  const failed = classed.flatMap(({ check, cls }) =>
    cls === "failed" && !(check.kind === "check" && gathers(check, cancelled))
      ? [{ name: check.kind === "check" ? check.name : check.context, url: check.url, runId: check.kind === "check" ? check.runId : null }]
      : []);
  if (failed.length > 0) return reading("fail", failed);

  const unstarted = [...new Set(classed.flatMap(({ check, cls }) => (cls === "unstarted" && check.kind === "check" ? [check.runId!] : [])))];
  if (unstarted.length > 0) return reading("unstarted", [], unstarted);

  if (checks === null) return reading("pending");
  if (checks.length === 0 && !options.ciNone) return reading("pending");
  if (classed.some(({ cls }) => cls !== "good")) return reading("pending");
  if (pr.mergeable === "UNKNOWN") return reading("pending");
  return reading("pass");
};
