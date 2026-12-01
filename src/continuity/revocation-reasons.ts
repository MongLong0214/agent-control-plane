import { isReasonCode } from "../core/reason-codes.ts";

// The revocation reasons and their reader, apart from the continuity kernel so a module the outbox imports can ask
// whether a revocation was a runtime loss without importing the kernel (which imports the outbox).

/**
 * The revocation reasons continuity writes when it could not put a provider behind a bound role
 * (`Daemon.reconcileContinuity`, through `revokePausedBinding`).
 *
 * Declared here because this module reads them back: `assignments.revoked_reason` is the only
 * durable thing that tells a revocation continuity performed from an operator release, and the
 * difference decides whether the role is still owed a binding. The literal text is load-bearing —
 * every past revocation on a live deployment already carries it in `assignments` and in
 * `BINDING_REVOKED` — so it is shared between the writer and this reader rather than spelled twice.
 */
export const CONTINUITY_COVERAGE_REVOCATION_REASON = "coverage plan cannot staff the bound role";

/**
 * #1106 — the same revocation, split by what the daemon measured when it wrote it. Before the split
 * every coverage revocation carried the one literal above, so a role revoked because its quota
 * window ran out and one revoked because its runtime stopped answering read the same, and nothing
 * could tell the first from the second. #1445 — nothing restores either automatically any more; a
 * canonical CTO comes back through its own claim. The literal above stays the reason for a revocation
 * the daemon cannot classify, and every row written before the split keeps it.
 */
export const CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON = `${CONTINUITY_COVERAGE_REVOCATION_REASON}: capacity exhausted`;

/** #1106 — the runtime itself was measured UNAVAILABLE (or its session is no longer READY). */
export const CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON = `${CONTINUITY_COVERAGE_REVOCATION_REASON}: runtime unavailable`;

/** #1106 — both at once. */
export const CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON =
  `${CONTINUITY_COVERAGE_REVOCATION_REASON}: capacity exhausted and runtime unavailable`;

/**
 * #1106 — which coverage reason the daemon writes for what it measured at the revocation. Capacity
 * counts only as an exhausted window on a reading whose sensor was HEALTHY; a revocation that is
 * neither capacity nor a lost runtime keeps the unclassified literal.
 */
export const coverageRevocationReason = (measured: { runtimeLost: boolean; quotaExhausted: boolean }): string => {
  if (measured.runtimeLost && measured.quotaExhausted) return CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON;
  if (measured.runtimeLost) return CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON;
  if (measured.quotaExhausted) return CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON;
  return CONTINUITY_COVERAGE_REVOCATION_REASON;
};

/** A planned failover that returned without leaving the ready binding it promised. */
export const CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON =
  "continuity failover did not leave a ready planned binding";

/**
 * The prefix of the third such reason, whose tail is the refused failover's reason code. No longer
 * written: a refused failover is recorded as the runtime loss below. Kept for the rows that carry it.
 */
export const CONTINUITY_FAILOVER_REFUSED_REASON_PREFIX = "continuity failover refused: ";

/**
 * A bound role lost its runtime (its session is gone or no longer READY, its runtime was measured
 * UNAVAILABLE, or its recorded process is dead) and continuity did not put another behind it: the
 * failover was refused, or the role is a canonical CTO that is never failed over. The refused
 * failover's reason code is recorded beside it on the revocation (`failoverRefusal`), never as it, so
 * an admission refusal is not read as the cause of a lost runtime.
 */
export const CONTINUITY_RUNTIME_LOST_REVOCATION_REASON = "the bound runtime was lost and continuity did not fail it over";

/**
 * #246 C1b — the fourth: a bootstrap CTO's same-session recovery renewed the binding and then could
 * not finish (delivery, attestation, or the run's resume refused). The renewed generation is revoked
 * with this reason so the role stays owed to the next restore pass; the tail is the reason code.
 */
export const CONTINUITY_RECOVERY_REFUSED_REASON_PREFIX = "continuity recovery refused: ";

/**
 * #246 C1b — a provisioned session (a run's BOOTSTRAP_CTO) whose credential this daemon does not
 * hold: a restart dropped it with the rest of the daemon's memory. Its runtime can run no turn and
 * authenticate nothing, so the binding is revoked and the run paused, and the restore pass recovers
 * the same session with a rotated credential.
 */
export const CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON = "the provisioned runtime's credential is not held by this daemon";

/** The exact reasons above, for the reader that has a `revoked_reason` and needs its origin. */
export const CONTINUITY_REVOCATION_REASONS: readonly string[] = [
  CONTINUITY_COVERAGE_REVOCATION_REASON,
  CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON,
  CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON,
  CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON,
  CONTINUITY_INCOMPLETE_FAILOVER_REVOCATION_REASON,
  CONTINUITY_RUNTIME_CREDENTIAL_LOST_REASON,
  CONTINUITY_RUNTIME_LOST_REVOCATION_REASON,
];

/**
 * Whether a `revoked_reason` is one continuity wrote. Any other text, or none, reads as a release
 * someone chose; the Hermes CEO auto-adoption (`hermes-auto-adoption.ts`) asks the same question.
 */
export const isContinuityRevocationReason = (reason: string | null): boolean =>
  reason !== null && (CONTINUITY_REVOCATION_REASONS.includes(reason) ||
    // The two prefixed reasons carry a reason code and nothing else; free text after the prefix is somebody else's.
    [CONTINUITY_FAILOVER_REFUSED_REASON_PREFIX, CONTINUITY_RECOVERY_REFUSED_REASON_PREFIX].some((prefix) =>
      reason.startsWith(prefix) && isReasonCode(reason.slice(prefix.length))));

/**
 * Whether a revocation ACP wrote only because the runtime died, so it is not a decision to stop the role: one of
 * continuity's exact reasons, or a release ACP itself recorded as a dead-binding recovery (`recoveryRecorded`, from
 * `deadBindingRecoveredSql`, never from the reason's text). Anything else (operator revoke, handoff, rotation) is a
 * decision. Hermes CEO auto-adoption and the Buzz channel's and daemon's delivery rules all ask this one question.
 */
export const isRuntimeLossRevocationReason = (reason: string | null, recoveryRecorded: boolean): boolean =>
  recoveryRecorded || isContinuityRevocationReason(reason);

/**
 * Whether a revocation says the bound runtime itself was lost: ACP's own dead-binding recovery record, or one of the
 * continuity reasons that measured the runtime gone or unavailable. A capacity-only or unclassified coverage revoke, an
 * incomplete failover, a lost daemon credential and the prefixed refusals do not establish that, so a re-adopted CEO
 * does not inherit a Buzz key across them (`readCeoRecord`).
 */
export const establishesRuntimeLoss = (reason: string | null, recoveryRecorded: boolean): boolean =>
  recoveryRecorded || reason === CONTINUITY_RUNTIME_LOST_REVOCATION_REASON ||
  reason === CONTINUITY_RUNTIME_UNAVAILABLE_REVOCATION_REASON || reason === CONTINUITY_CAPACITY_AND_RUNTIME_REVOCATION_REASON;
