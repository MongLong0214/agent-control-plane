import { parseGitHubIdentity } from "../core/ids.ts";
import type { GhExec } from "./github-state.ts";
import type { WorkLedger } from "./ledger.ts";

/**
 * The roadmap (docs/prd/FLOW_ENGINE_PRD.md §9.1): where a planned item goes among the others, and the issue an item came
 * from, closed once when the item ends done. The ledger keeps planned items and takes the next one; this is what it needs.
 */

/** The room left between two ranks, so that putting one item before another rarely renumbers the rest. */
export const RANK_GAP = 1024;

/** A rank between `prev` and `next` (null: no item there), or null when no whole number is left between them. */
export const rankBetween = (prev: number | null, next: number | null): number | null => {
  if (next === null) return (prev ?? 0) + RANK_GAP;
  if (prev === null) return next - RANK_GAP;
  return next - prev >= 2 ? Math.floor((prev + next) / 2) : null;
};

export interface CloseIssue {
  item: string;
  issue: number;
  /** `owner/name`. */
  github: string;
  comment: string;
}

/** What closing the issue needs, fixed when the item ends; null for a repository not on GitHub. */
export const closeIssueInput = (
  { item, issue, identity, evidence, merged }: { item: number; issue: number; identity: string; evidence: string | null; merged: number[] },
): CloseIssue | null => {
  const remote = parseGitHubIdentity(identity);
  if (!remote) return null;
  const pr = /^pr:(\d+)$/.exec(evidence ?? "")?.[1];
  const prs = [...new Set([...(pr === undefined ? [] : [Number(pr)]), ...merged])].map((number) => `#${number}`);
  return {
    item: `w${item}`,
    issue,
    github: `${remote.owner}/${remote.repo}`,
    comment: prs.length > 0 ? `Done in ${prs.join(", ")} (w${item}).` : `Done (w${item}).`,
  };
};

const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BYTES = 4 * 1024 * 1024;

const reasonOf = (result: Awaited<ReturnType<GhExec>>): string =>
  result.failure ?? `gh exited ${result.code ?? "by a signal"}: ${(result.stderr || result.stdout).trim().split("\n")[0] ?? ""}`;

/**
 * Runs the `close_issue` effects: the issue is closed with a comment naming the pull request. A stop anywhere repeats nothing
 * seen: before acting the issue is read, so one already closed is done, and a comment already there is not written again.
 * A failure leaves the effect for the next pass and is reported once per reason.
 */
export class IssueCloser {
  readonly #ledger: Pick<WorkLedger, "pendingEffects" | "startEffect" | "finishEffect">;
  readonly #gh: GhExec | null;
  readonly #onProblem: (problem: string) => void;
  readonly #reported = new Map<number, string>();
  #abort = new AbortController();
  #running: Promise<void> | null = null;

  constructor({ ledger, gh, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    ledger: Pick<WorkLedger, "pendingEffects" | "startEffect" | "finishEffect">;
    /** Null closes nothing: a control plane that is not the daemon's has no `gh`. */
    gh: GhExec | null;
    onProblem?: (problem: string) => void;
  }) {
    this.#ledger = ledger;
    this.#gh = gh;
    this.#onProblem = onProblem;
  }

  /** One pass over the pending `close_issue` effects; a pass asked for during one waits for it. */
  run(): Promise<void> {
    if (this.#gh === null) return Promise.resolve();
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    this.#running ??= this.#pass().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running?.catch(() => undefined);
  }

  async #pass(): Promise<void> {
    for (const effect of this.#ledger.pendingEffects().filter((one) => one.kind === "close_issue")) {
      if (this.#abort.signal.aborted) return;
      const input = effect.input as unknown as CloseIssue;
      if (effect.state === "pending" && !this.#ledger.startEffect(effect.id).allowed) continue;
      const closed = await this.#close(input);
      if (this.#abort.signal.aborted) return;
      if (closed === null) {
        this.#ledger.finishEffect(effect.id);
        this.#reported.delete(effect.id);
      } else if (this.#reported.get(effect.id) !== closed) {
        this.#reported.set(effect.id, closed);
        this.#onProblem(`issue ${input.issue} of ${input.github} (${input.item} is done) could not be closed and is tried again: ${closed}`);
      }
    }
  }

  /** Null when the issue is closed now; otherwise why not. */
  async #close(input: CloseIssue): Promise<string | null> {
    const gh = this.#gh!;
    const options = { timeoutMs: GH_TIMEOUT_MS, maxBytes: GH_MAX_BYTES, signal: this.#abort.signal };
    const viewed = await gh(["issue", "view", String(input.issue), "-R", input.github, "--json", "state,comments"], options);
    if (viewed.failure !== null || viewed.code !== 0) return reasonOf(viewed);
    let issue: { state?: unknown; comments?: { body?: unknown }[] };
    try {
      issue = JSON.parse(viewed.stdout) as typeof issue;
    } catch {
      return "gh issue view did not answer JSON";
    }
    if (issue.state === "CLOSED") return null;
    const commented = (issue.comments ?? []).some((comment) => comment.body === input.comment);
    const closed = await gh(["issue", "close", String(input.issue), "-R", input.github, ...(commented ? [] : ["--comment", input.comment])], options);
    return closed.failure === null && closed.code === 0 ? null : reasonOf(closed);
  }
}
