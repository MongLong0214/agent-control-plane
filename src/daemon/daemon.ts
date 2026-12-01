import { resumeRetirements, retireProject } from '../registry/project-retirement.ts';
import { projectCi } from '../registry/project-ci.ts';
import { drainingRotationFor } from "../registry/canonical-cto-rotation.ts";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ControlPlane } from "../app/control-plane.ts";
import { retryDeferredNotices } from "../ceo/ceo-incident-notices.ts";
import { routeOwnerlessStalls, routePostMergeStall } from "../ceo/ownerless-stalls.ts";
import { outboxDeliveryReadback } from "../outbox/outbox.ts";
import { readReviewRoundSources, summarizeReviewRounds, type ReviewRoundSummary } from "../review/review-round-summary.ts";
import { AGENTCTL_CAPACITY_OBSERVATION_SOURCE, RefreshTrigger } from "../capacity/capacity-monitor.ts";
import { COLLECTOR_TIMEOUT_MS } from "../capacity/usage-collectors.ts";
import { RECONCILE_SWEEP_BUDGET_MS } from "../conversation/turn-coordinator.ts";
import {
  CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON,
  CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON,
  CONTINUITY_RUNTIME_LOST_REVOCATION_REASON,
  type RequiredRole,
  type RoleCoveragePlan,
  coverageRevocationReason,
} from "../continuity/continuity-kernel.ts";
import { digestOf } from "../core/digest.ts";
import { DARWIN_START_TOKEN, readProcessStartToken } from "../core/process-argv.ts";
import { lstartSecondStartMs, nativeStartIsInLstartSecond, processStartedAt } from "../core/process-identity.ts";
import { acpError, type Decision, allow, deny, isAcpError } from "../core/errors.ts";
import { normalizeRemoteIdentity } from "../core/ids.ts";
import { parseGitHubIdentity } from "../bootstrap/github-write-port.ts";
import { git, readBlob, remoteUrl, toplevel } from "../git/git.ts";
import { canonical } from "../guard/workspace-probe.ts";
import type { ProjectRecord } from "../registry/project-registry.ts";
import type { RepositoryRecord } from "../registry/repository-registry.ts";
import type { NodeIdUnrecorded } from "../registry/repository-rename.ts";
import { ReasonCode, type ReasonCode as ReasonCodeValue } from "../core/reason-codes.ts";
import type { BuzzMentionCounters } from "../buzz/buzz-mention-subscriber.ts";
import {
  CONTINUITY_MODE_MAX_AGE_MS,
  CONTINUITY_PAUSE_INCOMPLETE_FAILOVER_REASON,
  CONTINUITY_PAUSE_OWNER_FIELDS,
  CONTINUITY_PAUSE_RUNTIME_LOST_REASON,
} from "../run/run-engine.ts";
import { BOOTSTRAP_PLAN_TASKS, receiptProcessIsRunning } from "../run/task-graph.ts";
import { TASK_WRITE_TARGET_RECORDED, TaskWriteTargets } from "../run/task-write-target.ts";
import { currentBindingOf } from "../domain/fixed-role-runtime.ts";
import { TERMINAL_RUN_STATES } from "../domain/run-state.ts";
import {
  BOOTSTRAP_PLAN_RECOVERY_WAKE,
  BOOTSTRAP_RESULT_RECOVERY_WAKE,
  BOOTSTRAP_REVIEW_RETRY_WAKE,
  SESSION_WAKE_TRIGGER_COMPLETED,
  ProvisionedSessionRuntime,
  planRecoveryTriggerId,
  planRecoveryTriggerKind,
  resultRecoveryTriggerId,
  resultRecoveryTriggerKind,
  reviewRetryTriggerId,
  reviewRetryTriggerKind,
  STANDARD_CONTINUATION_STATE,
  STANDARD_WORK_CONTINUATION_STALLED,
  STANDARD_WORK_CONTINUATION_WAKE,
  standardWorkContinuationTriggerId,
  standardWorkContinuationTriggerKind,
} from "../runtime/provisioned-session-runtime.ts";
import {
  resolveDoctorHealth,
  type DoctorHealthAttempt,
  type DoctorHealthSnapshot,
  type DoctorReport,
  type DoctorScope,
  type Finding,
} from "../doctor/doctor.ts";
import { isProjectlessBootstrap } from "../bootstrap/bootstrap-plan.ts";
import { REPAIR_OWNER_APPROVAL_OPERATION } from "../doctor/repair.ts";
import { OWNERLESS_STALL_OWED, type ReleasedPipelineAttempt } from "../doctor/watchdog.ts";
import { StopFailure } from "./graceful-stop.ts";
import { type CrashLoopFile, backoffSecondsFor, clearCrashLoopFile, countStartupFailure, readCrashLoopFile } from "./crash-loop.ts";
import { reapOrphanedReviewerEgress } from "../runtime/reviewer-egress.ts";
import {
  TRANSIENT_START_FINDING_CODES, TRANSIENT_START_FINDING_PREFIXES, classifyStartFinding, describeServingStall,
  describeStartStall, type StartStall,
} from "./start-stall.ts";
import type { Db } from "../db/database.ts";
import { fullIntegrityCheck } from "../db/full-integrity-check.ts";
import { type BackgroundWorkToken, runAsBackgroundWork } from "../core/background-work.ts";
import { EVERY_REPOSITORY_REACHED, FAILURE_CLEARED_REPORT, PROBING_DOCTOR_REPORT } from "../doctor/probing-reports.ts";
import { workHoldEvidence, workHoldReason } from "../core/work-readiness.ts";
import { routeUnreleasedWorkerOrphans } from "../run/worker-orphan-routing.ts";
import {
  ArtifactKind,
  Role,
  type RoleBinding,
  RunKind,
  type RunRow,
  RunState,
  SessionLifecycle,
  TaskState,
  roleKeyFor,
} from "../domain/types.ts";
import { buildAcceptanceReport } from "../export/acceptance-report.ts";
import { RunEvidenceExporter } from "../export/run-evidence.ts";
import {
  acknowledgeTerminalTelegramReply,
  IngressGuard,
  ownerApprovalPayload,
} from "../ingress/ingress-guard.ts";
import type { OwnerApprovalReceipt } from "../ceo/owner-authority.ts";
import {
  AgentOwnedWaits,
  type AgentWaitDeadlines,
  type AgentWaitSweepReport,
  DEFAULT_AGENT_WAIT_DEADLINES,
} from "../ceo/agent-owned-waits.ts";
import { ROLE_ATTACHMENT_OPERATION, RoleAttachmentCredentials } from "../session/role-attachment-credentials.ts";
import type { SessionRecord } from "../session/session-registry.ts";
import type { BuzzAdapter } from "../buzz/buzz-adapter.ts";
import {
  ApprovedRunFinalizer,
  type DaemonFinalizationAuthorities,
  type ReclaimedFinalizationAttempt,
  type FinalizationResult,
} from "./finalizer.ts";
import {
  probeSessionLiveness,
  recoverDeadCanonicalBinding,
  DEAD_BINDING_SWEEP_ACTOR,
} from "./dead-binding-recovery.ts";
import { SingleInstanceLock } from "./single-instance.ts";
import { isAdoptedCanonicalRuntime } from "../registry/canonical-self-claim.ts";
import { readProcessGroup } from "../bootstrap/attempt-writer-group.ts";

/**
 * How often the sensor tick refreshes capacity and re-evaluates continuity.
 *
 * This must stay below CONTINUITY_MODE_MAX_AGE_MS. Dispatch re-evaluates a SURVIVAL verdict
 * older than that window, so a tick slower than the window would let dispatch act on a verdict
 * the tick was supposed to have refreshed — and the two were independent literals in different
 * files, meaning a change to either silently changed what the other meant (#454).
 *
 * `assertContinuityFreshnessOrdering` below fails at startup if the relationship is broken,
 * because a comment saying "keep these in step" is not a thing that keeps them in step.
 */
/**
 * What a capacity read may take **while the daemon is coming up, or parked**.
 *
 * Sized against the measured cost of one healthy pass — Claude answers in ~2s and the Codex
 * app-server in ~3s — because failing to read a quota must never be the same event as failing
 * to start. Here, abandoning is the right outcome: the daemon comes up and the periodic refresh
 * supplies what the startup sweep did not.
 *
 * It is the wrong budget for that periodic refresh, and it was being used there too. See
 * `sweepBudgetMs`.
 */
/**
 * How long a mention subscriber may report zero frames before that is worth saying.
 *
 * Ten minutes, chosen against the two things it has to sit between: a daemon restart, after which
 * zero is simply "nothing has been sent yet", and a real delivery outage, where zero is the only
 * symptom there is. Shorter and every restart reports a defect; much longer and the one signal
 * for this path stays quiet through an afternoon of lost mentions.
 */
const BUZZ_MENTION_SILENCE_GRACE_MS = 600_000;

const STARTUP_CAPACITY_REFRESH_BUDGET_MS = 15_000;

/**
 * #954 — how long a live incumbent keeps its binding while the coverage plan cannot staff its role.
 *
 * A revocation is durable and only a claim can undo it, while the cause is often momentary: measured
 * on the live deployment, coverage was whole again 2m29s after the revocation it caused. So an
 * incumbent whose exact process is still running keeps its binding, and its work, through this
 * window. New work is not dispatched meanwhile, because dispatch reads the target's capacity itself
 * (`RunEngine.dispatch`). If the role is still unstaffable when the window ends, affected work is
 * paused and the binding revoked exactly as before. A dead or unidentified incumbent is revoked at
 * once. The window is dated from the hold's own audit row, so a daemon restart does not renew it.
 */
export const COVERAGE_REVOCATION_GRACE_MS = 10 * 60_000;

/** A start recorded in the kernel's own form rather than as `ps` lstart text. */
const NATIVE_START_TOKEN = /^(?:darwin-tv|linux-clk):/;

/**
 * #954 — whether a session's exact process is still the one running under its pid.
 *
 * A session records its start in one of two forms: a native token (`darwin-tv:`/`linux-clk:`)
 * where its caller verified one, or `ps -o lstart=` text, which `SessionRegistry.create` derives
 * by default for the CTO launch and continuity provisioning paths. A native record is compared
 * with a native reading. An lstart record is compared with an lstart reading and, because that
 * text has whole-second precision and cannot tell apart a replacement started in the same second,
 * the running process's native start must also precede the session row. The recorded process was
 * alive when the row was written (the lstart is read from the live pid at write time), so a process
 * that started before the row and holds its pid is that process: a replacement can start only after
 * the original exited. Where no epoch-bearing native start can be read, the hold is refused.
 */
export const recordedProcessIsRunning = (
  session: Pick<SessionRecord, "osPid" | "osProcessStartedAt" | "createdAt">,
  read: { native(pid: number): string | null; lstart(pid: number): string | null } = {
    native: readProcessStartToken,
    lstart: processStartedAt,
  },
): boolean => {
  if (session.osPid == null) return false;
  if (session.osProcessStartedAt == null) return false;
  const native = read.native(session.osPid);
  if (/^(?:darwin-tv|linux-clk):/.test(session.osProcessStartedAt)) return native === session.osProcessStartedAt;
  if (read.lstart(session.osPid) !== session.osProcessStartedAt) return false;
  // The lstart read and the native reads must describe one process: a pid reused between them
  // changes the native start, so the two answers could otherwise come from different processes.
  if (read.native(session.osPid) !== native) return false;
  const started = DARWIN_START_TOKEN.exec(native ?? "");
  if (started === null) return false;
  // `createdAt` is truncated to the millisecond, so the start is compared at the same resolution.
  return Number(started[1]) * 1000 + Math.floor(Number(started[2]) / 1000) <= Date.parse(session.createdAt);
};

/**
 * What a full sweep may take, derived from the work rather than from a healthy day.
 *
 * `CapacityMonitor.refresh` loops the registered providers **one at a time** and each collector
 * may run to `COLLECTOR_TIMEOUT_MS`. A budget smaller than that product does not bound the
 * sweep — it guarantees the sweep is cut short whenever a single provider is slow, and the
 * providers that never got their turn are left with no fresh observation at all.
 *
 * Measured 2026-08-19 with the startup budget in both places: **24 of the ~30 periodic sweeps in
 * two hours were abandoned**, and each abandonment was followed ~27 seconds later by the CEO
 * role going uncovered for about three and a half minutes. The comment on the old constant said
 * it "bounds the sum, so one unresponsive provider cannot spend the others' time" — with a
 * sequential loop that is not what it did. It spent their time and then cut them off.
 *
 * This is #613 and #614 in a third place: a budget that was right for one phase, applied to
 * another, and measured against the case where nothing is slow.
 */
export const sweepBudgetMs = (providerCount: number): number =>
  providerCount * COLLECTOR_TIMEOUT_MS + STARTUP_CAPACITY_REFRESH_BUDGET_MS;

const DEFAULT_CAPACITY_REFRESH_MS = 4 * 60_000;

/**
 * #734 — how old a system doctor evaluation may be before a reader is told `STALE` instead of
 * its last value. Bound against the capacity-sensor cadence rather than picked independently:
 * that tick is what re-evaluates the doctor outside startup (both periodically and reactively
 * on a provider failure, via `reconcileContinuity`), so a window shorter than its interval
 * would report every report as expired the instant it landed. `assertDoctorFreshnessOrdering`
 * refuses that configuration at start, the same way `assertContinuityFreshnessOrdering` already
 * refuses one for the continuity verdict it bounds.
 */
const DEFAULT_DOCTOR_FRESHNESS_MS = 3 * DEFAULT_CAPACITY_REFRESH_MS;

const assertDoctorFreshnessOrdering = (capacityRefreshMs: number, doctorFreshnessMs: number): void => {
  if (capacityRefreshMs >= doctorFreshnessMs) {
    throw acpError(
      ReasonCode.INVALID_ARGUMENT,
      "the doctor freshness window must be longer than the capacity refresh interval that renews it",
      { capacityRefreshMs, doctorFreshnessMs },
    );
  }
};

/**
 * Refuses a configuration where the tick cannot keep the verdict fresh.
 *
 * Called at start rather than trusted: the two values live in different files, and the failure
 * it prevents is silent — dispatch acting on a SURVIVAL verdict the tick was supposed to have
 * refreshed, with nothing anywhere reporting a contradiction.
 */
const assertContinuityFreshnessOrdering = (refreshMs: number): void => {
  if (refreshMs >= CONTINUITY_MODE_MAX_AGE_MS) {
    throw acpError(
      ReasonCode.INVALID_ARGUMENT,
      "capacity refresh interval must be shorter than the continuity freshness window",
      { refreshMs, continuityWindowMs: CONTINUITY_MODE_MAX_AGE_MS },
    );
  }
};

/**
 * Refuses a configuration where a sweep cannot finish before the next one starts.
 *
 * `runPeriodic` has a failure backoff and no overlap guard, so a sweep that outlives its
 * interval runs alongside its successor and both compete for the same sequential collectors.
 * Checked at start for the same reason as the ordering above: the two values are derived in
 * different places, and the failure is silent.
 */
const assertSweepFitsItsInterval = (refreshMs: number, budgetMs: number, providerCount: number): void => {
  if (budgetMs >= refreshMs) {
    throw acpError(
      ReasonCode.INVALID_ARGUMENT,
      "a capacity sweep may take longer than the interval between sweeps",
      { budgetMs, refreshMs, providerCount, collectorTimeoutMs: COLLECTOR_TIMEOUT_MS },
    );
  }
};

export interface DaemonOptions {
  stateDir: string;
  /**
   * `agentcpd.lock` the caller already holds (migrate-before-start). The entry point takes it before it
   * judges the start or opens the database, and hands it here so the daemon runs under the same lease
   * instead of taking a second one. Absent, `start()` acquires it, as before.
   */
  lock?: SingleInstanceLock;
  watchdogIntervalMs?: number;
  deliveryIntervalMs?: number;
  /** Keeps the daemon-owned structured capacity sensors inside their freshness window. */
  capacityRefreshIntervalMs?: number;
  buzz?: BuzzAdapter;
  /** Consecutive start failures before the supervisor should back off harder. */
  crashLoopThreshold?: number;
  /**
   * How long a stop waits for the work its start set off in the background (`stop`) before it goes on without it;
   * `STOP_SETTLE_MS` when absent.
   */
  stopSettleMs?: number;
  /** How long the whole capacity refresh may hold startup before it is abandoned. */
  capacityRefreshBudgetMs?: number;
  /**
   * How often a parked daemon re-reads its own sensors without being asked. The operator door
   * must not be the only way out of a park: the block it exists for is the one an automatic
   * collector can also clear, and release-and-exit used to get that re-read for free from the
   * supervisor's restart.
   */
  bootstrapRecheckIntervalMs?: number;
  /** How often the daemon asks its receipt port about every unresolved turn (#639 contract 6). */
  turnReconcileIntervalMs?: number;
  /**
   * How long one turn-reconciliation pass may run before it stops issuing new lookups. Defaults
   * to `RECONCILE_SWEEP_BUDGET_MS`; overridable so a caller sizing `turnReconcileIntervalMs` down
   * (tests, a tighter deployment) can keep the budget-fits-its-interval invariant satisfied
   * without waiting the production default out — the same pairing `capacityRefreshBudgetMs`
   * already gives the capacity sweep.
   */
  turnReconcileBudgetMs?: number;
  /**
   * #734 — how old a persisted system doctor evaluation may be before it is reported `STALE`
   * rather than reused as current. Must be strictly greater than the effective capacity
   * refresh interval; see `assertDoctorFreshnessOrdering`.
   */
  doctorFreshnessMs?: number;
  /**
   * #1189 B4/B6/B7/B10 — how long an agent-owned wait (an unresolved escalation, a CEO review, a
   * FINAL_REVISE not dispatched again, a continuity hold) sits before its next deadline step. Each kind
   * falls back to `DEFAULT_AGENT_WAIT_DEADLINES`.
   */
  agentWaitDeadlines?: Partial<AgentWaitDeadlines>;
}

/**
 * The doctor finding, reduced to what a caller outside the daemon can act on. The daemon
 * decides whether to park on the *codes* of the blocking findings, so they have to survive
 * `reconcile()` rather than being collapsed into `doctorStatus` alone.
 */
export interface BlockingFinding {
  code: string;
  severity: string;
  scope: string;
}

export interface ReconcileReport {
  activeBindings: number;
  resumedRuns: string[];
  expiredClaims: number;
  expiredMessages: number;
  orphanedExecutions: string[];
  sessionsMarkedError: string[];
  reclaimedFinalizationAttempts: ReclaimedFinalizationAttempt[];
  /** #1344 — the candidate pipeline attempts an ended daemon left RUNNING, released by this reconcile. */
  releasedCandidateAttempts: ReleasedPipelineAttempt[];
  resumedFinalizations: string[];
  doctorStatus: string;
  blockingFindings: BlockingFinding[];
  /** Present when this start went through a bootstrap park, so the printed report says so. */
  bootstrapParked?: boolean;
}

/** What a serving daemon's failed full integrity_check is told as (`DATABASE_INTEGRITY_FAILED`, start-stall.ts). */
const DATABASE_INTEGRITY_FINDING: BlockingFinding = { code: "DATABASE_INTEGRITY_FAILED", severity: "CRITICAL", scope: "database" };

/**
 * A serving start: its report, for the stalls its later checks record and tell; the token its background work runs
 * under, which a stop cancels so nothing it set off writes after; and the abort of its full integrity check's worker.
 */
interface ServingStart {
  report: ReconcileReport;
  background: BackgroundWorkToken;
  integrity: AbortController;
}

/** How long a stop waits for its start's background work before it goes on without it (`Daemon.stop`). */
const STOP_SETTLE_MS = 10_000;

/** Which of `work` (by name) has not settled within `ms`; none once all have. */
const settleWithin = async (ms: number, work: ReadonlyArray<readonly [string, Promise<unknown>]>): Promise<string[]> => {
  const pending = new Set(work.map(([name]) => name));
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  const settled = Promise.all(work.map(async ([name, promise]) => {
    await promise.catch(() => undefined);
    pending.delete(name);
  }));
  try {
    await Promise.race([settled, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return [...pending];
};

/** The work a start resumes once its deferred checks release it (`Daemon.startupChecksSettled`). */
export interface StartupWork {
  resumedRuns: string[];
  resumedFinalizations: string[];
}

/**
 * What `WorkReadiness` holds after a system doctor that probed the repositories: each repository it found a blocking
 * finding on, with those findings' codes, and each its sweep did not reach (REPOSITORY_PROBE_NOT_REACHED, which is not
 * blocking but is no pass either). A repository finding is scoped `repository:<identity>`.
 */
const repositoryHoldsOf = (findings: readonly Finding[]): { failed: Map<string, string[]>; unprobed: string[] } => {
  const failed = new Map<string, string[]>();
  const unprobed: string[] = [];
  for (const finding of findings) {
    if (!finding.scope.startsWith("repository:")) continue;
    const identity = finding.scope.slice("repository:".length);
    if (finding.code === "REPOSITORY_PROBE_NOT_REACHED") unprobed.push(identity);
    else if (finding.blocking) failed.set(identity, [...(failed.get(identity) ?? []), finding.code]);
  }
  return { failed, unprobed };
};

/**
 * The episode of one failure a serving daemon tells (`describeServingStall`): the failure itself and when it began, read
 * from records that outlast a start, so it is told once however often the daemon restarts while it lasts, and again if
 * it clears and comes back. A doctor finding began after the last probing doctor that reached it and did not find it
 * blocking (`FAILURE_CLEARED_REPORT`: a repository the sweep did not reach never counts), 0 when none did;
 * DATABASE_INTEGRITY_FAILED, which no doctor finds, after the last full integrity check that passed.
 */
const servingEpisodeOf = (db: Db, finding: { code: string; scope: string }): string => {
  const since = finding.code === "DATABASE_INTEGRITY_FAILED"
    ? db.get<{ id: number | null }>(
      `SELECT MAX(event_id) AS id FROM audit_events WHERE kind = 'DATABASE_INTEGRITY_VERIFIED'`,
    )?.id ?? 0
    : db.get<{ id: number | null }>(
      `SELECT MAX(event_id) AS id FROM audit_events WHERE ${FAILURE_CLEARED_REPORT}`,
      [finding.code, finding.scope, finding.scope],
    )?.id ?? 0;
  return `${finding.code}|${finding.scope}|${since}`;
};

/**
 * The episode of a serving daemon's TRANSIENT crash loop: when the last probing doctor that reached every repository and
 * did not find a TRANSIENT-only blocking set ran (0 when none did), so one that lasts across restarts is told once.
 */
const transientEpisodeOf = (db: Db): string => {
  const transientCode = [
    `json_extract(f.value, '$.code') IN (${TRANSIENT_START_FINDING_CODES.map(() => "?").join(", ")})`,
    ...TRANSIENT_START_FINDING_PREFIXES.map(() => `json_extract(f.value, '$.code') LIKE ?`),
  ].join(" OR ");
  const since = db.get<{ id: number | null }>(
    `SELECT MAX(event_id) AS id FROM audit_events WHERE ${PROBING_DOCTOR_REPORT} AND ${EVERY_REPOSITORY_REACHED}
        AND NOT (EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS f WHERE json_extract(f.value, '$.blocking') = 1)
                 AND NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS f
                                  WHERE json_extract(f.value, '$.blocking') = 1 AND NOT (${transientCode})))`,
    [...TRANSIENT_START_FINDING_CODES, ...TRANSIENT_START_FINDING_PREFIXES.map((prefix) => `${prefix}%`)],
  )?.id ?? 0;
  return `TRANSIENT|${since}`;
};

/**
 * How many of the latest system doctors that probed the repositories, newest first and back to the first that did
 * not, found a blocking set that was TRANSIENT only: read from their DOCTOR_REPORT records, so a restart does not reset
 * it. A start's own doctor, which probes no repository (HOST_PROBES_DEFERRED), is passed over. Counted up to `limit`.
 */
const transientStreakOf = (db: Db, limit: number): number => {
  let streak = 0;
  const reports = db.all<{ evidence_json: string }>(
    `SELECT evidence_json FROM audit_events
      WHERE kind = 'DOCTOR_REPORT' AND json_valid(evidence_json) AND json_extract(evidence_json, '$.scope') = 'system'
      ORDER BY event_id DESC LIMIT ?`,
    [limit * 2 + 2],
  );
  for (const { evidence_json } of reports) {
    const findings = (JSON.parse(evidence_json) as { findings?: unknown }).findings;
    if (!Array.isArray(findings)) break;
    const typed = findings as Array<{ code?: unknown; blocking?: unknown }>;
    if (typed.some((finding) => finding.code === "HOST_PROBES_DEFERRED")) continue;
    const blocking = typed.filter((finding) => finding.blocking === true).map((finding) => String(finding.code));
    const transientOnly = blocking.length > 0 &&
      blocking.every((code) => classifyStartFinding({ code, severity: "ERROR", scope: "" }).cause === "TRANSIENT");
    if (!transientOnly) break;
    streak += 1;
    if (streak >= limit) break;
  }
  return streak;
};

/** Methods exposed by the authenticated local operator socket. */
export const OPERATOR_METHOD = {
  DOCTOR_RUN: "doctor.run",
  RUN_SHOW: "run.show",
  RUN_LIST: "run.list",
  RUN_EXPORT: "run.export",
  BASELINE_EXPORT: "baseline.export",
  RUN_CANCEL: "run.cancel",
  CONTINUITY_STATUS: "continuity.status",
  OUTBOX_RETRY: "outbox.retry",
  OWNER_APPROVE: "owner.approve",
  ROLE_ATTACHMENT_ISSUE: ROLE_ATTACHMENT_OPERATION,
  ROLE_ATTACHMENT_REVOKE: "roleAttachment.revoke",
  REPAIR_LIST: "repair.list",
  REPAIR_DRY_RUN: "repair.dry-run",
  REPAIR_EXECUTE: "repair.execute",
  CAPACITY_SHOW: "capacity.show",
  CAPACITY_OBSERVE: "capacity.observe",
  PROJECT_LIST: "project.list",
  PROJECT_RETIRE: "project.retire",
  PROJECT_REGISTER: "project.register",
  /** Binds the primary repository of a project registered with `withoutRepository: true`; see `bindProjectRepository`. */
  PROJECT_BIND_REPOSITORY: "project.bindRepository",
  /**
   * Adopts GitHub's new name for the same repository (`RepositoryRenames`). Deliberately not in
   * OPERATOR_MUTATION_METHODS: running the same command again must read the world again and continue
   * where it stopped, so its answer is never replayed from the idempotency cache.
   */
  PROJECT_RENAME_REPOSITORY: "project.renameRepository",
  ACTOR_LIST: "actor.list",
  ACTOR_REGISTER: "actor.register",
  ACTOR_UNREGISTER: "actor.unregister",
  CONVERSATION_CONTRADICTIONS: "conversation.contradictions",
  CONVERSATION_ADJUDICATE: "conversation.adjudicate",
  CONVERSATION_UNRESOLVED: "conversation.unresolved",
  CONVERSATION_RESOLVE: "conversation.resolve",
  TELEGRAM_REPLY_ACKNOWLEDGE: "telegram.reply.acknowledge",
  DAEMON_STATUS: "daemon.status",
  ACCEPTANCE_REPORT: "acceptance.report",
} as const;

export type OperatorMethod = (typeof OPERATOR_METHOD)[keyof typeof OPERATOR_METHOD];

/** Read requests are never cached: an operator must see fresh daemon state. */
export const OPERATOR_MUTATION_METHODS: ReadonlySet<OperatorMethod> = new Set([
  OPERATOR_METHOD.RUN_CANCEL,
  OPERATOR_METHOD.OUTBOX_RETRY,
  OPERATOR_METHOD.OWNER_APPROVE,
  OPERATOR_METHOD.ROLE_ATTACHMENT_ISSUE,
  OPERATOR_METHOD.ROLE_ATTACHMENT_REVOKE,
  OPERATOR_METHOD.REPAIR_DRY_RUN,
  OPERATOR_METHOD.REPAIR_EXECUTE,
  OPERATOR_METHOD.CAPACITY_OBSERVE,
  OPERATOR_METHOD.PROJECT_REGISTER,
  OPERATOR_METHOD.PROJECT_BIND_REPOSITORY,
  OPERATOR_METHOD.PROJECT_RETIRE,
  OPERATOR_METHOD.ACTOR_REGISTER,
  OPERATOR_METHOD.ACTOR_UNREGISTER,
  OPERATOR_METHOD.CONVERSATION_ADJUDICATE,
  OPERATOR_METHOD.CONVERSATION_RESOLVE,
  OPERATOR_METHOD.TELEGRAM_REPLY_ACKNOWLEDGE,
]);

/**
 * The method set a *parked* daemon admits, and nothing else. A parked daemon has not passed
 * its startup doctor, so the full operator surface is not merely unnecessary here — it is
 * unsafe: `OWNER_APPROVE` is the human gate, `REPAIR_EXECUTE` is destructive, and the socket's
 * `bootstrap.hermes` extension constitutes CEO. The two admitted methods are the remedy
 * (`capacity.observe`, which writes a reading and touches no dispatch, run or lock state) and
 * the means to see that the remedy has not yet worked (`daemon.status`).
 */
export const BOOTSTRAP_OPERATOR_METHODS: ReadonlySet<OperatorMethod> = new Set([
  OPERATOR_METHOD.CAPACITY_OBSERVE,
  // The two halves of the one operator action a contradicted conversation needs: see what
  // disagreed, and answer it. Without them the doctor told an operator to record an
  // adjudication and the daemon that would have accepted one refused to start.
  OPERATOR_METHOD.CONVERSATION_CONTRADICTIONS,
  OPERATOR_METHOD.CONVERSATION_ADJUDICATE,
  // And the two halves of the action an *unresolved* conversation needs. A turn whose permit died
  // with the process that issued it is not contradicted — its records agree, there is just nothing
  // to agree with — so the pair above cannot reach it and the doctor named a state no command
  // could clear. #668.
  OPERATOR_METHOD.CONVERSATION_UNRESOLVED,
  OPERATOR_METHOD.CONVERSATION_RESOLVE,
  OPERATOR_METHOD.DAEMON_STATUS,
]);

/**
 * Park only for what an operator's capacity observation could actually clear. A parked daemon
 * is a weaker state than a stopped one, so it must not be reachable for a blocking finding
 * that no reading can answer — those keep the release-and-exit path unchanged.
 *
 * An empty list never parks: `start()` only consults this when the doctor blocked, so no
 * blocking findings means the status came from somewhere this door cannot reach.
 */
export const blockingFindingsOf = (report: { findings: readonly Finding[] }): BlockingFinding[] =>
  report.findings
    .filter((finding) => finding.blocking)
    .map((finding) => ({ code: finding.code, severity: finding.severity, scope: finding.scope }));

/** Folds one reconcile pass into another so a multi-pass start reports all of its own work. */
const mergeReconciled = (earlier: ReconcileReport, later: ReconcileReport): ReconcileReport => ({
  ...later,
  expiredClaims: earlier.expiredClaims + later.expiredClaims,
  expiredMessages: earlier.expiredMessages + later.expiredMessages,
  orphanedExecutions: [...earlier.orphanedExecutions, ...later.orphanedExecutions],
  sessionsMarkedError: [...earlier.sessionsMarkedError, ...later.sessionsMarkedError],
  reclaimedFinalizationAttempts: [
    ...earlier.reclaimedFinalizationAttempts,
    ...later.reclaimedFinalizationAttempts,
  ],
  releasedCandidateAttempts: [...earlier.releasedCandidateAttempts, ...later.releasedCandidateAttempts],
});

export const canParkForBootstrap = (blockingFindings: readonly BlockingFinding[]): boolean =>
  blockingFindings.length > 0 &&
  blockingFindings.every(
    (finding) =>
      finding.code.startsWith("ROLE_COVERAGE_") ||
      finding.code.startsWith("CAPACITY_") ||
      // A contradicted conversation meets this rule the moment a door exists that clears it,
      // and until one did, the rule read as "park for capacity" rather than as what it says.
      // Parking does not weaken the quarantine: a claim is refused by the ledger, not by the
      // daemon's mode, so a parked daemon admits no new turn for that actor either.
      finding.code.startsWith("CANONICAL_TURN_"),
  );

/**
 * `BOOTSTRAP` is a daemon that holds its lock and serves the capacity door while its startup
 * doctor still blocks dispatch. It is on the wire because `capacity.observe` returning OK is
 * not on its own evidence that dispatch will resume — the reading may land and leave coverage
 * unroutable, and an operator who cannot tell those apart has had the failure moved, not closed.
 */
export type DaemonMode = "NORMAL" | "BOOTSTRAP";

/** A door the daemon can open while parked and must be able to close before promoting. */
export interface BootstrapDoor {
  close: () => Promise<void>;
}

export interface DaemonStartOptions {
  bootstrapDoor?: () => Promise<BootstrapDoor>;
  /**
   * #1189 D1 — the route the CEO stall notice of a refused or parked start is sent over, used while this
   * daemon still holds its lock and before it releases it. The caller decides what route that is;
   * omitting it leaves the notice PENDING for the first daemon that starts.
   */
  stallNotice?: StartStallNoticeRoute;
}

export type StartStallNoticeRouteState = { started: true } | { started: false; reason: string };

/** #1189 D1 — a route for the stall notice of a start that cannot resume dispatch. */
export interface StartStallNoticeRoute {
  /** Called before the start writes its notice: whatever the route needs to predate that notice. */
  open?: () => StartStallNoticeRouteState;
  /** Sends the named notices. Its answer and its failure are diagnostics: neither changes the refusal. */
  deliver: (messageIds: readonly string[]) => Promise<StartStallNoticeRouteState | void>;
}

/** #1189 D1 — how long a refused or parked start waits for its stall notice to be sent. */
const START_STALL_NOTICE_BUDGET_MS = 15_000;

export interface OperatorRequest {
  requestId: string;
  method: OperatorMethod;
  params: Record<string, unknown>;
  idempotencyKey?: string;
}

/**
 * The operator socket derives this identity from its server-side credential binding. It is
 * intentionally not part of OperatorRequest: an actor in a request body is only a claim.
 */
export interface AuthenticatedOperatorPeer {
  readonly channel: "cli";
  readonly peerId: string;
  readonly actor: string;
  readonly incarnation: string;
}

/**
 * The result of reconciling a fresh coverage plan with the bindings that actually own
 * roles. A plan alone is diagnostic; these are the durable effects that make it real.
 */
export interface ContinuityReconcileReport {
  plan: RoleCoveragePlan;
  reassigned: Array<{
    roleKey: string;
    fromGeneration: number;
    toGeneration: number;
    provider: string;
  }>;
  pausedRuns: Array<{ runId: string; roleKey: string; reasonCode: string }>;
  unresolved: Array<{ roleKey: string; reasonCode: ReasonCode }>;
  restored: string[];
  restorationDeferred: Array<{ roleKey: string; reasonCode: string }>;
  /** S-HOLD — continuity's own BLOCKED holds this pass released, and those it kept, with why. */
  continuityHolds: ContinuityHoldReleaseReport;
  /** The live runs this pass handed from a lost canonical CTO generation to its covering successor. */
  predecessorRuns: PredecessorRunTakeoverReport;
}

/** S-HOLD — what one reconcile pass did with continuity's BLOCKED holds whose role it found covered. */
export interface ContinuityHoldReleaseReport {
  released: string[];
  kept: Array<{ runId: string; why: string }>;
}

/**
 * What one reconcile pass did with the live runs still pinned to a lost generation of a covered canonical
 * CTO: those handed to it, those kept with why, and a role whose whole hand-over was refused and rolled back.
 */
export interface PredecessorRunTakeoverReport {
  takenOver: string[];
  kept: Array<{ runId: string; why: string }>;
  refused: Array<{ roleKey: string; reasonCode: string }>;
}

/** The owners one bootstrap PLAN recovery pass woke (`Daemon.wakeBootstrapPlanRecovery`). */
export interface BootstrapPlanRecoveryReport {
  woken: Array<{ runId: string; roleKey: string; bindingGeneration: number; messageId: string }>;
}

/** The owners one bootstrap result recovery pass woke (`Daemon.wakeBootstrapResultRecovery`). */
export interface BootstrapResultRecoveryReport {
  woken: Array<{
    runId: string;
    roleKey: string;
    bindingGeneration: number;
    planDigest: string;
    /**
     * Present on a review retry wake: the frozen candidate and the unavailable review it retries, or (#1344) the
     * release of the attempt whose review it retries (`releasedAttemptId`, its release record's event).
     */
    retry?: { candidateSnapshotDigest: string; unavailableEventId: number; candidateFrozenEventId?: number; releasedAttemptId?: string };
  }>;
}

/**
 * #512 — what one standard work continuation pass did (`Daemon.wakeStandardWorkContinuation`): the
 * owners it woke, and the blockers it recorded for a woken state that made no progress.
 */
export interface StandardWorkContinuationReport {
  woken: Array<{ runId: string; roleKey: string; bindingGeneration: number; taskId: string; taskState: string }>;
  stalled: Array<{ runId: string; roleKey: string; bindingGeneration: number; taskId: string; taskState: string }>;
}

/**
 * What moves a bootstrap run's trail on after a candidate's freeze, so that a legacy UNAVAILABLE row
 * after it can no longer be linked to that candidate (`Daemon.#legacyUnavailableFreeze`).
 */
const LEGACY_RETRY_TRAIL_KINDS: readonly string[] = Object.freeze([
  "CANDIDATE_FROZEN",
  "CANDIDATE_PROMOTED",
  "CANDIDATE_INVALIDATED",
  "BLIND_REVIEW_UNAVAILABLE",
  "BLIND_REVIEW_COMPLETED",
  "BLIND_REVIEW_REJECTED",
  "REVISION_RETURNED_TO_CTO",
  "TASK_GRAPH_SUBMITTED",
  BOOTSTRAP_PLAN_TASKS,
]);

interface TimerFailure {
  consecutiveFailures: number;
  lastError: string;
  retryNotBefore: string;
}

/**
 * Whether an optional ingress channel is actually running, for `health.json` — the surface
 * `OPERATOR_METHOD.DAEMON_STATUS` (`agentctl daemon status`) reads verbatim.
 *
 * Found missing by review (#682, round 8's second follow-up): a daemon that comes up healthy
 * while Telegram silently never started (an unmeasured transport's redelivery retention refused
 * `IngressGuard`'s construction) had no health surface saying so — `mode: "NORMAL"` and a
 * healthy `lockHeld` look identical whether Telegram is running or was refused. `configured`
 * is false for a deployment that never set any `ACP_TELEGRAM_*` variable; `running` is the
 * outcome; `disabledReason` names *why* when `configured && !running`, distinct from "never
 * configured" for the same reason the stderr line at startup does not say "not configured" for
 * this case (the operator set this up on purpose).
 */
export interface IngressChannelStatus {
  configured: boolean;
  running: boolean;
  disabledReason: string | null;
  /** Exact terminal reply whose acknowledgement can resume this live listener, when there is one. */
  recoveryNonce?: string | null;
}

/** The one live ingress action an authenticated terminal-reply acknowledgement may trigger. */
export interface TelegramIngressController {
  resumeAfterAcknowledgement(nonce: string): Promise<boolean>;
}

/**
 * #1422 — the review-round projection shown by `run show`: a read of records that already exist,
 * for the operator and the host. No gate, reviewer packet, merge decision or CEO verdict reads it.
 * A failed read is reported as unavailable rather than hiding the run the operator asked about.
 */
const reviewRoundsFor = (cp: ControlPlane, runId: string): ReviewRoundSummary | { unavailable: true; error: string } => {
  try {
    return summarizeReviewRounds(readReviewRoundSources(cp, runId));
  } catch (error) {
    return { unavailable: true, error: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * PRD §33.1 and §34.5.
 *
 * The single-instance lock is taken before any state is touched, and restart
 * reconciliation is deterministic: reload bindings, runs, outbox and claims; reconcile
 * sessions against real processes; expire stale leases; run a scoped doctor; resume
 * dispatch idempotently. Because dispatch is keyed by
 * `run-dispatch:<runId>:<generation>` (with `:r<n>` for revision cycle n, so a revision is a new
 * dispatch and not a replay of the first), resuming cannot produce a duplicate (CP-S58).
 */
export class Daemon {
  readonly lock: SingleInstanceLock;
  readonly attachments: RoleAttachmentCredentials;
  #timers: NodeJS.Timeout[] = [];
  #startedAt: string | null = null;
  /**
   * Whether `options.lock` arrived already held, and has not yet been used by a start. Only that one start
   * may run under a lease it did not take; every later call on this instance acquires, finds the lock
   * held by this very instance, and is refused, as a second start on one daemon always was.
   */
  #lockHandedOver = false;
  /**
   * Whether the lock is the caller's (`options.lock`). A start that refuses, fails or throws leaves it held:
   * the caller closes the database first and gives it back after, so the lock is never released ahead of
   * the close. A daemon that took its own lock gives it back itself, as before.
   */
  #lockIsTheCallers = false;
  #mode: DaemonMode = "NORMAL";
  #bootstrapBlocking: BlockingFinding[] = [];
  /** #1189 D1 — what this start is stalled on, in `health.json` until a start succeeds. */
  #startStall: StartStall | null = null;
  /** The checks a start defers until it has returned, and the work they resumed; settled, never rejected. */
  #startupChecks: Promise<void> = Promise.resolve();
  /** What the start's own resumption, run once its deferred checks released the work, dispatched and finalized. */
  #startupWork: StartupWork = { resumedRuns: [], resumedFinalizations: [] };
  /** The stall and resumption passes probing doctors scheduled (`afterProbingDoctor`), in order; never rejected. */
  #heldWork: Promise<void> = Promise.resolve();
  /** The full integrity_check a start that opened its database with quick_check runs once its doors are open. */
  #integrityChecked: Promise<void> = Promise.resolve();
  /** The serving start's report and notice route, for the stalls its later checks record and tell. */
  #serving: ServingStart | null = null;
  /** When the work a start held was first all released: its deferred checks and the database's full check passed. */
  #workReadyAt: string | null = null;
  /** The full integrity_check this start deferred failed: a stall of the serving daemon until one passes. */
  #integrityFailed = false;
  // A counter, not a one-shot waiter: an observation can land while the park is inside its
  // re-check, and a signal delivered to nobody must not be discarded. The park compares the
  // counter against what it last consumed, so it only sleeps when nothing is outstanding.
  #bootstrapSignal = 0;
  #bootstrapAbandoned = false;
  #bootstrapWaiter: (() => void) | null = null;
  #timerFailures = new Map<string, TimerFailure>();
  /** The last failure message recorded for each role whose dead-holder release threw, until it succeeds. */
  #sweepReleaseFailures = new Map<string, string>();
  // Unset until `main`'s composition root reports Telegram's outcome — `null` renders in
  // `health.json` as "this daemon has no opinion yet", distinct from `configured: false`.
  #telegramIngress: IngressChannelStatus | null = null;
  /**
   * The mention subscriber's receipt, and when it started counting.
   *
   * A handle rather than a snapshot: the counters move while the daemon runs, and a value copied
   * at startup would be the same mistake `socketCount` was — a number captured once and read as
   * a live one (#841).
   */
  #buzzMentionReceipt: { startedAtMs: number; configuredIdentities: number; counters(): BuzzMentionCounters } | null = null;
  #telegramIngressController: TelegramIngressController | null = null;
  #continuityCoordinatorInstalled = false;
  #continuityReconciling = false;
  /** One BOOTSTRAP_CTO reclaim pass at a time: `runPeriodic` has no overlap guard of its own. */
  #reclaimingBootstrapCtos = false;
  /** One canonical switchover settlement pass at a time, for the same reason. */
  #settlingCanonicalSwitchovers = false;
  // #734 — the last system evaluation that actually finished, and the outcome of the most
  // recent *attempt*, kept apart on purpose: a failed attempt must be visible even while the
  // last success is still inside its freshness window (criterion 3). `resolveDoctorHealth`
  // is the only place these two are compared.
  #lastDoctorSuccess: { report: DoctorReport; generation: number } | null = null;
  #lastDoctorAttempt: DoctorHealthAttempt | null = null;
  /**
   * #734 — completion order for system doctor evaluations, and the only thing
   * `resolveDoctorHealth` is allowed to order the two fields above by.
   *
   * `runSystemDoctorCheck` has three callers sharing no fence — `reconcile()`, the
   * `doctor_refresh` periodic/reactive tick, and the on-demand `OPERATOR_METHOD.DOCTOR_RUN`
   * door — so two evaluations can be in flight at once and finish in either order. The ticket is
   * taken *at completion*, in the same synchronous stretch as the writes it labels, so the
   * number a field carries is the position in which that run finished. "Whose knowledge stands"
   * is then a comparison of two integers rather than of two timestamps that were never taken at
   * the same lifecycle point.
   *
   * A counter and not a clock reading, for two reasons that both bite here. `cp.clock.nowIso()`
   * is millisecond-resolution, so two runs finishing inside one millisecond tie — and a tie is
   * where a last-writer-wins bug lives. And this repository's tests run on `ManualClock`, where
   * every reading inside one un-advanced stretch is *identical*: a timestamp-ordered rule would
   * degrade to guesswork in exactly the test written to kill it.
   */
  #doctorCompletions = 0;
  readonly #operatorInFlight = new Map<string, Promise<Decision<unknown>>>();
  readonly #operatorResults = new Map<string, { fingerprint: string; result: Decision<unknown> }>();
  readonly #finalizer: ApprovedRunFinalizer;
  readonly #evidenceExporter: RunEvidenceExporter;
  /**
   * #512 S-TB — a task whose target derivation was refused for a reason only a change to its spec or
   * run could lift, keyed by the task and the spec it was refused for, so a tick does not derive it
   * again. Process memory only: a restarted daemon tries once more.
   */
  readonly #refusedTargets = new Set<string>();
  /** #1189 — the agent-owned waits' deadlines, the pending-review re-delivery and the ownerless stall routing. */
  readonly #agentWaits: AgentOwnedWaits;

  constructor(
    private readonly cp: ControlPlane,
    private readonly options: DaemonOptions,
    authorities?: DaemonFinalizationAuthorities,
  ) {
    mkdirSync(options.stateDir, { recursive: true });
    chmodSync(options.stateDir, 0o700);
    this.lock = options.lock ?? new SingleInstanceLock(join(options.stateDir, "agentcpd.lock"));
    this.#lockHandedOver = options.lock?.held() === true;
    this.#lockIsTheCallers = options.lock !== undefined;
    // #1336 R-1 — the same custody rule the MCP sockets apply (`drivenCredentialNotHeld` in agentcpd.ts):
    // an attachment is scoped to a PRIMARY_CTO, which is driven when its spawn record says DRIVEN.
    this.attachments = new RoleAttachmentCredentials(cp.sessions, cp.bindings, cp.clock, (sessionId) =>
      cp.sessionRuntime.drivesSession(sessionId, Role.PRIMARY_CTO) && !cp.sessionRuntime.holds(sessionId));
    this.#finalizer = new ApprovedRunFinalizer(cp, undefined, authorities);
    this.#evidenceExporter = new RunEvidenceExporter(cp.db, cp.artifacts, cp.clock, cp.audit);
    this.#agentWaits = new AgentOwnedWaits(
      {
        db: cp.db, clock: cp.clock, audit: cp.audit, runs: cp.runs, bindings: cp.bindings,
        outbox: cp.outbox, artifacts: cp.artifacts, gate: cp.ceo,
      },
      { ...DEFAULT_AGENT_WAIT_DEADLINES, ...options.agentWaitDeadlines },
    );
    // Nothing is registered with `cp.doctor` here. A constructed daemon is not yet the live one: a
    // second `Daemon` over the same control plane that `start()` then refuses the lock would, if it
    // registered here, replace the supplier of the daemon that does hold the lock, and that
    // daemon's doors would answer from a set with none of its own holders in it. `start()`
    // registers `#doctorSupplier` once the lock is this daemon's and before its first doctor pass.
  }

  /**
   * The one supplier this daemon registers with `cp.doctor`, kept as a field so the same function
   * object is what `start()` registers and what `stop()` and a failed `start()` ask the doctor to
   * remove — the doctor removes it only while it is still the registered one, so a daemon that is
   * no longer live cannot take down the supplier of the daemon that replaced it.
   *
   * This ternary is the *only* place the scope rule lives. It used to be spelled inline at the
   * operator door, which is why the doors that did not spell it reported a smaller set (#1010).
   * Non-system scopes carry nothing: every finding in here is about the deployment as a whole, and
   * a `--scope run` report is answering about one run.
   */
  readonly #doctorSupplier = (scope: DoctorScope): readonly Finding[] =>
    scope === "system" ? this.supplementalSystemFindings() : [];

  /**
   * The authenticated operator socket's only application entry point. Reads and writes use
   * the daemon's already-open composition root; a write is refused after the single-instance
   * lock is lost, so the socket can never become a second runtime authority.
   */
  async handleOperatorRequest(
    input: unknown,
    peerInput?: AuthenticatedOperatorPeer,
  ): Promise<Decision<unknown>> {
    const peer = parseAuthenticatedOperatorPeer(peerInput);
    if (!peer.allowed) return peer;
    const parsed = parseOperatorRequest(input);
    if (!parsed.allowed) return parsed;
    const request = parsed.value;
    const fingerprint = digestOf({
      peerId: peer.value.peerId,
      incarnation: peer.value.incarnation,
      method: request.method,
      params: request.params,
    });
    // A parked daemon never uses the idempotency cache. The cache exists to make a retry
    // idempotent, and while parked that is the wrong property twice over: `capacity.observe`
    // re-probes runtime health on every call, so the same payload can legitimately produce a
    // different admission; and a replayed result never reaches `executeOperatorRequest`, so it
    // would silently skip the re-check the whole park is waiting for. It also stops a
    // DAEMON_BOOTSTRAP_MODE denial from being pinned to a key the operator retries after
    // promotion.
    const key = request.method !== OPERATOR_METHOD.ROLE_ATTACHMENT_ISSUE &&
      this.#mode !== "BOOTSTRAP" && OPERATOR_MUTATION_METHODS.has(request.method) && request.idempotencyKey
      ? `${peer.value.peerId}:${peer.value.incarnation}:${request.idempotencyKey}`
      : undefined;

    if (key) {
      const cached = this.#operatorResults.get(key);
      if (cached) {
        return cached.fingerprint === fingerprint
          ? cached.result
          : deny(ReasonCode.CONFLICT, "operator idempotency key was reused for different parameters", {
              idempotencyKey: key,
              method: request.method,
            });
      }
      const inFlight = this.#operatorInFlight.get(key);
      if (inFlight) return inFlight;

      const operation = this.executeOperatorRequest(request, peer.value);
      this.#operatorInFlight.set(key, operation);
      void operation.then((result) => {
        this.#operatorInFlight.delete(key);
        this.rememberOperatorResult(key, fingerprint, result);
      });
      return operation;
    }

    return this.executeOperatorRequest(request, peer.value);
  }

  private rememberOperatorResult(
    key: string,
    fingerprint: string,
    result: Decision<unknown>,
  ): void {
    // Keep retries idempotent for the daemon lifetime without allowing an unbounded operator
    // client to turn the authority into a memory store.
    while (this.#operatorResults.size >= 1024) {
      const oldest = this.#operatorResults.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#operatorResults.delete(oldest);
    }
    this.#operatorResults.set(key, { fingerprint, result });
  }

  private async executeOperatorRequest(
    request: OperatorRequest,
    peer: AuthenticatedOperatorPeer,
  ): Promise<Decision<unknown>> {
    if (!this.lock.held()) {
      return deny(
        ReasonCode.DAEMON_LOCK_LOST,
        "agentcpd no longer holds the single-instance lock; operator request refused",
        { method: request.method },
      );
    }

    if (this.#mode === "BOOTSTRAP" && !BOOTSTRAP_OPERATOR_METHODS.has(request.method)) {
      return deny(
        ReasonCode.DAEMON_BOOTSTRAP_MODE,
        "agentcpd is parked in bootstrap mode and admits only the capacity observation door",
        {
          method: request.method,
          mode: this.#mode,
          admittedMethods: [...BOOTSTRAP_OPERATOR_METHODS].sort(),
          blockingFindings: this.#bootstrapBlocking,
        },
      );
    }

    try {
      switch (request.method) {
        case OPERATOR_METHOD.DOCTOR_RUN: {
          const scope = request.params["scope"] ?? "system";
          const target = request.params["target"];
          if (!isDoctorScope(scope)) return invalidOperatorParam("scope", scope);
          if (target !== undefined && target !== null && typeof target !== "string") {
            return invalidOperatorParam("target", target);
          }
          // #734 criterion 4 — an untargeted system check is the same evaluation the periodic
          // and reactive triggers produce, so it also updates the persisted freshness snapshot.
          // A caller need not wait for the next tick, or restart the daemon, to force one: this
          // is the on-demand escape hatch. A targeted or non-system call is diagnostic only,
          // exactly as before, and does not touch the persisted snapshot.
          if (scope === "system" && target === undefined) {
            return allow(ReasonCode.OK, await this.runSystemDoctorCheck());
          }
          return allow(ReasonCode.OK, await this.cp.doctor.run(scope, target as string | undefined));
        }

        case OPERATOR_METHOD.RUN_SHOW: {
          const runId = requiredOperatorString(request.params, "runId");
          if (!runId.allowed) return runId;
          const run = this.cp.runs.get(runId.value);
          if (!run) return deny(ReasonCode.NOT_FOUND, `unknown run ${runId.value}`, { runId: runId.value });
          return allow(ReasonCode.OK, {
            run,
            tasks: this.cp.tasks.list(runId.value),
            executions: this.cp.tasks.executions(runId.value),
            evidence: this.cp.ceo.evidence(runId.value),
            claims: this.cp.claims.heldByRun(runId.value),
            humanGate: this.cp.ceo.humanGateStatus(runId.value),
            outbox: this.cp.outbox.listByRun(runId.value).map((message) => ({
              kind: message.kind,
              ...outboxDeliveryReadback(message),
              bindingGeneration: message.bindingGeneration,
            })),
            reviewRounds: reviewRoundsFor(this.cp, runId.value),
            revisions: this.cp.pipeline.revisions(runId.value),
          });
        }

        case OPERATOR_METHOD.RUN_LIST: {
          const state = request.params["state"];
          if (state !== undefined && state !== null && !isRunState(state)) {
            return invalidOperatorParam("state", state);
          }
          return allow(
            ReasonCode.OK,
            this.cp.runs.list(state ? { state } : {}),
          );
        }

        case OPERATOR_METHOD.RUN_EXPORT: {
          const runId = requiredOperatorString(request.params, "runId");
          if (!runId.allowed) return runId;
          return this.#evidenceExporter.exportRun(runId.value);
        }

        case OPERATOR_METHOD.BASELINE_EXPORT: {
          const from = requiredOperatorString(request.params, "from");
          if (!from.allowed) return from;
          const to = requiredOperatorString(request.params, "to");
          if (!to.allowed) return to;
          return this.#evidenceExporter.exportBaseline({ from: from.value, to: to.value });
        }

        case OPERATOR_METHOD.RUN_CANCEL: {
          const runId = requiredOperatorString(request.params, "runId");
          if (!runId.allowed) return runId;
          const reason = request.params["reason"] ?? "operator cancel";
          if (typeof reason !== "string") return invalidOperatorParam("reason", reason);
          return this.cp.runs.cancel(runId.value, reason);
        }

        case OPERATOR_METHOD.CONTINUITY_STATUS:
          return allow(ReasonCode.OK, {
            mode: this.cp.continuity.mode(),
            plan: this.cp.continuity.computeCoveragePlan(),
            capacity: this.cp.capacity.all(),
          });

        case OPERATOR_METHOD.OUTBOX_RETRY:
          return this.cp.repair.execute({
            operationId: "retry_outbox",
            parameters: {},
            authorizedBy: "HERMES",
            dryRun: false,
          });

        case OPERATOR_METHOD.OWNER_APPROVE:
          return this.executeOwnerApproval(request, peer);

        case OPERATOR_METHOD.ROLE_ATTACHMENT_ISSUE:
          return this.attachments.issue(request.params);

        case OPERATOR_METHOD.ROLE_ATTACHMENT_REVOKE:
          return this.attachments.revoke(request.params);

        case OPERATOR_METHOD.REPAIR_LIST:
          return allow(ReasonCode.OK, this.cp.repair.catalog());

        case OPERATOR_METHOD.REPAIR_DRY_RUN:
          return this.executeRepair(request, peer, true);

        case OPERATOR_METHOD.REPAIR_EXECUTE:
          return this.executeRepair(request, peer, false);

        case OPERATOR_METHOD.CAPACITY_SHOW:
          return allow(ReasonCode.OK, { providers: this.cp.capacity.all() });

        case OPERATOR_METHOD.CAPACITY_OBSERVE: {
          const observed = await this.observeCapacity(request.params, peer);
          // Only a reading that was actually persisted can change the doctor's mind, so a
          // denied observation must not consume the park's wake-up.
          if (observed.allowed && this.#mode === "BOOTSTRAP") this.wakeBootstrap("OBSERVED");
          return observed;
        }

        case OPERATOR_METHOD.PROJECT_RETIRE: {
          const projectId = requiredOperatorString(request.params,"projectId");if (!projectId.allowed) return projectId;
          return retireProject(this.cp,projectId.value,typeof request.params["reason"] === "string" ? request.params["reason"] : "operator retirement");
        }
        case OPERATOR_METHOD.PROJECT_LIST:
          return allow(
            ReasonCode.OK,
            this.cp.projects.list().map((project) => ({
              ...project,
              repositories: this.cp.repositories.byProject(project.projectId).map((repository) => repository.identity),
              ci: projectCi(this.cp.db, this.cp.projects, project.projectId),
            })),
          );

        case OPERATOR_METHOD.PROJECT_REGISTER:
          return this.registerProject(request.params);

        case OPERATOR_METHOD.PROJECT_BIND_REPOSITORY:
          return this.bindProjectRepository(request.params);

        case OPERATOR_METHOD.PROJECT_RENAME_REPOSITORY: {
          const projectId = requiredOperatorString(request.params, "projectId");
          if (!projectId.allowed) return projectId;
          const to = requiredOperatorString(request.params, "to");
          if (!to.allowed) return to;
          const role = request.params["role"];
          if (role !== undefined && (typeof role !== "string" || role.length === 0)) return invalidOperatorParam("role", role);
          const apply = request.params["apply"];
          if (typeof apply !== "boolean") return invalidOperatorParam("apply", apply);
          return this.cp.repositoryRenames.rename({ projectId: projectId.value, to: to.value, ...(role === undefined ? {} : { role }), apply });
        }

        case OPERATOR_METHOD.ACTOR_LIST:
          return allow(ReasonCode.OK, this.cp.actors.activeSet());

        case OPERATOR_METHOD.ACTOR_REGISTER: {
          const actorId = requiredOperatorString(request.params, "actorId");
          if (!actorId.allowed) return actorId;
          const actorGeneration = requiredOperatorInteger(request.params, "actorGeneration", 1);
          if (!actorGeneration.allowed) return actorGeneration;
          const expected = requiredOperatorInteger(request.params, "expectedRegistrySetGeneration", 0);
          if (!expected.allowed) return expected;
          return this.cp.actors.register({
            actorId: actorId.value,
            actorGeneration: actorGeneration.value,
            expectedRegistrySetGeneration: expected.value,
          });
        }

        case OPERATOR_METHOD.ACTOR_UNREGISTER: {
          const actorId = requiredOperatorString(request.params, "actorId");
          if (!actorId.allowed) return actorId;
          const actorGeneration = requiredOperatorInteger(request.params, "actorGeneration", 1);
          if (!actorGeneration.allowed) return actorGeneration;
          const expected = requiredOperatorInteger(request.params, "expectedRegistrySetGeneration", 0);
          if (!expected.allowed) return expected;
          const reason = requiredOperatorString(request.params, "reason");
          if (!reason.allowed) return reason;
          return this.cp.actors.unregister({
            actorId: actorId.value,
            actorGeneration: actorGeneration.value,
            expectedRegistrySetGeneration: expected.value,
            reason: reason.value,
          });
        }

        case OPERATOR_METHOD.CONVERSATION_CONTRADICTIONS:
          return allow(ReasonCode.OK, this.cp.conversation.contradictions());

        case OPERATOR_METHOD.CONVERSATION_UNRESOLVED:
          return allow(ReasonCode.OK, this.cp.conversation.unresolvedAcrossActors());

        case OPERATOR_METHOD.CONVERSATION_RESOLVE: {
          const targetActorId = requiredOperatorString(request.params, "targetActorId");
          if (!targetActorId.allowed) return targetActorId;
          const turnRequestId = requiredOperatorString(request.params, "turnRequestId");
          if (!turnRequestId.allowed) return turnRequestId;
          const reasonCode = requiredOperatorString(request.params, "reasonCode");
          if (!reasonCode.allowed) return reasonCode;
          const evidenceDigest = requiredOperatorString(request.params, "evidenceDigest");
          if (!evidenceDigest.allowed) return evidenceDigest;
          const resolved = this.cp.conversation.resolveInDoubt({
            targetActorId: targetActorId.value,
            turnRequestId: turnRequestId.value,
            reasonCode: reasonCode.value,
            evidenceDigest: evidenceDigest.value,
            // Only `true` counts. Anything else — absent, "yes", 1 — is not an operator saying they
            // established the fence, and the refusal it produces is the safe direction.
            fenceAsserted: request.params?.fenceAsserted === true,
          });
          // Same reason as the adjudication below: an operator who follows the doctor's remedy
          // exactly should not then watch `daemon.status` report the stale finding for a recheck
          // interval. A denied resolution must not consume the wake-up — nothing changed to see.
          if (resolved.allowed && this.#mode === "BOOTSTRAP") this.wakeBootstrap("OBSERVED");
          return resolved;
        }

        case OPERATOR_METHOD.TELEGRAM_REPLY_ACKNOWLEDGE: {
          const nonce = requiredOperatorString(request.params, "nonce");
          if (!nonce.allowed) return nonce;
          const reasonCode = requiredOperatorString(request.params, "reasonCode");
          if (!reasonCode.allowed) return reasonCode;
          const evidenceDigest = requiredOperatorString(request.params, "evidenceDigest");
          if (!evidenceDigest.allowed) return evidenceDigest;
          const acknowledged = acknowledgeTerminalTelegramReply(this.cp.db, this.cp.clock, this.cp.audit, {
            nonce: nonce.value,
            resolvedBy: peer.actor,
            reasonCode: reasonCode.value,
            evidenceDigest: evidenceDigest.value,
          });
          if (!acknowledged.allowed) return acknowledged;

          // Choose recovery over process exit here because this authenticated, exact-nonce
          // acknowledgement is already the operator decision UNKNOWN delivery requires. The
          // listener keeps the live daemon composition and can safely redeliver the inbound
          // update: its terminal reply remains UNRESOLVED and is never sent again. If the process
          // dies after the durable acknowledgement but before this call, its supervisor starts a
          // fresh listener, which reaches the same durable no-resend state and advances normally.
          // A different nonce must not revive this stop: it says nothing about the ambiguous send
          // that caused it.
          if (acknowledged.value.deliveryStatus === "UNRESOLVED") {
            await this.#telegramIngressController?.resumeAfterAcknowledgement(nonce.value);
          }
          return acknowledged;
        }

        case OPERATOR_METHOD.CONVERSATION_ADJUDICATE: {
          const targetActorId = requiredOperatorString(request.params, "targetActorId");
          if (!targetActorId.allowed) return targetActorId;
          const turnRequestId = requiredOperatorString(request.params, "turnRequestId");
          if (!turnRequestId.allowed) return turnRequestId;
          const reasonCode = requiredOperatorString(request.params, "reasonCode");
          if (!reasonCode.allowed) return reasonCode;
          const evidenceDigest = requiredOperatorString(request.params, "evidenceDigest");
          if (!evidenceDigest.allowed) return evidenceDigest;
          const cited = requiredOperatorIntegerList(request.params, "citedObservationIds");
          if (!cited.allowed) return cited;
          const adjudicated = this.cp.conversation.adjudicate({
            targetActorId: targetActorId.value,
            turnRequestId: turnRequestId.value,
            citedObservationIds: cited.value,
            reasonCode: reasonCode.value,
            evidenceDigest: evidenceDigest.value,
          });
          // Symmetrical with the capacity door above, and for the same reason. Without it an
          // operator follows the doctor's remedy exactly, both calls succeed, and `daemon.status`
          // goes on reporting BOOTSTRAP with the stale finding for up to the recheck interval —
          // four minutes by default, longer if configured. The remedy landed and the report said
          // it had not, which is the shape this whole door was built to remove. A denied
          // adjudication must not consume the wake-up: nothing changed for the doctor to see.
          if (adjudicated.allowed && this.#mode === "BOOTSTRAP") this.wakeBootstrap("OBSERVED");
          return adjudicated;
        }

        case OPERATOR_METHOD.DAEMON_STATUS:
          return allow(ReasonCode.OK, this.daemonHealthSnapshot());

        case OPERATOR_METHOD.ACCEPTANCE_REPORT:
          // #241 — the acceptance readout. Its own reads (window, lifecycle outcomes, anomaly
          // counts) come from `buildAcceptanceReport`; daemon health is reused rather than
          // reimplemented, exactly as `daemon status` reports it.
          return allow(ReasonCode.OK, {
            ...buildAcceptanceReport(this.cp.db, this.cp.clock),
            daemonHealth: this.daemonHealthSnapshot(),
          });
      }
    } catch (error) {
      return deny(ReasonCode.INTERNAL_ERROR, "operator request failed", {
        method: request.method,
        error: safeErrorMessage(error),
      });
    }
  }

  /**
   * The object `daemon.status` reports, extracted so `acceptance.report` (#241) can embed the
   * same daemon health rather than reimplementing it.
   */
  private daemonHealthSnapshot(): {
    lock: unknown;
    databasePath: string;
    health: unknown;
    mode: DaemonMode;
    admittedMethods: string[] | null;
    blockingFindings: BlockingFinding[];
  } {
    return {
      lock: this.lock.read(),
      databasePath: this.cp.config.databasePath,
      health: readJson(join(this.options.stateDir, "health.json")),
      mode: this.#mode,
      admittedMethods: this.#mode === "BOOTSTRAP" ? [...BOOTSTRAP_OPERATOR_METHODS].sort() : null,
      blockingFindings: this.#mode === "BOOTSTRAP" ? this.#bootstrapBlocking : [],
    };
  }

  private executeOwnerApproval(
    request: OperatorRequest,
    peer: AuthenticatedOperatorPeer,
  ): Decision<unknown> {
    const runId = requiredOperatorString(request.params, "runId");
    if (!runId.allowed) return runId;
    const item = requiredOperatorString(request.params, "item");
    if (!item.allowed) return item;
    const note = request.params["note"] ?? "";
    if (typeof note !== "string") return invalidOperatorParam("note", note);
    const approved = request.params["approved"] ?? true;
    if (typeof approved !== "boolean") return invalidOperatorParam("approved", approved);
    // Mint the receipt against the candidate the operator is actually answering for. The
    // receipt is then stale if the run moves before the CEO presents it.
    const candidateSnapshotDigest = this.cp.runs.currentCandidate(runId.value);
    const approval = {
      runId: runId.value,
      candidateSnapshotDigest,
      operation: "owner_decision_submit",
      parameters: { item: item.value, approved, note },
      idempotencyKey:
        request.idempotencyKey ??
        `owner-decision:${digestOf({
          runId: runId.value,
          item: item.value,
          approved,
          note,
          peerId: peer.peerId,
          incarnation: peer.incarnation,
        })}`,
      approved,
    };
    const admitted = this.admitCliOwnerApproval(peer.actor, approval, `owner-decision:${digestOf(approval)}`);
    if (!admitted.allowed) return admitted;
    return this.cp.ceo.recordOwnerDecision({
      runId: runId.value,
      item: item.value,
      approved,
      note,
      receipt: admitted.value,
    });
  }

  private executeRepair(
    request: OperatorRequest,
    peer: AuthenticatedOperatorPeer,
    dryRun: boolean,
  ): Decision<unknown> | Promise<Decision<unknown>> {
    const operationId = requiredOperatorString(request.params, "operationId");
    if (!operationId.allowed) return operationId;
    const parameters = operatorStringRecord(request.params["parameters"] ?? {});
    if (!parameters.allowed) return parameters;
    const runId = request.params["runId"];
    if (runId !== undefined && runId !== null && typeof runId !== "string") {
      return invalidOperatorParam("runId", runId);
    }
    const owner = request.params["owner"] ?? false;
    if (typeof owner !== "boolean") return invalidOperatorParam("owner", owner);
    const authorizedBy = owner ? "OWNER" : "HERMES";

    if (!owner) {
      return this.cp.repair.execute({
        operationId: operationId.value,
        parameters: parameters.value,
        authorizedBy,
        dryRun,
        runId: (runId as string | null | undefined) ?? null,
      });
    }

    const repairRunId = (runId as string | null | undefined) ?? null;
    const candidateSnapshotDigest = repairRunId ? this.cp.runs.currentCandidate(repairRunId) : null;
    const approval = {
      runId: repairRunId,
      candidateSnapshotDigest,
      operation: REPAIR_OWNER_APPROVAL_OPERATION,
      parameters: {
        operationId: operationId.value,
        parameters: parameters.value,
        dryRun,
      },
      idempotencyKey:
        request.idempotencyKey ??
        `repair:${digestOf({
          operationId: operationId.value,
          parameters: parameters.value,
          dryRun,
          runId: repairRunId,
          peerId: peer.peerId,
          incarnation: peer.incarnation,
        })}`,
      approved: true,
    };
    const admitted = this.admitCliOwnerApproval(peer.actor, approval, `repair:${digestOf(approval)}`);
    if (!admitted.allowed) return admitted;
    return this.cp.repair.execute({
      operationId: operationId.value,
      parameters: parameters.value,
      authorizedBy,
      ownerApproval: admitted.value,
      dryRun,
      runId: repairRunId,
    });
  }

  private admitCliOwnerApproval(
    actor: string,
    approval: {
      runId: string | null;
      candidateSnapshotDigest: string | null;
      operation: string;
      parameters: unknown;
      idempotencyKey: string;
      approved: boolean;
    },
    nonce: string,
  ): Decision<OwnerApprovalReceipt> {
    const allowedActors = (this.cp.config.ownerIdentities ?? [])
      .filter((identity) => identity.channel === "cli")
      .map((identity) => identity.actor);
    if (allowedActors.length === 0) {
      return deny(ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED, "no CLI owner identity is configured", {
        channel: "cli",
        actor,
      });
    }
    const guard = new IngressGuard(this.cp.db, this.cp.clock, this.cp.audit, {
      cli: { allowedActors },
    });
    return guard.admitOwnerApproval(
      {
        channel: "cli",
        actor,
        nonce,
        payload: ownerApprovalPayload(approval),
      },
      approval,
    );
  }

  private async observeCapacity(
    params: Record<string, unknown>,
    peer: AuthenticatedOperatorPeer,
  ): Promise<Decision<unknown>> {
    const provider = requiredOperatorString(params, "provider");
    if (!provider.allowed) return provider;
    const payload = params["payload"];
    if (!isPlainRecord(payload)) return invalidOperatorParam("payload", payload);
    if (!this.cp.providers.has(provider.value)) {
      return deny(ReasonCode.CAPACITY_UNKNOWN_NOT_ROUTABLE, "capacity observation provider is not registered", {
        provider: provider.value,
      });
    }
    // The operator reports quota, not executable liveness. Preserve that distinction by
    // obtaining runtime health from the registered adapter before the observation enters
    // capacity admission; a failed liveness probe makes the persisted reading non-routable.
    //
    // `representative`, not `require`. Liveness is a fact about the provider's executable, not
    // about which role is acting, and `require` refuses a role-less caller — so this used to throw
    // for any role-scoped provider and the bare `catch` below recorded it as `UNAVAILABLE`. That
    // made "you asked without a role" indistinguishable from "the binary does not run", silently
    // and forever. The catch stays, because a real probe failure still has to land here; what
    // changed is that the role refusal no longer reaches it.
    let runtimeHealth: "HEALTHY" | "DEGRADED" | "UNAVAILABLE";
    const adapter = this.cp.providers.representative(provider.value);
    if (!adapter) {
      runtimeHealth = "UNAVAILABLE";
    } else {
      try {
        runtimeHealth = await adapter.probeRuntime();
      } catch {
        runtimeHealth = "UNAVAILABLE";
      }
    }
    return this.cp.capacity.observe({
      provider: provider.value,
      observedAt: payload["observedAt"],
      buckets: payload["buckets"],
      runtimeHealth,
      actor: peer.actor,
      // This is derived from the authenticated daemon entry point, never accepted from
      // the request payload where a caller could claim a different provenance surface.
      source: AGENTCTL_CAPACITY_OBSERVATION_SOURCE,
    });
  }

  private async registerProject(params: Record<string, unknown>): Promise<Decision<unknown>> {
    const name = requiredOperatorString(params, "name");
    if (!name.allowed) return name;
    // `withoutRepository: true` registers the project alone, for a PROJECT_BOOTSTRAP that adopts the
    // project's canonical CTO: the bootstrap binds the repository it creates, and refuses a project that
    // already has another one bound (ADOPTION_PROJECT_HAS_REPOSITORY). Asked for by name, never inferred
    // from a missing checkoutPath, which stays a refusal.
    const withoutRepository = params["withoutRepository"];
    if (withoutRepository !== undefined && withoutRepository !== true) return invalidOperatorParam("withoutRepository", withoutRepository);
    if (withoutRepository === true && params["checkoutPath"] !== undefined) return invalidOperatorParam("checkoutPath", params["checkoutPath"]);
    const checkoutPath = withoutRepository === true ? null : requiredOperatorString(params, "checkoutPath");
    if (checkoutPath !== null && !checkoutPath.allowed) return checkoutPath;
    const projectId = params["projectId"];
    if (projectId !== undefined && projectId !== null && typeof projectId !== "string") {
      return invalidOperatorParam("projectId", projectId);
    }
    const project = this.cp.projects.register({
      name: name.value,
      projectId: (projectId as string | undefined) ?? undefined,
    });
    if (!project.allowed) return project;
    if (checkoutPath === null) return allow(ReasonCode.OK, { project: project.value, repository: null });
    const registered = await this.registerPrimaryRepository(project.value.projectId, checkoutPath.value);
    if (!registered.allowed) return registered;
    return allow(ReasonCode.OK, { project: project.value, ...registered.value });
  }

  /** The primary repository registration `project.register` ends with and `project.bindRepository` makes. */
  private async registerPrimaryRepository(
    projectId: string,
    checkoutPath: string,
    bind?: { identity: string; guard: () => Decision<void> },
  ): Promise<Decision<{ repository: RepositoryRecord; repositoryNodeId: string | null; repositoryNodeIdUnrecorded?: NodeIdUnrecorded }>> {
    const repository = await this.cp.repositories.register({
      checkoutPath,
      projectId,
      repositoryRole: "primary",
      // The identity the caller read from the checkout (`register` refuses a checkout whose origin now says
      // otherwise), and its preconditions, asked again in the transaction that inserts the row.
      ...(bind === undefined ? {} : { identity: bind.identity, guard: bind.guard }),
    });
    if (!repository.allowed) return repository;
    // GitHub's node id for the repository at its registered name, which a later rename checks a new name
    // against. The registration stands without it. Asked here rather than in `repositories.register`, which
    // every registration (a bootstrap activation's included) goes through.
    const nodeId = await this.cp.repositoryRenames.recordRegisteredNodeId(repository.value.repositoryId);
    return allow(ReasonCode.OK, {
      repository: repository.value,
      repositoryNodeId: nodeId.repositoryNodeId,
      ...(nodeId.unrecorded === undefined ? {} : { repositoryNodeIdUnrecorded: nodeId.unrecorded }),
    });
  }

  /**
   * `agentctl project bind-repository <projectId> <checkoutPath>` — the primary repository of a project
   * registered with `withoutRepository: true` and given none since, so that its CONTRACT_CHANGE first
   * activation can meet E4 (the manifest's repositories are the project's REGISTERED ones). Registered as
   * `project.register` registers one, and only for the project's own GitHub repository: the checkout's origin
   * is `github:<owner>/<name>`, and the `.agent-control-plane/project.json` committed at its HEAD names this
   * project and that remote for role primary. The project must still be as `--no-repository` left it: live,
   * no active manifest, no repository, no bootstrap application, and one PROJECT_REGISTERED row recording a
   * null manifest (E3's facts). The same repository again answers the binding and writes nothing; every
   * refusal changes nothing.
   */
  private async bindProjectRepository(params: Record<string, unknown>): Promise<Decision<unknown>> {
    const projectId = requiredOperatorString(params, "projectId");
    if (!projectId.allowed) return projectId;
    const checkoutPath = requiredOperatorString(params, "checkoutPath");
    if (!checkoutPath.allowed) return checkoutPath;
    const refuse = (reasonCode: ReasonCodeValue, refusal: string, message: string, evidence: Record<string, unknown> = {}) =>
      deny<never>(reasonCode, message, { refusal, projectId: projectId.value, ...evidence });

    const checkout = await checkoutDeclaringProject(checkoutPath.value, projectId.value);
    if (!checkout.allowed) return checkout;
    const { root, identity } = checkout.value;

    // The project as `--no-repository` left it, read now and again in the transaction that inserts the row:
    // the registration's own awaits come between, and another bind can insert meanwhile.
    const unbound = (): Decision<{ project: ProjectRecord; repositories: RepositoryRecord[] }> => {
      const project = this.cp.projects.get(projectId.value);
      if (project === null) {
        return refuse(ReasonCode.NOT_FOUND, ProjectBindRepositoryRefusal.PROJECT_NOT_FOUND, "no project has this id");
      }
      if (project.retiredAt !== null) {
        return refuse(ReasonCode.NOT_FOUND, ProjectBindRepositoryRefusal.PROJECT_RETIRED, "the project is retired");
      }
      if (project.activeManifestDigest !== null) {
        return refuse(ReasonCode.CONFLICT, ProjectBindRepositoryRefusal.PROJECT_HAS_MANIFEST, "the project has an active manifest; only a project with none is bound", {
          activeManifestDigest: project.activeManifestDigest,
        });
      }
      const bootstrapApplications = this.cp.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM bootstrap_applications WHERE project_id = ?`, [projectId.value])?.n ?? 0;
      if (bootstrapApplications > 0) {
        return refuse(ReasonCode.CONFLICT, ProjectBindRepositoryRefusal.PROJECT_HAS_BOOTSTRAP_APPLICATION, "a bootstrap application names the project; its bootstrap binds its repository", {
          bootstrapApplications,
        });
      }
      // E3's read (`firstActivationFactsOf`): exactly one PROJECT_REGISTERED row, and it recorded a JSON-null manifest.
      const registrations = this.cp.db.all<{ manifest_type: string | null }>(
        `SELECT CASE WHEN json_valid(evidence_json) THEN json_type(evidence_json, '$.activeManifestDigest') END AS manifest_type
           FROM audit_events
          WHERE kind = 'PROJECT_REGISTERED' AND project_id = ?
          ORDER BY event_id`,
        [projectId.value],
      );
      if (registrations.length !== 1 || registrations[0]!.manifest_type !== "null") {
        return refuse(ReasonCode.CONFLICT, ProjectBindRepositoryRefusal.PROJECT_NOT_OPERATOR_REGISTERED, "the project does not have exactly one registration record, without a manifest", {
          registrations: registrations.length,
        });
      }
      return allow(ReasonCode.OK, { project, repositories: this.cp.repositories.byProject(projectId.value) });
    };
    const hasRepository = (repositories: readonly RepositoryRecord[]) =>
      refuse(ReasonCode.CONFLICT, ProjectBindRepositoryRefusal.PROJECT_HAS_REPOSITORY, "the project already has a repository", {
        requested: { identity, checkoutPath: root },
        repositories: repositories.map((repository) => ({ identity: repository.identity, checkoutPath: repository.checkoutPath, role: repository.repositoryRole })),
      });

    const state = unbound();
    if (!state.allowed) return state;
    const { project, repositories } = state.value;
    const only = repositories.length === 1 ? repositories[0]! : null;
    if (only !== null && only.identity === identity && only.checkoutPath === root && only.repositoryRole === "primary" && only.registration === "REGISTERED") {
      return allow(ReasonCode.OK, { project, repository: only, alreadyBound: true });
    }
    if (repositories.length > 0) return hasRepository(repositories);

    const registered = await this.registerPrimaryRepository(projectId.value, root, {
      identity,
      guard: () => {
        const now = unbound();
        if (!now.allowed) return now;
        return now.value.repositories.length > 0 ? hasRepository(now.value.repositories) : allow(ReasonCode.OK, undefined);
      },
    });
    if (!registered.allowed) return registered;
    return allow(ReasonCode.OK, { project, ...registered.value });
  }

  /**
   * `options.bootstrapDoor` is supplied by the process that owns socket plumbing, not built
   * here: the daemon decides *whether* a parked door is admissible, the caller decides what a
   * door is. Omitting it keeps the historical behaviour exactly — deny, release, exit.
   */
  async start(options: DaemonStartOptions = {}): Promise<Decision<ReconcileReport>> {
    const startedAt = this.cp.clock.nowIso();
    // A lock the caller took before it opened anything is this daemon's already, for this one start. A
    // repeat call does not inherit it: it acquires, and `acquire` refuses a lock this instance holds.
    if (this.#lockHandedOver && this.lock.held()) {
      this.#lockHandedOver = false;
    } else {
      const acquired = this.lock.acquire(startedAt);
      if (!acquired.allowed) {
        this.recordLockContention(acquired.evidence);
        return acquired as Decision<ReconcileReport>;
      }
    }
    this.#startedAt = startedAt;

    const priorFailures = this.readCrashLoop();
    if (priorFailures.retryNotBefore && Date.parse(priorFailures.retryNotBefore) > Date.parse(startedAt)) {
      this.#giveBackLockUnlessCallerHoldsIt();
      this.#startedAt = null;
      const backoffSeconds = Math.ceil(
        (Date.parse(priorFailures.retryNotBefore) - Date.parse(startedAt)) / 1000,
      );
      this.cp.audit.record({
        kind: "DAEMON_START_REFUSED",
        reasonCode: ReasonCode.DAEMON_BACKOFF_ACTIVE,
        evidence: { failures: priorFailures.failures, retryNotBefore: priorFailures.retryNotBefore, backoffSeconds },
      });
      return deny(ReasonCode.DAEMON_BACKOFF_ACTIVE, "startup backoff is still active", {
        failures: priorFailures.failures,
        retryNotBefore: priorFailures.retryNotBefore,
        backoffSeconds,
      });
    }

    // The supplier is registered here and nowhere earlier: the lock is this daemon's, both early
    // refusals have already returned without a doctor pass (the lock held by another instance,
    // and the crash-loop backoff, which gives the lock back), and every doctor pass `start()`
    // performs — the reconciliation below and the bootstrap park's re-checks — runs after this
    // line. Registering before the lock is what let a daemon that was then refused replace the
    // live daemon's supplier.
    this.cp.doctor.setSupplementalFindings(this.#doctorSupplier);
    // #246 C3 — the same rule for the bootstrap runner's question "is this process the only
    // control-plane writer": answered by this daemon's lock, and only once the lock is this daemon's.
    // Its identity is the lock's own holder record — this process's pid and OS start token — and the
    // process group its git and gh subprocesses run in (review 1076-R2), which the runner records with
    // each application attempt so a later one can prove the attempt and its subprocesses ended.
    const processGroup = readProcessGroup(process.pid);
    this.cp.bootstrapProducer.attachWriterLock(
      () => this.lock.held(),
      () => {
        if (!this.lock.held()) return null;
        const holder = this.lock.read();
        if (holder === null || holder.pid !== process.pid) return null;
        return { pid: holder.pid, startToken: holder.startToken ?? null, startedAt: holder.startedAt, processGroup };
      },
    );

    try {
      // #1189 I3-1 — the CEO notice attempt journal's boundary, before this start can write any notice and
      // whatever route its notices have: it is a local record and needs no transport, target or lane secret.
      // A notice written from here on is one no pre-journal daemon saw; one still PENDING now stays held.
      this.cp.outbox.startCeoNotificationAttemptJournal();
      this.installContinuityCoordinator();
      await this.reapReviewerEgress();
      // No capacity measurement and no host or git probe here: they run once this start has returned (below), so
      // a provider CLI that hangs or a slow checkout delays no door. The startup doctor reports them as deferred.
      let report = await this.reconcile({ measureCapacity: false, probeHost: false });
      this.writeHealth(report);

      if (report.doctorStatus === "BLOCKED" || report.doctorStatus === "ERROR") {
        const reasonCode =
          report.doctorStatus === "BLOCKED" ? ReasonCode.DOCTOR_BLOCKED : ReasonCode.DOCTOR_ERROR;
        const parks = options.bootstrapDoor !== undefined && canParkForBootstrap(report.blockingFindings);
        // #1189 D1 — before it parks or refuses, while it still holds the lock: what it waits on.
        const stall = await this.recordStartStall(report, parks ? "PARKED" : "REFUSED", options.stallNotice);

        if (parks && options.bootstrapDoor) {
          const promoted = await this.parkForBootstrap(report, options.bootstrapDoor);
          if (promoted) {
            report = promoted;
          } else {
            this.recordStartupFailure(reasonCode, { reconcile: report, stall });
            this.uninstallContinuityCoordinator();
            this.cp.doctor.clearSupplementalFindings(this.#doctorSupplier);
            this.#giveBackLockUnlessCallerHoldsIt();
            this.#startedAt = null;
            return deny(reasonCode, "startup doctor did not permit dispatch resume", { reconcile: report });
          }
        } else {
          this.recordStartupFailure(reasonCode, { reconcile: report, stall });
          this.uninstallContinuityCoordinator();
          this.cp.doctor.clearSupplementalFindings(this.#doctorSupplier);
          this.#giveBackLockUnlessCallerHoldsIt();
          this.#startedAt = null;
          return deny(reasonCode, "startup doctor did not permit dispatch resume", { reconcile: report });
        }
      }

      // From here the doors open before the checks that say whether work may proceed have run: every repository's
      // work waits (`WorkReadiness`) until the deferred doctor below has probed it, and all of it while the database's
      // full integrity check has not passed. Queued runs, finalizations and resident projects are resumed then, by the
      // held-work pass (`afterProbingDoctor`), not here.
      this.cp.workReadiness.awaitChecks();
      // The runs this start used to dispatch itself: the ones queued as it opens its doors. A run created after that
      // is its creator's to dispatch, and joins them only if a hold refuses its dispatch.
      for (const run of this.cp.runs.list({ state: RunState.QUEUED })) this.cp.workReadiness.deferRun(run.runId);
      // This start's own: a stop that lands in one of the awaits below cancels it, and what it then sets off writes nothing.
      const serving: ServingStart = { report, background: { cancelled: false }, integrity: new AbortController() };
      this.#serving = serving;
      this.#workReadyAt = null;
      this.#startupWork = { resumedRuns: [], resumedFinalizations: [] };
      // Issue #246 C1-R1 — before queued runs are resumed: a canonical CTO a pre-fix handoff or
      // replacement left DRAINING would hold every one of its project's runs back.
      await this.runPeriodic("cto_canonical_switchover_settle", () => this.settleCanonicalSwitchovers());
      // #1189 — a stranded bootstrap application or a CONTRACT_CHANGE run that cannot finish is routed to
      // the CEO once each, and a notice the outbox refused while its fact was kept is delivered; the watchdog
      // repeats the pass, and an incident already told to the current CEO sends nothing more.
      await this.runPeriodic("ownerless_stall_routing", async () => { this.routeCeoIncidents(); });
      // Issue #246 — a bootstrap run that ended while no daemon was running left its BOOTSTRAP_CTO
      // bound or its session running; the watchdog repeats this, through the same backoff.
      await this.runPeriodic("bootstrap_cto_reclaim", () => this.reclaimBootstrapCtos());
      // A bootstrap owner that acknowledged its RUN_DISPATCH and submitted no PLAN is woken once, if
      // this daemon can run its turn now. After a restart it holds no credential, so the pass that
      // wakes such an owner is a watchdog tick after its recovery; the marker keeps it once either way.
      // The same pass wakes, once per PLAN, an owner whose accepted PLAN has no result submitted.
      await this.runPeriodic("bootstrap_plan_recovery", async () => {
        this.wakeBootstrapPlanRecovery();
        this.wakeBootstrapResultRecovery();
      });
      // #512 — a driven PRIMARY_CTO whose STANDARD_WORK run stopped after its PLAN, with a READY task
      // nothing was started for, is woken once per (run, owner generation, task, task state).
      await this.runPeriodic("standard_work_continuation", async () => {
        await this.recordStandardWorkTargets();
        this.wakeStandardWorkContinuation();
      });
      // #1189 — a CEO recovered while no daemon ran is given the reviews still pending, and a wait whose
      // deadline passed meanwhile takes its next step.
      await this.runPeriodic("agent_owned_waits", async () => { await this.sweepAgentOwnedWaits(); });
      // #639 contract 6, at the moment it matters most: right after a restart, before the first
      // periodic sweep would otherwise get to it. This genuinely runs and asks — it is not a
      // no-op by omission — but two independent facts limit it today, both stated in full in
      // `reconcileUnresolved`'s docstring: (1) it sweeps `canonical_turns`, which nothing in
      // production writes to yet, so it always finds nothing to sweep; and (2) even once
      // something is found, a `COMPLETED` receipt is refused unconditionally, because no
      // reply-outbox mechanism is wired to this ledger. Resolving (1) does not resolve (2).
      //
      // Not awaited. A review found this call had no bound on how long one lookup could run —
      // `reconcileUnresolved()` now times out each one internally, but a *sequence* of several
      // slow (not hung) lookups could still add up to real seconds, and startup has no reason to
      // spend them: the periodic timer below finds exactly the same unresolved rows within
      // `turnReconcileIntervalMs` regardless of whether this call ever ran. Fire-and-forget
      // through `runPeriodic` for the same backoff/audit treatment the timer gets, rather than a
      // bare `void` that would let a repeatedly-failing sweep fail silently forever.
      void this.runPeriodic("turn_reconcile", () => this.runTurnReconcile());
      this.#startStall = null;
      this.writeHealth(report);
      this.startTimers();
      this.clearCrashLoop();

      this.cp.audit.record({
        kind: "DAEMON_STARTED",
        evidence: { pid: process.pid, startedAt, reconcile: report },
      });
      // What the start used to wait on, run now: the database's full integrity_check (off the event loop, beside the
      // rest), the repository observation, the provider refresh, then a full system doctor (role capacity, host,
      // repositories, worktrees) that writes health.json and DOCTOR_REPORT. A finding that would have refused this
      // start no longer holds the doors already open: it is recorded as a stall of a serving daemon and told to the
      // CEO through the start's own notice route, and the work it concerns stays held (`afterProbingDoctor`).
      // All of it runs under this start's background token: once a stop cancels it, nothing it set off writes again.
      this.#integrityChecked = this.cp.db.integrityVerified
        ? Promise.resolve()
        : runAsBackgroundWork(serving.background, () => this.checkIntegrityOnceServing(serving.integrity.signal)).catch(() => undefined);
      this.#startupChecks = runAsBackgroundWork(serving.background, () => this.runPeriodic("startup_deferred_checks", async () => {
        // Each step is skipped once this start has stopped (`stop`): what it would find holds no work any more.
        await this.observeRepositories();
        if (this.#serving !== serving) return;
        await this.refreshCapacitySensors();
        if (this.#serving !== serving) return;
        await this.runSystemDoctorCheck();
      })).catch(() => undefined).then(async () => {
        await this.#integrityChecked;
        await this.#heldWork;
      });
      return allow(ReasonCode.OK, report);
    } catch (err) {
      const evidence = { error: safeErrorMessage(err) };
      this.recordStartupFailure(ReasonCode.DAEMON_STARTUP_FAILED, evidence);
      this.uninstallContinuityCoordinator();
      this.cp.doctor.clearSupplementalFindings(this.#doctorSupplier);
      this.#giveBackLockUnlessCallerHoldsIt();
      this.#startedAt = null;
      return deny(ReasonCode.DAEMON_STARTUP_FAILED, "daemon startup failed", evidence);
    }
  }

  /**
   * #734 — the one place a system-scope `DoctorReport` is produced and recorded as either a
   * success or a failure, so `resolveDoctorHealth` always has both facts current.
   *
   * A thrown probe is recorded as a failed attempt *and persisted to disk right here* — not
   * left for whichever caller happens to call `writeHealth` next. That distinction is the whole
   * fix for the counterexample the CEO found: `reconcileContinuity()`'s failure path used to
   * read as covered only because `runPeriodic`'s own catch calls `writeHealth`, which the
   * on-demand operator path (`OPERATOR_METHOD.DOCTOR_RUN`) never goes through — its outer catch
   * in `executeOperatorRequest` turns the rejection into `INTERNAL_ERROR` and returns, and
   * `DAEMON_STATUS` serves `health.json` from disk regardless. A caller-dependent persist is not
   * a persist; this method must not depend on what calls it. Every caller (`reconcile()`, the
   * periodic/reactive triggers, the on-demand operator door) now gets the same guarantee for
   * free, and none of them needs to remember to call `writeHealth` themselves on failure.
   *
   * A write failure on top of the doctor's own failure must not replace the error the caller
   * is asking about with an unrelated one — the doctor's rejection is the fact this method
   * exists to surface, so it always wins and is always what propagates. A failed persist is
   * audited (the same `DAEMON_TIMER_FAILED`/`"health"` shape `runPeriodic` already uses for an
   * unrelated write failure) rather than silently dropped, but it is secondary: it never
   * replaces or suppresses the doctor error being thrown.
   *
   * The two stamps are different lifecycle points and are named as such. `startedAt` is taken
   * before the probes; `completedAt` after them, alongside the completion ticket. They used to be
   * one field called `at`, which was a *start* time — and `resolveDoctorHealth` compared it
   * against `DoctorReport.ranAt`, which `Doctor.run` stamps *after* its probes. Comparing a start
   * against a completion is wrong by one probe duration whatever the concurrency, and it becomes
   * observable when two evaluations overlap: a slow failure that began before a fast success
   * finished has `startedAt < ranAt`, so the old comparison ruled it older and the failure hid
   * behind the healthy verdict it should have invalidated.
   *
   * There is deliberately no "am I superseded, skip the write" refusal here. The ticket and the
   * writes it labels sit in one synchronous stretch with no `await` between them, so writes
   * already land in completion order and the newest completion is always the one on disk. A
   * refusal would be a condition that can never fire — a guard that reads as coverage and
   * enforces nothing. What was missing was never a fence; it was an ordering the reader could
   * compare. That ordering is `generation`, and it is enforced where the comparison happens.
   *
   * This method no longer passes the supplemental findings, and no longer has to: `start()`
   * registers `supplementalSystemFindings` with `cp.doctor`, so every system-scope report carries
   * them however it was asked for. The history is worth keeping, because it is the same mistake
   * twice. They began as `run()`'s third argument, and only the operator door passed it, so
   * `reconcile()` and the periodic/reactive refresh evaluated without them: a connected holder
   * with no usable endpoint made an on-demand report `DEGRADED` while the next automatic
   * evaluation, clean in every other respect, wrote `HEALTHY` to `health.json` with that holder
   * still unwakeable. Reading them *here* fixed all four of this method's callers and left the two
   * doors that do not come through here -- the CTO and Hermes MCP `doctor_run` tools -- still
   * answering from the smaller set, which is #1010. A guarantee a caller has to remember is one
   * some caller forgets, and the second time that sentence came due the answer was to stop having
   * callers remember at all.
   *
   * What each other `doctor.run("system")` caller now gets, all from the same registration:
   *   - the bootstrap park's doctor-only pass. It reads only whether the status is `BLOCKED`/`ERROR`,
   *     which these non-blocking findings cannot change, but its report is audited as
   *     `DOCTOR_REPORT` like any other and should not say less than one taken here.
   *   - the CTO and Hermes MCP `doctor_run` tools, which is what #1010 changed. Their ports are
   *     still composed from the control plane alone and still take no daemon; they reach the same
   *     `Doctor` instance the registration is on, so an agent asking the door agents actually use
   *     can no longer be told `HEALTHY` while a binding it holds is unwakeable.
   *   - `Watchdog.tick`, which asks with its own blocking `WATCHDOG_STALL` findings as the third
   *     argument and now receives these as well for its system scope. It could not change a status
   *     by them either way -- a blocking `ERROR` of its own makes that status `BLOCKED` or worse
   *     with or without them -- so what this adds there is a report that names the same conditions
   *     as every other, and the stall findings it passes are still its own.
   */
  private async runSystemDoctorCheck(options: { measureCapacity?: boolean; probeHost?: boolean } = {}): Promise<DoctorReport> {
    const startedAt = this.cp.clock.nowIso();
    let report: DoctorReport;
    // The `try` covers the evaluation and nothing else. It used to wrap the success path's
    // persist as well, which made a *storage* error arrive at a `catch` whose only vocabulary is
    // "the doctor failed": the write threw, the catch recorded a failed attempt naming the
    // storage error, the retry inside it succeeded, and disk ended up holding STALE and
    // `"re-evaluation failed: <storage error>"` for an evaluation that had actually succeeded.
    // The ordering was corrupted with it — `++this.#doctorCompletions` ran a second time, so one
    // evaluation consumed two completion tickets and the fabricated failure outranked its own
    // success. The generation mechanism was doing exactly what it should with a fact that was
    // not true. Persistence is not evaluation, and only the evaluation belongs in here.
    try {
      report = await this.cp.doctor.run("system", undefined, [], options);
    } catch (err) {
      const generation = ++this.#doctorCompletions;
      this.#lastDoctorAttempt = {
        startedAt,
        completedAt: this.cp.clock.nowIso(),
        generation,
        ok: false,
        error: safeErrorMessage(err),
      };
      this.persistDoctorHealth();
      throw err;
    }
    const generation = ++this.#doctorCompletions;
    this.#lastDoctorSuccess = { report, generation };
    this.#lastDoctorAttempt = { startedAt, completedAt: this.cp.clock.nowIso(), generation, ok: true };
    this.persistDoctorHealth();
    if (options.probeHost !== false && this.#serving !== null) this.afterProbingDoctor(report);
    return report;
  }

  /**
   * What a serving daemon does with a system doctor that probed its repositories: `WorkReadiness` takes what it found,
   * and a pass scheduled on `#heldWork` (never awaited here, so no door waits on it) records and tells what it found and
   * resumes the work it released.
   *
   * - Every such doctor states its blocking findings (`recordServingStall`): each PERMANENT one is told to the CEO once
   *   in its episode (`servingEpisodeOf`), whenever it first appears and however many starts or checks find it again.
   * - A TRANSIENT-only blocking set that persists across as many probing doctors as the crash-loop threshold, restarts
   *   included (`transientStreakOf`), is told as the crash loop the refused starts used to be, once per episode
   *   (`transientEpisodeOf`).
   * - Released work: after the start's checks first report, the deferred runs (the ones queued at the start, and any
   *   whose dispatch a hold refused), the finalization sweep and the resident projects; after a held repository passes,
   *   the deferred runs on it and the finalization sweep. Neither runs while the database's full check has not passed.
   */
  private afterProbingDoctor(report: DoctorReport): void {
    const holds = repositoryHoldsOf(report.findings);
    const released = this.cp.workReadiness.record(holds.failed, holds.unprobed);
    const blocking = blockingFindingsOf(report);
    const transientOnly = blocking.length > 0 &&
      blocking.every((finding) => classifyStartFinding(finding).cause === "TRANSIENT");
    const threshold = this.options.crashLoopThreshold ?? 3;
    const crashLoopEpisode = transientOnly && transientStreakOf(this.cp.db, threshold) >= threshold
      ? transientEpisodeOf(this.cp.db)
      : null;
    const serving = this.#serving;
    if (!serving) return;
    const resume = released.first || released.released.length > 0;
    // In order, and never backed off: a failed pass is recorded, and the next one still runs with what it released.
    this.#heldWork = this.#heldWork.then(() => runAsBackgroundWork(serving.background, async () => {
      // A pass for a start this daemon has since stopped (or restarted) does nothing.
      if (this.#serving !== serving) return;
      // A failed full integrity check stays part of the stall until a check of the database passes.
      const stalled = this.#integrityFailed && !this.cp.db.integrityVerified ? [...blocking, DATABASE_INTEGRITY_FINDING] : blocking;
      if (stalled.length > 0) {
        this.recordServingStall({ ...serving.report, doctorStatus: report.status, blockingFindings: stalled }, crashLoopEpisode);
      } else {
        this.#startStall = null;
      }
      if (resume) {
        await this.#integrityChecked;
        if (this.#serving !== serving || !this.cp.db.integrityVerified) return;
        const resumed = await this.resumeHeldWork({ all: released.first, released: released.released });
        if (released.first) this.#startupWork = resumed;
      }
      if (this.#workReadyAt === null && this.cp.db.integrityVerified && !this.cp.workReadiness.snapshot().checksPending) {
        this.#workReadyAt = this.cp.clock.nowIso();
      }
      this.writeHealth(null);
    })).catch((error: unknown) => {
      try {
        this.cp.audit.record({
          kind: "DAEMON_TIMER_FAILED",
          reasonCode: ReasonCode.DAEMON_TIMER_FAILED,
          evidence: { timer: "held_work", error: safeErrorMessage(error) },
        });
      } catch {
        // A control plane closed under the pass has nothing to record it in.
      }
    });
  }

  /**
   * Records a serving daemon's stall in health.json (`describeServingStall`). The notices it writes (a failure told before
   * in its episode writes none) go out through the CEO notification route the serving daemon already has, which their
   * enqueue asks to deliver. The start's stall route is never opened here: it would replace that full route with one
   * restricted to these notices, and nothing would put the full one back.
   */
  private recordServingStall(report: ReconcileReport, crashLoopEpisode: string | null): void {
    this.#startStall = describeServingStall(this.cp, report.blockingFindings, {
      episodeOf: (finding) => servingEpisodeOf(this.cp.db, finding),
      crashLoopEpisode,
    });
    this.writeHealth(report);
  }

  /**
   * The work `afterProbingDoctor` released: the deferred runs (`WorkReadiness.deferRun`) on a released repository, or
   * every one once the start's checks have reported, that no other hold keeps, each asked once; then the finalization
   * sweep, and, after a start, the resident projects. A run still held is not asked, so no deferral is recorded for it
   * again, and it stays deferred.
   */
  private async resumeHeldWork(released: { all: boolean; released: string[] }): Promise<StartupWork> {
    const resumedRuns: string[] = [];
    for (const runId of this.cp.workReadiness.deferredRuns()) {
      // A stop (`stop`) ends the pass between runs: nothing more is dispatched once the daemon is stopping.
      if (this.#serving === null) break;
      const run = this.cp.runs.get(runId);
      // Both states dispatch takes: a queued run, and one returned for revision whose dispatch a hold refused.
      if (!run || (run.state !== RunState.QUEUED && run.state !== RunState.REVISION_REQUIRED)) {
        this.cp.workReadiness.forgetRun(runId);
        continue;
      }
      if (!released.all) {
        const identities = this.cp.runs.repositoriesOf(runId).map((repository) => repository.identity);
        if (!identities.some((identity) => released.released.includes(identity))) continue;
      }
      if (this.cp.runs.workHold(runId)) continue;
      // Taken up before it is asked: a dispatch a hold refuses again defers it again.
      this.cp.workReadiness.forgetRun(runId);
      const dispatched = await this.cp.runs.dispatch(runId);
      if (dispatched.allowed) resumedRuns.push(runId);
    }
    if (this.#serving === null) return { resumedRuns, resumedFinalizations: [] };
    const resumedFinalizations = await this.resumeApprovedRuns();
    if (released.all && this.#serving !== null) await this.resumeResidentProjects();
    return { resumedRuns, resumedFinalizations };
  }

  /**
   * The full integrity_check a start that opened its database with quick_check deferred, run off the event loop once
   * the doors are open. Passed, mutations may run (`Db.markIntegrityVerified`); failed, every mutation stays held, the
   * failure is recorded, and the CEO is told as a stall of the serving daemon.
   */
  private async checkIntegrityOnceServing(signal: AbortSignal): Promise<void> {
    const serving = this.#serving;
    const verdict = await fullIntegrityCheck(this.cp.db.file, { signal });
    // Answered for a start this daemon has since stopped: the database it checked may be closed already.
    if (this.#serving !== serving || serving === null) return;
    this.#integrityFailed = !verdict.ok;
    if (verdict.ok) {
      this.cp.db.markIntegrityVerified();
      // The mark a later integrity failure's episode is counted from (`servingEpisodeOf`).
      this.cp.audit.record({ kind: "DATABASE_INTEGRITY_VERIFIED", evidence: { pragma: "integrity_check" } });
      this.writeHealth(null);
      return;
    }
    this.cp.audit.record({
      kind: "DATABASE_INTEGRITY_FAILED",
      reasonCode: ReasonCode.INTERNAL_ERROR,
      evidence: { pragma: "integrity_check", result: verdict.result.slice(0, 160) },
    });
    await this.runPeriodic("database_integrity_stall", async () => {
      this.recordServingStall({ ...serving.report, doctorStatus: "ERROR", blockingFindings: [DATABASE_INTEGRITY_FINDING] }, null);
    });
  }

  /**
   * #734 — write the doctor snapshot, and never let the writing become the answer.
   *
   * Both branches of `runSystemDoctorCheck` end here, and the guarantee is the same for both: a
   * persistence failure is audited and dropped, never raised. On the failure path that is what
   * keeps the doctor's own rejection — the fact the method exists to surface — from being
   * replaced by an unrelated storage error. On the success path it is what keeps a failed write
   * from being reclassified as a failed evaluation.
   *
   * The audit is itself inside a `try`. That is not defensive decoration: an audit sink that
   * throws is a sink, and without this the exception it raises escapes and replaces the doctor
   * error on its way out — precisely the masking the outer contract promises cannot happen,
   * reintroduced one layer down. There is nowhere left to report a failure of the reporting
   * channel that is more reliable than the channel that just failed, so it is swallowed. That is
   * the whole point: what the caller receives is the doctor's outcome, always.
   */
  private persistDoctorHealth(): void {
    try {
      this.writeHealth(null);
    } catch (writeErr) {
      try {
        this.cp.audit.record({
          kind: "DAEMON_TIMER_FAILED",
          reasonCode: ReasonCode.DAEMON_TIMER_FAILED,
          evidence: { timer: "health", error: safeErrorMessage(writeErr) },
        });
      } catch {
        // The reporting channel is the thing that failed. Anything further would be another
        // call to something already known to be throwing, and it would escape into the caller's
        // answer — the exact defect this method exists to prevent.
      }
    }
  }

  /**
   * #734 — what a reader gets *right now*: the last system evaluation that finished, bounded by
   * `doctorFreshnessMs` and by whether the most recent attempt to refresh it actually landed.
   * `writeHealth` calls this on every write, so `health.json`'s `doctor` field is never older
   * than the gap between two writes — bounded, by construction, by the capacity-sensor tick that
   * drives `reconcileContinuity` on its own asserted-shorter interval.
   */
  currentDoctorHealth(): DoctorHealthSnapshot {
    return resolveDoctorHealth(
      this.#lastDoctorSuccess,
      this.#lastDoctorAttempt,
      this.cp.clock.nowIso(),
      this.options.doctorFreshnessMs ?? DEFAULT_DOCTOR_FRESHNESS_MS,
    );
  }

  /** Settle only confirmed process death, preserving session and binding history. */
  private settleDeadSessions(): string[] {
    const settled: string[] = [];
    for (const session of this.cp.sessions.live()) {
      if (probeSessionLiveness(session.osPid, session.osProcessStartedAt) !== "DEAD") continue;
      const result = this.cp.sessions.transition(session.sessionId, SessionLifecycle.ERROR, "session process is dead");
      if (result.allowed) settled.push(session.sessionId);
    }
    this.releaseDeadCanonicalBindings();
    return settled;
  }

  /**
   * Releases an ACTIVE canonical CTO or CEO binding whose bound session is settled (ERROR or
   * STOPPED) and whose process is proven DEAD, so the role can be claimed again without a person
   * running anything. It walks bindings, not the sessions settled just now: a session an earlier
   * pass or an earlier build left ERROR is covered too.
   *
   * `recoverDeadCanonicalBinding` keeps every proof and no liveness seam is threaded in, so the
   * real probe answers: it re-probes and refuses unless DEAD (EPERM stays ALIVE, anything it cannot
   * decide is UNKNOWN), compares generation and incarnation, requires a moved binding's CURRENT runtime to be
   * proven dead too (a surviving switch leaves the bound session behind), and refuses a binding that still owns
   * live runs (REVOCATION_BLOCKED_ACTIVE_RUNS), which continuity's pause and revoke handles. A
   * refusal changes nothing and is read again on the next tick. A release that throws is recorded
   * (DAEMON_TIMER_FAILED, once per role and message) and does not stop the other bindings or the caller.
   *
   * The release is the plain one: it neither holds the role's queued peer mail for a successor nor takes
   * over live runs, because it binds no successor. Queued role mail stays PENDING at the released generation
   * and the next holder is handed it (`a-canonical-restart-keeps-the-ceo-peer-message.test.ts`); a holder
   * that owns live runs is left to continuity's pause and revoke.
   */
  private releaseDeadCanonicalBindings(): void {
    const bindings = [
      ...this.cp.bindings.activePrimaryCtos(),
      this.cp.bindings.active(roleKeyFor(Role.CEO)),
    ];
    const attempted = new Set<string>();
    for (const binding of bindings) {
      if (binding === null || (binding.role !== Role.CEO && binding.projectId === null)) continue;
      const session = this.cp.sessions.get(binding.boundSessionId);
      if (session?.lifecycle !== SessionLifecycle.ERROR && session?.lifecycle !== SessionLifecycle.STOPPED) continue;
      attempted.add(binding.roleKey);
      // One binding's failure must not starve the others or `reconcile()`: the release is its own
      // transaction, so a throw leaves that binding exactly as it was, and the next sweep reads it again.
      try {
        recoverDeadCanonicalBinding(
          DEAD_BINDING_SWEEP_ACTOR,
          {
            projectId: binding.role === Role.CEO ? null : binding.projectId,
            role: binding.role,
            sessionId: binding.boundSessionId,
            sessionIncarnation: binding.boundSessionIncarnation,
            expectedBindingGeneration: binding.bindingGeneration,
          },
          {
            db: this.cp.db,
            audit: this.cp.audit,
            sessions: this.cp.sessions,
            bindings: this.cp.bindings,
          },
        );
        this.#sweepReleaseFailures.delete(binding.roleKey);
      } catch (error) {
        this.#recordSweepReleaseFailure(binding.roleKey, error);
      }
    }
    // A binding no longer in the sweep's reach (released, replaced, or its holder alive again) owes no retry.
    for (const roleKey of this.#sweepReleaseFailures.keys()) {
      if (!attempted.has(roleKey)) this.#sweepReleaseFailures.delete(roleKey);
    }
  }

  /**
   * Records a release that threw, once per role and message until it succeeds or leaves the sweep's reach, so a
   * persistent fault is visible without writing a row every tick. Recording is itself guarded: the audit log is
   * a likely cause of the failure, and the sweep still has to reach the next binding.
   */
  #recordSweepReleaseFailure(roleKey: string, error: unknown): void {
    const message = safeErrorMessage(error);
    if (this.#sweepReleaseFailures.get(roleKey) === message) return;
    this.#sweepReleaseFailures.set(roleKey, message);
    try {
      this.cp.audit.record({
        kind: "DAEMON_TIMER_FAILED",
        reasonCode: ReasonCode.DAEMON_TIMER_FAILED,
        roleKey,
        // `role`, not `roleKey`: the audit log redacts evidence keys that read as secrets.
        evidence: { timer: "liveness-sweep", role: roleKey, error: message },
      });
    } catch {
      // The reporting channel is the thing that failed; the next tick reads the binding again.
    }
  }

  private async observeRepositories(): Promise<void> {
    for (const repository of this.cp.repositories.list()) {
      await this.cp.repositories.observe(repository.repositoryId);
    }
  }

  /**
   * #1344 D — at start, before any review can start: the reviewer egress proxies an earlier instance of this daemon
   * launched and left running hold the fixed port, so every later review would fail ISOLATION_LOST. Those exact
   * recorded proxies are stopped (`reapOrphanedReviewerEgress`) and what was found is recorded; a holder of the port
   * not proven to be one is left running, and a lease whose proxy discovery could not prove gone is kept for the next
   * start; both are recorded as such. A failure is recorded and does not stop the start.
   */
  private async reapReviewerEgress(): Promise<void> {
    try {
      const reaped = await reapOrphanedReviewerEgress(this.cp.config.reviewerEgress);
      if (reaped === null) return;
      this.cp.audit.record({
        kind: "REVIEWER_EGRESS_REAPED",
        // A discovery that could not prove a lease's proxy gone kept that lease for the next start: not a clean reap.
        reasonCode: reaped.portFree && reaped.discovery === "COMPLETE" ? ReasonCode.OK : ReasonCode.ISOLATION_LOST,
        evidence: { ...reaped },
      });
    } catch (error) {
      this.cp.audit.record({
        kind: "REVIEWER_EGRESS_REAPED",
        reasonCode: ReasonCode.ISOLATION_LOST,
        evidence: { error: safeErrorMessage(error) },
      });
    }
  }

  /** §34.5 — the documented restart sequence, in order. */
  /**
   * Settles once the checks the last start deferred until it had returned have run (`start`), with what the start's
   * held work dispatched and finalized once they released it: the `resumedRuns` and `resumedFinalizations` a start
   * reported itself before it deferred them.
   */
  async startupChecksSettled(): Promise<StartupWork> {
    await this.#startupChecks;
    return this.#startupWork;
  }

  /** Settles once every stall and resumption pass a probing doctor has scheduled so far has run. */
  heldWorkSettled(): Promise<void> {
    return this.#heldWork;
  }

  async reconcile(options: { measureCapacity?: boolean; probeHost?: boolean } = {}): Promise<ReconcileReport> {
    const expiredClaims = this.cp.claims.expireOverdue();
    const expiredMessages = this.cp.outbox.expireOverdue();
    const reclaimedFinalizationAttempts = this.#finalizer.reclaimExpiredAttempts();
    // #1344 — a candidate pipeline attempt runs in its daemon's process, so none survives a restart: one still RUNNING
    // that this process does not run is released here, before an attempt can start, rather than holding its run until
    // its deadline. Its evidence is kept, and its run's owner CTO and the CEO are told.
    const releasedCandidateAttempts = this.cp.watchdog.releaseAttemptsOfEndedDaemons();

    const sessionsMarkedError = this.settleDeadSessions();
    if (options.probeHost !== false) await this.observeRepositories();

    // #512 — a worker turn this control plane launched is never re-invoked. Its recorded process is
    // killed only when pid, OS start time and ownership all match; otherwise nothing is killed and
    // the task is blocked from another turn. Either way the execution ends ABANDONED.
    const orphanedExecutions: string[] = (await this.cp.workerTurns.reconcileAfterRestart())
      .map((orphan) => orphan.executionId);

    // A receipt that says RUNNING across a restart has no live worker behind it, unless the exact
    // process it named at open still runs: the same pid with the same OS start.
    for (const row of this.cp.db.all<{ execution_id: string; run_id: string; worker_process_id: number | null }>(
      `SELECT execution_id, run_id, worker_process_id FROM task_executions WHERE status = 'RUNNING' AND runtime_managed = 0`,
    )) {
      if (
        row.worker_process_id == null ||
        !receiptProcessIsRunning(this.cp.db, { runId: row.run_id, executionId: row.execution_id, pid: row.worker_process_id })
      ) {
        this.cp.tasks.finishExecution(row.execution_id, {
          status: "ABANDONED",
          failureClass: "infrastructure",
        });
        orphanedExecutions.push(row.execution_id);
      }
    }
    // A receipt's process confirmed gone, however the receipt ended, is recorded released: no runner
    // exists to do it.
    this.cp.workerTurns.releaseGoneReceiptProcesses();

    // #512 — a run that ended while no daemon ran, or before retirement existed, left its WORKER
    // bindings ACTIVE and their sessions live. Retired here, after the receipts above are settled and
    // before the doctor counts; a session whose process remains is left live and recorded.
    await this.cp.workerRetirement.reconcile();

    const activeBindings = this.cp.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM assignments WHERE status = 'ACTIVE'`,
    );

    const report = await this.runSystemDoctorCheck(options);

    return {
      activeBindings: activeBindings?.n ?? 0,
      resumedRuns: [],
      expiredClaims,
      expiredMessages,
      orphanedExecutions,
      sessionsMarkedError,
      reclaimedFinalizationAttempts,
      releasedCandidateAttempts,
      resumedFinalizations: [],
      doctorStatus: report.status,
      blockingFindings: blockingFindingsOf(report),
    };
  }

  /**
   * P0-06 / PRD §15.7. The daemon owns the only automatic reconciliation entry point:
   * after a provider failure has persisted a fresh capacity observation, compare each
   * required role's active binding with the planned provider and drive the kernel's
   * existing atomic failover only where the old binding is no longer covered.
   *
   * `failover()` itself refreshes the selected provider immediately before it allocates.
   * That refresh is also provider-failure evidence, so the capacity callback can re-enter
   * here while the original reconciliation awaits it. Re-entry intentionally returns
   * without waiting: awaiting the outer reconciliation would deadlock the admission it is
   * currently performing. The outer pass observes the fresh facts before it completes.
   */
  async reconcileContinuity(reason: string): Promise<ContinuityReconcileReport | null> {
    if (this.#continuityReconciling) return null;
    this.#continuityReconciling = true;
    try {
      const plan = await this.cp.continuity.evaluate(`daemon continuity reconciliation: ${reason}`);
      const reassigned: ContinuityReconcileReport["reassigned"] = [];
      const pausedRuns: ContinuityReconcileReport["pausedRuns"] = [];
      const unresolved: ContinuityReconcileReport["unresolved"] = [];
      // S-HOLD — the bindings this pass found covering their role, for the hold release after the loop.
      const covered: RoleBinding[] = [];

      for (const required of plan.requiredRoles) {
        const current = this.cp.bindings.active(required.roleKey);
        // An unbound role is deliberately not auto-created here. In particular, a fresh
        // CEO needs the one-time possession-proven bootstrap path; continuity is allowed
        // to replace an existing authority, not forge generation 1 for an absent one.
        if (!current) continue;

        // #1532 — the holder a pending canonical switchover was prepared from keeps its binding until the
        // named conversation's claim moves it. It is DRAINING for that whole window, which every check below
        // reads as a lost runtime, so it is left here as it is: no revocation, failover or coverage hold.
        if (drainingRotationFor(this.cp.db, current) !== null) continue;

        // #246 C1b — a provisioned session holds its authority through a credential only this
        // daemon's memory carries. One this daemon does not hold (a restart dropped it) can run no
        // turn and authenticate nothing, however healthy its provider is: its run is paused and
        // its binding revoked as owed, and the restore pass recovers the same session with a
        // rotated credential. Its row is left READY; nothing about the conversation is lost.
        // #246 C4-R2 — a PRIMARY_CTO with a driven-spawn record is never revoked for coverage, failed
        // over or replaced: its conversation lives in its own session. One whose credential this
        // daemon does not hold is recovered on that session, its binding kept ACTIVE so nothing queued
        // for it is lost; a refusal leaves it as it is, recorded, for the next pass after its backoff.
        // A record that does not make it DRIVEN is left untouched as well.
        // It is kept bound rather than revoked and renewed as a run's BOOTSTRAP_CTO is: with no ACTIVE
        // binding the next dispatch would spawn a new session for the role, and its handoff is pinned.
        if (required.role === Role.PRIMARY_CTO && this.cp.sessionRuntime.drivenModeOf(current.sessionId) !== "NONE") {
          if (this.cp.sessionRuntime.drivesSession(current.sessionId, required.role) && !this.cp.sessionRuntime.holds(current.sessionId)) {
            const recovered = await this.cp.cto.recoverDrivenPrimaryCto(required.roleKey, {
              capacity: this.cp.capacity,
              runtime: this.cp.sessionRuntime,
            });
            if (!recovered.allowed) unresolved.push({ roleKey: required.roleKey, reasonCode: recovered.reasonCode });
          }
          continue;
        }
        if (ProvisionedSessionRuntime.drives(required.role)) {
          if (!this.cp.sessionRuntime.holds(current.sessionId)) {
            pausedRuns.push(...this.pauseAffectedRuns(required, CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON));
            // A run held for a revision or a human keeps that hold, and its owner is recovered all
            // the same (review ACP-C1B-03); `revokePausedBinding`'s BLOCKED-only exception would
            // leave the binding with no credential behind it and nothing to recover.
            this.revokePausedBinding(required, CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON, { allowHeldRuns: true });
            continue;
          }
        }

        const assignment = plan.assignments.find((candidate) => candidate.roleKey === required.roleKey);
        const session = this.cp.sessions.get(current.sessionId);
        // The role's question, not the provider's. This check holds `required.role` and was asking
        // `current(provider)` anyway — and since #917 that row is not written again for a provider
        // with role-scoped adapters, so the two readings of one provider can disagree at the same
        // instant: `computeCoveragePlan` reads `currentForRole` and can say FULL_COVERAGE while this
        // line reads a row nothing has touched. `continuity-kernel.ts` already composes them this
        // way; the fallback keeps every provider without role-scoped adapters answering exactly as
        // before.
        const currentCapacity = session
          ? this.cp.capacity.currentForRole(session.provider, required.role) ??
            this.cp.capacity.current(session.provider)
          : null;
        // Quota/coverage readings are advisory. A live holder keeps its role and gets the
        // next attempt; only loss of the session drives replacement or recovery.
        // #1445 (R1) — a canonical PRIMARY_CTO is one conversation, and nothing restores it after a
        // revocation, so only its own process proven DEAD (#1448's probe) loses it the role here. A quota
        // reading never does, and neither does the provider's runtime probe (UNAVAILABLE): that runs the
        // provider's binary and says nothing about this process. An unpinnable start token is not DEAD.
        const canonical = required.role === Role.PRIMARY_CTO &&
          isAdoptedCanonicalRuntime(this.cp.db, current.sessionId, current.assignmentId);
        const currentStillCovered = session?.lifecycle === SessionLifecycle.READY &&
          (canonical || currentCapacity?.runtimeHealth !== "UNAVAILABLE") &&
          (currentCapacity?.runtimeHealth === "HEALTHY" || session.osPid === null || this.incumbentIsLive(session) ||
            (canonical && probeSessionLiveness(session.osPid, session.osProcessStartedAt) !== "DEAD"));
        // A new plan may prefer a recovered provider over an already healthy fallback.
        // That is restoration, not failure, and §15.8 keeps the acting owner in place
        // until the explicit non-preemptive restore path can safely move it.
        if (currentStillCovered) {
          this.releaseCoverageHold(required.roleKey, current.bindingGeneration, "the incumbent's provider covers the role again");
          this.releaseContinuityReviewHolds(current);
          covered.push(current);
          continue;
        }

        if (!assignment?.provider) {
          unresolved.push({
            roleKey: required.roleKey,
            reasonCode: plan.outcome === "NO_VALID_COVERAGE" ? ReasonCode.COVERAGE_NONE : ReasonCode.COVERAGE_PARTIAL,
          });
          // The reason is the continuity kernel's, not a literal this site owns: `requiredRoles`
          // reads it back off the revoked row to tell a revocation it performed from an operator
          // release, which is what decides whether the role is still owed a binding (#954).
          // #1106 — and it says what was measured: an exhausted window on a HEALTHY reading, a
          // runtime that is gone (UNAVAILABLE, or a session no longer READY), both, or neither.
          // Only the first is ever restored without a claim, so nothing here guesses capacity.
          const coverageReason = coverageRevocationReason({
            runtimeLost: session?.lifecycle !== SessionLifecycle.READY || currentCapacity?.runtimeHealth === "UNAVAILABLE",
            quotaExhausted: currentCapacity?.sensorHealth === "HEALTHY" &&
              this.cp.capacity.hasExhaustedQuotaFor(currentCapacity, required.capability),
          });
          pausedRuns.push(...this.pauseAffectedRuns(required, coverageReason));
          this.revokePausedBinding(required, coverageReason);
          continue;
        }
        this.releaseCoverageHold(required.roleKey, current.bindingGeneration, "the coverage plan can staff the role again");

        const failedOver = await this.cp.continuity.failover(
          required.roleKey,
          required.role,
          {
            projectId: required.projectId,
            runId: required.runId,
            taskId: required.taskId,
          },
          reason,
        );
        if (!failedOver.allowed) {
          // Every failover this loop asks for follows a lost runtime: `currentStillCovered` keeps a READY
          // incumbent whose runtime is not UNAVAILABLE and whose process is live or unrecorded, so a role
          // reaches here only with its session gone or not READY, its runtime UNAVAILABLE, or its recorded
          // process dead. The revocation says so. The refused failover's own reason code (an admission
          // refusal, or a canonical CTO that is never failed over) is recorded beside it, never as it: a
          // CTO whose process died under HEALTHY readings was read as a capacity problem (2026-11-07).
          //
          // That loss is `current`'s, read before the failover was awaited. The role must still be held
          // by exactly that binding (assignment, generation and runtime): a holder that came while the
          // failover was awaited (a re-adopted CEO, a claim) has lost nothing, so neither it nor its runs
          // are touched, and the attempt is recorded as superseded. Asked with no await before the pauses,
          // and again inside the revocation's own transaction (`expected`). The pauses keep committing one
          // by one, as before: a pass interrupted after one keeps it (`RunEngine.#lossEpisode`).
          if (!this.sameHolder(this.cp.bindings.active(required.roleKey), current)) {
            this.recordSupersededFailover(required.roleKey, current, failedOver.reasonCode);
            continue;
          }
          unresolved.push({ roleKey: required.roleKey, reasonCode: failedOver.reasonCode });
          pausedRuns.push(...this.pauseAffectedRuns(required, CONTINUITY_PAUSE_RUNTIME_LOST_REASON));
          const revoked = this.revokePausedBinding(required, CONTINUITY_RUNTIME_LOST_REVOCATION_REASON, {
            evidence: { failoverRefusal: failedOver.reasonCode },
            expected: current,
          });
          if (revoked === "SUPERSEDED") this.recordSupersededFailover(required.roleKey, current, failedOver.reasonCode);
          continue;
        }

        const active = this.cp.bindings.active(required.roleKey);
        const replacement = active ? this.cp.sessions.get(active.sessionId) : null;
        // `failover` promises an atomic switch, but verify the exact durable endpoint
        // before reporting success. A route that was only planned is never coverage.
        // A binding newer than the one the failover reported came after it, and is not this attempt's to
        // revoke: the generation only grows, so the comparison names it.
        if (active && active.bindingGeneration > failedOver.value.generation) {
          this.recordSupersededFailover(required.roleKey, current, ReasonCode.BINDING_GENERATION_STALE);
          continue;
        }
        if (
          !active ||
          !replacement ||
          replacement.lifecycle !== SessionLifecycle.READY ||
          replacement.provider !== failedOver.value.provider ||
          active.bindingGeneration !== failedOver.value.generation
        ) {
          unresolved.push({ roleKey: required.roleKey, reasonCode: ReasonCode.SESSION_NOT_READY });
          pausedRuns.push(...this.pauseAffectedRuns(required, CONTINUITY_PAUSE_INCOMPLETE_FAILOVER_REASON));
          this.revokePausedBinding(required, CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON);
          continue;
        }
        reassigned.push({
          roleKey: required.roleKey,
          fromGeneration: current.bindingGeneration,
          toGeneration: active.bindingGeneration,
          provider: replacement.provider,
        });
      }

      // A recovered preferred provider may receive new work again, but must not seize an
      // acting owner. The kernel's restore path has the role-specific no-preemption
      // barriers; invoke it only after the failure pass achieved full durable coverage.
      // #954 — a role the plan can staff that nobody holds needs restoration exactly as much as one
      // held by a fallback provider, and this predicate could not see it: it asked
      // `bindings.active(roleKey)?.mode`, and a role this loop revoked has no active binding at all,
      // so the test below was false for precisely the state that needs restoring. Measured on a
      // live deployment: revoked at 01:33:32Z for want of coverage, coverage whole again 2m29s
      // later, `restoration {restored: [], deferred: []}`, and the role still unbound five days on —
      // the revocation was not waiting on coverage, it was waiting on a human.
      //
      // Two sources collected into one list rather than joined with `||`: this file is a deciding
      // file for `verify-refusal-operands-are-watched`, where every new `&&`/`||` operand needs its
      // own declared witness or backlog entry, and a second reading of the same fact is neither.
      const restorationCandidates = [
        // A pending role drops out of this list the moment its need is on the ledger. The pass it
        // would trigger re-derives the same stop through two coverage evaluations, and this daemon
        // reconciles every minute for as long as the role waits — five days, measured. A later
        // revocation of the same role is not recorded yet, so it is answered by the same reader.
        ...plan.restorationPending.filter((roleKey) => !this.cp.continuity.restorationNeedRecorded(roleKey)),
        ...plan.assignments
          .filter((assignment) =>
            assignment.reason === "preferred" && this.cp.bindings.active(assignment.roleKey)?.mode === "FALLBACK",
          )
          .map((assignment) => assignment.roleKey),
      ];
      const restorationNeeded = restorationCandidates.length > 0;
      // An unresolved role withholds the restoration pass, which may move an acting owner. It does
      // not withhold the record of a role waiting on a claim: that record moves nobody, and a sensor
      // failing on another provider says nothing about whether this role can be staffed (#954).
      const restoration = restorationNeeded && unresolved.length === 0
        ? await this.cp.continuity.restore()
        : { restored: [], deferred: this.cp.continuity.recordClaimNeeds() };
      // S-HOLD — after every revocation and restoration of this pass, so the run engine reads the owner
      // and the held role as the pass leaves them.
      const continuityHolds = this.releaseContinuityHolds(covered);
      // After the holds, which keep their own runs: every other live run a covered canonical CTO's lost
      // generation still owns follows it.
      const predecessorRuns = this.takeOverLostPredecessorRuns(covered);

      this.cp.audit.record({
        kind: "CONTINUITY_RECONCILED",
        reasonCode:
          unresolved.length > 0
            ? plan.outcome === "NO_VALID_COVERAGE"
              ? ReasonCode.COVERAGE_NONE
              : ReasonCode.COVERAGE_PARTIAL
            // An empty role is not an OK pass. This row is the per-tick record, so it is the one a
            // reader scans, and it said OK for five days over a role nobody held (#954).
            : plan.restorationPending.length > 0
              ? ReasonCode.COVERAGE_PARTIAL
              : ReasonCode.OK,
        evidence: {
          reason,
          outcome: plan.outcome,
          action: plan.action,
          mode: plan.mode,
          reassigned,
          pausedRuns,
          unresolved,
          restoration,
          restorationPending: plan.restorationPending,
          continuityHolds,
          predecessorRuns,
        },
      });

      // #734 criterion 2 — capacity and continuity state changing is exactly what this method
      // is called to react to (both the periodic capacity-sensor tick and the reactive
      // provider-failure callback route through here), so it is the natural place to keep the
      // persisted doctor snapshot current between restarts. `runPeriodic` already catches and
      // backs off, so this can be awaited without changing what this method returns or throws.
      await this.runPeriodic("doctor_refresh", () => this.runSystemDoctorCheck().then(() => undefined));

      return {
        plan,
        reassigned,
        pausedRuns,
        unresolved,
        restored: restoration.restored,
        restorationDeferred: restoration.deferred,
        continuityHolds,
        predecessorRuns,
      };
    } finally {
      this.#continuityReconciling = false;
    }
  }

  /**
   * The production entry point for the post-CEO sequence. A caller that did not win the
   * daemon lock cannot use this object as a second finalizer, even in the same process.
   */
  async finalizeApprovedRun(runId: string): Promise<Decision<FinalizationResult>> {
    if (!this.lock.held()) {
      return deny(ReasonCode.DAEMON_LOCK_LOST, "daemon finalization requires the held single-instance lock", {
        runId,
      });
    }
    // Asked before the finalizer, so a hold is no attempt: nothing is leased, counted or backed off, and the watchdog's
    // finalization sweep (or the held-work pass) takes the run up once its repositories may take work.
    const held = this.cp.runs.workHold(runId);
    if (held) {
      return deny(ReasonCode.WORK_NOT_READY, `${workHoldReason(held.hold)}; the finalization waits until it does`, {
        runId,
        repositoryIdentity: held.repositoryIdentity,
        ...workHoldEvidence(held.hold),
      });
    }
    const finalized = await this.#finalizer.finalizeApprovedRun(runId);
    this.writeHealth(null);
    return finalized;
  }

  /** Project portable tickets only through the daemon instance holding the single-writer lock. */
  async projectTickets(
    runId: string,
    repositoryIdentity: string,
    tickets: ReadonlyArray<{ id: string; title: string; body: string; labels?: string[] }>,
  ): Promise<Decision<{ created: number; updated: number }>> {
    if (!this.lock.held()) {
      return deny(ReasonCode.DAEMON_LOCK_LOST, "issue projection requires the held single-instance lock", {
        runId,
        repositoryIdentity,
      });
    }
    return this.#finalizer.projectTickets(runId, repositoryIdentity, tickets);
  }

  private async resumeQueuedRuns(): Promise<string[]> {
    const resumedRuns: string[] = [];
    // The doctor has already passed. Idempotency lives in the outbox key, so a run
    // already dispatched under this generation is not dispatched twice.
    for (const run of this.cp.runs.list({ state: RunState.QUEUED })) {
      const dispatched = await this.cp.runs.dispatch(run.runId);
      if (dispatched.allowed) resumedRuns.push(run.runId);
    }
    return resumedRuns;
  }

  /**
   * A partial plan may not leave work running under an uncovered generation. The state
   * machine has an explicit pause for active work and an explicit human wait for a
   * candidate already awaiting CEO review; queued work has not acquired the dead role.
   */
  private pauseAffectedRuns(required: RequiredRole, reason: string): ContinuityReconcileReport["pausedRuns"] {
    const affected = required.role === "CEO"
      ? this.cp.runs.list()
      : required.runId
        ? [this.cp.runs.get(required.runId)].filter((run): run is NonNullable<typeof run> => Boolean(run))
        : required.projectId
          ? this.cp.runs.list({ projectId: required.projectId })
          : [];
    const paused: ContinuityReconcileReport["pausedRuns"] = [];
    for (const run of affected) {
      if (run.state === RunState.ACTIVE) {
        // Recorded as continuity's own hold (#246 C1b): a bootstrap CTO's recovery resumes only this.
        const blocked = this.cp.runs.pauseForContinuity(run.runId, required.roleKey, reason, {
          roleKey: required.roleKey,
          continuityAction: "PAUSE_NEW_WORK",
        });
        if (blocked.allowed) {
          paused.push({ runId: run.runId, roleKey: required.roleKey, reasonCode: ReasonCode.COVERAGE_INCOMPLETE });
        }
      } else if (run.state === RunState.READY_FOR_CEO_REVIEW) {
        // v44 records no hold outside BLOCKED, and the audit log stores `roleKey` redacted, so the
        // pause says which role it held the run for, on which candidate and under which owner (the
        // run's pin now), under fields it keeps: `RunEngine.#continuityReviewHold` hands the wait back
        // only for that role and candidate, to that role's same session and incarnation.
        const waiting = this.cp.runs.transition(run.runId, RunState.AWAITING_HUMAN, reason, {
          roleKey: required.roleKey,
          continuityAction: "PAUSE_NEW_WORK",
          continuityHold: required.roleKey,
          candidateSnapshotDigest: this.cp.runs.currentCandidate(run.runId),
          [CONTINUITY_PAUSE_OWNER_FIELDS.sessionId]: run.ownerSessionId,
          [CONTINUITY_PAUSE_OWNER_FIELDS.incarnation]: run.ownerSessionIncarnation,
          [CONTINUITY_PAUSE_OWNER_FIELDS.generation]: run.ownerBindingGeneration,
        });
        if (waiting.allowed) {
          paused.push({ runId: run.runId, roleKey: required.roleKey, reasonCode: ReasonCode.COVERAGE_INCOMPLETE });
        }
      }
    }
    return paused;
  }

  /**
   * The incumbent `binding` covers its role again. A run at CEO review that continuity paused for this
   * role, and whose owner's revocation it then had to defer (a held run's owner is not revoked for
   * coverage), would otherwise wait for a human that nobody asked: hand each such wait back. The run
   * engine decides, per run, whether the wait is continuity's own and nothing has moved since, and
   * answers `released: false` for every other one; a refusal here changes nothing and the next pass
   * asks again.
   *
   * #1189 — a wait continuity placed for a role that is not the run's owner (the CEO's, whose loss pauses
   * every run) is handed back too, once `binding` covers that role again; the run engine decides that one
   * by the pause's own record (`RunEngine.releaseHeldRoleReviewHold`).
   */
  private releaseContinuityReviewHolds(binding: RoleBinding): void {
    for (const run of this.cp.runs.list({ state: RunState.AWAITING_HUMAN })) {
      if (run.ownerRoleKey === binding.roleKey) this.cp.runs.releaseContinuityReviewHold(run.runId, binding);
      else this.cp.runs.releaseHeldRoleReviewHold(run.runId, binding);
    }
  }

  /**
   * S-HOLD — continuity's own BLOCKED hold on a run, for a role this pass found covered again by its
   * incumbent (`covered`), is handed back. The run engine decides each run inside its own transaction
   * (`RunEngine.releaseContinuityHold`): the hold must be continuity's, the owner pin unchanged and
   * still its PRIMARY_CTO's READY binding, and nothing moved under it; anything else is kept, and why is
   * recorded in this pass's CONTINUITY_RECONCILED. Nothing is dispatched here: a released STANDARD_WORK
   * run is advanced, or not, by the existing continuation wake (#1158) and its once-marker.
   */
  private releaseContinuityHolds(covered: readonly RoleBinding[]): ContinuityHoldReleaseReport {
    const report: ContinuityHoldReleaseReport = { released: [], kept: [] };
    if (covered.length === 0) return report;
    for (const run of this.cp.runs.list({ state: RunState.BLOCKED })) {
      const held = covered.find((binding) => binding.roleKey === run.continuityHoldRoleKey);
      if (!held) continue;
      const released = this.cp.runs.releaseContinuityHold(run.runId, held);
      if (released.allowed && released.value.released) report.released.push(run.runId);
      else report.kept.push({ runId: run.runId, why: released.allowed ? released.value.kept ?? "" : released.reasonCode });
    }
    return report;
  }

  /**
   * A dead canonical CTO's run that continuity did not hold (BLOCKED for a CEO decision when the runtime
   * was lost, so not paused) keeps the generation continuity revoked as its owner, and the same
   * conversation's next self-claim, with no ACTIVE predecessor, takes nothing over. Each binding this pass
   * found covering its role is handed such runs here (`RunEngine.takeOverLostPredecessorRuns` decides each,
   * in one transaction, and only a canonical PRIMARY_CTO's chain qualifies), at every pass, so a run
   * resolved after the claim follows too.
   */
  private takeOverLostPredecessorRuns(covered: readonly RoleBinding[]): PredecessorRunTakeoverReport {
    const report: PredecessorRunTakeoverReport = { takenOver: [], kept: [], refused: [] };
    for (const binding of covered) {
      const handed = this.cp.runs.takeOverLostPredecessorRuns(binding);
      if (!handed.allowed) {
        report.refused.push({ roleKey: binding.roleKey, reasonCode: handed.reasonCode });
        continue;
      }
      report.takenOver.push(...handed.value.takenOver);
      report.kept.push(...handed.value.kept);
    }
    return report;
  }

  /** Check the recorded process identity directly, independently of quota readings. */
  private incumbentIsLive(session: SessionRecord | null): boolean {
    if (session?.lifecycle !== SessionLifecycle.READY) return false;
    if (session.osPid == null) return false;
    if (session.osProcessStartedAt == null) return false;
    const live = readProcessStartToken(session.osPid);
    if (live === null) return false;
    if (session.osProcessStartedAt === live) return true;
    if (NATIVE_START_TOKEN.test(session.osProcessStartedAt)) return false;
    // Every remaining branch needs the live process to have started in the recorded lstart second,
    // a pinned one included: a pin that contradicts the row it sits beside names some other
    // process, however it came to be written (ACP1045-R3-01).
    if (!nativeStartIsInLstartSecond(live, session.osProcessStartedAt)) return false;
    const pinned = this.cp.sessions.pinnedNativeStart(session.sessionId);
    if (pinned !== null) return pinned === live;
    const recordedSecond = lstartSecondStartMs(session.osProcessStartedAt);
    if (recordedSecond === null) return false;
    if (Date.parse(session.createdAt) < recordedSecond + 1000) return false;
    this.cp.sessions.pinNativeStart(session.sessionId, live);
    return true;
  }

  /**
   * #954 — when the open hold on this role's generation began, or null if there is none. The ledger
   * is the only record of it, so the answer is the same before and after a daemon restart.
   */
  private openCoverageHoldAt(roleKey: string, generation: number): string | null {
    return this.cp.db.get<{ at: string }>(
      `SELECT held.at FROM audit_events held
        WHERE held.kind = 'CONTINUITY_REVOCATION_HELD' AND held.role_key = ?
          AND json_extract(held.evidence_json, '$.generation') = ?
          AND NOT EXISTS (
            SELECT 1 FROM audit_events closed
             WHERE closed.kind = 'CONTINUITY_REVOCATION_WITHDRAWN' AND closed.role_key = held.role_key
               AND closed.event_id > held.event_id)
        ORDER BY held.event_id DESC LIMIT 1`,
      [roleKey, generation],
    )?.at ?? null;
  }

  /** #954 — a held role whose coverage returned keeps its binding; the ledger says so once. */
  private releaseCoverageHold(roleKey: string, generation: number, reason: string): void {
    const heldAt = this.openCoverageHoldAt(roleKey, generation);
    if (heldAt === null) return;
    this.cp.audit.record({
      kind: "CONTINUITY_REVOCATION_WITHDRAWN",
      roleKey,
      evidence: { generation, heldMs: Date.parse(this.cp.clock.nowIso()) - Date.parse(heldAt), reason },
    });
  }

  /** The same holder: no binding on both sides, or the same assignment at the same generation on the same runtime. */
  private sameHolder(now: RoleBinding | null, then: RoleBinding): boolean {
    return now !== null &&
      now.assignmentId === then.assignmentId &&
      now.bindingGeneration === then.bindingGeneration &&
      now.sessionId === then.sessionId &&
      now.sessionIncarnation === then.sessionIncarnation;
  }

  /**
   * A failover whose result no longer describes the role's holder: another binding took the role while
   * it was awaited. Nothing was paused or revoked for it; the ledger says so once per attempt.
   */
  private recordSupersededFailover(roleKey: string, attempted: RoleBinding, failoverRefusal: string): void {
    this.cp.audit.record({
      kind: "CONTINUITY_FAILOVER_SUPERSEDED",
      roleKey,
      sessionId: attempted.sessionId,
      evidence: {
        generation: attempted.bindingGeneration,
        currentGeneration: this.cp.bindings.active(roleKey)?.bindingGeneration ?? null,
        failoverRefusal,
      },
    });
  }

  /**
   * Once affected work is paused, revoke the dead endpoint so an old generation cannot
   * resume it through a late message. BindingRegistry fences queued/in-flight outbox rows
   * in the same transaction; blocked runs are the documented revocation exception.
   */
  private revokePausedBinding(
    required: RequiredRole,
    reason: string,
    options: {
      allowHeldRuns?: boolean;
      evidence?: Readonly<Record<string, string>>;
      /** Revoke only this exact binding, checked in the revocation's transaction; another holder is left. */
      expected?: RoleBinding;
    } = {},
  ): "SUPERSEDED" | null {
    const current = this.cp.bindings.active(required.roleKey);
    if (!current) return null;
    const revoked = this.cp.bindings.revoke(required.roleKey, reason, {
      allowBlockedRuns: true,
      ...(options.allowHeldRuns === true ? { allowHeldRuns: true } : {}),
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      ...(options.expected === undefined ? {} : { expectedCurrent: options.expected }),
      // A run's BOOTSTRAP_CTO revoked here is the one continuity recovers on its own session at the
      // next generation (`BootstrapCtoStaffing.recover` accepts exactly these continuity reasons), so
      // a resolution still queued for it is held for that renewal rather than lost to the outage.
      ...(required.role === Role.BOOTSTRAP_CTO ? { holdEscalationRepliesForRenewal: true } : {}),
    });
    if (!revoked.allowed) {
      if (options.expected !== undefined && revoked.reasonCode === ReasonCode.BINDING_GENERATION_STALE) return "SUPERSEDED";
      // The generation, as BINDING_REVOKED records it: what ties a pause at CEO review in this pass to
      // the binding whose revocation was deferred (`RunEngine.#continuityReviewHold`).
      this.cp.audit.record({
        kind: "CONTINUITY_REVOKE_DEFERRED",
        roleKey: required.roleKey,
        sessionId: current.sessionId,
        reasonCode: revoked.reasonCode,
        evidence: { ...options.evidence, reason, generation: current.bindingGeneration },
      });
    }
    return null;
  }

  /** #1189 — the ownerless stalls this daemon detects, and the CEO notices deferred while their facts were kept. */
  private routeCeoIncidents(): void {
    routeOwnerlessStalls(this.cp);
    retryDeferredNotices(this.cp);
  }

  /** Recover CEO-approved work after the durable lease and GitHub receipt reconciliations. */
  async resumeResidentProjects(): Promise<void> {
    // #1251 C-P1 — pending retirements and the retirement intents a daemon exit left open.
    await resumeRetirements(this.cp);
    for (const confirmation of this.cp.residentProjects.pending()) {
      const run = this.cp.runs.get(confirmation.runId);
      if (!run || run.state === RunState.COMPLETED || run.state === RunState.CANCELLED) continue;
      // #1231 C-2 — only a CONFIRM that passed the pre-write checks, which reserves the run's application, is carried on.
      // A confirmation an earlier version remembered before such a check refused it is left for a new CONFIRM.
      if (this.cp.bootstrapApplications.get(confirmation.runId) === null) continue;
      const produced = await this.cp.bootstrapProducer.produceAndActivateApproved(confirmation);
      if (!produced.allowed) continue;
      const decision = this.cp.ceo.submitCeoDecision({...confirmation,decision:"CONFIRM",rationale:confirmation.rationale ?? ""});
      if (decision.allowed) this.cp.residentProjects.complete(confirmation.runId);
    }
    // #1227 — a resident project's worker turns run in their own checkout, never the resident's clone:
    // a project activated above, or one registered at its clone by an earlier build, is moved here.
    await this.cp.workerCheckouts.ensureAll();
  }

  /**
   * The finalization sweep, once at start and then on every watchdog tick. #1189 B5 (CEO ruling 5) — a run
   * whose last attempt was refused before anything merged waits out that refusal's backoff, and one that
   * reached its retry cap is not tried again (`ApprovedRunFinalizer.retryDue`): both are durable, so a
   * restart neither shortens the wait nor restarts the count. Only an explicit `finalizeApprovedRun` (the one a
   * CONFIRM triggers) skips the wait; its refusals still count. A cap notice no CEO could take is still owed,
   * and a pass over a run it does not retry sends it once a CEO is bound; so is a FAILED run's notice, which
   * every pass sends once a CEO is bound (`ApprovedRunFinalizer.deliverOwedFailedNotices`).
   */
  async resumeApprovedRuns(): Promise<string[]> {
    const resumed: string[] = [];
    const stalled: string[] = [];
    const states = [RunState.CEO_APPROVED, RunState.MERGING, RunState.POST_MERGE_VERIFYING, RunState.BLOCKED_POST_MERGE];
    for (const state of states) {
      for (const run of this.cp.runs.list({ state })) {
        if (!this.#finalizer.retryDue(run.runId)) {
          this.#finalizer.deliverOwedHandOff(run.runId);
          continue;
        }
        const finalized = await this.finalizeApprovedRun(run.runId);
        if (finalized.allowed) resumed.push(run.runId);
        // A run blocked earlier in this pass is listed again here, so its first refusal is seen at once.
        else if (state === RunState.BLOCKED_POST_MERGE && finalized.reasonCode === ReasonCode.FINALIZATION_COMPENSATION_REQUIRED) {
          stalled.push(run.runId);
        }
      }
    }
    this.#finalizer.deliverOwedFailedNotices();
    // #1189 — a block the finalizer will not resume is routed to the CEO, once per finalization attempt;
    // the run, its merges and its compensation plan stay as recorded.
    if (stalled.length > 0) {
      await this.runPeriodic("post_merge_stall_routing", async () => {
        for (const runId of stalled) routePostMergeStall(this.cp, runId);
      });
    }
    return resumed;
  }

  /**
   * Issue #246 — the BOOTSTRAP_CTO reclaim sweep: a bootstrap run that ended (COMPLETED, CANCELLED,
   * FAILED) has its binding revoked, if the terminal transition did not, and its session stopped
   * through the provider. A session holding any role is never stopped. A provider that would not
   * stop a session fails the pass, so the timer's backoff and DAEMON_TIMER_FAILED record it.
   */
  /**
   * Issue #246 C1-R1 — withdraws the switchover a canonical CTO was left in (a PENDING handoff, a
   * replacement drain), so it is READY again and its replacement stopped; see
   * `CtoLifecycle.settleCanonicalSwitchovers`. A provider that would not stop a replacement fails the
   * pass, so the timer's backoff and DAEMON_TIMER_FAILED record it.
   */
  private async settleCanonicalSwitchovers(): Promise<void> {
    if (this.#settlingCanonicalSwitchovers) return;
    this.#settlingCanonicalSwitchovers = true;
    try {
      const settled = await this.cp.cto.settleCanonicalSwitchovers();
      if (settled.stopFailed.length > 0) {
        throw new Error(`the provider did not stop ${settled.stopFailed.length} withdrawn CTO replacement(s)`);
      }
    } finally {
      this.#settlingCanonicalSwitchovers = false;
    }
  }

  private async reclaimBootstrapCtos(): Promise<void> {
    if (this.#reclaimingBootstrapCtos) return;
    this.#reclaimingBootstrapCtos = true;
    try {
      const reclaimed = await this.cp.bootstrapCtos.reclaim();
      if (reclaimed.stopFailed.length > 0) {
        throw new Error(`the provider did not stop ${reclaimed.stopFailed.length} bootstrap CTO session(s)`);
      }
    } finally {
      this.#reclaimingBootstrapCtos = false;
    }
  }

  /**
   * The bootstrap PLAN recovery wake, run at startup and on every watchdog tick. A driven bootstrap
   * CTO is woken only by what is addressed to it, so one whose turn acknowledged its RUN_DISPATCH and
   * submitted no PLAN would otherwise never run again. Its owner is woken once more, and exactly once
   * per (run, owner binding generation, acknowledged RUN_DISPATCH), when all of these hold:
   *
   * - the run is ACTIVE and a project-less PROJECT_BOOTSTRAP, and has no PLAN artifact;
   * - the role's ACTIVE binding is the run's pinned owner — session, incarnation and generation —
   *   and `assertOwner` still answers yes, so the tools the wake asks for would accept the session;
   * - its session is READY, driven by this runtime, whose daemon holds its current credential and
   *   is attached, and no turn of it is running or queued;
   * - the newest RUN_DISPATCH addressed to that generation and session is ACKED. One still PENDING
   *   is the outbox's own re-wake's to retry, never this sweep's.
   *
   * The once-marker is a `BOOTSTRAP_PLAN_RECOVERY_WAKE` audit event naming the tuple, read before the
   * wake and written in the same synchronous section as the wake the runtime accepted, so neither a
   * second tick nor a daemon that starts again wakes it twice; a wake the runtime refused writes
   * nothing and ran nothing. The trigger's id is built from the tuple, so the runtime's own
   * duplicate refusal applies as well, and its kind tells the session why it was woken. Nothing
   * follows up on an owner that does not answer: a new tuple — a renewed generation, a new
   * RUN_DISPATCH — is the only thing that can earn another wake.
   */
  wakeBootstrapPlanRecovery(): BootstrapPlanRecoveryReport {
    const woken: BootstrapPlanRecoveryReport["woken"] = [];
    const runtime = this.cp.sessionRuntime;
    const candidates = this.cp.db.all<{ run_id: string }>(
      `SELECT run_id FROM runs
        WHERE state = 'ACTIVE' AND kind = 'PROJECT_BOOTSTRAP' AND project_id IS NULL
        ORDER BY created_at, run_id`,
    );
    for (const { run_id: runId } of candidates) {
      const run = this.cp.runs.get(runId);
      if (!run?.ownerRoleKey || !run.ownerSessionId || !run.ownerSessionIncarnation || run.ownerBindingGeneration === null) continue;
      const owner = {
        roleKey: run.ownerRoleKey,
        sessionId: run.ownerSessionId,
        sessionIncarnation: run.ownerSessionIncarnation,
        bindingGeneration: run.ownerBindingGeneration,
      };
      if (!this.#bootstrapPlanOwnerStands(runId, owner)) continue;
      if (
        !runtime.drivesSession(owner.sessionId, Role.BOOTSTRAP_CTO) ||
        !runtime.holds(owner.sessionId) ||
        !runtime.attachedToDaemon() ||
        runtime.turnInProgress(owner.sessionId)
      ) {
        continue;
      }
      const dispatch = this.cp.db.get<{ message_id: string; status: string }>(
        `SELECT message_id, status FROM outbox
          WHERE run_id = ? AND kind = 'RUN_DISPATCH' AND binding_generation = ? AND target_session_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
        [runId, owner.bindingGeneration, owner.sessionId],
      );
      if (dispatch?.status !== "ACKED") continue;
      const tuple = { runId, bindingGeneration: owner.bindingGeneration, messageId: dispatch.message_id };
      const alreadyWoken = this.cp.db.get<{ n: number }>(
        `SELECT 1 AS n FROM audit_events
          WHERE kind = ? AND run_id = ?
            AND json_extract(evidence_json, '$.bindingGeneration') = ?
            AND json_extract(evidence_json, '$.messageId') = ?
          LIMIT 1`,
        [BOOTSTRAP_PLAN_RECOVERY_WAKE, runId, tuple.bindingGeneration, tuple.messageId],
      );
      if (alreadyWoken) continue;
      const triggerId = planRecoveryTriggerId(runId, tuple.bindingGeneration, tuple.messageId);
      // R1-01 — the turn starts behind awaits (credential preparation and delivery), so what made
      // the owner eligible is asked again at the runtime's final check, immediately before the
      // provider call. One that no longer holds drops the trigger there: no provider turn runs for
      // it, and its marker stays spent.
      const woke = runtime.wake(owner.roleKey, [{
        id: triggerId,
        kind: planRecoveryTriggerKind(runId),
        stillAdmissible: () => this.#bootstrapPlanOwnerStands(runId, owner),
      }]);
      if (!woke.allowed) continue;
      this.cp.audit.record({
        kind: BOOTSTRAP_PLAN_RECOVERY_WAKE,
        reasonCode: ReasonCode.OK,
        runId,
        sessionId: owner.sessionId,
        roleKey: owner.roleKey,
        evidence: { bindingGeneration: tuple.bindingGeneration, messageId: tuple.messageId, triggerId },
      });
      woken.push({ ...tuple, roleKey: owner.roleKey });
    }
    return { woken };
  }

  /**
   * The bootstrap result recovery wake: the second stage of the same pass, run right after
   * `wakeBootstrapPlanRecovery` at startup and on every watchdog tick. `result_submit` is the only
   * thing that moves an ACTIVE bootstrap run with a PLAN towards CEO review, and nothing is addressed
   * to an owner whose turn got its PLAN accepted and ended without it, so such an owner would never
   * run again. It is woken once more, and exactly once per (run, owner binding generation, PLAN
   * digest), when all of these hold:
   *
   * - the run is ACTIVE and a project-less PROJECT_BOOTSTRAP, and has a PLAN artifact;
   * - no result was submitted for that PLAN and no review of it is running or done
   *   (`#bootstrapResultSubmitted`);
   * - the role's ACTIVE binding is the run's pinned owner, `assertOwner` still answers yes and its
   *   session is READY, exactly as for the PLAN stage;
   * - its session is driven by this runtime, whose daemon holds its current credential and is
   *   attached, and no turn of it is running or queued.
   *
   * The once-marker is a `BOOTSTRAP_RESULT_RECOVERY_WAKE` audit event naming the tuple, read before
   * the wake and written in the same synchronous section as the wake the runtime accepted. The
   * trigger's id is built from the tuple, its kind tells the session why, and it carries all of the
   * above about the run and the owner as `stillAdmissible`, asked again at the runtime's final check
   * before the provider call. Nothing follows up an owner that does not answer: only a renewed
   * generation or a new PLAN can earn another wake.
   *
   * The same pass also makes the review retry (`#bootstrapReviewRetry`): a result submitted for the
   * current PLAN whose candidate's latest review ended unavailable wakes the owner once per (run,
   * candidate) to submit that result again, under the same runtime
   * conditions, marked by a `BOOTSTRAP_REVIEW_RETRY_WAKE` audit event. A failed/refused turn or a
   * restart or owner-generation recovery after admission re-presents that exact trigger; only its durable
   * `SESSION_WAKE_TRIGGER_COMPLETED` settlement spends the retry. If the review is still unavailable
   * after that completed turn, the run fails explicitly instead of waiting for a person.
   */
  wakeBootstrapResultRecovery(): BootstrapResultRecoveryReport {
    const woken: BootstrapResultRecoveryReport["woken"] = [];
    const runtime = this.cp.sessionRuntime;
    const candidates = this.cp.db.all<{ run_id: string }>(
      `SELECT run_id FROM runs
        WHERE state = 'ACTIVE' AND kind = 'PROJECT_BOOTSTRAP' AND project_id IS NULL
        ORDER BY created_at, run_id`,
    );
    for (const { run_id: runId } of candidates) {
      const run = this.cp.runs.get(runId);
      if (!run?.ownerRoleKey || !run.ownerSessionId || !run.ownerSessionIncarnation || run.ownerBindingGeneration === null) continue;
      const plan = this.cp.artifacts.latest(runId, ArtifactKind.PLAN);
      if (plan === null) continue;
      const planDigest = plan.digest;
      const owner = {
        roleKey: run.ownerRoleKey,
        sessionId: run.ownerSessionId,
        sessionIncarnation: run.ownerSessionIncarnation,
        bindingGeneration: run.ownerBindingGeneration,
      };
      const resultStage = this.#bootstrapResultOwnerStands(runId, owner, planDigest);
      const retry = resultStage ? null : this.#bootstrapReviewRetry(runId, owner, planDigest);
      if (!resultStage && retry === null) continue;
      if (retry !== null) {
        const retryWake = this.cp.db.get<{ trigger_id: unknown; binding_generation: unknown }>(
          `SELECT json_extract(evidence_json, '$.triggerId') AS trigger_id,
                  json_extract(evidence_json, '$.bindingGeneration') AS binding_generation
             FROM audit_events
            WHERE kind = ? AND run_id = ?
              AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?
            ORDER BY event_id
            LIMIT 1`,
          [BOOTSTRAP_REVIEW_RETRY_WAKE, runId, retry.candidateSnapshotDigest],
        );
        if (typeof retryWake?.trigger_id === "string") {
          const completed = this.cp.db.get<{ n: number }>(
            `SELECT 1 AS n FROM audit_events
              WHERE kind = ? AND json_extract(evidence_json, '$.triggerId') = ?
              LIMIT 1`,
            [SESSION_WAKE_TRIGGER_COMPLETED, retryWake.trigger_id],
          );
          if (completed) {
            // The exact admitted retry turn completed, but the candidate's latest review is still
            // unavailable. Its finite review-recovery budget is spent; do not create a human wait.
            this.cp.runs.transition(
              runId,
              RunState.FAILED,
              "bootstrap blind review remained unavailable after its bounded retry",
              {
                failureClass: "BLIND_REVIEW_RETRY_EXHAUSTED",
                bindingGeneration: owner.bindingGeneration,
                retryBindingGeneration: retryWake.binding_generation,
                planDigest,
                candidateSnapshotDigest: retry.candidateSnapshotDigest,
                unavailableEventId: retry.unavailableEventId,
                triggerId: retryWake.trigger_id,
              },
            );
            continue;
          }
          // Admission is durable but a failed/refused turn, or a daemon restart before settlement,
          // is not a spent retry. Re-present the same deterministic trigger; the runtime coalesces
          // an in-progress copy and releases a failed one.
          if (
            !runtime.drivesSession(owner.sessionId, Role.BOOTSTRAP_CTO) ||
            !runtime.holds(owner.sessionId) ||
            !runtime.attachedToDaemon() ||
            runtime.turnInProgress(owner.sessionId)
          ) {
            continue;
          }
          runtime.wake(owner.roleKey, [{
            id: retryWake.trigger_id,
            kind: reviewRetryTriggerKind(runId),
            stillAdmissible: () => this.#bootstrapReviewRetry(runId, owner, planDigest) !== null,
          }]);
          continue;
        }
      }
      if (
        !runtime.drivesSession(owner.sessionId, Role.BOOTSTRAP_CTO) ||
        !runtime.holds(owner.sessionId) ||
        !runtime.attachedToDaemon() ||
        runtime.turnInProgress(owner.sessionId)
      ) {
        continue;
      }
      if (retry !== null) {
        const triggerId = reviewRetryTriggerId(
          runId, owner.bindingGeneration, retry.candidateSnapshotDigest, retry.unavailableEventId,
        );
        const woke = runtime.wake(owner.roleKey, [{
          id: triggerId,
          kind: reviewRetryTriggerKind(runId),
          stillAdmissible: () =>
            this.#bootstrapReviewRetry(runId, owner, planDigest)?.unavailableEventId === retry.unavailableEventId,
        }]);
        if (!woke.allowed) continue;
        this.cp.audit.record({
          kind: BOOTSTRAP_REVIEW_RETRY_WAKE,
          reasonCode: ReasonCode.OK,
          runId,
          sessionId: owner.sessionId,
          roleKey: owner.roleKey,
          evidence: {
            bindingGeneration: owner.bindingGeneration,
            planDigest,
            candidateSnapshotDigest: retry.candidateSnapshotDigest,
            unavailableEventId: retry.unavailableEventId,
            ...(retry.candidateFrozenEventId === undefined
              ? {}
              : { unavailableLinkedBy: "AUDIT_ORDER", candidateFrozenEventId: retry.candidateFrozenEventId }),
            ...(retry.releasedAttemptId === undefined ? {} : { releasedAttemptId: retry.releasedAttemptId }),
            triggerId,
          },
        });
        woken.push({ runId, roleKey: owner.roleKey, bindingGeneration: owner.bindingGeneration, planDigest, retry });
        continue;
      }
      const alreadyWoken = this.cp.db.get<{ n: number }>(
        `SELECT 1 AS n FROM audit_events
          WHERE kind = ? AND run_id = ?
            AND json_extract(evidence_json, '$.bindingGeneration') = ?
            AND json_extract(evidence_json, '$.planDigest') = ?
          LIMIT 1`,
        [BOOTSTRAP_RESULT_RECOVERY_WAKE, runId, owner.bindingGeneration, planDigest],
      );
      if (alreadyWoken) continue;
      const triggerId = resultRecoveryTriggerId(runId, owner.bindingGeneration, planDigest);
      // As for the PLAN stage (R1-01): the turn starts behind awaits, so a result submitted or a
      // binding moved meanwhile drops the trigger at the runtime's final check, and its marker stays spent.
      const woke = runtime.wake(owner.roleKey, [{
        id: triggerId,
        kind: resultRecoveryTriggerKind(runId),
        stillAdmissible: () => this.#bootstrapResultOwnerStands(runId, owner, planDigest),
      }]);
      if (!woke.allowed) continue;
      this.cp.audit.record({
        kind: BOOTSTRAP_RESULT_RECOVERY_WAKE,
        reasonCode: ReasonCode.OK,
        runId,
        sessionId: owner.sessionId,
        roleKey: owner.roleKey,
        evidence: { bindingGeneration: owner.bindingGeneration, planDigest, triggerId },
      });
      woken.push({ runId, roleKey: owner.roleKey, bindingGeneration: owner.bindingGeneration, planDigest });
    }
    return { woken };
  }

  /**
   * Whether `owner` is still the one a bootstrap result recovery is for: the run is ACTIVE and a
   * project-less PROJECT_BOOTSTRAP whose latest PLAN is `planDigest`, no result was submitted for it,
   * and `owner` is exactly its owner (`#bootstrapOwnerExact`).
   */
  #bootstrapResultOwnerStands(
    runId: string,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
    planDigest: string,
  ): boolean {
    const run = this.cp.runs.get(runId);
    if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return false;
    if (this.cp.artifacts.latest(runId, ArtifactKind.PLAN)?.digest !== planDigest) return false;
    if (this.#bootstrapResultSubmitted(runId, planDigest)) return false;
    return this.#bootstrapOwnerExact(run, owner);
  }

  /**
   * Whether a result was submitted for the run's PLAN `planDigest`, read from the candidate pipeline's
   * own records: a RUNNING attempt is a submission under way (its freeze, verification or blind
   * review), and the run's current candidate is the one its last freeze produced, which names the
   * PLAN it was frozen from. A candidate frozen from an earlier PLAN is no result for this one. A
   * submission refused before its freeze (an unsettled task) leaves only a released attempt and no
   * candidate, so it is no result either. A current candidate the sweep cannot read counts as one.
   */
  #bootstrapResultSubmitted(runId: string, planDigest: string): boolean {
    const running = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM candidate_pipeline_attempts WHERE run_id = ? AND state = 'RUNNING' LIMIT 1`,
      [runId],
    );
    if (running) return true;
    const candidate = this.cp.runs.currentCandidate(runId);
    if (candidate === null) return false;
    const snapshot = this.cp.artifacts.latestForSnapshot<{ bootstrapPlan?: { planDigest?: unknown } }>(
      runId,
      ArtifactKind.CANDIDATE_SNAPSHOT,
      candidate,
    );
    const frozenFrom = snapshot?.content.bootstrapPlan?.planDigest;
    return typeof frozenFrom !== "string" || frozenFrom === planDigest;
  }

  /**
   * The review retry (CEO 1792123922): the result was submitted for the run's current PLAN, and
   * the blind review of the candidate it froze ended unavailable. `result_submit` is the official
   * retry — the same PLAN freezes the same candidate digest and its review runs again — so the
   * owner is woken to call it, with no replan, worker or receipt. Answers the candidate and the
   * unavailable review's audit event when all of these hold, and null otherwise:
   *
   * - the run is ACTIVE, a project-less PROJECT_BOOTSTRAP, its latest PLAN is `planDigest`, and no
   *   candidate pipeline attempt is RUNNING;
   * - its current candidate was frozen from that PLAN;
   * - the run's latest review outcome (`BLIND_REVIEW_UNAVAILABLE`, `BLIND_REVIEW_COMPLETED` or
   *   `BLIND_REVIEW_REJECTED`, by event order) is `BLIND_REVIEW_UNAVAILABLE` for that candidate, or
   *   a legacy one with no candidate digest that audit order links to it (`#legacyUnavailableFreeze`,
   *   whose freeze is then answered too); or (#1344) it is ACP's release of a submission's attempt (its
   *   release record, `OWNERLESS_STALL_OWED`, for its deadline or its daemon's restart) after that
   *   candidate's latest freeze: an interrupted review records no outcome, and the released attempt's
   *   result was not applied, so submitting it again is the same retry. The release's event stands for
   *   the unavailable review's, and its attempt is answered too;
   * - `owner` is exactly the run's owner (`#bootstrapOwnerExact`).
   *
   * The sweep also asks the once-marker; the wake's `stillAdmissible` asks only this.
   */
  #bootstrapReviewRetry(
    runId: string,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
    planDigest: string,
  ): { candidateSnapshotDigest: string; unavailableEventId: number; candidateFrozenEventId?: number; releasedAttemptId?: string } | null {
    const run = this.cp.runs.get(runId);
    if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return null;
    if (this.cp.artifacts.latest(runId, ArtifactKind.PLAN)?.digest !== planDigest) return null;
    const running = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM candidate_pipeline_attempts WHERE run_id = ? AND state = 'RUNNING' LIMIT 1`,
      [runId],
    );
    if (running) return null;
    const candidate = this.cp.runs.currentCandidate(runId);
    if (candidate === null) return null;
    const snapshot = this.cp.artifacts.latestForSnapshot<{ bootstrapPlan?: { planDigest?: unknown } }>(
      runId,
      ArtifactKind.CANDIDATE_SNAPSHOT,
      candidate,
    );
    if (snapshot?.content.bootstrapPlan?.planDigest !== planDigest) return null;
    const latest = this.cp.db.get<{ event_id: number; kind: string; candidate: unknown; released: unknown }>(
      `SELECT event_id, kind, json_extract(evidence_json, '$.candidateSnapshotDigest') AS candidate,
              json_extract(evidence_json, '$.target') AS released
         FROM audit_events
        WHERE run_id = ?
          AND ((kind IN ('BLIND_REVIEW_UNAVAILABLE', 'BLIND_REVIEW_COMPLETED', 'BLIND_REVIEW_REJECTED')
                -- An attempt that no longer held the run recorded its late failure as its own history only.
                AND NOT (kind = 'BLIND_REVIEW_UNAVAILABLE' AND json_extract(evidence_json, '$.attemptHeld') IS 0))
               OR (kind = ? AND json_extract(evidence_json, '$.kind') = 'candidate_pipeline_attempt'))
        ORDER BY event_id DESC
        LIMIT 1`,
      [runId, OWNERLESS_STALL_OWED],
    );
    if (latest?.kind === OWNERLESS_STALL_OWED && typeof latest.released === "string") {
      const frozen = this.cp.db.get<{ event_id: number | null }>(
        `SELECT MAX(event_id) AS event_id FROM audit_events
          WHERE run_id = ? AND kind = 'CANDIDATE_FROZEN' AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?`,
        [runId, candidate],
      );
      if (frozen?.event_id == null || frozen.event_id > latest.event_id) return null;
      if (!this.#bootstrapOwnerExact(run, owner)) return null;
      return { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id, releasedAttemptId: latest.released };
    }
    if (!latest || latest.kind !== "BLIND_REVIEW_UNAVAILABLE") return null;
    const linkedFreeze = latest.candidate === candidate ? null : this.#legacyUnavailableFreeze(runId, candidate, latest.event_id);
    if (latest.candidate !== candidate && linkedFreeze === null) return null;
    if (!this.#bootstrapOwnerExact(run, owner)) return null;
    return linkedFreeze === null
      ? { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id }
      : { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id, candidateFrozenEventId: linkedFreeze };
  }

  /**
   * An UNAVAILABLE row written before #1117 had its evidence rejected by the audit log: it reads
   * `{auditEvidenceRejected:true}` with no candidate digest, and only its trusted `run_id` column
   * names the run. Such a row, and only such a row, is linked to the run's current candidate by audit
   * order alone, when the freeze right before it (by event id) froze exactly that candidate and,
   * after that freeze, nothing but this row moved the trail: no other freeze, promotion or
   * invalidation, no other review outcome or revision, no new PLAN tasks, and no terminal transition.
   * A stored review of the candidate vetoes the link unless the audit trail places it before that
   * freeze (an unchanged PLAN re-freezes the same digest, so an earlier review of it is history, not
   * an outcome of this freeze). Answers that freeze's event id, or null when anything is missing or
   * ambiguous. A row that carries any digest is never re-linked here.
   */
  #legacyUnavailableFreeze(runId: string, candidate: string, unavailableEventId: number): number | null {
    const legacy = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM audit_events
        WHERE event_id = ? AND run_id = ? AND kind = 'BLIND_REVIEW_UNAVAILABLE'
          AND json_type(evidence_json, '$.candidateSnapshotDigest') IS NULL
          AND json_extract(evidence_json, '$.auditEvidenceRejected') = 1`,
      [unavailableEventId, runId],
    );
    if (!legacy) return null;
    const freeze = this.cp.db.get<{ event_id: number; at: string; candidate: unknown }>(
      `SELECT event_id, at, json_extract(evidence_json, '$.candidateSnapshotDigest') AS candidate
         FROM audit_events
        WHERE run_id = ? AND kind = 'CANDIDATE_FROZEN' AND event_id < ?
        ORDER BY event_id DESC
        LIMIT 1`,
      [runId, unavailableEventId],
    );
    if (!freeze || freeze.candidate !== candidate) return null;
    const movedOn = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM audit_events
        WHERE run_id = ? AND event_id > ? AND event_id <> ?
          AND (kind IN (${LEGACY_RETRY_TRAIL_KINDS.map(() => "?").join(", ")})
               OR (kind = 'RUN_TRANSITION'
                   AND json_extract(evidence_json, '$.to') IN (${TERMINAL_RUN_STATES.map(() => "?").join(", ")})))
        LIMIT 1`,
      [runId, freeze.event_id, unavailableEventId, ...LEGACY_RETRY_TRAIL_KINDS, ...TERMINAL_RUN_STATES],
    );
    if (movedOn) return null;
    // The gate writes a review artifact and its BLIND_REVIEW_COMPLETED row in one synchronous section,
    // so audit order places a stored review: every one must be matched by a completed review of this
    // candidate ahead of the freeze (one after it was refused above). One the trail cannot place, or
    // whose own timestamp is after the freeze, is ambiguous and refuses.
    const reviews = this.cp.db.get<{ stored: number; late: number }>(
      `SELECT COUNT(*) AS stored, COALESCE(SUM(created_at > ?), 0) AS late FROM run_artifacts
        WHERE run_id = ? AND kind = 'BLIND_REVIEW' AND candidate_snapshot_digest = ?`,
      [freeze.at, runId, candidate],
    );
    if (!reviews || reviews.late > 0) return null;
    if (reviews.stored === 0) return freeze.event_id;
    const placed = this.cp.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM audit_events
        WHERE run_id = ? AND kind = 'BLIND_REVIEW_COMPLETED' AND event_id < ?
          AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?`,
      [runId, freeze.event_id, candidate],
    );
    return (placed?.n ?? 0) >= reviews.stored ? freeze.event_id : null;
  }

  /**
   * Whether `owner` is still the one a bootstrap PLAN recovery is for: the run is ACTIVE and a
   * project-less PROJECT_BOOTSTRAP with no PLAN artifact, pinned to exactly that owner; the role's
   * ACTIVE binding is exactly that owner (role key, session, incarnation, generation) and
   * `assertOwner` still allows it; and its session is READY. The sweep asks it before it wakes, and
   * the wake's trigger asks it again at the runtime's final check before the provider call.
   */
  #bootstrapPlanOwnerStands(
    runId: string,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  ): boolean {
    const run = this.cp.runs.get(runId);
    if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return false;
    if (this.cp.artifacts.latest(runId, ArtifactKind.PLAN) !== null) return false;
    return this.#bootstrapOwnerExact(run, owner);
  }

  /**
   * Whether `owner` is exactly the bootstrap run's owner: the run is pinned to it, the role's ACTIVE
   * binding is it (role key, session, incarnation, generation), `assertOwner` still allows it, and
   * its session is READY. Both recovery stages ask it.
   */
  #bootstrapOwnerExact(
    run: RunRow,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  ): boolean {
    return this.#pinnedOwnerExact(run, owner, Role.BOOTSTRAP_CTO);
  }

  /**
   * #512 S-TB (c98ea8a3, S-TB-01) — the official backfill for an already-staffed task: an ACTIVE
   * STANDARD_WORK run's READY task with an ACTIVE worker, no execution and no recorded write target
   * (staffed before targets were recorded, or whose recording failed) gets its target derived and
   * recorded here, through the same `TaskWriteTargets` provisioning uses, under the run's current
   * owner, right before the continuation wake reads the run. What cannot be derived is left
   * unrecorded: the runner refuses such a task and its owner's prompt escalates it.
   */
  async recordStandardWorkTargets(): Promise<Array<{ runId: string; taskId: string; recorded: boolean; reasonCode: string }>> {
    const { db } = this.cp;
    const rows = db.all<{ run_id: string; task_id: string; spec_json: string }>(
      `SELECT t.run_id, t.task_id, t.spec_json FROM tasks t JOIN runs r ON r.run_id = t.run_id
        WHERE r.state = 'ACTIVE' AND r.kind = 'STANDARD_WORK' AND t.state = 'READY'
          AND EXISTS (SELECT 1 FROM assignments a WHERE a.role = 'WORKER' AND a.task_id = t.task_id AND a.status = 'ACTIVE')
          AND NOT EXISTS (SELECT 1 FROM task_executions e WHERE e.task_id = t.task_id)
          AND NOT EXISTS (SELECT 1 FROM audit_events v WHERE v.kind = ? AND v.run_id = t.run_id
                           AND json_extract(v.evidence_json, '$.taskId') = t.task_id)
        ORDER BY t.created_at, t.task_id`,
      [TASK_WRITE_TARGET_RECORDED],
    );
    const outcomes: Array<{ runId: string; taskId: string; recorded: boolean; reasonCode: string }> = [];
    if (rows.length === 0) return outcomes;
    const targets = new TaskWriteTargets({ db, clock: this.cp.clock, audit: this.cp.audit, predecessorBase: (input) => this.cp.pipeline.predecessorBase(input) });
    for (const row of rows) {
      const key = `${row.task_id}\u0000${row.spec_json}`;
      if (this.#refusedTargets.has(key)) continue;
      const fence = (): Decision<void> => {
        const run = this.cp.runs.get(row.run_id);
        const binding = run?.ownerRoleKey ? this.cp.bindings.active(run.ownerRoleKey) : null;
        return run && binding && binding.sessionId === run.ownerSessionId && binding.bindingGeneration === run.ownerBindingGeneration
          ? allow(ReasonCode.OK, undefined)
          : deny(ReasonCode.RUN_OWNER_REVOKED, "the run's pinned owner is not its current one", { runId: row.run_id });
      };
      let ensured: Decision<unknown>;
      try {
        ensured = await targets.ensure(row.run_id, row.task_id, fence);
      } catch (error) {
        ensured = deny(ReasonCode.INTERNAL_ERROR, "the task's write target could not be recorded", {
          error: error instanceof Error ? error.message.slice(0, 300) : String(error),
        });
      }
      // A derivation refused on its inputs is not tried again for the same spec; a conflict, a moved
      // owner or a failure is.
      if (!ensured.allowed && (ensured.reasonCode === ReasonCode.INVALID_ARGUMENT || ensured.reasonCode === ReasonCode.PR_BRANCH_CONTRACT_VIOLATION ||
          ensured.reasonCode === ReasonCode.WRITE_TARGET_OUTSIDE_RUN_SCOPE)) {
        this.#refusedTargets.add(key);
      }
      outcomes.push({ runId: row.run_id, taskId: row.task_id, recorded: ensured.allowed, reasonCode: ensured.reasonCode });
    }
    return outcomes;
  }

  /**
   * #512 — the standard work continuation wake, run at startup and on every watchdog tick right after
   * the bootstrap recovery wakes, and built as they are. A driven PRIMARY_CTO is woken only by what is
   * addressed to it, so one whose turn got its STANDARD_WORK run's PLAN accepted, acknowledged the
   * RUN_DISPATCH and started nothing would never run again: its task stays READY with no worker. Nor
   * would one whose turn provisioned the task's worker and ended before its first execution. Its owner
   * is woken once more, and exactly once per (run, task, continuation state) whatever the owner's
   * binding generation, when all of these hold:
   *
   * - the run's state is the one `#standardWorkContinuation` describes: ACTIVE, STANDARD_WORK, with a
   *   PLAN, no hold, nothing running, its first READY task never executed (with no worker, or with an
   *   ACTIVE one that never ran), its exact pinned driven owner READY with the newest RUN_DISPATCH to
   *   it ACKED;
   * - its session is driven by this runtime as a PRIMARY_CTO, whose daemon holds its current
   *   credential and is attached, and no turn of it is running or queued.
   *
   * The once-marker is a `STANDARD_WORK_CONTINUATION_WAKE` audit event naming the tuple, read before
   * the wake and written in the same synchronous section as the wake the runtime accepted, so neither
   * a second tick nor a daemon that starts again wakes it twice; a wake the runtime refused writes
   * nothing and ran nothing. The trigger's id is built from the tuple, so the runtime's own duplicate
   * refusal applies as well, and its `stillAdmissible` asks `#standardWorkContinuation` again at the
   * runtime's final check before the provider call. A tuple already woken is not woken again: once
   * no turn of its owner is running or queued and the run is still in that same state, the woken turn
   * made no progress, and the pass records one `STANDARD_WORK_CONTINUATION_STALLED` blocker for the
   * tuple and nothing more. Only progress names a new tuple: another task READY and unstarted once
   * this one moved on, or (#1516) a new worker generation on the task, so a retired worker's
   * replacement interrupted before its first execution is woken once for itself. A same-generation
   * runtime move is not a new worker. A change of the owner's binding generation is not progress (CEO 0d55e1de): the
   * marker, the blocker and the trigger id leave it out, and both audit events carry it as evidence
   * only.
   */
  wakeStandardWorkContinuation(): StandardWorkContinuationReport {
    const report: StandardWorkContinuationReport = { woken: [], stalled: [] };
    const runtime = this.cp.sessionRuntime;
    const candidates = this.cp.db.all<{ run_id: string }>(
      `SELECT run_id FROM runs
        WHERE state = 'ACTIVE' AND kind = 'STANDARD_WORK'
        ORDER BY created_at, run_id`,
    );
    for (const { run_id: runId } of candidates) {
      const run = this.cp.runs.get(runId);
      if (!run?.ownerRoleKey || !run.ownerSessionId || !run.ownerSessionIncarnation || run.ownerBindingGeneration === null) continue;
      const owner = {
        roleKey: run.ownerRoleKey,
        sessionId: run.ownerSessionId,
        sessionIncarnation: run.ownerSessionIncarnation,
        bindingGeneration: run.ownerBindingGeneration,
      };
      const state = this.#standardWorkContinuation(runId, owner);
      // A turn of the owner running or queued may be the one making progress: nothing is decided now.
      if (state === null || runtime.turnInProgress(owner.sessionId)) continue;
      const tuple = { runId, roleKey: owner.roleKey, bindingGeneration: owner.bindingGeneration, ...state };
      // Keyed on (run, task, task state, worker generation): a renewed owner generation finds the same marker.
      // #1516 — a replacement worker does not: the marker its predecessor's staffing spent is not its own.
      // A marker written before markers named the worker generation is the worker's that was newest when it
      // was written. Its event id orders it against the audit row, written in the bind's own transaction, that
      // gave the current worker its generation: after that row it is this worker's, before it a predecessor's.
      // Ordered by event id rather than by `at`, which two rows can share; and rather than counted for any
      // worker, which would hide a replacement's one wake again. With no such row the order is unknown and
      // the marker counts as spent: the pass records the blocker the CEO is told of, never a second wake.
      const boundEventId = tuple.workerBindingGeneration === null ? null : this.cp.db.get<{ id: number | null }>(
        `SELECT MIN(event_id) AS id FROM audit_events
          WHERE kind IN ('BINDING_CREATED', 'BINDING_SWITCHED') AND role_key = ?
            AND COALESCE(json_extract(evidence_json, '$.generation'), json_extract(evidence_json, '$.toGeneration')) = ?`,
        [roleKeyFor(Role.WORKER, { taskId: tuple.taskId }), tuple.workerBindingGeneration],
      )?.id ?? null;
      const marked = (kind: string): boolean =>
        Boolean(this.cp.db.get<{ n: number }>(
          `SELECT 1 AS n FROM audit_events
            WHERE kind = ? AND run_id = ?
              AND json_extract(evidence_json, '$.taskId') = ?
              AND json_extract(evidence_json, '$.taskState') = ?
              AND (json_extract(evidence_json, '$.workerBindingGeneration') IS ?
                OR (json_extract(evidence_json, '$.workerBindingGeneration') IS NULL AND (? IS NULL OR event_id > ?)))
            LIMIT 1`,
          [kind, runId, tuple.taskId, tuple.taskState, tuple.workerBindingGeneration, boundEventId, boundEventId],
        ));
      // An UNSTAFFED tuple has no worker and records none, as before.
      const worker = tuple.workerBindingGeneration === null ? {} : { workerBindingGeneration: tuple.workerBindingGeneration };
      if (marked(STANDARD_WORK_CONTINUATION_WAKE)) {
        // The one wake this state earned has run, or was dropped, and the state is unchanged: the
        // owner made no progress on it. That is left as an explicit blocker, once, and never re-woken.
        // #1189 B12 — and no agent watches that blocker, so it goes to the CEO as CRITICAL_SYSTEM_FAILURE,
        // once per stalled state; a pass with no CEO to tell asks again on the next one.
        const routeStall = (): void => {
          this.#agentWaits.routeOwnerlessStall({
            source: "STANDARD_WORK_CONTINUATION",
            kind: "standard_work_continuation",
            id: `${runId}:${tuple.taskId}`,
            episode: `${tuple.taskState}:${tuple.messageId}`,
            runId,
            since: null,
            owner: { role: owner.roleKey, sessionId: owner.sessionId, generation: owner.bindingGeneration },
            recoveryAction:
              "replace the run's PRIMARY_CTO (cto_replace) so the READY task is staffed and run, or cancel the run (run_cancel); " +
              "the task has no execution and no attempt, so nothing it would do has run and nothing needs checking first",
            blocker:
              `task ${tuple.taskId} is READY (${tuple.taskState}) with no execution after its one continuation wake, ` +
              "and its CTO is not woken again",
            effects: "NONE_STARTED",
            deliveryTimeout: false,
          });
        };
        if (marked(STANDARD_WORK_CONTINUATION_STALLED)) {
          routeStall();
          continue;
        }
        this.cp.audit.record({
          kind: STANDARD_WORK_CONTINUATION_STALLED,
          reasonCode: ReasonCode.WORKER_BINDING_REQUIRED,
          runId,
          projectId: run.projectId,
          sessionId: owner.sessionId,
          roleKey: owner.roleKey,
          evidence: {
            bindingGeneration: tuple.bindingGeneration,
            taskId: tuple.taskId,
            taskState: tuple.taskState,
            ...worker,
            messageId: tuple.messageId,
            reason: "the continuation wake for this task ran and the task is still in that state, READY with no execution; it is not woken again",
          },
        });
        report.stalled.push({
          runId, roleKey: owner.roleKey, bindingGeneration: tuple.bindingGeneration, taskId: tuple.taskId, taskState: tuple.taskState,
        });
        routeStall();
        continue;
      }
      if (
        !runtime.drivesSession(owner.sessionId, Role.PRIMARY_CTO) ||
        !runtime.holds(owner.sessionId) ||
        !runtime.attachedToDaemon()
      ) {
        continue;
      }
      const triggerId = standardWorkContinuationTriggerId(runId, tuple.taskId, tuple.taskState, tuple.workerBindingGeneration);
      // As for the bootstrap stages (R1-01): the turn starts behind awaits, so a task staffed, a run
      // moved or a binding changed meanwhile drops the trigger at the runtime's final check, and its
      // marker stays spent.
      const woke = runtime.wake(owner.roleKey, [{
        id: triggerId,
        kind: standardWorkContinuationTriggerKind(runId, tuple.taskId, tuple.taskState),
        stillAdmissible: () => {
          const still = this.#standardWorkContinuation(runId, owner);
          return still !== null && still.taskId === tuple.taskId && still.messageId === tuple.messageId;
        },
      }]);
      if (!woke.allowed) continue;
      this.cp.audit.record({
        kind: STANDARD_WORK_CONTINUATION_WAKE,
        reasonCode: ReasonCode.OK,
        runId,
        projectId: run.projectId,
        sessionId: owner.sessionId,
        roleKey: owner.roleKey,
        evidence: {
          bindingGeneration: tuple.bindingGeneration,
          taskId: tuple.taskId,
          taskState: tuple.taskState,
          ...worker,
          messageId: tuple.messageId,
          triggerId,
        },
      });
      report.woken.push({
        runId, roleKey: owner.roleKey, bindingGeneration: tuple.bindingGeneration, taskId: tuple.taskId, taskState: tuple.taskState,
      });
    }
    return report;
  }

  /**
   * #512 — the state a standard work continuation is for, read from durable records only, or null.
   * Answers the run's first READY task (by creation order), its continuation state
   * (`STANDARD_CONTINUATION_STATE`) and the acknowledged RUN_DISPATCH when all of these hold:
   *
   * - the run is ACTIVE and a STANDARD_WORK run of a project, with a PLAN artifact; no continuity
   *   hold names it, its project is not suspended, and continuity is not in SURVIVAL;
   * - no candidate pipeline attempt of it is RUNNING (a result submission and its blind review), and
   *   it has no current candidate, so no result was submitted;
   * - none of its tasks is RUNNING and none of its executions is RUNNING; it has a READY task, and no
   *   READY task of it has an execution or an attempt, so no execution was started, queued or tried
   *   for any of them, settled or not;
   * - each READY task either never had a WORKER (UNSTAFFED), holds an ACTIVE one that never ran
   *   (STAFFED: provisioned, then interrupted before its first execution, CEO e64aa10b), or its newest
   *   WORKER, ACTIVE or revoked, runs a retired model (RETIRED, #1486: staffing replaces it). Any other
   *   worker that was revoked and not replaced is continuity's to answer, never a continuation's;
   * - `owner` is exactly its owner as a PRIMARY_CTO (`#pinnedOwnerExact`), so its session is READY,
   *   which also rules out a draining CTO;
   * - the newest RUN_DISPATCH addressed to that owner generation and session is ACKED. One still
   *   PENDING is the outbox's own re-wake's to retry, never this sweep's.
   */
  #standardWorkContinuation(
    runId: string,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  ): { taskId: string; taskState: string; workerBindingGeneration: number | null; messageId: string } | null {
    const run = this.cp.runs.get(runId);
    if (!run || run.state !== RunState.ACTIVE || run.kind !== RunKind.STANDARD_WORK || !run.projectId) return null;
    if (run.continuityHoldRoleKey) return null;
    if (this.cp.projects.get(run.projectId)?.suspended !== false) return null;
    if (this.cp.artifacts.latest(runId, ArtifactKind.PLAN) === null) return null;
    const running = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM candidate_pipeline_attempts WHERE run_id = ? AND state = 'RUNNING' LIMIT 1`,
      [runId],
    );
    if (running || this.cp.runs.currentCandidate(runId) !== null) return null;
    const tasks = this.cp.tasks.list(runId);
    if (tasks.some((task) => task.state === TaskState.RUNNING)) return null;
    const executing = this.cp.db.get<{ n: number }>(
      `SELECT 1 AS n FROM task_executions WHERE run_id = ? AND status = 'RUNNING' LIMIT 1`,
      [runId],
    );
    if (executing) return null;
    const ready = tasks.filter((task) => task.state === TaskState.READY);
    if (ready.length === 0) return null;
    const states: Array<{ taskState: string; workerBindingGeneration: number | null }> = [];
    for (const task of ready) {
      const executed = this.cp.db.get<{ n: number }>(
        `SELECT 1 AS n FROM task_executions WHERE task_id = ? LIMIT 1`,
        [task.taskId],
      );
      if (executed || task.attemptCount > 0) return null;
      // #1486 — read as staffing and contract_get read it: a worker on a retired model, ACTIVE or revoked, is the
      // owner's to replace, in a state of its own.
      const worker = currentBindingOf(roleKeyFor(Role.WORKER, { taskId: task.taskId }), this.cp.bindings, this.cp.sessions);
      if (worker !== null && worker.retired === null && worker.binding.status !== "ACTIVE") return null;
      states.push({
        taskState: worker === null ? STANDARD_CONTINUATION_STATE.UNSTAFFED
          : worker.retired !== null ? STANDARD_CONTINUATION_STATE.RETIRED : STANDARD_CONTINUATION_STATE.STAFFED,
        workerBindingGeneration: worker?.binding.bindingGeneration ?? null,
      });
    }
    if (!this.#pinnedOwnerExact(run, owner, Role.PRIMARY_CTO)) return null;
    const dispatch = this.cp.db.get<{ message_id: string; status: string }>(
      `SELECT message_id, status FROM outbox
        WHERE run_id = ? AND kind = 'RUN_DISPATCH' AND binding_generation = ? AND target_session_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1`,
      [runId, owner.bindingGeneration, owner.sessionId],
    );
    if (dispatch?.status !== "ACKED") return null;
    return { taskId: ready[0]!.taskId, ...states[0]!, messageId: dispatch.message_id };
  }

  /**
   * Whether `owner` is exactly the run's owner holding `role`: the run is pinned to it, the role's
   * ACTIVE binding is it (role key, session, incarnation, generation), `assertOwner` still allows
   * it, and its session is READY.
   */
  #pinnedOwnerExact(
    run: RunRow,
    owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
    role: Role,
  ): boolean {
    const runId = run.runId;
    if (
      run.ownerRoleKey !== owner.roleKey ||
      run.ownerSessionId !== owner.sessionId ||
      run.ownerSessionIncarnation !== owner.sessionIncarnation ||
      run.ownerBindingGeneration !== owner.bindingGeneration
    ) {
      return false;
    }
    const binding = this.cp.bindings.active(owner.roleKey);
    if (
      !binding ||
      binding.role !== role ||
      binding.sessionId !== owner.sessionId ||
      binding.sessionIncarnation !== owner.sessionIncarnation ||
      binding.bindingGeneration !== owner.bindingGeneration
    ) {
      return false;
    }
    if (!this.cp.runs.assertOwner(runId, owner.sessionId, owner.bindingGeneration).allowed) return false;
    return this.cp.sessions.get(owner.sessionId)?.lifecycle === SessionLifecycle.READY;
  }

  /**
   * #1189 B4/B6/B7/B10 (CEO ruling 4) — every pending review is delivered to the CEO role's current holder
   * when it does not have it and no decision exists for it, then every agent-owned wait past its deadline
   * takes its next step: re-notify, reassign or a recovery attempt, CEO escalation. A continuity hold's
   * recovery attempt is this daemon's own continuity reconcile. Nothing here moves a run to FAILED.
   */
  async sweepAgentOwnedWaits(): Promise<AgentWaitSweepReport & { redelivered: Array<{ runId: string; messageId: string }> }> {
    const redelivered = this.#agentWaits.redeliverPendingReviews();
    const swept = await this.#agentWaits.sweep(() => this.reconcileContinuity("agent-owned wait deadline"));
    return { ...swept, redelivered };
  }

  private startTimers(): void {
    const watchdogMs = this.options.watchdogIntervalMs ?? 60_000;
    const deliveryMs = this.options.deliveryIntervalMs ?? 5_000;
    // The monitor's default freshness window is five minutes. Polling just inside that
    // boundary keeps the local sensor current without turning it into a per-minute dashboard.
    const capacityRefreshMs = this.options.capacityRefreshIntervalMs ?? DEFAULT_CAPACITY_REFRESH_MS;
    assertContinuityFreshnessOrdering(capacityRefreshMs);
    // The effective budget, not "was an option set" — an explicit budget larger than the
    // interval is the same broken configuration arrived at by a different route.
    const providerCount = this.cp.providers.list().length;
    assertSweepFitsItsInterval(
      capacityRefreshMs,
      this.options.capacityRefreshBudgetMs ?? sweepBudgetMs(providerCount),
      providerCount,
    );
    assertDoctorFreshnessOrdering(capacityRefreshMs, this.options.doctorFreshnessMs ?? DEFAULT_DOCTOR_FRESHNESS_MS);

    let watchdogRunning = false;
    const watchdog = setInterval(() => {
      if (!watchdogRunning) {
        watchdogRunning = true;
        void this.runPeriodic("watchdog", async () => {
          this.settleDeadSessions();
          await this.observeRepositories();
          const tick = await this.cp.watchdog.tick();
          // This is a targeted recovery sweep, not a second workflow engine: the durable
          // finalization lease and GitHub receipts remain the sole source of work. It retries
          // an interrupted callback without requiring a daemon restart.
          const finalized = await this.resumeApprovedRuns();
          await this.resumeResidentProjects();
          // #1189 C2 — what the watchdog found overdue is routed to the CEO, once per stall; after the
          // recovery sweeps, so a routing that cannot be written never costs them their tick.
          this.#agentWaits.routeWatchdogStalls(tick.stalls);
          if (tick.overdue.length > 0 || finalized.length > 0) this.writeHealth(null);
        }).finally(() => { watchdogRunning = false; });
      }
      // A failing reclaim backs off on its own and does not cost the watchdog its tick.
      void this.runPeriodic("bootstrap_cto_reclaim", () => this.reclaimBootstrapCtos());
      // A bootstrap owner that acknowledged its RUN_DISPATCH and planned nothing, woken once per dispatch;
      // and one whose accepted PLAN has no result submitted, woken once per PLAN.
      void this.runPeriodic("bootstrap_plan_recovery", async () => {
        this.wakeBootstrapPlanRecovery();
        this.wakeBootstrapResultRecovery();
      });
      // #512 — and a driven PRIMARY_CTO whose STANDARD_WORK run stopped after its PLAN, woken once per state.
      void this.runPeriodic("standard_work_continuation", async () => {
        await this.recordStandardWorkTargets();
        this.wakeStandardWorkContinuation();
      });
      // #1189 — pending reviews follow a recovered CEO, and agent-owned waits take their deadline steps.
      void this.runPeriodic("agent_owned_waits", async () => { await this.sweepAgentOwnedWaits(); });
      // #512 — and a retired worker's session left live while its process ran is settled on a later tick,
      // after a CTO receipt's process confirmed gone since is recorded released.
      void this.runPeriodic("worker_retirement", async () => {
        this.cp.workerTurns.releaseGoneReceiptProcesses();
        await this.cp.workerRetirement.reconcile();
      });
      void this.runPeriodic("cto_canonical_switchover_settle", () => this.settleCanonicalSwitchovers());
      // #1189 A2 — a task an unidentified worker orphan holds is told to the CEO once, with the machine check.
      void this.runPeriodic("worker_orphan_routing", async () => {
        routeUnreleasedWorkerOrphans(this.cp);
      });
      void this.runPeriodic("ownerless_stall_routing", async () => { this.routeCeoIncidents(); });
    }, watchdogMs);
    watchdog.unref();
    this.#timers.push(watchdog);

    const capacitySensor = setInterval(() => {
      void this.runPeriodic("capacity_sensor", async () => {
        // The sweep's own budget, not the startup one. This is the caller that must be allowed
        // to finish: what it abandons is what goes stale, and stale capacity reads as uncovered.
        await this.refreshCapacitySensors(
          this.options.capacityRefreshBudgetMs ?? sweepBudgetMs(this.cp.providers.list().length),
        );
        await this.reconcileContinuity("periodic capacity sensor refresh");
      });
    }, capacityRefreshMs);
    capacitySensor.unref();
    this.#timers.push(capacitySensor);

    // #639 contract 6's active half: ask, on a schedule, rather than wait to be told. Before #638
    // this always asks a port that answers `found: false` — a real sweep that genuinely runs, not
    // the absence of one. Two independent facts still limit it, both stated in full in
    // `reconcileUnresolved`'s docstring: (1) `canonical_turns` holds no rows in the running
    // deployment — `ConversationTurnCoordinator.claim()` now has two production callers, the
    // Telegram router's and the Buzz mention path's, but both sit behind doors that are shut — so
    // `unresolvedIdentities()` returns empty here regardless of what the port would say; and (2)
    // even once it does not, a `COMPLETED` receipt is refused unconditionally today, because no
    // reply-outbox mechanism is wired to this ledger. (1) resolving does not resolve (2).
    //
    // The interval also has to fit the sweep's own budget, for the same reason the capacity
    // sweep's budget is asserted against its interval rather than left to chance — a pass that
    // can legitimately run right up to its budget must still finish before the next one is due,
    // or the two overlap regardless of the budget existing at all.
    const turnReconcileMs = this.options.turnReconcileIntervalMs ?? 60_000;
    const turnReconcileBudgetMs = this.options.turnReconcileBudgetMs ?? RECONCILE_SWEEP_BUDGET_MS;
    if (turnReconcileBudgetMs >= turnReconcileMs) {
      throw acpError(
        ReasonCode.INVALID_ARGUMENT,
        "the turn-reconciliation sweep's own budget must fit inside its interval",
        { turnReconcileIntervalMs: turnReconcileMs, turnReconcileBudgetMs },
      );
    }
    const turnReconcile = setInterval(() => {
      void this.runPeriodic("turn_reconcile", () => this.runTurnReconcile());
    }, turnReconcileMs);
    turnReconcile.unref();
    this.#timers.push(turnReconcile);

    if (this.options.buzz) {
      const delivery = setInterval(() => {
        void this.runPeriodic("buzz_delivery", async () => {
          const result = await this.options.buzz!.deliverPending();
          if (result.failed.length > 0) {
            throw new Error(`delivery failed for ${result.failed.length} outbox message(s)`);
          }
        });
      }, deliveryMs);
      delivery.unref();
      this.#timers.push(delivery);
    }
  }

  private installContinuityCoordinator(): void {
    if (this.#continuityCoordinatorInstalled) return;
    this.cp.continuity.attach({
      readiness: { checkSession: (sessionId) => this.cp.doctor.sessionReadiness(sessionId) },
      ...(this.options.buzz
        ? { buzz: { connect: (sessionId: string, purpose: string) => this.options.buzz!.connect(sessionId, purpose) } }
        : {}),
    });
    this.cp.capacity.attach({
      providerFailureContinuity: {
        evaluate: (reason) => this.reconcileContinuity(reason),
      },
    });
    this.#continuityCoordinatorInstalled = true;
  }

  private uninstallContinuityCoordinator(): void {
    if (!this.#continuityCoordinatorInstalled) return;
    // Before a daemon has the lock (or after it relinquishes it), capacity failure still
    // refreshes the durable mode but cannot cause a second authority to switch bindings.
    this.cp.capacity.attach({
      providerFailureContinuity: { evaluate: (reason) => this.cp.continuity.evaluate(reason) },
    });
    this.#continuityCoordinatorInstalled = false;
  }

  /**
   * PRD §14.2's structured local interface is daemon-owned evidence, not a static
   * deployment artifact. Preserve the adapter's timestamp: manufacturing "now" here
   * would let an old quota reading remain fresh forever.
   */
  /**
   * The whole refresh is bounded, not just each probe inside it.
   *
   * `start()` awaits this, and the collectors spawn real provider CLIs — a `claude -p` that
   * answers in two seconds here, an app-server handshake that answers in three. Multiply that
   * by the providers and add a host where one of them is missing from PATH or is waiting on
   * something, and the daemon produces no output at all while a supervisor decides it never
   * started. That is a startup held hostage by a third-party binary.
   *
   * A budget makes the worst case a known one. Whatever did not answer is simply absent, and
   * absent capacity is already handled: the doctor blocks on coverage, and the bootstrap park
   * keeps the daemon alive and reachable while an operator or the periodic refresh supplies it.
   * Failing to read a quota must never be the same event as failing to start.
   */
  private async refreshCapacitySensors(budgetMs?: number): Promise<void> {
    const spendMs = budgetMs ?? this.options.capacityRefreshBudgetMs
      ?? STARTUP_CAPACITY_REFRESH_BUDGET_MS;
    let timer: NodeJS.Timeout | null = null;
    const budget = new Promise<"BUDGET_SPENT">((resolve) => {
      timer = setTimeout(() => resolve("BUDGET_SPENT"), spendMs);
      timer.unref();
    });
    try {
      const outcome = await Promise.race([this.refreshCapacitySensorsUnbounded(), budget]);
      if (outcome === "BUDGET_SPENT") {
        this.cp.audit.record({
          kind: "CAPACITY_REFRESH_ABANDONED",
          reasonCode: ReasonCode.CAPACITY_SENSOR_FILE_STALE,
          evidence: { budgetMs: spendMs, pid: process.pid },
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async refreshCapacitySensorsUnbounded(): Promise<void> {
    await this.cp.capacity.refresh(RefreshTrigger.DOCTOR_CAPACITY_REPORT);
  }

  /**
   * Recorded whenever the composition root or live listener changes Telegram's state, and
   * written into `health.json` immediately rather than waiting for the next periodic tick. A
   * listener that stops after startup must replace its earlier running state just as promptly.
   */
  /**
   * Installs the mention subscriber's counters so `doctor` can read receipt rather than config.
   *
   * The composition root calls this once, with the handle it just started. Nothing here polls it;
   * `buzzMentionSubscriberFindings` reads it at the moment a report is produced.
   */
  setBuzzMentionReceipt(receipt: { configuredIdentities: number; counters(): BuzzMentionCounters }): void {
    this.#buzzMentionReceipt = { startedAtMs: Date.now(), ...receipt };
    // Written immediately, as `setTelegramIngressStatus` does: an operator reading `health.json`
    // after startup must see that a subscriber exists, without waiting for whatever writes next.
    this.writeHealth(null);
  }

  setTelegramIngressStatus(status: IngressChannelStatus): void {
    this.#telegramIngress = status;
    this.writeHealth(null);
  }

  /** Installs the controller before operator acknowledgement can be used to recover this listener. */
  attachTelegramIngressController(controller: TelegramIngressController): void {
    this.#telegramIngressController = controller;
  }

  /** A closing old listener cannot detach a replacement installed after it. */
  detachTelegramIngressController(controller: TelegramIngressController): void {
    if (this.#telegramIngressController === controller) this.#telegramIngressController = null;
  }

  /**
   * Whether anything has actually arrived on the Buzz mention path.
   *
   * The only operator-visible number here used to be the count of *configured identities*, which
   * moves for neither of the two states an operator needs to tell apart: a subscriber that is
   * connected and receiving nothing, and one that is receiving and refusing. #674 could not be
   * closed for that reason — there was no observable that a successful delivery would change.
   *
   * Silence is only a finding once there has been time for it to mean something. A subscriber
   * that started ninety seconds ago has counted nothing because nothing has been sent, which is
   * not a fault; the grace window is what keeps this from reporting every restart as a defect.
   */
  /**
   * Every supplemental finding a system-scope report carries, in one place.
   *
   * Two call sites used to pass `telegramIngressFindings()` directly, so a third channel meant
   * editing both and hoping. A reader comparing them could not tell a deliberate difference from
   * an omission. That argument then repeated one layer out, at the callers of this method, and the
   * `cp.doctor.setSupplementalFindings` in `start()` is where it ends: this list has exactly one
   * caller now, and it is the doctor itself (#1010).
   */
  private supplementalSystemFindings(): Finding[] {
    return [
      ...this.telegramIngressFindings(),
      ...this.buzzMentionSubscriberFindings(),
      ...this.buzzMentionLivenessFindings(),
    ];
  }

  /**
   * #1283 — an admitted identity whose subscription the relay has not answered within the bound.
   *
   * Separate from the silent finding, and read whatever `framesHandled` says: on the live daemon
   * the counters had moved before the outage, so the silent finding was suppressed, the five
   * connections were ESTABLISHED and the relay was healthy, and doctor was clean for three days
   * while no mention was delivered. The subscriber replaces a stalled connection by itself; this
   * reports an identity that is still unanswered, or whose outage no probe has yet come back clean
   * on, so a stall the reconnect cured clears on the next health tick and not on the replacement's
   * own `EOSE`, which proves the stored query answers and not that delivery does.
   */
  private buzzMentionLivenessFindings(): Finding[] {
    const liveness = this.#buzzMentionReceipt?.counters().liveness;
    const stale = liveness?.identities.filter((one) => one.state === "STALE") ?? [];
    if (liveness === undefined || stale.length === 0) return [];
    return [{
      code: "BUZZ_MENTION_SUBSCRIBER_STALE",
      severity: "ERROR",
      scope: "buzz",
      blocking: false,
      confidence: "HIGH",
      observedEvidence: {
        boundSeconds: liveness.boundSeconds,
        staleIdentities: stale.map((one) => ({
          identity: one.identity,
          identityPubkey: one.identityPubkey,
          roleKey: one.roleKey,
          unansweredForSeconds: one.unansweredForSeconds,
          answeredAtSeconds: one.answeredAtSeconds,
          stalls: one.stalls,
          lastStall: one.lastStall,
          outageSinceSeconds: one.outageSinceSeconds,
        })),
        // The rest of the picture, so a stalled identity beside a deliberately excluded one is not
        // read as one partial-but-healthy subscriber: how many are delivering, and why the
        // excluded ones are not connected at all.
        liveIdentities: liveness.identities.filter((one) => one.state === "LIVE").length,
        excludedIdentities: liveness.identities
          .filter((one) => one.state === "EXCLUDED")
          .map((one) => ({ identity: one.identity, reason: one.exclusionReason })),
      },
      recommendedAction:
        "the relay has not answered these identities' subscriptions within the bound, and reconnecting " +
        "has not restored them, so their mentions are not being delivered; an ESTABLISHED connection or a " +
        "healthy relay does not contradict this. Check the path to the relay. The subscriber keeps " +
        "reconnecting from its preserved window, so the missed mentions are delivered once it answers; " +
        "a daemon restart is not needed for that",
    }];
  }

  private buzzMentionSubscriberFindings(): Finding[] {
    const receipt = this.#buzzMentionReceipt;
    // Kept as one condition rather than split onto two lines. Split, each becomes a plain
    // comparison, and the operand census selects operands of `&&`/`||` only — #839 prints that
    // reach every run — so both would leave the census entirely. Neither can carry a
    // falsifiability row (see refusal-operands-unanswered.mjs for why), and an operand that is
    // counted and owed is worth more than one that is invisible.
    if (!receipt || receipt.configuredIdentities === 0) return [];
    const counters = receipt.counters();
    // Checked *before* the `framesHandled > 0` return below, and that order is the whole finding.
    // #870 made a frame whose handler threw count, which was right — it ended a misdiagnosis that
    // sent the operator to the relay. It also moved this state from "reported wrongly" to
    // "reported not at all": the frame is counted, so silence is suppressed, and the rejection
    // tally no `src/` reader consults is the only remaining trace.
    //
    // The condition is the counters' own documented identity, not a new measurement:
    //
    //     framesHandled = admitted + Σrejections + protocol frames + stale-tail frames
    //
    // so `admitted + Σrejections` is the frames that produced a verdict, and comparing the throw
    // bucket against *that* rather than against `framesHandled` is what keeps the AUTH challenge,
    // the NIP-42 `OK`, `EOSE` and `NOTICE` from diluting it — those carry no verdict, and a
    // denominator including them could never reach equality on a real connection.
    //
    // No window, no ratio and no run counter. A single frame that produced any other verdict
    // breaks the equality permanently for this process, so one transient throw cannot fire this,
    // and the per-process scope is a property of the counters rather than state this adds —
    // `#noteRoleNotHeld`'s run counter (#811) needed its own and records the same restart limit.
    const handlerThrew = counters.rejections["frame-handler-threw"] ?? 0;
    const verdicts =
      counters.admitted + Object.values(counters.rejections).reduce((sum, one) => sum + one, 0);
    if (handlerThrew > 0 && handlerThrew === verdicts) {
      return [{
        code: "BUZZ_MENTION_SUBSCRIBER_HANDLING_FAILING",
        severity: "WARN",
        scope: "buzz",
        blocking: false,
        confidence: "HIGH",
        // Both numbers, for the same reason the silent finding prints both: `framesHandled`
        // says the relay is delivering, and a throw count equal to every verdict says this
        // runtime is what is failing. Either alone reads as the other diagnosis.
        observedEvidence: {
          configuredIdentities: receipt.configuredIdentities,
          framesHandled: counters.framesHandled,
          admitted: counters.admitted,
          frameHandlerThrew: handlerThrew,
          upForMs: Date.now() - receipt.startedAtMs,
        },
        recommendedAction:
          "every frame this subscriber answered was answered by a throw, so the relay is " +
          "delivering and handling is failing; read the daemon log for the throw rather than " +
          "checking the relay or the subscription",
      }];
    }
    if (counters.framesHandled > 0) return [];
    // #1108 — admission is judged per identity, and an identity that is excluded opens no socket,
    // so with none admitted no frame can arrive and silence is the expected state, not a relay
    // fault. Health already carries that state as admission NONE with each identity's reason. A
    // receipt with no admission keeps the old reading.
    const admission = counters.admission;
    if (admission !== undefined && admission.admittedIdentities === 0) return [];
    if (Date.now() - receipt.startedAtMs < BUZZ_MENTION_SILENCE_GRACE_MS) return [];
    return [{
      code: "BUZZ_MENTION_SUBSCRIBER_SILENT",
      severity: "WARN",
      scope: "buzz",
      blocking: false,
      confidence: "HIGH",
      // The numbers side by side, because their disagreement is the whole diagnosis: identities
      // configured says the subscriber was set up, frames handled says nothing has arrived, and
      // identities admitted says how many of them could have received one.
      observedEvidence: {
        configuredIdentities: receipt.configuredIdentities,
        ...(admission === undefined ? {} : { admittedIdentities: admission.admittedIdentities }),
        framesHandled: 0,
        admitted: 0,
        upForMs: Date.now() - receipt.startedAtMs,
      },
      recommendedAction:
        "no relay frame has reached this subscriber; check that the relay is delivering to the " +
        "configured rooms and that the subscription authenticated, rather than that the daemon is up",
    }];
  }

  private telegramIngressFindings(): Finding[] {
    const status = this.#telegramIngress;
    if (!status?.configured || status.running) return [];
    return [{
      code: "TELEGRAM_INGRESS_STOPPED",
      severity: "ERROR",
      scope: "telegram",
      blocking: false,
      confidence: "HIGH",
      observedEvidence: {
        running: false,
        disabledReason: status.disabledReason,
        ...(status.recoveryNonce ? { recoveryNonce: status.recoveryNonce } : {}),
      },
      recommendedAction: status.recoveryNonce
        ? `inspect the UNKNOWN Telegram send, then run agentctl telegram reply acknowledge ${status.recoveryNonce} <reason-code> <evidence-digest> to resume this listener`
        : "correct the reported Telegram ingress condition and restart the daemon",
    }];
  }

  /**
   * §33.1 — health endpoint. A file the supervisor can read, and the one place a parked
   * daemon's `mode` is legible without the operator token that the socket method requires.
   * `agentctl daemon status` does not read it: it asks the socket and falls back to the lock.
   */
  writeHealth(reconcile: ReconcileReport | null): void {
    const health = {
      pid: process.pid,
      startedAt: this.#startedAt,
      at: this.cp.clock.nowIso(),
      continuityMode: this.cp.continuity.mode(),
      mode: this.#mode,
      blockingFindings: this.#bootstrapBlocking,
      startStall: this.#startStall,
      // Whether work may run (`WorkReadiness`): `readyAt` is when the work this start held was first released, its
      // deferred checks and the database's full integrity check having passed; null until then.
      work: {
        readyAt: this.#workReadyAt,
        integrityVerified: this.cp.db.integrityVerified,
        ...this.cp.workReadiness.snapshot(),
      },
      lockHeld: this.lock.held(),
      runs: {
        queued: this.cp.runs.list({ state: RunState.QUEUED }).length,
        active: this.cp.runs.list({ state: RunState.ACTIVE }).length,
        blocked: this.cp.runs.list({ state: RunState.BLOCKED }).length,
        readyForCeo: this.cp.runs.list({ state: RunState.READY_FOR_CEO_REVIEW }).length,
        ceoApproved: this.cp.runs.list({ state: RunState.CEO_APPROVED }).length,
        merging: this.cp.runs.list({ state: RunState.MERGING }).length,
        postMergeVerifying: this.cp.runs.list({ state: RunState.POST_MERGE_VERIFYING }).length,
        blockedPostMerge: this.cp.runs.list({ state: RunState.BLOCKED_POST_MERGE }).length,
      },
      lastReconcile: reconcile,
      outbox: this.cp.outbox.deliveryReadback(),
      // #734 — freshness-bounded, recomputed against the live clock on every write rather than
      // read back from whatever was last persisted. A caller that never advances the doctor
      // still gets a correct answer here: age is derived from `checkedAt`, not cached.
      doctor: this.currentDoctorHealth(),
      // Receipt, beside the configuration. `configuredIdentities` is what the subscriber was set
      // up to be and never moves; `framesHandled` is what has arrived. An operator reading this
      // file can tell "connected and silent" from "receiving and refusing" — which no number on
      // this surface could do before (#674, #841). `null` when no subscriber is configured, which
      // is a different state from one configured and silent.
      buzzMention: this.#buzzMentionReceipt
        ? {
            configuredIdentities: this.#buzzMentionReceipt.configuredIdentities,
            ...this.#buzzMentionReceipt.counters(),
          }
        : null,
      timerHealth: {
        status: this.#timerFailures.size === 0 ? "HEALTHY" : "DEGRADED",
        failures: Object.fromEntries(this.#timerFailures),
      },
      // `null` until `main` reports an outcome — a daemon whose composition root has not
      // gotten there yet, as opposed to one that checked and found nothing configured.
      telegram: this.#telegramIngress,
    };
    writeFileSync(join(this.options.stateDir, "health.json"), JSON.stringify(health, null, 2), {
      mode: 0o600,
    });
  }

  /**
   * `reconcileUnresolved()`, made to throw when the daemon needs to know something went wrong.
   *
   * A review found the sweep swallowed every per-turn lookup failure — correctly, so one bad turn
   * does not stop the rest from being asked about — and then always returned as though it had
   * succeeded. `runPeriodic` only backs off and audits on a thrown `action()`, so a port that
   * fails on *every* call looked, to the daemon, identical to one with nothing to find: the exact
   * ambiguity contract 6 exists to remove, just moved one layer up. This is the one place that
   * distinction is turned back into the signal `runPeriodic` already knows how to act on, so the
   * daemon needs no new mechanism for it — the same backoff and `DAEMON_TIMER_FAILED` audit the
   * watchdog and capacity timers already produce.
   */
  private async runTurnReconcile(): Promise<void> {
    const result = await this.cp.conversation.reconcileUnresolved(
      this.options.turnReconcileBudgetMs ?? RECONCILE_SWEEP_BUDGET_MS,
    );
    if (result.failed > 0) {
      throw new Error(
        `${result.failed} of ${result.swept} receipt lookup(s) failed or timed out this sweep`,
      );
    }
  }

  /**
   * §33.1 crash-loop backoff. The supervisor restarts the process; the daemon records
   * consecutive failures so the supervisor's throttle has evidence, and so a loop is
   * visible in the audit trail rather than silent.
   */
  private async runPeriodic(name: string, action: () => Promise<void>): Promise<void> {
    const now = this.cp.clock.nowIso();
    const previous = this.#timerFailures.get(name);
    if (previous && Date.parse(previous.retryNotBefore) > Date.parse(now)) return;

    try {
      await action();
      if (previous) {
        this.#timerFailures.delete(name);
        this.cp.audit.record({
          kind: "DAEMON_TIMER_RECOVERED",
          reasonCode: ReasonCode.OK,
          evidence: { timer: name, recoveredAfterFailures: previous.consecutiveFailures },
        });
        this.writeHealth(null);
      }
    } catch (err) {
      const failures = (previous?.consecutiveFailures ?? 0) + 1;
      const backoffSeconds = Math.min(300, 2 ** failures);
      const retryNotBefore = new Date(Date.parse(now) + backoffSeconds * 1000).toISOString();
      const failure = { consecutiveFailures: failures, lastError: safeErrorMessage(err), retryNotBefore };
      this.#timerFailures.set(name, failure);
      this.cp.audit.record({
        kind: "DAEMON_TIMER_FAILED",
        reasonCode: ReasonCode.DAEMON_TIMER_FAILED,
        evidence: { timer: name, ...failure, backoffSeconds },
      });
      try {
        this.writeHealth(null);
      } catch (healthError) {
        this.cp.audit.record({
          kind: "DAEMON_TIMER_FAILED",
          reasonCode: ReasonCode.DAEMON_TIMER_FAILED,
          evidence: { timer: "health", error: safeErrorMessage(healthError) },
        });
      }
    }
  }

  private recordStartupFailure(reasonCode: ReasonCodeValue, evidence: Record<string, unknown>): void {
    const { next, backoffSeconds } = countStartupFailure(this.options.stateDir, this.cp.clock.nowIso());

    const threshold = this.options.crashLoopThreshold ?? 3;
    this.cp.audit.record({
      kind: next.failures >= threshold ? "DAEMON_CRASH_LOOP" : "DAEMON_START_FAILED",
      reasonCode,
      evidence: { ...next, threshold, backoffSeconds, ...evidence },
    });
  }

  /**
   * #1189 D1 — classifies the blocking findings of a start that cannot resume dispatch, writes them
   * to `health.json`, states a PERMANENT stall (or a TRANSIENT one whose refusal reaches the crash-loop
   * threshold) as a CEO incident, and — over the caller's `stallNotice` route, opened before the notice
   * is written, while this daemon still holds its lock — sends that notice once before the start parks
   * or refuses. It moves no run. A failure here, of the route or of the send, is recorded on the stall
   * and never changes why the start was refused.
   */
  private async recordStartStall(
    report: ReconcileReport,
    phase: "REFUSED" | "PARKED",
    stallNotice: DaemonStartOptions["stallNotice"],
  ): Promise<StartStall | { error: string }> {
    let stall: StartStall;
    // The route opens before the notice is written (the canonical route's attempt journal must predate
    // it). A route that cannot open, or throws, is a diagnostic of this stall and never its outcome.
    let route: StartStallNoticeRouteState | null = null;
    if (stallNotice) {
      try {
        route = stallNotice.open?.() ?? { started: true };
      } catch (error) {
        route = { started: false, reason: safeErrorMessage(error) };
      }
    }
    try {
      // A refusal is the next crash-loop failure; a park holds its lock and is not one.
      const crashLoop = phase === "REFUSED" &&
        this.readCrashLoop().failures + 1 >= (this.options.crashLoopThreshold ?? 3);
      stall = describeStartStall(this.cp, report.blockingFindings, phase, crashLoop);
    } catch (error) {
      return { error: safeErrorMessage(error) };
    }
    this.#startStall = stall;
    this.writeHealth(report);
    const routing = stall.routing;
    if (!stallNotice || !("messageId" in routing)) return stall;
    if (route?.started === false) {
      stall = { ...stall, routing: { ...routing, undelivered: `route not opened: ${route.reason}` } };
    } else if (routing.delivery.status === "PENDING") {
      // One send per start, within the budget. Whatever it answers or throws, the start is refused or
      // parks exactly as it would have, and a notice still PENDING is offered again by the next start.
      let timer: NodeJS.Timeout | undefined;
      let undelivered: string | null = null;
      try {
        const sent = await Promise.race([
          stallNotice.deliver([routing.messageId]),
          new Promise<"BUDGET">((resolve) => {
            timer = setTimeout(() => resolve("BUDGET"), START_STALL_NOTICE_BUDGET_MS);
            timer.unref?.();
          }),
        ]);
        if (sent === "BUDGET") undelivered = `no answer within ${START_STALL_NOTICE_BUDGET_MS} ms`;
        else if (sent && !sent.started) undelivered = `route not opened: ${sent.reason}`;
      } catch (error) {
        undelivered = `send failed: ${safeErrorMessage(error)}`;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const message = this.cp.outbox.get(routing.messageId);
      const delivery = message ? { ...outboxDeliveryReadback(message), attempts: message.attempts } : routing.delivery;
      // A send that returned is an attempt: the readback, not the send, says whether it delivered.
      if (!delivery.delivered && undelivered === null) undelivered = "this start's send did not deliver it; its outbox records say why";
      stall = { ...stall, routing: { ...routing, delivery, ...(undelivered ? { undelivered } : {}) } };
    }
    this.#startStall = stall;
    this.writeHealth(report);
    return stall;
  }

  private recordLockContention(evidence: Record<string, unknown>): void {
    this.recordStartupFailure(ReasonCode.DAEMON_ALREADY_RUNNING, evidence);
    this.cp.audit.record({
      kind: "DAEMON_START_REFUSED",
      reasonCode: ReasonCode.DAEMON_ALREADY_RUNNING,
      evidence,
    });
  }

  private readCrashLoop(): CrashLoopFile {
    return readCrashLoopFile(this.options.stateDir, this.cp.clock.nowIso());
  }

  private clearCrashLoop(): void {
    clearCrashLoopFile(this.options.stateDir);
  }

  crashLoopState(): { failures: number; backoffSeconds: number } {
    const failures = this.readCrashLoop().failures;
    return { failures, backoffSeconds: backoffSecondsFor(failures) };
  }

  /**
   * Hold the lock, serve only the capacity door, and re-run the doctor after each observation
   * that lands. Returns the promoting report, or null if the park was abandoned.
   *
   * Parking rather than exiting is the whole point. The exit path increments the shared
   * crash-loop record and a later attempt meets DAEMON_ALREADY_RUNNING, so an operator
   * applying the documented remedy between two exits would be answering a daemon that then
   * refuses to start for an unrelated reason. No release and no exit also means the invariant
   * a live socket implies a held lock is preserved rather than restated: `executeOperatorRequest`
   * still refuses everything when `lock.held()` is false, parked or not.
   *
   * The continuity coordinator stays uninstalled for the whole park. A parked daemon has not
   * passed its doctor, so it must not be reacting to capacity events by moving bindings.
   */
  private async parkForBootstrap(
    blocked: ReconcileReport,
    open: () => Promise<BootstrapDoor>,
  ): Promise<ReconcileReport | null> {
    this.uninstallContinuityCoordinator();
    this.#mode = "BOOTSTRAP";
    this.#bootstrapBlocking = blocked.blockingFindings;
    this.writeHealth(blocked);
    this.cp.audit.record({
      kind: "DAEMON_BOOTSTRAP_PARKED",
      reasonCode: ReasonCode.DAEMON_BOOTSTRAP_MODE,
      evidence: {
        pid: process.pid,
        blockingFindings: blocked.blockingFindings,
        admittedMethods: [...BOOTSTRAP_OPERATOR_METHODS].sort(),
      },
    });

    let door: BootstrapDoor | null = null;
    // Every pass that mutates contributes to what this start did. A report carrying only the
    // last sweep says the start did less than it did.
    let applied = blocked;
    try {
      // Arm before the door opens. A door that admits an observation the instant it binds must
      // not be able to signal a park that has not started counting yet.
      let consumed = this.#bootstrapSignal;
      door = await open();
      for (;;) {
        if (this.#bootstrapAbandoned) return null;
        if (this.#bootstrapSignal === consumed) {
          await this.awaitBootstrapSignal();
          continue;
        }
        // Consume every signal outstanding at this moment, not one: the re-check below reads
        // current state, so two observations that arrived together are answered by one pass.
        consumed = this.#bootstrapSignal;

        // The doctor alone, not `reconcile()`. That sweep expires claims and outbox messages,
        // reclaims finalization leases, marks dead sessions ERROR and abandons orphaned
        // executions — startup actions a healthy daemon performs exactly once. Repeating them
        // on every operator observation destroys state a started daemon would have kept, and
        // the park has neither the delivery timer nor the continuity coordinator that make
        // those sweeps safe to act on.
        const doctorReport = await this.cp.doctor.run("system");
        if (this.#bootstrapAbandoned) return null;
        let blockingFindings = blockingFindingsOf(doctorReport);

        if (doctorReport.status !== "BLOCKED" && doctorReport.status !== "ERROR") {
          const swept = await this.reconcile();
          if (this.#bootstrapAbandoned) return null;
          if (swept.doctorStatus !== "BLOCKED" && swept.doctorStatus !== "ERROR") {
            this.cp.audit.record({
              kind: "DAEMON_BOOTSTRAP_PROMOTED",
              evidence: { pid: process.pid, doctorStatus: swept.doctorStatus },
            });
            // Only here: an abandoned park is followed by stop(), which has already uninstalled.
            this.installContinuityCoordinator();
            return { ...mergeReconciled(applied, swept), bootstrapParked: true };
          }
          // The sweep ran and the doctor still blocks. Its mutations happened, so they belong
          // to whatever report this start eventually produces.
          applied = mergeReconciled(applied, swept);
          blockingFindings = swept.blockingFindings;
        }

        // One site, both branches. Re-read the park's own precondition: a block can drift into
        // one no observation can clear, and the finding this exists for —
        // CTO_BINDING_POINTS_AT_DEAD_SESSION — is raised only after a session's lifecycle is
        // ERROR, which is something the sweep above does and the doctor-only pass never can.
        // Checking only where the finding cannot appear is not checking.
        if (!canParkForBootstrap(blockingFindings)) {
          this.cp.audit.record({
            kind: "DAEMON_BOOTSTRAP_ABANDONED",
            reasonCode: ReasonCode.DAEMON_BOOTSTRAP_MODE,
            evidence: { pid: process.pid, blockingFindings },
          });
          return null;
        }

        this.#bootstrapBlocking = blockingFindings;
        this.writeHealth(null);
      }
    } finally {
      this.#mode = "NORMAL";
      this.#bootstrapBlocking = [];
      this.#bootstrapWaiter = null;
      this.#bootstrapAbandoned = false;
      this.#bootstrapSignal = 0;
      // The door closes before this returns, on both exits. The promoting caller opens the
      // real operator socket on the same path, and an abandoned park must not leave a
      // restricted listener behind a released lock.
      await door?.close();
    }
  }

  /**
   * Sleep until an observation arrives, or until the re-check interval expires — whichever is
   * first. The timeout exists because the operator door must not be the only way out: a
   * capacity/coverage block is exactly what an automatic collector can also clear, and the
   * release-and-exit path this replaces got that re-read for free from the supervisor restarting
   * the process.
   *
   * A contradicted conversation parks here too now, and that one the timer cannot clear — only an
   * adjudication can, which is why that door signals this waiter the way the capacity door does.
   * The timer is then a re-read that finds the same finding, not a way out.
   */
  private async awaitBootstrapSignal(): Promise<void> {
    const intervalMs = this.options.bootstrapRecheckIntervalMs ?? DEFAULT_CAPACITY_REFRESH_MS;
    let timer: NodeJS.Timeout | null = null;
    try {
      await new Promise<void>((resolve) => {
        this.#bootstrapWaiter = resolve;
        timer = setTimeout(() => {
          void this.refreshCapacitySensors()
            .catch(() => undefined)
            .finally(() => this.wakeBootstrap("OBSERVED"));
        }, intervalMs);
        // A parked daemon is waiting on a human or a collector, never on this timer.
        timer.unref?.();
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #giveBackLockUnlessCallerHoldsIt(): void {
    if (!this.#lockIsTheCallers) this.lock.release();
  }

  /**
   * The decision to stop, taken before anything else a stop does. A start parked for the bootstrap door
   * would otherwise go on to promote while the stop drains workers (the abandon was only recorded once the
   * drain ended): resuming runs, starting timers and writing DAEMON_STARTED after the stop had begun. Marking
   * the park abandoned first, synchronously, means no promotion can follow; `stop()` records it again, which
   * changes nothing.
   */
  beginStop(): void {
    this.wakeBootstrap("ABANDONED");
  }

  /**
   * Record the signal first, deliver second. `stop()` can land while the park is inside its
   * re-check with no waiter armed, so the abandon is latched rather than delivered — the loop
   * reads it on both sides of the re-check, whether that re-check would have slept or promoted.
   */
  private wakeBootstrap(reason: "OBSERVED" | "ABANDONED"): void {
    if (reason === "ABANDONED") this.#bootstrapAbandoned = true;
    this.#bootstrapSignal += 1;
    const waiter = this.#bootstrapWaiter;
    this.#bootstrapWaiter = null;
    waiter?.();
  }

  /**
   * Stops the daemon. `complete: false` means a worker git process group could not be confirmed
   * finished: the lock is kept and a durable fence names the groups, so neither this process exiting
   * nor anyone reclaiming the lock lets a successor take authority while one of them may still run.
   * A caller that exits must report that, not exit as if the stop were clean.
   */
  /**
   * `leaveLockHeld`: the caller gives the lock back itself, after it has closed the database, so the lock is
   * never released ahead of the close. A stop that could not confirm its workers gone keeps the lock either way.
   */
  async stop(options: { leaveLockHeld?: boolean } = {}): Promise<{ complete: boolean }> {
    // #512 (ACP-WORKER-03) — before this daemon gives up its authority, every worker turn it owns is
    // aborted and drained. A process that would not be confirmed gone stays recorded as outstanding,
    // durably, so the next start reconciles it and no retry of its task runs first.
    //
    // A drain that threw, or returned no usable verdict, is a drain that did not confirm its workers gone:
    // it is treated as exactly that (fenced, lock kept), never as permission to release the lock.
    let drainFailure: unknown = null;
    let workers: Awaited<ReturnType<ControlPlane["workerTurns"]["shutdown"]>> | null = null;
    try {
      workers = await this.cp.workerTurns.shutdown();
    } catch (error) {
      drainFailure = error;
    }
    const verdictKnown = workers !== null && typeof workers?.gitStopped === "boolean";
    this.wakeBootstrap("ABANDONED");
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    // No daemon serves this control plane once it stops, and what its start set off in the background ends: its full
    // integrity check's worker is terminated at once, which ends that thread's connection; the deferred checks and the
    // held-work passes see `#serving` gone and end at their next step; and this stop waits for all of it, at most
    // `stopSettleMs`, so the caller's close of the database is its last connection's and the write-ahead log goes with
    // it. A step in flight finishes within that wait and keeps what it writes. Then the start's token is cancelled, so
    // what has not settled writes nothing and sends no notice (`background-work.ts`); it is recorded and left behind,
    // though a connection it still holds would keep the log beside the file.
    const serving = this.#serving;
    this.#serving = null;
    this.cp.workReadiness.reset();
    serving?.integrity.abort();
    const settleMs = this.options.stopSettleMs ?? STOP_SETTLE_MS;
    const abandoned = await settleWithin(settleMs, [
      ["integrity_check", this.#integrityChecked],
      ["deferred_checks", this.#startupChecks],
      ["held_work", this.#heldWork],
    ]);
    if (serving) serving.background.cancelled = true;
    if (abandoned.length > 0) {
      try {
        this.cp.audit.record({ kind: "DAEMON_STOP_WORK_ABANDONED", evidence: { abandoned, settleMs } });
      } catch {
        // A control plane that can no longer record it has nothing to keep it in.
      }
    }
    // What was left behind is recorded once: a second stop does not wait on it again, nor do a later start's passes.
    this.#integrityChecked = Promise.resolve();
    this.#startupChecks = Promise.resolve();
    this.#heldWork = Promise.resolve();
    this.uninstallContinuityCoordinator();
    // Only its own: a successor that registered after this daemon keeps its supplier.
    this.cp.doctor.clearSupplementalFindings(this.#doctorSupplier);
    // ACP-WORKER-03 — a worker git process group it could not confirm empty (SIGKILL sent, members
    // still found after the bounded retries) keeps the lock, and (ACP-WORKER-03-FC) is written to a
    // durable fence beside it first. The fence does not depend on this process: when the process exits
    // and the lock goes stale, acquisition still refuses while any named group may still run, and
    // reclaims once each is gone — matched by group id and its leader's start time, so a reused id
    // never fences forever. A stop that names no group fences until an operator removes the fence.
    const lockRetained = !verdictKnown || !workers!.gitStopped;
    // ACP-WORKER-03-FC-EMPTY: an incomplete stop that names no group (or has no verdict to name any) is
    // fenced as an unknown one.
    const fencedGroups = lockRetained
      ? (verdictKnown && workers!.unconfirmedGroups && workers!.unconfirmedGroups.length > 0 ? workers!.unconfirmedGroups : null)
      : [];
    if (lockRetained) this.lock.fence(fencedGroups, this.cp.clock.nowIso());
    // The fence is down, and what it says is decided: from here a failure to write the audit row must not
    // hide it. It is reported with the answer, so the caller keeps the lock for a stop that was incomplete.
    let auditFailure: unknown = null;
    try {
      this.cp.audit.record({
        kind: "DAEMON_STOPPED",
        evidence: {
          pid: process.pid,
          drained: verdictKnown ? workers!.drained : false,
          executions: verdictKnown ? workers!.outstanding : [],
          gitStopped: verdictKnown ? workers!.gitStopped : false,
          lockRetained,
          fencedGroups: fencedGroups === null ? null : fencedGroups.map((group) => group.pgid),
        },
      });
    } catch (error) {
      auditFailure = error;
    }
    // Whatever failed, the answer about the workers is settled and reported with it: a drain that threw or
    // lost an audit row, and the stop's own row, are failures of the stop, and none of them can make an
    // unconfirmed stop read as complete.
    const failure = drainFailure ?? (verdictKnown ? workers!.auditError : null) ?? auditFailure;
    if (failure !== null && failure !== undefined) throw new StopFailure(failure, !lockRetained);
    if (!lockRetained && options.leaveLockHeld !== true) this.lock.release();
    return { complete: !lockRetained };
  }
}

const parseAuthenticatedOperatorPeer = (
  peer: AuthenticatedOperatorPeer | undefined,
): Decision<AuthenticatedOperatorPeer> => {
  if (
    !peer ||
    peer.channel !== "cli" ||
    peer.peerId.trim().length === 0 ||
    peer.actor.trim().length === 0 ||
    peer.incarnation.trim().length === 0
  ) {
    return deny(
      ReasonCode.OPERATOR_UNAUTHENTICATED,
      "operator request requires an authenticated live peer binding",
      {},
    );
  }
  return allow(ReasonCode.OK, peer);
};

const parseOperatorRequest = (value: unknown): Decision<OperatorRequest> => {
  if (!isPlainRecord(value)) {
    return deny(ReasonCode.INVALID_ARGUMENT, "operator request must be a JSON object", {});
  }
  const requestId = value["requestId"];
  const method = value["method"];
  const params = value["params"] ?? {};
  const idempotencyKey = value["idempotencyKey"];
  if (typeof requestId !== "string" || requestId.length === 0) {
    return invalidOperatorParam("requestId", requestId);
  }
  if (typeof method !== "string" || !isOperatorMethod(method)) {
    return deny(ReasonCode.OPERATOR_METHOD_NOT_ALLOWED, "operator method is not allowlisted", { method });
  }
  if (!isPlainRecord(params)) return invalidOperatorParam("params", params);
  if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") {
    return invalidOperatorParam("idempotencyKey", idempotencyKey);
  }
  return allow(ReasonCode.OK, {
    requestId,
    method,
    params,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
};

const isOperatorMethod = (value: string): value is OperatorMethod =>
  (Object.values(OPERATOR_METHOD) as readonly string[]).includes(value);

const isDoctorScope = (value: unknown): value is DoctorScope =>
  ["system", "project", "cto", "run", "session", "capacity", "github", "worktree"].includes(value as string);

const isRunState = (value: unknown): value is (typeof RunState)[keyof typeof RunState] =>
  Object.values(RunState).includes(value as (typeof RunState)[keyof typeof RunState]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Why `project.bindRepository` refused, in `evidence.refusal`. A refusal changes nothing. */
export const ProjectBindRepositoryRefusal = {
  PROJECT_NOT_FOUND: "PROJECT_BIND_PROJECT_NOT_FOUND",
  PROJECT_RETIRED: "PROJECT_BIND_PROJECT_RETIRED",
  PROJECT_HAS_MANIFEST: "PROJECT_BIND_PROJECT_HAS_MANIFEST",
  PROJECT_HAS_BOOTSTRAP_APPLICATION: "PROJECT_BIND_PROJECT_HAS_BOOTSTRAP_APPLICATION",
  /** Not exactly one PROJECT_REGISTERED row, or it recorded a manifest (E3's facts). */
  PROJECT_NOT_OPERATOR_REGISTERED: "PROJECT_BIND_PROJECT_NOT_OPERATOR_REGISTERED",
  /** The project has a repository, and it is not this checkout's bound as primary. */
  PROJECT_HAS_REPOSITORY: "PROJECT_BIND_PROJECT_HAS_REPOSITORY",
  /** git did not name the work tree the path is in: not a work tree, or the probe did not finish. */
  CHECKOUT_UNREADABLE: "PROJECT_BIND_CHECKOUT_UNREADABLE",
  /** The checkout's origin is missing or does not normalize to `github:<owner>/<name>`. */
  CHECKOUT_NOT_GITHUB: "PROJECT_BIND_CHECKOUT_NOT_GITHUB",
  /** HEAD commits no `.agent-control-plane/project.json`. */
  MANIFEST_MISSING: "PROJECT_BIND_MANIFEST_MISSING",
  /** The committed manifest is not a JSON object. */
  MANIFEST_UNREADABLE: "PROJECT_BIND_MANIFEST_UNREADABLE",
  /** The committed manifest's projectId is not the requested project. */
  MANIFEST_PROJECT_MISMATCH: "PROJECT_BIND_MANIFEST_PROJECT_MISMATCH",
  /** The committed manifest does not name the origin's identity, exactly, as its one primary remote. */
  MANIFEST_REMOTE_MISMATCH: "PROJECT_BIND_MANIFEST_REMOTE_MISMATCH",
} as const;

const PROJECT_MANIFEST_PATH = ".agent-control-plane/project.json";

/**
 * The checkout's work tree root and GitHub identity, when the checkout is `projectId`'s own repository: its
 * origin normalizes to `github:<owner>/<name>`, and the manifest committed at its HEAD declares `projectId`
 * and that identity, exactly, as its one primary remote. The work tree's copy of the manifest is not read.
 */
const checkoutDeclaringProject = async (path: string, projectId: string): Promise<Decision<{ root: string; identity: string }>> => {
  const refuse = (reasonCode: ReasonCodeValue, refusal: string, message: string, evidence: Record<string, unknown> = {}) =>
    deny<never>(reasonCode, message, { refusal, projectId, checkoutPath: path, ...evidence });
  let root: string;
  let identity: string | null;
  let manifest: Buffer | null;
  try {
    const top = await toplevel(canonical(path));
    if (top.length === 0) return refuse(ReasonCode.NOT_FOUND, ProjectBindRepositoryRefusal.CHECKOUT_UNREADABLE, "git named no work tree for this path");
    root = canonical(top);
    const origin = await remoteUrl(root);
    identity = origin === null ? null : normalizeRemoteIdentity(origin);
    const blob = await git(root, ["--no-replace-objects", "rev-parse", "--verify", "--quiet", `HEAD:${PROJECT_MANIFEST_PATH}`], { allowFailure: true });
    manifest = blob.exitCode === 0 ? await readBlob(root, blob.stdout.trim()) : null;
  } catch (error) {
    // `git()`'s own verdict, named rather than read as "not a work tree": a probe that did not finish says nothing.
    if (!isAcpError(error)) throw error;
    return refuse(error.reasonCode, ProjectBindRepositoryRefusal.CHECKOUT_UNREADABLE, "git did not name the work tree this path is in");
  }
  const github = identity === null ? null : parseGitHubIdentity(identity);
  if (identity === null || github === null || github.ref !== null) {
    return refuse(ReasonCode.REPOSITORY_IDENTITY_MISMATCH, ProjectBindRepositoryRefusal.CHECKOUT_NOT_GITHUB, "the checkout's origin is not a GitHub repository", {
      observedIdentity: identity,
    });
  }
  if (manifest === null) {
    return refuse(ReasonCode.NOT_FOUND, ProjectBindRepositoryRefusal.MANIFEST_MISSING, `the checkout's HEAD commits no ${PROJECT_MANIFEST_PATH}`, { identity });
  }
  let declared: unknown;
  try {
    declared = JSON.parse(manifest.toString("utf8"));
  } catch {
    declared = null;
  }
  if (!isPlainRecord(declared)) {
    return refuse(ReasonCode.INVALID_ARGUMENT, ProjectBindRepositoryRefusal.MANIFEST_UNREADABLE, `the checkout's ${PROJECT_MANIFEST_PATH} is not a JSON object`, { identity });
  }
  if (declared["projectId"] !== projectId) {
    return refuse(ReasonCode.REPOSITORY_IDENTITY_MISMATCH, ProjectBindRepositoryRefusal.MANIFEST_PROJECT_MISMATCH, "the checkout's manifest declares another project", {
      identity,
      declaredProjectId: typeof declared["projectId"] === "string" ? declared["projectId"] : null,
    });
  }
  const repositories = declared["repositories"];
  const primaries = Array.isArray(repositories) ? repositories.filter((entry) => isPlainRecord(entry) && entry["role"] === "primary") as Record<string, unknown>[] : [];
  if (primaries.length !== 1 || primaries[0]!["remote"] !== identity) {
    return refuse(ReasonCode.REPOSITORY_IDENTITY_MISMATCH, ProjectBindRepositoryRefusal.MANIFEST_REMOTE_MISMATCH, "the checkout's manifest does not name its origin as the one primary remote", {
      identity,
      declaredPrimaryRemotes: primaries.map((entry) => (typeof entry["remote"] === "string" ? entry["remote"] : null)),
    });
  }
  return allow(ReasonCode.OK, { root, identity });
};

const requiredOperatorString = (
  params: Record<string, unknown>,
  name: string,
): Decision<string> => {
  const value = params[name];
  return typeof value === "string" && value.length > 0
    ? allow(ReasonCode.OK, value)
    : invalidOperatorParam(name, value);
};

const requiredOperatorInteger = (
  params: Record<string, unknown>,
  name: string,
  minimum: number,
): Decision<number> => {
  const value = params[name];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
    ? allow(ReasonCode.OK, value)
    : invalidOperatorParam(name, value);
};

/**
 * A non-empty list of observation ids, over the wire.
 *
 * Non-empty because an adjudication that cites nothing is the assertion this vocabulary exists to
 * refuse; the coordinator rejects it too, and refusing here tells the operator which parameter was
 * wrong rather than which invariant they tripped.
 */
const requiredOperatorIntegerList = (
  params: Record<string, unknown>,
  name: string,
): Decision<number[]> => {
  const value = params[name];
  if (!Array.isArray(value) || value.length === 0) return invalidOperatorParam(name, value);
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 1) {
      return invalidOperatorParam(name, entry);
    }
    out.push(entry);
  }
  return allow(ReasonCode.OK, out);
};

const operatorStringRecord = (value: unknown): Decision<Record<string, string>> => {
  if (!isPlainRecord(value)) return invalidOperatorParam("parameters", value);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return invalidOperatorParam(`parameters.${key}`, entry);
    result[key] = entry;
  }
  return allow(ReasonCode.OK, result);
};

const invalidOperatorParam = (name: string, value: unknown): Decision<never> =>
  deny(ReasonCode.INVALID_ARGUMENT, `operator parameter '${name}' is invalid`, {
    parameter: name,
    receivedType: value === null ? "null" : typeof value,
  });

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

const safeErrorMessage = (err: unknown): string => {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/[\r\n\t]/g, " ").slice(0, 500);
};
