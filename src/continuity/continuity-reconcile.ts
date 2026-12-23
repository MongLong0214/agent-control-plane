import type { ControlPlane } from "../app/control-plane.ts";
import { plannedFromBrief } from "../bootstrap/bootstrap-brief-run.ts";
import { retryDeferredNotices } from "../ceo/ceo-incident-notices.ts";
import { routeOwnerlessStalls } from "../ceo/ownerless-stalls.ts";
import { readProcessStartToken } from "../core/process-argv.ts";
import { lstartSecondStartMs, nativeStartIsInLstartSecond } from "../core/process-identity.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { probeSessionLiveness } from "../session/session-liveness.ts";
import { Role, type RoleBinding, RunState, SessionLifecycle } from "../domain/types.ts";
import { isAdoptedCanonicalRuntime } from "../registry/canonical-self-claim.ts";
import {
  CONTINUITY_PAUSE_INCOMPLETE_FAILOVER_REASON,
  CONTINUITY_PAUSE_OWNER_FIELDS,
  CONTINUITY_PAUSE_RUNTIME_LOST_REASON,
} from "../run/run-engine.ts";
import { ProvisionedSessionRuntime } from "../runtime/provisioned-session-runtime.ts";
import type { SessionRecord } from "../session/session-registry.ts";
import {
  CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON,
  CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON,
  CONTINUITY_RUNTIME_LOST_REVOCATION_REASON,
  type RequiredRole,
  type RoleCoveragePlan,
  coverageRevocationReason,
} from "./continuity-kernel.ts";

/** #1449 — the daemon's continuity reconciliation: one pass over a fresh coverage plan, over the composition root. */

/** A start recorded in the kernel's own form rather than as `ps` lstart text. */
const NATIVE_START_TOKEN = /^(?:darwin-tv|linux-clk):/;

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

/** One continuity reconciliation pass (`Daemon.reconcileContinuity` guards re-entry and refreshes the doctor). */
export const runContinuityReconciliation = async (cp: ControlPlane, reason: string): Promise<ContinuityReconcileReport> => {
  const plan = await cp.continuity.evaluate(`daemon continuity reconciliation: ${reason}`);
  const reassigned: ContinuityReconcileReport["reassigned"] = [];
  const pausedRuns: ContinuityReconcileReport["pausedRuns"] = [];
  const unresolved: ContinuityReconcileReport["unresolved"] = [];
  // S-HOLD — the bindings this pass found covering their role, for the hold release after the loop.
  const covered: RoleBinding[] = [];

  for (const required of plan.requiredRoles) {
    const current = cp.bindings.active(required.roleKey);
    // An unbound role is deliberately not auto-created here. In particular, a fresh
    // CEO needs the one-time possession-proven bootstrap path; continuity is allowed
    // to replace an existing authority, not forge generation 1 for an absent one.
    if (!current) continue;

    // #246 C1b — a provisioned session holds its authority through a credential only this
    // daemon's memory carries. One this daemon does not hold (a restart dropped it) can run no
    // turn and authenticate nothing, however healthy its provider is: its run is paused and
    // its binding revoked as owed, and the restore pass recovers the same session with a
    // rotated credential. Its row is left READY; nothing about the conversation is lost.
    if (ProvisionedSessionRuntime.drives(required.role)) {
      // The owner of a run ACP planned from the CEO's brief never runs a turn: it needs no credential, and
      // pausing and recovering it would wake one. It keeps its binding, so its candidate stays confirmable.
      if (required.role === Role.BOOTSTRAP_CTO && current.runId !== null && plannedFromBrief(cp.db, current.runId)) continue;
      if (!cp.sessionRuntime.holds(current.sessionId)) {
        pausedRuns.push(...pauseAffectedRuns(cp, required, CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON));
        // A run held for a revision or a human keeps that hold, and its owner is recovered all
        // the same (review ACP-C1B-03); `revokePausedBinding`'s BLOCKED-only exception would
        // leave the binding with no credential behind it and nothing to recover.
        revokePausedBinding(cp, required, CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON, { allowHeldRuns: true });
        continue;
      }
    }

    const assignment = plan.assignments.find((candidate) => candidate.roleKey === required.roleKey);
    const session = cp.sessions.get(current.sessionId);
    // The role's question, not the provider's. This check holds `required.role` and was asking
    // `current(provider)` anyway — and since #917 that row is not written again for a provider
    // with role-scoped adapters, so the two readings of one provider can disagree at the same
    // instant: `computeCoveragePlan` reads `currentForRole` and can say FULL_COVERAGE while this
    // line reads a row nothing has touched. `continuity-kernel.ts` already composes them this
    // way; the fallback keeps every provider without role-scoped adapters answering exactly as
    // before.
    const currentCapacity = session
      ? cp.capacity.currentForRole(session.provider, required.role) ??
        cp.capacity.current(session.provider)
      : null;
    // Quota/coverage readings are advisory. A live holder keeps its role and gets the
    // next attempt; only loss of the session drives replacement or recovery.
    // #1445 (R1) — a canonical PRIMARY_CTO is one conversation, and nothing restores it after a
    // revocation, so only its own process proven DEAD (#1448's probe) loses it the role here. A quota
    // reading never does, and neither does the provider's runtime probe (UNAVAILABLE): that runs the
    // provider's binary and says nothing about this process. An unpinnable start token is not DEAD.
    const canonical = required.role === Role.PRIMARY_CTO &&
      isAdoptedCanonicalRuntime(cp.db, current.sessionId, current.assignmentId);
    const currentStillCovered = session?.lifecycle === SessionLifecycle.READY &&
      (canonical || currentCapacity?.runtimeHealth !== "UNAVAILABLE") &&
      (currentCapacity?.runtimeHealth === "HEALTHY" || session.osPid === null || incumbentIsLive(cp, session) ||
        (canonical && probeSessionLiveness(session.osPid, session.osProcessStartedAt) !== "DEAD"));
    // A new plan may prefer a recovered provider over an already healthy fallback.
    // That is restoration, not failure, and §15.8 keeps the acting owner in place
    // until the explicit non-preemptive restore path can safely move it.
    if (currentStillCovered) {
      releaseCoverageHold(cp, required.roleKey, current.bindingGeneration, "the incumbent's provider covers the role again");
      releaseContinuityReviewHolds(cp, current);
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
          cp.capacity.hasExhaustedQuotaFor(currentCapacity, required.capability),
      });
      pausedRuns.push(...pauseAffectedRuns(cp, required, coverageReason));
      revokePausedBinding(cp, required, coverageReason);
      continue;
    }
    releaseCoverageHold(cp, required.roleKey, current.bindingGeneration, "the coverage plan can staff the role again");

    const failedOver = await cp.continuity.failover(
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
      if (!sameHolder(cp, cp.bindings.active(required.roleKey), current)) {
        recordSupersededFailover(cp, required.roleKey, current, failedOver.reasonCode);
        continue;
      }
      unresolved.push({ roleKey: required.roleKey, reasonCode: failedOver.reasonCode });
      pausedRuns.push(...pauseAffectedRuns(cp, required, CONTINUITY_PAUSE_RUNTIME_LOST_REASON));
      const revoked = revokePausedBinding(cp, required, CONTINUITY_RUNTIME_LOST_REVOCATION_REASON, {
        evidence: { failoverRefusal: failedOver.reasonCode },
        expected: current,
      });
      if (revoked === "SUPERSEDED") recordSupersededFailover(cp, required.roleKey, current, failedOver.reasonCode);
      continue;
    }

    const active = cp.bindings.active(required.roleKey);
    const replacement = active ? cp.sessions.get(active.sessionId) : null;
    // `failover` promises an atomic switch, but verify the exact durable endpoint
    // before reporting success. A route that was only planned is never coverage.
    // A binding newer than the one the failover reported came after it, and is not this attempt's to
    // revoke: the generation only grows, so the comparison names it.
    if (active && active.bindingGeneration > failedOver.value.generation) {
      recordSupersededFailover(cp, required.roleKey, current, ReasonCode.BINDING_GENERATION_STALE);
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
      pausedRuns.push(...pauseAffectedRuns(cp, required, CONTINUITY_PAUSE_INCOMPLETE_FAILOVER_REASON));
      revokePausedBinding(cp, required, CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON);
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
    ...plan.restorationPending.filter((roleKey) => !cp.continuity.restorationNeedRecorded(roleKey)),
    ...plan.assignments
      .filter((assignment) =>
        assignment.reason === "preferred" && cp.bindings.active(assignment.roleKey)?.mode === "FALLBACK",
      )
      .map((assignment) => assignment.roleKey),
  ];
  const restorationNeeded = restorationCandidates.length > 0;
  // An unresolved role withholds the restoration pass, which may move an acting owner. It does
  // not withhold the record of a role waiting on a claim: that record moves nobody, and a sensor
  // failing on another provider says nothing about whether this role can be staffed (#954).
  const restoration = restorationNeeded && unresolved.length === 0
    ? await cp.continuity.restore()
    : { restored: [], deferred: cp.continuity.recordClaimNeeds() };
  // S-HOLD — after every revocation and restoration of this pass, so the run engine reads the owner
  // and the held role as the pass leaves them.
  const continuityHolds = releaseContinuityHolds(cp, covered);
  // After the holds, which keep their own runs: every other live run a covered canonical CTO's lost
  // generation still owns follows it.
  const predecessorRuns = takeOverLostPredecessorRuns(cp, covered);

  cp.audit.record({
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
};

/**
 * A partial plan may not leave work running under an uncovered generation. The state
 * machine has an explicit pause for active work and an explicit human wait for a
 * candidate already awaiting CEO review; queued work has not acquired the dead role.
 */
const pauseAffectedRuns = (cp: ControlPlane, required: RequiredRole, reason: string): ContinuityReconcileReport["pausedRuns"] => {
  const affected = required.role === "CEO"
    ? cp.runs.list()
    : required.runId
      ? [cp.runs.get(required.runId)].filter((run): run is NonNullable<typeof run> => Boolean(run))
      : required.projectId
        ? cp.runs.list({ projectId: required.projectId })
        : [];
  const paused: ContinuityReconcileReport["pausedRuns"] = [];
  for (const run of affected) {
    if (run.state === RunState.ACTIVE) {
      // Recorded as continuity's own hold (#246 C1b): a bootstrap CTO's recovery resumes only this.
      const blocked = cp.runs.pauseForContinuity(run.runId, required.roleKey, reason, {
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
      const waiting = cp.runs.transition(run.runId, RunState.AWAITING_HUMAN, reason, {
        roleKey: required.roleKey,
        continuityAction: "PAUSE_NEW_WORK",
        continuityHold: required.roleKey,
        candidateSnapshotDigest: cp.runs.currentCandidate(run.runId),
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
};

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
const releaseContinuityReviewHolds = (cp: ControlPlane, binding: RoleBinding): void => {
  for (const run of cp.runs.list({ state: RunState.AWAITING_HUMAN })) {
    if (run.ownerRoleKey === binding.roleKey) cp.runs.releaseContinuityReviewHold(run.runId, binding);
    else cp.runs.releaseHeldRoleReviewHold(run.runId, binding);
  }
};

/**
 * S-HOLD — continuity's own BLOCKED hold on a run, for a role this pass found covered again by its
 * incumbent (`covered`), is handed back. The run engine decides each run inside its own transaction
 * (`RunEngine.releaseContinuityHold`): the hold must be continuity's, the owner pin unchanged and
 * still its PRIMARY_CTO's READY binding, and nothing moved under it; anything else is kept, and why is
 * recorded in this pass's CONTINUITY_RECONCILED. Nothing is dispatched here: a released STANDARD_WORK
 * run is advanced, or not, by the existing continuation wake (#1158) and its once-marker.
 */
const releaseContinuityHolds = (cp: ControlPlane, covered: readonly RoleBinding[]): ContinuityHoldReleaseReport => {
  const report: ContinuityHoldReleaseReport = { released: [], kept: [] };
  if (covered.length === 0) return report;
  for (const run of cp.runs.list({ state: RunState.BLOCKED })) {
    const held = covered.find((binding) => binding.roleKey === run.continuityHoldRoleKey);
    if (!held) continue;
    const released = cp.runs.releaseContinuityHold(run.runId, held);
    if (released.allowed && released.value.released) report.released.push(run.runId);
    else report.kept.push({ runId: run.runId, why: released.allowed ? released.value.kept ?? "" : released.reasonCode });
  }
  return report;
};

/**
 * A dead canonical CTO's run that continuity did not hold (BLOCKED for a CEO decision when the runtime
 * was lost, so not paused) keeps the generation continuity revoked as its owner, and the same
 * conversation's next self-claim, with no ACTIVE predecessor, takes nothing over. Each binding this pass
 * found covering its role is handed such runs here (`RunEngine.takeOverLostPredecessorRuns` decides each,
 * in one transaction, and only a canonical PRIMARY_CTO's chain qualifies), at every pass, so a run
 * resolved after the claim follows too.
 */
const takeOverLostPredecessorRuns = (cp: ControlPlane, covered: readonly RoleBinding[]): PredecessorRunTakeoverReport => {
  const report: PredecessorRunTakeoverReport = { takenOver: [], kept: [], refused: [] };
  for (const binding of covered) {
    const handed = cp.runs.takeOverLostPredecessorRuns(binding);
    if (!handed.allowed) {
      report.refused.push({ roleKey: binding.roleKey, reasonCode: handed.reasonCode });
      continue;
    }
    report.takenOver.push(...handed.value.takenOver);
    report.kept.push(...handed.value.kept);
  }
  return report;
};

/** Check the recorded process identity directly, independently of quota readings. */
const incumbentIsLive = (cp: ControlPlane, session: SessionRecord | null): boolean => {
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
  const pinned = cp.sessions.pinnedNativeStart(session.sessionId);
  if (pinned !== null) return pinned === live;
  const recordedSecond = lstartSecondStartMs(session.osProcessStartedAt);
  if (recordedSecond === null) return false;
  if (Date.parse(session.createdAt) < recordedSecond + 1000) return false;
  cp.sessions.pinNativeStart(session.sessionId, live);
  return true;
};

/**
 * #954 — when the open hold on this role's generation began, or null if there is none. The ledger
 * is the only record of it, so the answer is the same before and after a daemon restart.
 */
const openCoverageHoldAt = (cp: ControlPlane, roleKey: string, generation: number): string | null => {
  return cp.db.get<{ at: string }>(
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
};

/** #954 — a held role whose coverage returned keeps its binding; the ledger says so once. */
const releaseCoverageHold = (cp: ControlPlane, roleKey: string, generation: number, reason: string): void => {
  const heldAt = openCoverageHoldAt(cp, roleKey, generation);
  if (heldAt === null) return;
  cp.audit.record({
    kind: "CONTINUITY_REVOCATION_WITHDRAWN",
    roleKey,
    evidence: { generation, heldMs: Date.parse(cp.clock.nowIso()) - Date.parse(heldAt), reason },
  });
};

/** The same holder: no binding on both sides, or the same assignment at the same generation on the same runtime. */
const sameHolder = (cp: ControlPlane, now: RoleBinding | null, then: RoleBinding): boolean => {
  return now !== null &&
    now.assignmentId === then.assignmentId &&
    now.bindingGeneration === then.bindingGeneration &&
    now.sessionId === then.sessionId &&
    now.sessionIncarnation === then.sessionIncarnation;
};

/**
 * A failover whose result no longer describes the role's holder: another binding took the role while
 * it was awaited. Nothing was paused or revoked for it; the ledger says so once per attempt.
 */
const recordSupersededFailover = (cp: ControlPlane, roleKey: string, attempted: RoleBinding, failoverRefusal: string): void => {
  cp.audit.record({
    kind: "CONTINUITY_FAILOVER_SUPERSEDED",
    roleKey,
    sessionId: attempted.sessionId,
    evidence: {
      generation: attempted.bindingGeneration,
      currentGeneration: cp.bindings.active(roleKey)?.bindingGeneration ?? null,
      failoverRefusal,
    },
  });
};

/**
 * Once affected work is paused, revoke the dead endpoint so an old generation cannot
 * resume it through a late message. BindingRegistry fences queued/in-flight outbox rows
 * in the same transaction; blocked runs are the documented revocation exception.
 */
const revokePausedBinding = (
  cp: ControlPlane,
  required: RequiredRole,
  reason: string,
  options: {
    allowHeldRuns?: boolean;
    evidence?: Readonly<Record<string, string>>;
    /** Revoke only this exact binding, checked in the revocation's transaction; another holder is left. */
    expected?: RoleBinding;
  } = {},
): "SUPERSEDED" | null => {
  const current = cp.bindings.active(required.roleKey);
  if (!current) return null;
  const revoked = cp.bindings.revoke(required.roleKey, reason, {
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
    cp.audit.record({
      kind: "CONTINUITY_REVOKE_DEFERRED",
      roleKey: required.roleKey,
      sessionId: current.sessionId,
      reasonCode: revoked.reasonCode,
      evidence: { ...options.evidence, reason, generation: current.bindingGeneration },
    });
  }
  return null;
};

/** #1189 — the ownerless stalls this daemon detects, and the CEO notices deferred while their facts were kept. */
export const routeCeoIncidents = (cp: ControlPlane): void => {
  routeOwnerlessStalls(cp);
  retryDeferredNotices(cp);
};
