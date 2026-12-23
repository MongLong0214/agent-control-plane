import type { ControlPlane } from "../app/control-plane.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { ArtifactKind, Role, type RunRow, RunState, SessionLifecycle } from "../domain/types.ts";
import {
  BOOTSTRAP_PLAN_RECOVERY_WAKE,
  BOOTSTRAP_RESULT_RECOVERY_WAKE,
  planRecoveryTriggerId,
  planRecoveryTriggerKind,
  resultRecoveryTriggerId,
  resultRecoveryTriggerKind,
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
  }>;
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
    if (!bootstrapResultOwnerStands(cp, runId, owner, planDigest)) continue;
    if (
      !runtime.holds(owner.sessionId) ||
      !runtime.attachedToDaemon() ||
      runtime.turnInProgress(owner.sessionId)
    ) {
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
