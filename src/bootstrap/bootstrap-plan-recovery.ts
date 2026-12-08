import type { ControlPlane } from "../app/control-plane.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { OWNERLESS_STALL_OWED } from "../doctor/watchdog.ts";
import { TERMINAL_RUN_STATES } from "../domain/run-state.ts";
import { ArtifactKind, Role, type RunRow, RunState, SessionLifecycle } from "../domain/types.ts";
import { BOOTSTRAP_PLAN_TASKS } from "../run/task-graph.ts";
import {
  BOOTSTRAP_PLAN_RECOVERY_WAKE,
  BOOTSTRAP_RESULT_RECOVERY_WAKE,
  BOOTSTRAP_REVIEW_RETRY_WAKE,
  SESSION_WAKE_TRIGGER_COMPLETED,
  planRecoveryTriggerId,
  planRecoveryTriggerKind,
  resultRecoveryTriggerId,
  resultRecoveryTriggerKind,
  reviewRetryTriggerId,
  reviewRetryTriggerKind,
} from "../runtime/provisioned-session-runtime.ts";
import { isProjectlessBootstrap } from "./bootstrap-plan.ts";

/** #1449 — the daemon's bootstrap PLAN and result recovery passes, over the composition root. */

/** The owners one bootstrap PLAN recovery pass woke (`wakeBootstrapPlanRecovery`). */
export interface BootstrapPlanRecoveryReport {
  woken: Array<{ runId: string; roleKey: string; bindingGeneration: number; messageId: string }>;
}

/** The owners one bootstrap result recovery pass woke (`wakeBootstrapResultRecovery`). */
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
 * What moves a bootstrap run's trail on after a candidate's freeze, so that a legacy UNAVAILABLE row
 * after it can no longer be linked to that candidate (`legacyUnavailableFreeze`).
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
export const wakeBootstrapPlanRecovery = (cp: ControlPlane): BootstrapPlanRecoveryReport => {
  const woken: BootstrapPlanRecoveryReport["woken"] = [];
  const runtime = cp.sessionRuntime;
  const candidates = cp.db.all<{ run_id: string }>(
    `SELECT run_id FROM runs
      WHERE state = 'ACTIVE' AND kind = 'PROJECT_BOOTSTRAP' AND project_id IS NULL
      ORDER BY created_at, run_id`,
  );
  for (const { run_id: runId } of candidates) {
    const run = cp.runs.get(runId);
    if (!run?.ownerRoleKey || !run.ownerSessionId || !run.ownerSessionIncarnation || run.ownerBindingGeneration === null) continue;
    const owner = {
      roleKey: run.ownerRoleKey,
      sessionId: run.ownerSessionId,
      sessionIncarnation: run.ownerSessionIncarnation,
      bindingGeneration: run.ownerBindingGeneration,
    };
    if (!bootstrapPlanOwnerStands(cp, runId, owner)) continue;
    if (
      !runtime.drivesSession(owner.sessionId, Role.BOOTSTRAP_CTO) ||
      !runtime.holds(owner.sessionId) ||
      !runtime.attachedToDaemon() ||
      runtime.turnInProgress(owner.sessionId)
    ) {
      continue;
    }
    const dispatch = cp.db.get<{ message_id: string; status: string }>(
      `SELECT message_id, status FROM outbox
        WHERE run_id = ? AND kind = 'RUN_DISPATCH' AND binding_generation = ? AND target_session_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1`,
      [runId, owner.bindingGeneration, owner.sessionId],
    );
    if (dispatch?.status !== "ACKED") continue;
    const tuple = { runId, bindingGeneration: owner.bindingGeneration, messageId: dispatch.message_id };
    const alreadyWoken = cp.db.get<{ n: number }>(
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
      stillAdmissible: () => bootstrapPlanOwnerStands(cp, runId, owner),
    }]);
    if (!woke.allowed) continue;
    cp.audit.record({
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
};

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
 *   (`bootstrapResultSubmitted`);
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
 * The same pass also makes the review retry (`bootstrapReviewRetry`): a result submitted for the
 * current PLAN whose candidate's latest review ended unavailable wakes the owner once per (run,
 * candidate) to submit that result again, under the same runtime
 * conditions, marked by a `BOOTSTRAP_REVIEW_RETRY_WAKE` audit event. A failed/refused turn or a
 * restart or owner-generation recovery after admission re-presents that exact trigger; only its durable
 * `SESSION_WAKE_TRIGGER_COMPLETED` settlement spends the retry. If the review is still unavailable
 * after that completed turn, the run fails explicitly instead of waiting for a person.
 */
export const wakeBootstrapResultRecovery = (cp: ControlPlane): BootstrapResultRecoveryReport => {
  const woken: BootstrapResultRecoveryReport["woken"] = [];
  const runtime = cp.sessionRuntime;
  const candidates = cp.db.all<{ run_id: string }>(
    `SELECT run_id FROM runs
      WHERE state = 'ACTIVE' AND kind = 'PROJECT_BOOTSTRAP' AND project_id IS NULL
      ORDER BY created_at, run_id`,
  );
  for (const { run_id: runId } of candidates) {
    const run = cp.runs.get(runId);
    if (!run?.ownerRoleKey || !run.ownerSessionId || !run.ownerSessionIncarnation || run.ownerBindingGeneration === null) continue;
    const plan = cp.artifacts.latest(runId, ArtifactKind.PLAN);
    if (plan === null) continue;
    const planDigest = plan.digest;
    const owner = {
      roleKey: run.ownerRoleKey,
      sessionId: run.ownerSessionId,
      sessionIncarnation: run.ownerSessionIncarnation,
      bindingGeneration: run.ownerBindingGeneration,
    };
    const resultStage = bootstrapResultOwnerStands(cp, runId, owner, planDigest);
    const retry = resultStage ? null : bootstrapReviewRetry(cp, runId, owner, planDigest);
    if (!resultStage && retry === null) continue;
    if (retry !== null) {
      const retryWake = cp.db.get<{ trigger_id: unknown; binding_generation: unknown }>(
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
        const completed = cp.db.get<{ n: number }>(
          `SELECT 1 AS n FROM audit_events
            WHERE kind = ? AND json_extract(evidence_json, '$.triggerId') = ?
            LIMIT 1`,
          [SESSION_WAKE_TRIGGER_COMPLETED, retryWake.trigger_id],
        );
        if (completed) {
          // The exact admitted retry turn completed, but the candidate's latest review is still
          // unavailable. Its finite review-recovery budget is spent; do not create a human wait.
          cp.runs.transition(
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
          stillAdmissible: () => bootstrapReviewRetry(cp, runId, owner, planDigest) !== null,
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
          bootstrapReviewRetry(cp, runId, owner, planDigest)?.unavailableEventId === retry.unavailableEventId,
      }]);
      if (!woke.allowed) continue;
      cp.audit.record({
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
    const alreadyWoken = cp.db.get<{ n: number }>(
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
      stillAdmissible: () => bootstrapResultOwnerStands(cp, runId, owner, planDigest),
    }]);
    if (!woke.allowed) continue;
    cp.audit.record({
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
};

/**
 * Whether `owner` is still the one a bootstrap result recovery is for: the run is ACTIVE and a
 * project-less PROJECT_BOOTSTRAP whose latest PLAN is `planDigest`, no result was submitted for it,
 * and `owner` is exactly its owner (`bootstrapOwnerExact`).
 */
const bootstrapResultOwnerStands = (
  cp: ControlPlane,
  runId: string,
  owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  planDigest: string,
): boolean => {
  const run = cp.runs.get(runId);
  if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return false;
  if (cp.artifacts.latest(runId, ArtifactKind.PLAN)?.digest !== planDigest) return false;
  if (bootstrapResultSubmitted(cp, runId, planDigest)) return false;
  return bootstrapOwnerExact(cp, run, owner);
};

/**
 * Whether a result was submitted for the run's PLAN `planDigest`, read from the candidate pipeline's
 * own records: a RUNNING attempt is a submission under way (its freeze, verification or blind
 * review), and the run's current candidate is the one its last freeze produced, which names the
 * PLAN it was frozen from. A candidate frozen from an earlier PLAN is no result for this one. A
 * submission refused before its freeze (an unsettled task) leaves only a released attempt and no
 * candidate, so it is no result either. A current candidate the sweep cannot read counts as one.
 */
const bootstrapResultSubmitted = (cp: ControlPlane, runId: string, planDigest: string): boolean => {
  const running = cp.db.get<{ n: number }>(
    `SELECT 1 AS n FROM candidate_pipeline_attempts WHERE run_id = ? AND state = 'RUNNING' LIMIT 1`,
    [runId],
  );
  if (running) return true;
  const candidate = cp.runs.currentCandidate(runId);
  if (candidate === null) return false;
  const snapshot = cp.artifacts.latestForSnapshot<{ bootstrapPlan?: { planDigest?: unknown } }>(
    runId,
    ArtifactKind.CANDIDATE_SNAPSHOT,
    candidate,
  );
  const frozenFrom = snapshot?.content.bootstrapPlan?.planDigest;
  return typeof frozenFrom !== "string" || frozenFrom === planDigest;
};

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
 *   a legacy one with no candidate digest that audit order links to it (`legacyUnavailableFreeze`,
 *   whose freeze is then answered too); or (#1344) it is ACP's release of a submission's attempt (its
 *   release record, `OWNERLESS_STALL_OWED`, for its deadline or its daemon's restart) after that
 *   candidate's latest freeze: an interrupted review records no outcome, and the released attempt's
 *   result was not applied, so submitting it again is the same retry. The release's event stands for
 *   the unavailable review's, and its attempt is answered too;
 * - `owner` is exactly the run's owner (`bootstrapOwnerExact`).
 *
 * The sweep also asks the once-marker; the wake's `stillAdmissible` asks only this.
 */
const bootstrapReviewRetry = (
  cp: ControlPlane,
  runId: string,
  owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  planDigest: string,
): { candidateSnapshotDigest: string; unavailableEventId: number; candidateFrozenEventId?: number; releasedAttemptId?: string } | null => {
  const run = cp.runs.get(runId);
  if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return null;
  if (cp.artifacts.latest(runId, ArtifactKind.PLAN)?.digest !== planDigest) return null;
  const running = cp.db.get<{ n: number }>(
    `SELECT 1 AS n FROM candidate_pipeline_attempts WHERE run_id = ? AND state = 'RUNNING' LIMIT 1`,
    [runId],
  );
  if (running) return null;
  const candidate = cp.runs.currentCandidate(runId);
  if (candidate === null) return null;
  const snapshot = cp.artifacts.latestForSnapshot<{ bootstrapPlan?: { planDigest?: unknown } }>(
    runId,
    ArtifactKind.CANDIDATE_SNAPSHOT,
    candidate,
  );
  if (snapshot?.content.bootstrapPlan?.planDigest !== planDigest) return null;
  const latest = cp.db.get<{ event_id: number; kind: string; candidate: unknown; released: unknown }>(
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
    const frozen = cp.db.get<{ event_id: number | null }>(
      `SELECT MAX(event_id) AS event_id FROM audit_events
        WHERE run_id = ? AND kind = 'CANDIDATE_FROZEN' AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?`,
      [runId, candidate],
    );
    if (frozen?.event_id == null || frozen.event_id > latest.event_id) return null;
    if (!bootstrapOwnerExact(cp, run, owner)) return null;
    return { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id, releasedAttemptId: latest.released };
  }
  if (!latest || latest.kind !== "BLIND_REVIEW_UNAVAILABLE") return null;
  const linkedFreeze = latest.candidate === candidate ? null : legacyUnavailableFreeze(cp, runId, candidate, latest.event_id);
  if (latest.candidate !== candidate && linkedFreeze === null) return null;
  if (!bootstrapOwnerExact(cp, run, owner)) return null;
  return linkedFreeze === null
    ? { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id }
    : { candidateSnapshotDigest: candidate, unavailableEventId: latest.event_id, candidateFrozenEventId: linkedFreeze };
};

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
const legacyUnavailableFreeze = (cp: ControlPlane, runId: string, candidate: string, unavailableEventId: number): number | null => {
  const legacy = cp.db.get<{ n: number }>(
    `SELECT 1 AS n FROM audit_events
      WHERE event_id = ? AND run_id = ? AND kind = 'BLIND_REVIEW_UNAVAILABLE'
        AND json_type(evidence_json, '$.candidateSnapshotDigest') IS NULL
        AND json_extract(evidence_json, '$.auditEvidenceRejected') = 1`,
    [unavailableEventId, runId],
  );
  if (!legacy) return null;
  const freeze = cp.db.get<{ event_id: number; at: string; candidate: unknown }>(
    `SELECT event_id, at, json_extract(evidence_json, '$.candidateSnapshotDigest') AS candidate
       FROM audit_events
      WHERE run_id = ? AND kind = 'CANDIDATE_FROZEN' AND event_id < ?
      ORDER BY event_id DESC
      LIMIT 1`,
    [runId, unavailableEventId],
  );
  if (!freeze || freeze.candidate !== candidate) return null;
  const movedOn = cp.db.get<{ n: number }>(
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
  const reviews = cp.db.get<{ stored: number; late: number }>(
    `SELECT COUNT(*) AS stored, COALESCE(SUM(created_at > ?), 0) AS late FROM run_artifacts
      WHERE run_id = ? AND kind = 'BLIND_REVIEW' AND candidate_snapshot_digest = ?`,
    [freeze.at, runId, candidate],
  );
  if (!reviews || reviews.late > 0) return null;
  if (reviews.stored === 0) return freeze.event_id;
  const placed = cp.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM audit_events
      WHERE run_id = ? AND kind = 'BLIND_REVIEW_COMPLETED' AND event_id < ?
        AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?`,
    [runId, freeze.event_id, candidate],
  );
  return (placed?.n ?? 0) >= reviews.stored ? freeze.event_id : null;
};

/**
 * Whether `owner` is still the one a bootstrap PLAN recovery is for: the run is ACTIVE and a
 * project-less PROJECT_BOOTSTRAP with no PLAN artifact, pinned to exactly that owner; the role's
 * ACTIVE binding is exactly that owner (role key, session, incarnation, generation) and
 * `assertOwner` still allows it; and its session is READY. The sweep asks it before it wakes, and
 * the wake's trigger asks it again at the runtime's final check before the provider call.
 */
const bootstrapPlanOwnerStands = (
  cp: ControlPlane,
  runId: string,
  owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
): boolean => {
  const run = cp.runs.get(runId);
  if (!run || run.state !== RunState.ACTIVE || !isProjectlessBootstrap(run)) return false;
  if (cp.artifacts.latest(runId, ArtifactKind.PLAN) !== null) return false;
  return bootstrapOwnerExact(cp, run, owner);
};

/**
 * Whether `owner` is exactly the bootstrap run's owner: the run is pinned to it, the role's ACTIVE
 * binding is it (role key, session, incarnation, generation), `assertOwner` still allows it, and
 * its session is READY. Both recovery stages ask it.
 */
const bootstrapOwnerExact = (
  cp: ControlPlane,
  run: RunRow,
  owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
): boolean => {
  return pinnedOwnerExact(cp, run, owner, Role.BOOTSTRAP_CTO);
};

/**
 * Whether `owner` is exactly the run's owner holding `role`: the run is pinned to it, the role's
 * ACTIVE binding is it (role key, session, incarnation, generation), `assertOwner` still allows
 * it, and its session is READY.
 */
const pinnedOwnerExact = (
  cp: ControlPlane,
  run: RunRow,
  owner: { roleKey: string; sessionId: string; sessionIncarnation: string; bindingGeneration: number },
  role: Role,
): boolean => {
  const runId = run.runId;
  if (
    run.ownerRoleKey !== owner.roleKey ||
    run.ownerSessionId !== owner.sessionId ||
    run.ownerSessionIncarnation !== owner.sessionIncarnation ||
    run.ownerBindingGeneration !== owner.bindingGeneration
  ) {
    return false;
  }
  const binding = cp.bindings.active(owner.roleKey);
  if (
    !binding ||
    binding.role !== role ||
    binding.sessionId !== owner.sessionId ||
    binding.sessionIncarnation !== owner.sessionIncarnation ||
    binding.bindingGeneration !== owner.bindingGeneration
  ) {
    return false;
  }
  if (!cp.runs.assertOwner(runId, owner.sessionId, owner.bindingGeneration).allowed) return false;
  return cp.sessions.get(owner.sessionId)?.lifecycle === SessionLifecycle.READY;
};
