/**
 * Whether a registered repository may take work: a run's start (`RunEngine.dispatch`, `Daemon.finalizeApprovedRun`)
 * and every write that reaches it through `ManagedWriteGuard` (GitHub, worktree and repository mutations). Reads,
 * Buzz and status never ask.
 *
 * A daemon's start opens its doors before it probes its checkouts (`Daemon.start`). From then until a system doctor
 * that probed a repository has reported on it, that repository is not ready; one a doctor found a blocking finding on
 * stays held until a later probing doctor finds none (the periodic `doctor_refresh`, or an operator's doctor run). A
 * repository a doctor's sweep did not reach keeps whatever it was held for: only a check that reaches it releases it. A
 * process with nothing awaited, which is every process but a serving daemon, holds nothing.
 *
 * Every repository, and work that joins none, also waits while the database's full integrity check has not passed
 * (`Db.integrityVerified`): a daemon start opens it with `quick_check` and runs the full check once its doors are open.
 */
export type WorkHold =
  | { state: "INTEGRITY_UNVERIFIED" }
  | { state: "CHECKS_PENDING" }
  | { state: "CHECK_FAILED"; findings: readonly string[] };

/** Why the work waits, in one clause. */
export const workHoldReason = (hold: WorkHold): string =>
  hold.state === "INTEGRITY_UNVERIFIED"
    ? "the database's full integrity check has not passed since the daemon opened it"
    : hold.state === "CHECKS_PENDING"
      ? "the repository's checks have not finished since the daemon started"
      : "the repository's last check failed";

/** A hold as audit evidence: its state, and a failed check's finding codes. */
export const workHoldEvidence = (hold: WorkHold): Record<string, unknown> => ({
  workHold: hold.state,
  ...(hold.state === "CHECK_FAILED" ? { findings: [...hold.findings] } : {}),
});

export class WorkReadiness {
  /** The repositories no probing doctor has reported on since the start: every one right after `awaitChecks`. */
  #pending: "ALL" | Set<string> = new Set();
  #failed = new Map<string, readonly string[]>();
  /** Runs to dispatch once released: those a start found queued, and those whose dispatch a hold refused. */
  #deferredRuns = new Set<string>();

  constructor(private readonly integrityVerified: () => boolean = () => true) {}

  /** A start that defers its repository probes: every repository waits for them. */
  awaitChecks(): void {
    this.#pending = "ALL";
    this.#failed = new Map();
  }

  /** No daemon serves: nothing is awaited and nothing is held. */
  reset(): void {
    this.#pending = new Set();
    this.#failed = new Map();
    this.#deferredRuns = new Set();
  }

  /**
   * A run to dispatch once its repositories are released: one a start found queued (the start used to dispatch them
   * itself), or one whose dispatch a hold refused. A run created later and never refused is its creator's to dispatch.
   */
  deferRun(runId: string): void {
    this.#deferredRuns.add(runId);
  }

  /** The deferred runs, in the order they were deferred. */
  deferredRuns(): string[] {
    return [...this.#deferredRuns];
  }

  /** A deferred run taken up (or no longer waiting): it is no longer resumed. */
  forgetRun(runId: string): void {
    this.#deferredRuns.delete(runId);
  }

  /**
   * What a system doctor that probed the repositories found: `failed`, each repository it found a blocking finding on,
   * with those findings' codes; `unprobed`, each repository its sweep did not reach (REPOSITORY_PROBE_NOT_REACHED). An
   * unprobed repository keeps its hold: still pending if no doctor has reported on it, still failed with its last
   * findings if its last check failed. `first` says this is the first report since the start's checks were awaited;
   * `released` names each repository a hold was lifted from.
   */
  record(failed: ReadonlyMap<string, readonly string[]>, unprobed: Iterable<string>): { first: boolean; released: string[] } {
    const first = this.#pending === "ALL";
    const heldBefore = new Set([...this.#failed.keys(), ...(this.#pending === "ALL" ? [] : this.#pending)]);
    const pending = new Set<string>();
    const nextFailed = new Map(failed);
    for (const identity of unprobed) {
      if (nextFailed.has(identity)) continue;
      const earlier = this.#failed.get(identity);
      if (earlier) nextFailed.set(identity, earlier);
      else if (this.#pending === "ALL" || this.#pending.has(identity)) pending.add(identity);
    }
    const released = [...heldBefore].filter((identity) => !nextFailed.has(identity) && !pending.has(identity)).sort();
    this.#pending = pending;
    this.#failed = nextFailed;
    return { first, released };
  }

  /** What is held now, for health.json. */
  snapshot(): {
    checksPending: boolean;
    pending: string[] | "ALL";
    failed: Array<{ repositoryIdentity: string; findings: readonly string[] }>;
  } {
    return {
      checksPending: this.#pending === "ALL" || this.#pending.size > 0,
      pending: this.#pending === "ALL" ? "ALL" : [...this.#pending].sort(),
      failed: [...this.#failed].map(([repositoryIdentity, findings]) => ({ repositoryIdentity, findings })),
    };
  }

  /** Why work on `repositoryIdentity` (or, for null, on no repository) waits, or null when it may proceed. */
  hold(repositoryIdentity: string | null | undefined): WorkHold | null {
    if (!this.integrityVerified()) return { state: "INTEGRITY_UNVERIFIED" };
    if (!repositoryIdentity) return null;
    if (this.#pending === "ALL" || this.#pending.has(repositoryIdentity)) return { state: "CHECKS_PENDING" };
    const findings = this.#failed.get(repositoryIdentity);
    return findings ? { state: "CHECK_FAILED", findings } : null;
  }
}
