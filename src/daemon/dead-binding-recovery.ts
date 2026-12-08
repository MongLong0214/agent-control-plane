import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import type { SessionRegistry } from "../session/session-registry.ts";
import { type SessionLiveness, probeSessionLiveness } from "../session/session-liveness.ts";

/** The project-scoped role this recovery covers: one project's canonical CTO. */
export const DEAD_BINDING_RECOVERY_ROLE = Role.PRIMARY_CTO;

/**
 * Every role this recovery covers, written out rather than derived, and never "any role": a caller
 * naming anything else is answered with a refusal rather than with a wider capability. Both
 * bindings lock a restart out when their process dies with the daemon — the canonical CTO of a
 * project, and the CEO, which has no project. Each is released only on the same proof.
 */
export const DEAD_BINDING_RECOVERY_ROLES: readonly Role[] = [DEAD_BINDING_RECOVERY_ROLE, Role.CEO];

/** Everything the recovery names, all required, none defaulted. */
export interface DeadBindingRecoveryRequest {
  /** The canonical CTO's project; null, and only null, for the CEO, which has none. */
  projectId: string | null;
  role: string;
  sessionId: string;
  sessionIncarnation: string;
  expectedBindingGeneration: number;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export interface DeadBindingRecoveryDeps {
  db: Db;
  audit: AuditLog;
  sessions: SessionRegistry;
  bindings: BindingRegistry;
  /**
   * Seam for the liveness probe. The daemon's liveness sweep passes nothing and gets the real
   * syscall; the canonical self-claim passes the seam its own recorded start token was read through.
   */
  liveness?: {
    signal?: (pid: number) => void;
    startedAt?: (pid: number) => string | null;
  };
  /**
   * Hold the released generation's queued peer messages instead of rejecting them. Only the
   * canonical self-claim sets it, because only it binds the same conversational actor's next
   * generation inside this same transaction and then carries or rejects every held row
   * (`BindingRegistry.carryPeerMessagesToSameActorSuccessor`). The liveness sweep passes nothing:
   * it binds no successor, so a held row would be left addressed to a generation nobody holds.
   *
   * `alreadyCarried` is filled by the revoke with the queued peer messages it rejected instead
   * of holding because an earlier restart already carried them once, so the caller can record
   * that refusal for its successor to see.
   */
  holdPeerMessagesForSameActorSuccessor?: { readonly alreadyCarried: string[] };
  /**
   * Release a binding that still owns live runs instead of refusing REVOCATION_BLOCKED_ACTIVE_RUNS,
   * naming them in `runIds`. Only the canonical self-claim sets it: it binds the same conversational
   * actor's next generation inside this same transaction and moves exactly these runs to it
   * (`BindingRegistry.repointLiveRunsToSameActorSuccessor`) once the succession is proven, or
   * refuses and rolls the release back. The liveness sweep passes nothing: it binds no successor,
   * so a binding that owns live runs is still refused there.
   */
  takeOverLiveRunsForSameActorSuccessor?: { readonly runIds: string[] };
}

export interface DeadBindingRecoveryReceipt {
  projectId: string | null;
  /** Names the role released: `CEO`, or `PRIMARY_CTO:<project>`. */
  roleKey: string;
  assignmentId: string;
  sessionId: string;
  releasedGeneration: number;
  liveness: SessionLiveness;
  /**
   * The `event_id` of the `DEAD_BINDING_RECOVERED` row this recovery wrote, or null when the audit
   * log refused its evidence. The self-claim binds it into every peer-message carry record.
   */
  recoveryAuditEventId: number | null;
}

/**
 * Releases a PRIMARY_CTO or CEO binding whose session's process is provably gone, and nothing
 * else.
 *
 * The CEO is the second entry of `DEAD_BINDING_RECOVERY_ROLES`, on the identical proof: a Hermes
 * CEO that died with the daemon left its binding ACTIVE, and since no CEO bootstrap or adoption
 * replaces an active binding, nothing could clear it. Released here, the same actor re-attaches at
 * the next generation through its own `restoreCeo` doors (`agentctl adopt hermes` or
 * `agentctl bootstrap hermes`); this releases only, and mints no actor and no binding for it.
 *
 * The daemon's dead-session sweep (`Daemon.settleDeadSessions`, at start and on every watchdog
 * tick) calls this for each ACTIVE canonical binding whose bound session is settled, so no person
 * runs anything to release a dead holder. It is deliberately *not* `CtoLifecycle.recoveryTakeover`:
 * that path spawns a replacement CTO and mints it a new generation, which is normal work. What
 * this does is strictly smaller — it removes the stale claim on the role and stops. Whoever takes
 * the role afterwards does so through the ordinary provisioning paths.
 *
 * What bounds the release is the liveness proof below: a binding is released only when this
 * machine can show, by `ESRCH` or by a mismatched process start time, that the process holding it
 * is gone. An unproven process stays bound; there is no manual release for an `UNKNOWN` probe.
 *
 * Everything still happens in one transaction: the generation/incarnation re-read, the revoke
 * (which fences the outbox inside the same transaction, in `BindingRegistry.revoke`), and the
 * audit record. A denial returned from this body rolls the whole thing back through `txDecision`,
 * so a refused recovery leaves no half-released role and no audit line claiming one. The re-read
 * inside the transaction is not redundant with the caller's checks: the liveness probe is a
 * syscall taken outside any transaction, and a binding that moved in that window must not be
 * released by a decision made about the old one.
 *
 * There is a second caller, and it is bounded by this same proof: `CanonicalSelfClaim` calls this
 * from inside its own claim transaction when a restarted canonical runtime finds its *own* binding
 * (same conversational actor, same claimed conversation UUID) still ACTIVE on a predecessor
 * session whose process is gone. Nested, the denial comes back as data and the claim's outer
 * `txDecision` rolls back, so a release made there lands only together with the successor
 * generation. Changing the proof here changes both callers.
 *
 * Generation never moves backwards here because nothing is minted. `expectedBindingGeneration`
 * must equal the generation actually held, so a replayed request naming a superseded generation
 * is refused rather than applied; and `BindingRegistry.nextGeneration` counts over the whole
 * history including REVOKED rows, so whatever binds this role next is strictly greater than
 * what this released.
 */
/**
 * The revocation reason this release writes starts with this, and only after its DEAD probe: the one
 * fact a reader of `assignments.revoked_reason` has that the generation was released as proven gone
 * (`RunEngine`'s continuity-hold hand-over reads it).
 */
/**
 * SQL that is true when ACP itself recorded this assignment's release as a dead-binding recovery: the
 * `DEAD_BINDING_RECOVERED` row the recovery writes in the same transaction as the revoke. The reason text is
 * free text any revoker can write; this record is not, so it alone says a revocation was a runtime loss.
 */
export const deadBindingRecoveredSql = (assignmentAlias: string): string =>
  `EXISTS (SELECT 1 FROM audit_events WHERE kind = 'DEAD_BINDING_RECOVERED' AND json_extract(evidence_json, '$.assignmentId') = ${assignmentAlias}.assignment_id)`;

export const DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX = "dead canonical binding recovery: ";

/** The actor the daemon's dead-session sweep writes into the `DEAD_BINDING_RECOVERED` record. */
export const DEAD_BINDING_SWEEP_ACTOR = "daemon:liveness-sweep";

export const recoverDeadCanonicalBinding = (
  actor: string,
  request: DeadBindingRecoveryRequest,
  deps: DeadBindingRecoveryDeps,
): Decision<DeadBindingRecoveryReceipt> => {
  // Each allowlisted role in the one scope it is keyed by: a project's CTO by its project, the CEO
  // by none. A CEO request naming a project names a binding that cannot exist, and is refused.
  const roleKey = request.role === DEAD_BINDING_RECOVERY_ROLE && isNonEmptyString(request.projectId)
    ? roleKeyFor(Role.PRIMARY_CTO, { projectId: request.projectId })
    : request.role === Role.CEO && request.projectId === null
      ? roleKeyFor(Role.CEO)
      : null;
  if (roleKey === null) {
    return deny(
      ReasonCode.INVALID_ARGUMENT,
      "this recovery covers a project's canonical PRIMARY_CTO binding and the CEO binding, and no other role",
      { role: request.role, projectId: request.projectId, supportedRoles: DEAD_BINDING_RECOVERY_ROLES },
    );
  }

  return deps.db.txDecision<DeadBindingRecoveryReceipt>(() => {
    const current = deps.bindings.active(roleKey);
    if (!current) {
      return deny(
        ReasonCode.NOT_FOUND,
        "no active binding holds this role",
        { projectId: request.projectId, roleKey },
      );
    }
    // Target verification, before any owner authority is spent. The session named is the
    // binding's *bound* session, not the actor's live runtime: this releases a claim written
    // into `assignments`, so the identity that has to match is the one recorded there.
    if (current.boundSessionId !== request.sessionId) {
      return deny(
        ReasonCode.INVALID_ARGUMENT,
        "the recovery names a session that does not hold this role",
        {
          projectId: request.projectId,
          roleKey,
          requestedSessionId: request.sessionId,
          boundSessionId: current.boundSessionId,
        },
      );
    }
    // Against the binding's own recorded incarnation, not the session row's current one. The
    // assignment names the runtime lifetime it was granted to; a respawned session carries a new
    // incarnation, and a request naming the old one is asking about an authority that has
    // already been superseded.
    if (current.boundSessionIncarnation !== request.sessionIncarnation) {
      return deny(
        ReasonCode.INVALID_ARGUMENT,
        "the recovery names a session incarnation that is not the one bound",
        {
          projectId: request.projectId,
          sessionId: request.sessionId,
          requestedIncarnation: request.sessionIncarnation,
          boundIncarnation: current.boundSessionIncarnation,
        },
      );
    }
    if (current.bindingGeneration !== request.expectedBindingGeneration) {
      return deny(
        ReasonCode.WRITE_BINDING_GENERATION_STALE,
        "the recovery names a binding generation that is not the one in force",
        {
          projectId: request.projectId,
          roleKey,
          expectedGeneration: request.expectedBindingGeneration,
          currentGeneration: current.bindingGeneration,
        },
      );
    }
    const session = deps.sessions.get(request.sessionId);
    if (!session) {
      // A binding whose session row is gone is a real state, and it is also one in which no
      // liveness can be established: there is no pid to ask about. "Unknown" is a refusal here
      // exactly as it is below, and this refusal names its own remedy rather than guessing.
      //
      // This state is knowingly left unrecoverable through this door, and that is a boundary
      // rather than an omission. The door's whole authority to release a binding rests on
      // proving that a specific process is gone; a missing session row removes the thing the
      // proof would be about, so admitting it would mean releasing on the strength of an absence
      // of evidence. Widening the range to cover it is a separate decision that has not been
      // made, and it is out of scope for this change — anyone who needs that case answered
      // should get it decided on its own terms, not by loosening this check.
      //
      // The code is the one the liveness refusal below uses, not the owner-authority code this
      // used to carry. Nothing about owner authority is being asserted here any more: the
      // refusal says the process could not be proven gone, which is exactly what the sibling
      // says, and giving the same answer two codes would make the pair look like two different
      // findings to anyone reading the audit.
      return deny(
        ReasonCode.RECOVERY_TAKEOVER_REQUIRES_UNREACHABLE_OWNER,
        "the bound session record is absent, so its process cannot be proven dead",
        { projectId: request.projectId, roleKey, sessionId: request.sessionId },
      );
    }

    const liveness = probeSessionLiveness(
      session.osPid,
      session.osProcessStartedAt,
      deps.liveness ?? {},
    );
    if (liveness !== "DEAD") {
      return deny(
        ReasonCode.RECOVERY_TAKEOVER_REQUIRES_UNREACHABLE_OWNER,
        liveness === "ALIVE"
          ? "the bound session's process is still running; this release covers only a dead one"
          : "the bound session's process could not be proven dead, and unproven is not recoverable",
        {
          projectId: request.projectId,
          sessionId: request.sessionId,
          osPid: session.osPid,
          liveness,
        },
      );
    }

    // A surviving switch moves the actor's runtime and leaves the binding on the session it was
    // bound to, so the bound session can be dead while the role's holder answers on another one.
    // The bound session's death proves nothing about that holder: for a CTO and for the CEO alike,
    // a binding whose current runtime differs from the bound one is released only once the current
    // runtime is itself proven DEAD. ALIVE, UNKNOWN, an absent row and a different incarnation of
    // that row all refuse, and nothing is changed.
    const moved = current.sessionId !== current.boundSessionId ||
      current.sessionIncarnation !== current.boundSessionIncarnation;
    if (moved) {
      const runtime = deps.sessions.get(current.sessionId);
      const runtimeLiveness: SessionLiveness = runtime && runtime.incarnation === current.sessionIncarnation
        ? probeSessionLiveness(runtime.osPid, runtime.osProcessStartedAt, deps.liveness ?? {})
        : "UNKNOWN";
      if (runtimeLiveness !== "DEAD") {
        return deny(
          ReasonCode.RECOVERY_TAKEOVER_REQUIRES_UNREACHABLE_OWNER,
          runtimeLiveness === "ALIVE"
            ? "the role's current runtime is not the bound session and is still running; this release covers only a dead holder"
            : "the role's current runtime is not the bound session and could not be proven dead, and unproven is not recoverable",
          {
            projectId: request.projectId,
            roleKey,
            boundSessionId: current.boundSessionId,
            runtimeSessionId: current.sessionId,
            liveness: runtimeLiveness,
          },
        );
      }
    }

    // No `allowBlockedRuns`. `revokePausedBinding` may pass it because it has already paused the
    // work; nothing here has, so a role that still owns live runs is refused and the daemon goes
    // on blocking. Sweeping that state out of sight is the outcome this whole door exists to
    // avoid.
    const revoked = deps.bindings.revoke(
      roleKey,
      `${DEAD_CANONICAL_BINDING_RECOVERY_REASON_PREFIX}session ${request.sessionId} process ${session.osPid ?? "unknown"} is gone`,
      {
        ...(deps.holdPeerMessagesForSameActorSuccessor === undefined
          ? {}
          : { holdPeerMessagesForSameActorSuccessor: deps.holdPeerMessagesForSameActorSuccessor }),
        ...(deps.takeOverLiveRunsForSameActorSuccessor === undefined
          ? {}
          : { liveRunsForSameActorSuccessor: deps.takeOverLiveRunsForSameActorSuccessor }),
      },
    );
    if (!revoked.allowed) return revoked as Decision<DeadBindingRecoveryReceipt>;

    const recorded = deps.audit.record({
      kind: "DEAD_BINDING_RECOVERED",
      reasonCode: ReasonCode.OK,
      projectId: request.projectId,
      sessionId: request.sessionId,
      roleKey,
      actor,
      evidence: {
        assignmentId: current.assignmentId,
        releasedGeneration: current.bindingGeneration,
        sessionIncarnation: session.incarnation,
        osPid: session.osPid,
        liveness,
        ...(moved ? { runtimeSessionId: current.sessionId } : {}),
      },
    });

    return allow(ReasonCode.OK, {
      projectId: request.projectId,
      roleKey,
      assignmentId: current.assignmentId,
      sessionId: request.sessionId,
      releasedGeneration: current.bindingGeneration,
      liveness,
      recoveryAuditEventId: recorded.allowed ? recorded.value : null,
    });
  });
};
