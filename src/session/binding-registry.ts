import { randomUUID } from "node:crypto";
import { moveRunClaimsWithOwnerPin } from "../claims/claim-registry.ts";
import type { Clock } from "../core/clock.ts";
import { canonicalJson, digestOf, isDigest } from "../core/digest.ts";
import { type Decision, allow, deny, fail } from "../core/errors.ts";
import { newAssignmentId } from "../core/ids.ts";
import { processStartedAt } from "../core/process-identity.ts";
import { probeSessionLiveness } from "./session-liveness.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";
import { isTerminal } from "../domain/run-state.ts";
import {
  PRODUCER_ROLES,
  ROLE_SCOPE,
  Role,
  type RoleBinding,
  type RunState,
  SessionLifecycle,
  roleKeyFor,
} from "../domain/types.ts";
import type { Outbox } from "../outbox/outbox.ts";
import {
  type PeerMessageCarryAuthority,
  peerMessageCarrySuccessionOf,
  peerMessageSuccessionIsProven,
} from "../registry/canonical-self-claim.ts";
import type { TaskGraph } from "../run/task-graph.ts";
import { servedHermesHeads } from "./hermes-target-head.ts";
import type { SessionRegistry } from "./session-registry.ts";

/**
 * Proof, supplied by the caller, that a target belongs to an actor.
 *
 * Only an authenticated preflight bind against the executor can produce one (#638). It is a
 * parameter rather than something this registry derives, because every route it could derive it
 * from is a claim: a command line is execution configuration, a runtime echoing its own argv is
 * the same string travelling through a handshake, and an operator typing the id twice drifts.
 *
 * Its absence is not an error and not a default — it means the actor's target is unestablished,
 * and a role bound without one is deliberately not routable.
 */
export interface VerifiedTargetBinding {
  /** Which executor family the locator belongs to. */
  executorKind: string;
  /** What the executor itself accepts as a lookup handle. Never derived, never parsed. */
  targetLocator: string;
  /** For comparison and uniqueness; a digest cannot serve as a lookup handle. */
  targetLocatorDigest: string;
}

/** The tuple the executor signs before a target is allowed to become routable. */
export interface AuthenticatedTargetTuple {
  actorId: string;
  generation: number;
  assignmentId: string;
  sessionId: string;
  incarnation: string;
}

/** A claimed target selects reuse only; the executor authenticates the complete planned tuple. */
export interface AuthenticatedTargetBinding {
  claimed: VerifiedTargetBinding;
  protocolVersion: string;
  attestationDigest: string;
  /** The raw, closed Hermes target-bind response; generic executor protocols omit this. */
  targetBindReceipt?: unknown;
  /** Required for Hermes target-bind so receipt identity is bound at persistence, not only at bootstrap. */
  expectedExecutorRuntimeIdentity?: string;
  verify(tuple: AuthenticatedTargetTuple): VerifiedTargetBinding | null;
}

/** The eight fields Hermes emits after it has authenticated the planned binding tuple. */
export interface HermesTargetBindReceipt {
  domain: "hermes.target-bind";
  version: 1;
  actor_id: string;
  binding_generation: number;
  executor_runtime_identity: string;
  requested_session_id: string;
  lineage_root_digest: string;
  receipt_digest: string;
}

const HERMES_TARGET_BIND_PROTOCOL = "hermes.target-bind/v1";
const HERMES_TARGET_BIND_RECEIPT_KEYS = [
  "actor_id",
  "binding_generation",
  "domain",
  "executor_runtime_identity",
  "lineage_root_digest",
  "receipt_digest",
  "requested_session_id",
  "version",
] as const;

interface ValidatedHermesTargetBindReceipt {
  receipt: HermesTargetBindReceipt;
  canonicalJson: string;
  attestationDigest: string;
  /** The bootstrap expectation, persisted independently from the executor-controlled receipt. */
  expectedExecutorRuntimeIdentity: string;
}

export interface BindInput {
  /**
   * Optional. The key is *derived* from the role and its scope; supplying one that does
   * not match is refused, because a mismatched key routes traffic to a session whose
   * role-based checks say something different.
   */
  roleKey?: string;
  role: Role;
  sessionId: string;
  projectId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  mode?: "PREFERRED" | "FALLBACK";
  /**
   * The target this binding's actor owns, if it has been established.
   *
   * Supplied, an actor that already owns this target is reused rather than replaced — which is
   * what makes reconstitution a recovery instead of a second owner for one transcript. Omitted,
   * a fresh actor is minted and the binding is not routable to a conversation, because nothing
   * has said which conversation it is.
   */
  verifiedTarget?: VerifiedTargetBinding;
  /** Authenticated successor to `verifiedTarget`; legacy callers remain compatible. */
  authenticatedTarget?: AuthenticatedTargetBinding;
  /** Canonical recovery records its peer-mail handover before publishing the transaction. */
  deferPeerMailUntilCarry?: boolean;
  /** Owner-bootstrap-only restoration of an existing, revoked CEO; never a new actor. */
  restoreCeo?: { actorId: string; generation: number; sessionId: string; incarnation: string };
}

export const LIVE_RUN_STATES = [
  "QUEUED",
  "ACTIVE",
  "BLOCKED",
  "READY_FOR_CEO_REVIEW",
  "CEO_APPROVED",
  "MERGING",
  "POST_MERGE_VERIFYING",
  "REVISION_REQUIRED",
  "AWAITING_HUMAN",
] as const;

/** The live runs `sessionId` owns, by id, in the same states `RunEngine.activeRunsOwnedBy` reads. */
export const liveRunIdsOwnedBySession = (db: Pick<Db, "all">, sessionId: string): string[] =>
  db.all<{ run_id: string }>(
    `SELECT run_id FROM runs WHERE owner_session_id = ? AND state IN (${LIVE_RUN_STATES.map(() => "?").join(",")}) ORDER BY run_id`,
    [sessionId, ...LIVE_RUN_STATES],
  ).map((row) => row.run_id);

/**
 * Role bindings and their generations (PRD §9.4, §15.7).
 *
 * The binding generation is the fencing token for every authority decision in the
 * system, so it is minted here and nowhere else. Monotonicity is enforced by a DB
 * trigger rather than by this code, because two concurrent callers could otherwise both
 * read the same maximum.
 */
export class BindingRegistry {
  #tasks: TaskGraph | null = null;
  readonly #switchListeners = new Set<(binding: Readonly<RoleBinding>) => void>();

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly sessions: SessionRegistry,
    private readonly outbox: Outbox,
  ) {}

  /** Wired after construction because TaskGraph needs no binding registry dependency. */
  attach(ports: { tasks?: TaskGraph }): void {
    if (ports.tasks) this.#tasks = ports.tasks;
  }

  /** Daemon-local authorities observe committed binds, revocations and same-generation moves. */
  onSwitch(listener: (binding: Readonly<RoleBinding>) => void): void {
    this.#switchListeners.add(listener);
  }

  /**
   * Derives the canonical role key and rejects a caller-supplied key or scope that does
   * not match it. Without this, `bind({roleKey: 'PRIMARY_CTO:P', role: 'CEO'})` would be
   * persisted: key consumers would treat the session as project P's CTO while role-based
   * checks saw a CEO.
   */
  private resolveRoleKey(input: BindInput): Decision<string> {
    const scope = ROLE_SCOPE[input.role];
    const required: Record<typeof scope, string | null | undefined> = {
      none: null,
      project: input.projectId,
      run: input.runId,
      task: input.taskId,
    };
    if (scope !== "none" && !required[scope]) {
      return deny(ReasonCode.INVALID_ARGUMENT, `role ${input.role} requires a ${scope} scope`, {
        role: input.role,
        scope,
      });
    }
    // Extraneous scope is refused too: a WORKER carrying a projectId is addressable two
    // ways, and the two ways can disagree.
    const supplied = { project: input.projectId, run: input.runId, task: input.taskId };
    for (const [name, value] of Object.entries(supplied)) {
      if (!value) continue;
      if (name === scope) continue;
      // A run-scoped role may legitimately record its project for reporting.
      if (scope === "run" && name === "project") continue;
      if (scope === "task" && (name === "run" || name === "project")) continue;
      return deny(ReasonCode.INVALID_ARGUMENT, `role ${input.role} must not carry a ${name} scope`, {
        role: input.role,
        scope,
        extraneous: name,
      });
    }

    const derived = roleKeyFor(input.role, {
      projectId: input.projectId ?? null,
      runId: input.runId ?? null,
      taskId: input.taskId ?? null,
    });
    if (input.roleKey && input.roleKey !== derived) {
      return deny(ReasonCode.INVALID_ARGUMENT, "supplied role key does not match role and scope", {
        supplied: input.roleKey,
        derived,
      });
    }

    // A role key's semantic role must not change across generations.
    const previous = this.db.get<{ role: Role }>(
      `SELECT role FROM assignments WHERE role_key = ? ORDER BY binding_generation DESC LIMIT 1`,
      [derived],
    );
    if (previous && previous.role !== input.role) {
      return deny(ReasonCode.CONFLICT, "role key already belongs to a different role", {
        roleKey: derived,
        existingRole: previous.role,
        requestedRole: input.role,
      });
    }

    return allow(ReasonCode.OK, derived);
  }

  bind(input: BindInput): Decision<RoleBinding> {
    return this.db.txDecision(() => {
      const key = this.resolveRoleKey(input);
      if (!key.allowed) return key as Decision<RoleBinding>;
      const workerScope = this.#assertWorkerScope(input);
      if (!workerScope.allowed) return workerScope as Decision<RoleBinding>;
      const roleKey = key.value;
      const session = this.sessions.get(input.sessionId);
      if (!session) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId: input.sessionId });
      if (session.lifecycle !== SessionLifecycle.READY) {
        return deny(ReasonCode.SESSION_NOT_READY, `session is ${session.lifecycle}`, {
          sessionId: input.sessionId,
          lifecycle: session.lifecycle,
        });
      }

      if (this.active(roleKey)) {
        return deny(ReasonCode.BINDING_ALREADY_ACTIVE, "role key already has an active binding", {
          roleKey,
        });
      }

      const generation = this.nextGeneration(roleKey);
      const assignmentId = newAssignmentId();
      const claimedTarget = input.authenticatedTarget?.claimed ?? input.verifiedTarget;
      const reused = input.restoreCeo
        ? this.restoredCeoActor(input)
        : this.actorOwning(claimedTarget);
      if (!reused.allowed) return reused as Decision<RoleBinding>;
      const independent = this.assertReviewSeparation(input, reused.value);
      if (!independent.allowed) return independent as Decision<RoleBinding>;
      // Plan a new id before verification so target authentication is the last pre-write step.
      const freshCandidate = `actor:${newAssignmentId()}`;
      const provisionalActorId = reused.value ?? freshCandidate;
      let hermesReceipt: ValidatedHermesTargetBindReceipt | null = null;
      if (input.authenticatedTarget) {
        let authenticated: VerifiedTargetBinding | null;
        try {
          authenticated = input.authenticatedTarget.verify({
            actorId: provisionalActorId,
            generation,
            assignmentId,
            sessionId: input.sessionId,
            incarnation: session.incarnation,
          });
        } catch (error) {
          return deny(ReasonCode.INTERNAL_ERROR, "target verification failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!claimedTarget || !authenticated || !this.sameTarget(authenticated, claimedTarget)) {
          return deny(ReasonCode.CONFLICT, "authenticated target did not confirm the claimed target", {
            claimed: claimedTarget,
            authenticated,
          });
        }
        const validatedReceipt = this.validateHermesTargetBindReceipt(
          input.authenticatedTarget,
          {
            actorId: provisionalActorId,
            generation,
            requestedSessionId: claimedTarget.targetLocator,
            lineageRootDigest: claimedTarget.targetLocatorDigest,
          },
        );
        if (!validatedReceipt.allowed) return validatedReceipt as Decision<RoleBinding>;
        hermesReceipt = validatedReceipt.value;
      }
      if (input.restoreCeo) {
        const rechecked = this.restoredCeoActor(input);
        const current = this.sessions.get(input.sessionId);
        if (!rechecked.allowed) return rechecked as Decision<RoleBinding>;
        if (rechecked.value !== provisionalActorId || this.nextGeneration(roleKey) !== generation ||
            this.active(roleKey) || current?.incarnation !== session.incarnation) {
          return deny(ReasonCode.CONFLICT, "CEO restoration changed during target verification", {});
        }
      }
      // Reuse when the target says which actor owns it; mint otherwise.
      //
      // Minting unconditionally is how re-bootstrapping against the same conversation produced a
      // second owner for one transcript (#649). Two actors do not collide on anything — not the
      // turn partition, not receipt harvest, not reconstitution — so the alias is silent, and
      // `canonical_turns` records a lifetime bijection that would then be unsatisfiable.
      //
      // Without a verified target the mint still happens, because a role has to bind for the
      // deployment to come up at all. What does not happen is any claim about which conversation
      // it answers: that is established by an authenticated preflight bind (#638), and until one
      // exists this binding is not routable to a transcript.
      const actorId = reused.value ?? this.mintActor(
        input.role,
        input.sessionId,
        session.incarnation,
        freshCandidate,
      );
      if (reused.value !== null) {
        // The actor survives and the runtime does not, which is the whole content of a reuse.
        // `mintActor` sets this pointer for a new actor; without the same move here the recovered
        // actor would still name the process that died, and every reader of the live pointer —
        // routing, doctor, the conversation port — would be sent to it.
        this.recordSiblingRuntimeMoves(actorId, input.sessionId, roleKey, "shared actor rebound");
        this.db.run(
          `UPDATE conversational_actors
              SET current_session_id = ?, current_session_incarnation = ?
            WHERE actor_id = ?`,
          [input.sessionId, session.incarnation, actorId],
        );
      }
      const targetBinding = claimedTarget
        ? this.targetBindingId(actorId, claimedTarget)
        : allow(ReasonCode.OK, null);
      if (!targetBinding.allowed) return targetBinding as Decision<RoleBinding>;
      this.db.run(
        `INSERT INTO assignments (assignment_id, role_key, role, project_id, run_id, task_id,
                                  actor_id, session_id, session_incarnation, binding_generation,
                                  mode, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        [
          assignmentId, roleKey, input.role, input.projectId ?? null, input.runId ?? null,
          input.taskId ?? null, actorId, input.sessionId, session.incarnation, generation,
          input.mode ?? "PREFERRED", this.clock.nowIso(),
        ],
      );
      // A generation bound here is not the renewal, so a reply held for an earlier one is never
      // carried now: rejected in this transaction (`Outbox.rejectHeldEscalationRepliesForRole`).
      this.outbox.rejectHeldEscalationRepliesForRole(roleKey, generation, "the role was bound again, not renewed");
      if (input.authenticatedTarget && targetBinding.value) {
        const attested = this.recordTargetAttestation({
          targetBindingId: targetBinding.value,
          generation,
          assignmentId,
          sessionId: input.sessionId,
          incarnation: session.incarnation,
          protocolVersion: input.authenticatedTarget.protocolVersion,
          attestationDigest: hermesReceipt?.attestationDigest ?? input.authenticatedTarget.attestationDigest,
          targetBindReceiptJson: hermesReceipt?.canonicalJson ?? null,
          targetBindExecutorRuntimeIdentity: hermesReceipt?.expectedExecutorRuntimeIdentity ?? null,
        });
        if (!attested.allowed) return attested as Decision<RoleBinding>;
      }

      this.audit.record({
        kind: "BINDING_CREATED",
        roleKey,
        sessionId: input.sessionId,
        projectId: input.projectId ?? null,
        runId: input.runId ?? null,
        evidence: { role: input.role, generation, mode: input.mode ?? "PREFERRED" },
      });
      const created = this.require(roleKey);
      // ACP-R1-04: the role joins its runtime's room now, if it never had.
      this.sessions.recordRoomMembership(created.sessionId);
      this.outbox.adoptHolderMessages(roleKey, created.bindingGeneration, created.sessionId,
        input.deferPeerMailUntilCarry === true);
      this.#notifySwitch(created, reused.value ?? undefined);
      return allow(ReasonCode.OK, created);
    });
  }

  /**
   * §15.7 atomic failover. Activating the new generation, revoking the old one and
   * fencing the outbox all happen in one transaction; a crash between them would leave
   * messages addressed to a revoked generation.
   *
   * `conversation` says whether the counterpart survived (#493). It is required and has no
   * default, because a default is a guess and either guess is wrong for half the call sites:
   * `continuity-kernel` provisions a replacement after a session dies — the runtime went, the
   * counterpart did not — while a `cto-lifecycle` handoff is a different CTO genuinely taking
   * the role. Inferring it from provider and model would be the control plane guessing at
   * identity, which is the thing `conversational_actors` exists to stop.
   */
  switchTo(
    input: BindInput & {
      reason: string;
      conversation: "SURVIVED" | "REPLACED";
      /**
       * An intended surviving continuity switch must prove its outgoing actor's target tuple
       * inside this transaction. Existing non-continuity callers retain their explicit
       * `conversation` semantics unless they opt into this proof requirement.
       */
      requireCurrentTargetAttestation?: boolean;
      takeover?: boolean;
      expectedCurrentGeneration?: number;
      /**
       * #246 C4-R2 — the exact binding the caller decided to replace: the switch is refused unless
       * the role's current binding is still that assignment on that runtime and incarnation. A
       * surviving move keeps the assignment and generation and changes only the runtime, so the
       * generation alone does not say the holder is the same.
       */
      expectedCurrent?: { assignmentId: string; sessionId: string; sessionIncarnation: string };
      /**
       * Asked of the role's current binding inside this transaction, before anything is written; false
       * refuses the switch ROLE_RUNTIME_SUBSTITUTION_REFUSED. Continuity passes its adopted-runtime rule,
       * so a holder that came onto an adopted runtime after the caller last looked is neither moved nor
       * replaced.
       */
      replaceableCurrent?: (current: RoleBinding) => boolean;
    },
  ): Decision<RoleBinding> {
    // #664 — this body's writes (the runtime move, the revoke+mint+insert, the run
    // repoint) are the switch being decided; a denial anywhere below must not leave any
    // of them behind, including the "the transaction rolls back" the comment two writes
    // down already promised and `tx()` alone could not keep.
    return this.db.txDecision(() => {
      const key = this.resolveRoleKey(input);
      if (!key.allowed) return key as Decision<RoleBinding>;
      const workerScope = this.#assertWorkerScope(input);
      if (!workerScope.allowed) return workerScope as Decision<RoleBinding>;
      const roleKey = key.value;
      const current = this.active(roleKey);

      if (
        input.expectedCurrentGeneration !== undefined &&
        current?.bindingGeneration !== input.expectedCurrentGeneration
      ) {
        return deny(
          ReasonCode.BINDING_GENERATION_STALE,
          "the binding generation changed before the switch could be applied",
          {
            roleKey,
            expectedCurrentGeneration: input.expectedCurrentGeneration,
            actualCurrentGeneration: current?.bindingGeneration ?? null,
          },
        );
      }
      if (
        input.expectedCurrent !== undefined &&
        (current?.assignmentId !== input.expectedCurrent.assignmentId ||
          current.sessionId !== input.expectedCurrent.sessionId ||
          current.sessionIncarnation !== input.expectedCurrent.sessionIncarnation)
      ) {
        return deny(ReasonCode.BINDING_GENERATION_STALE, "the binding moved before the switch could be applied", {
          roleKey,
          expectedAssignmentId: input.expectedCurrent.assignmentId,
          actualAssignmentId: current?.assignmentId ?? null,
        });
      }
      if (current && input.replaceableCurrent && !input.replaceableCurrent(current)) {
        return deny(ReasonCode.ROLE_RUNTIME_SUBSTITUTION_REFUSED, "the role's current holder is on an adopted runtime; it is not replaced", {
          roleKey,
          sessionId: current.sessionId,
        });
      }

      // The kernel may have planned this switch while the actor still named an attested runtime.
      // That plan is not a write-boundary proof: a same-generation runtime move can happen before
      // this transaction reads `current`. Revalidate the whole active assignment/actor/target/
      // attestation tuple here, then fail closed to a replacement if it no longer matches.
      let effectiveConversation = input.conversation;
      if (effectiveConversation === "SURVIVED" && input.requireCurrentTargetAttestation) {
        const proof = current
          ? this.db.get<{ matched: number }>(
              `SELECT EXISTS (
                 SELECT 1
                   FROM assignments AS assignment
                   JOIN conversational_actors AS actor
                     ON actor.actor_id = assignment.actor_id
                   JOIN actor_target_bindings AS target
                     ON target.target_actor_id = actor.actor_id
                   JOIN actor_target_attestations AS attestation
                     ON attestation.target_binding_id = target.target_binding_id
                  WHERE assignment.assignment_id = ?
                    AND assignment.status = 'ACTIVE'
                    AND assignment.binding_generation = ?
                    AND actor.current_session_id = ?
                    AND actor.current_session_incarnation = ?
                    AND attestation.assignment_id = assignment.assignment_id
                    AND attestation.binding_generation = assignment.binding_generation
                    AND attestation.executor_session_id = actor.current_session_id
                    AND attestation.executor_session_incarnation = actor.current_session_incarnation
               ) AS matched`,
              [
                current.assignmentId,
                current.bindingGeneration,
                current.sessionId,
                current.sessionIncarnation,
              ],
            )
          : null;
        if (proof?.matched !== 1) effectiveConversation = "REPLACED";
      }

      // A plain switch must not orphan work. If the outgoing binding still owns live runs,
      // those runs would be pinned to a revoked generation: the old session is refused
      // because its generation is gone, and the new one because the run still names the
      // old tuple. Either drain first, or ask for an explicit takeover.
      // A surviving conversation strands nothing: the binding is not replaced, so live runs stay
      // pinned to the same tuple and the same generation. The guard below exists because a *new*
      // generation would leave them owned by a revoked one — a condition this path cannot create.
      if (current && effectiveConversation === "REPLACED") {
        const orphaned = this.liveRunsOwnedBy(current);
        if (orphaned.length > 0 && !input.takeover) {
          return deny(
            ReasonCode.SWITCHOVER_BLOCKED_ACTIVE_RUNS,
            "the outgoing binding still owns live runs; drain them or request a takeover",
            { roleKey, runs: orphaned.map((r) => r.run_id) },
          );
        }
      }

      const session = this.sessions.get(input.sessionId);
      if (!session) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId: input.sessionId });
      if (session.lifecycle !== SessionLifecycle.READY) {
        return deny(ReasonCode.SESSION_NOT_READY, `incoming session is ${session.lifecycle}`, {
          sessionId: input.sessionId,
        });
      }
      const actor = current && effectiveConversation === "SURVIVED"
        ? this.db.get<{ actor_id: string }>("SELECT actor_id FROM assignments WHERE assignment_id = ?", [current.assignmentId])?.actor_id ?? null
        : null;
      const independent = this.assertReviewSeparation(input, actor);
      if (!independent.allowed) return independent as Decision<RoleBinding>;
      // #493 — the counterpart survived, so only its runtime moves. The binding is not
      // rewritten, which is why `binding_generation` cannot advance here: there is no new row
      // to carry a generation. Holding a generation across a rewrite would have meant weakening
      // `assignments_generation_monotonic`, and weakening a fencing guard to implement failover
      // is the wrong direction.
      if (effectiveConversation === "SURVIVED") {
        if (!current) {
          return deny(
            ReasonCode.NOT_FOUND,
            "no active binding to carry a surviving conversation",
            { roleKey },
          );
        }
        // `RoleBinding` deliberately does not carry the actor: #449 kept the binding's shape
        // and put the live runtime pointer on the actor, so this reads it where it lives.
        const owner = this.db.get<{ actor_id: string }>(
          `SELECT actor_id FROM assignments WHERE assignment_id = ?`,
          [current.assignmentId],
        );
        if (!owner) {
          return deny(ReasonCode.NOT_FOUND, "the active binding has no actor", {
            roleKey,
            assignmentId: current.assignmentId,
          });
        }
        this.recordSiblingRuntimeMoves(owner.actor_id, input.sessionId, roleKey, input.reason);
        const moved = this.db.run(
          `UPDATE conversational_actors
              SET current_session_id = ?, current_session_incarnation = ?
            WHERE actor_id = ? AND retired_at IS NULL`,
          [input.sessionId, session.incarnation, owner.actor_id],
        );
        // A retired or missing actor cannot take a new runtime. Reporting success here would
        // leave a live binding pointing at an actor that never moved — CP-HI-08's shape — and
        // the transaction rolls back rather than leaving the pointer indeterminate.
        if (moved.changes !== 1) {
          return deny(
            ReasonCode.CONFLICT,
            "the conversational actor could not take the incoming runtime",
            { roleKey, actorId: owner.actor_id, sessionId: input.sessionId },
          );
        }
        // #760 — the queue moves with the runtime, in this same transaction as the pointer.
        //
        // The owner-message lifecycle resolves its holder through this actor, so the instant the
        // pointer above moves, every row still addressed to the outgoing runtime is addressed to
        // nobody: the incoming runtime cannot claim it and no sweep will ever touch it, because a
        // queued holder-claimed row is deliberately exempt from both fences. `retargetOrReject`
        // does not reach it either — that is the *takeover* fence, keyed on a generation that a
        // surviving switch does not advance. Doing it after the commit would be a second
        // transaction that a crash can lose, leaving the pointer moved and the queue behind it.
        const carried = this.outbox.carryHolderMessagesToRuntime(
          roleKey,
          current.bindingGeneration,
          current.sessionId,
          input.sessionId,
        );
        // ACP-R1-04: a move into a room the role never answered on is a join, now; a move within
        // a room keeps the role's first join there.
        this.sessions.recordRoomMembership(input.sessionId);
        this.audit.record({
          kind: "BINDING_RUNTIME_MOVED",
          roleKey,
          sessionId: input.sessionId,
          projectId: input.projectId ?? null,
          runId: input.runId ?? null,
          evidence: {
            actorId: owner.actor_id,
            generation: current.bindingGeneration,
            reason: input.reason,
            fromSession: current.sessionId,
            holderMessagesCarried: carried.carried.length,
            holderMessagesRejected: carried.rejected.length,
          },
        });
        const binding = this.require(roleKey);
        this.#notifySwitch(binding, owner.actor_id);
        return allow(ReasonCode.OK, binding);
      }

      if (current) {
        this.db.run(
          `UPDATE assignments SET status = 'REVOKED', revoked_at = ?, revoked_reason = ?
            WHERE assignment_id = ?`,
          [this.clock.nowIso(), input.reason, current.assignmentId],
        );
      }

      const generation = this.nextGeneration(roleKey);
      // #449 mints a new actor here unconditionally, which preserves exactly the behaviour that
      // existed before the entity was introduced. Reusing the outgoing binding's actor when only
      // the runtime was replaced — so failover stops rotating the generation — is the *next*
      // step, and it needs the caller to say whether the conversation survived. Minting here
      // keeps the schema change behaviour-neutral rather than smuggling the semantic change in.
      const actorId = this.mintActor(input.role, input.sessionId, session.incarnation);
      this.db.run(
        `INSERT INTO assignments (assignment_id, role_key, role, project_id, run_id, task_id,
                                  actor_id, session_id, session_incarnation, binding_generation,
                                  mode, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        [
          newAssignmentId(), roleKey, input.role, input.projectId ?? null, input.runId ?? null,
          input.taskId ?? null, actorId, input.sessionId, session.incarnation, generation,
          input.mode ?? "PREFERRED", this.clock.nowIso(),
        ],
      );
      // Not the renewal, whether or not the previous binding was still active: a reply held for an
      // earlier generation can never be carried now, so it is rejected in this transaction.
      this.outbox.rejectHeldEscalationRepliesForRole(roleKey, generation, "the role was replaced, not renewed");

      // A takeover repoints the live runs in the *same* transaction, so a crash cannot
      // leave a run pinned to a revoked generation.
      let repointed = 0;
      if (current && input.takeover) {
        const to = { roleKey, sessionId: input.sessionId, generation, incarnation: session.incarnation };
        const repointable = this.#liveRunsRepointable(current, to);
        if (!repointable.allowed) return repointable as Decision<RoleBinding>;
        const moved = this.#repointLiveRuns(current, to);
        repointed = moved.repointed;
        for (const runId of moved.runIds) {
          this.#tasks?.abandonStaleExecutions(runId, generation, `binding takeover: ${input.reason}`);
        }
      }

      const fence = current
        ? this.outbox.retargetOrReject(
            roleKey,
            current.bindingGeneration,
            generation,
            input.sessionId,
          )
        : { retargeted: [], rejected: [] };
      // ACP-R1-01: with no active binding to take over (the role was revoked), this is the
      // authenticated binding that follows the revoke, exactly as `bind` is: the role's queued mail,
      // kept instructions and CEO notifications are handed to the new holder in this transaction.
      if (!current) this.outbox.adoptHolderMessages(roleKey, generation, input.sessionId);
      // ACP-R1-04: the role joins the incoming runtime's room now, if it never had.
      this.sessions.recordRoomMembership(input.sessionId);

      this.audit.record({
        kind: "BINDING_SWITCHED",
        roleKey,
        sessionId: input.sessionId,
        runId: input.runId ?? null,
        projectId: input.projectId ?? null,
        evidence: {
          reason: input.reason,
          fromGeneration: current?.bindingGeneration ?? null,
          fromSession: current?.sessionId ?? null,
          toGeneration: generation,
          retargeted: fence.retargeted.length,
          rejected: fence.rejected.length,
          runsRepointed: repointed,
          takeover: Boolean(input.takeover),
        },
      });

      const binding = this.require(roleKey);
      this.#notifySwitch(binding);
      return allow(ReasonCode.OK, binding);
    });
  }

  /**
   * #246 C1b — the next generation of a revoked provisioned role, for the same actor on the same
   * session and incarnation: the same conversation regaining its authority after an outage, with
   * nothing about who it is changed. It is never a replacement (continuity refuses one for this
   * role) and never a second holder: the role must have no active binding, its newest generation
   * must be exactly `expectedGeneration`, revoked, on this session and incarnation, its actor must
   * be live and still running there, and the session must be READY.
   *
   * Callers run this in the transaction that rotates the session's credential, so the epoch, the
   * secret and the generation move together. A run pinned to the revoked generation stays pinned to
   * it: moving the owner pin is the run's own decision, taken only after the renewed holder proves
   * itself (`RunEngine.resumeRecoveredBootstrap`).
   */
  renewSameSession(input: {
    roleKey: string;
    expectedGeneration: number;
    sessionId: string;
    sessionIncarnation: string;
    reason: string;
  }): Decision<RoleBinding> {
    return this.db.txDecision(() => {
      const refuse = (reasonCode: ReasonCode, message: string, evidence: Record<string, unknown> = {}): Decision<RoleBinding> =>
        deny(reasonCode, message, { roleKey: input.roleKey, expectedGeneration: input.expectedGeneration, ...evidence });
      if (this.active(input.roleKey)) return refuse(ReasonCode.BINDING_ALREADY_ACTIVE, "the role already has an active binding");
      const latest = this.db.get<{
        assignment_id: string; role: Role; project_id: string | null; run_id: string | null; task_id: string | null;
        actor_id: string; session_id: string; session_incarnation: string; binding_generation: number;
        status: string; mode: "PREFERRED" | "FALLBACK";
      }>(
        `SELECT assignment_id, role, project_id, run_id, task_id, actor_id, session_id, session_incarnation,
                binding_generation, status, mode
           FROM assignments WHERE role_key = ? ORDER BY binding_generation DESC LIMIT 1`,
        [input.roleKey],
      );
      if (!latest) return refuse(ReasonCode.NOT_FOUND, "the role was never bound");
      if (latest.role !== Role.BOOTSTRAP_CTO) {
        return refuse(ReasonCode.CONFLICT, "only a provisioned bootstrap CTO renews its own generation", { role: latest.role });
      }
      if (
        latest.status !== "REVOKED" ||
        latest.binding_generation !== input.expectedGeneration ||
        latest.session_id !== input.sessionId ||
        latest.session_incarnation !== input.sessionIncarnation
      ) {
        return refuse(ReasonCode.BINDING_GENERATION_STALE, "the role's newest generation is not the revoked one named", {
          currentGeneration: latest.binding_generation,
          status: latest.status,
        });
      }
      const actor = this.db.get<{ current_session_id: string; current_session_incarnation: string; retired_at: string | null }>(
        `SELECT current_session_id, current_session_incarnation, retired_at FROM conversational_actors WHERE actor_id = ?`,
        [latest.actor_id],
      );
      if (
        !actor ||
        actor.retired_at !== null ||
        actor.current_session_id !== input.sessionId ||
        actor.current_session_incarnation !== input.sessionIncarnation
      ) {
        return refuse(ReasonCode.CONFLICT, "the role's actor is retired or no longer runs on this session");
      }
      const session = this.sessions.get(input.sessionId);
      if (!session || session.lifecycle !== SessionLifecycle.READY || session.incarnation !== input.sessionIncarnation) {
        return refuse(ReasonCode.SESSION_NOT_READY, "the session is not the READY incarnation the role held", {
          sessionId: input.sessionId,
          lifecycle: session?.lifecycle ?? null,
        });
      }
      const generation = this.nextGeneration(input.roleKey);
      this.db.run(
        `INSERT INTO assignments (assignment_id, role_key, role, project_id, run_id, task_id,
                                  actor_id, session_id, session_incarnation, binding_generation,
                                  mode, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        [
          newAssignmentId(), input.roleKey, latest.role, latest.project_id, latest.run_id, latest.task_id,
          latest.actor_id, input.sessionId, input.sessionIncarnation, generation, latest.mode, this.clock.nowIso(),
        ],
      );
      this.audit.record({
        kind: "BINDING_RENEWED",
        roleKey: input.roleKey,
        sessionId: input.sessionId,
        runId: latest.run_id,
        projectId: latest.project_id,
        evidence: { reason: input.reason, fromGeneration: latest.binding_generation, toGeneration: generation },
      });
      const renewed = this.require(input.roleKey);
      this.sessions.recordRoomMembership(renewed.sessionId);
      this.outbox.adoptHolderMessages(input.roleKey, renewed.bindingGeneration, renewed.sessionId);
      this.#notifySwitch(renewed);
      return allow(ReasonCode.OK, renewed);
    });
  }

  /**
   * #512 — a WORKER's run and project are its task's, read here inside the transaction that binds
   * or switches it. A caller-supplied `runId` or `projectId` that is not the task's is refused: the
   * managed write guard reads the row's `run_id`, and retirement reads the task's, so a row whose two
   * disagree would let one run's end revoke another run's live worker. A task with no row has
   * nothing to derive from and is left as it was.
   *
   * And a task whose run has ended gets no WORKER: retirement revokes a terminal run's WORKERs in the
   * transaction that ends it, so whichever of the two transactions commits first, no WORKER of an
   * ended run is ACTIVE after both. Only WORKER is fenced here; no other role reads its run this way.
   */
  #assertWorkerScope(input: BindInput): Decision<void> {
    if (input.role !== Role.WORKER || !input.taskId) return allow(ReasonCode.OK, undefined);
    const task = this.db.get<{ run_id: string; project_id: string | null; state: RunState | null }>(
      `SELECT t.run_id, r.project_id, r.state FROM tasks t LEFT JOIN runs r ON r.run_id = t.run_id WHERE t.task_id = ?`,
      [input.taskId],
    );
    if (!task) return allow(ReasonCode.OK, undefined);
    const runConflict = (input.runId ?? null) !== null && input.runId !== task.run_id;
    const projectConflict = (input.projectId ?? null) !== null && input.projectId !== task.project_id;
    if (runConflict || projectConflict) {
      return deny(ReasonCode.WRITE_TARGET_OUTSIDE_RUN_SCOPE, "a WORKER's run and project are its task's", {
        taskId: input.taskId,
        runId: input.runId ?? null,
        projectId: input.projectId ?? null,
        taskRunId: task.run_id,
        taskProjectId: task.project_id,
      });
    }
    if (task.state !== null && isTerminal(task.state)) {
      return deny(ReasonCode.RUN_ALREADY_TERMINAL, "the WORKER's run has ended; it is not bound again", {
        taskId: input.taskId,
        runId: task.run_id,
        state: task.state,
      });
    }
    return allow(ReasonCode.OK, undefined);
  }

  /**
   * One actor can serve several active roles. A pointer write moves all of them, even when only
   * the initiating role receives a new generation. Record each sibling's move in that same
   * transaction, before replacing the pointer, so v51 cannot revive its anchor after S→T→S.
   * The initiating role is covered by its own new generation or BINDING_RUNTIME_MOVED below.
   */
  private recordSiblingRuntimeMoves(actorId: string, sessionId: string, initiatingRole: string, reason: string): void {
    const previous = this.db.get<{ current_session_id: string | null }>(
      `SELECT current_session_id FROM conversational_actors WHERE actor_id = ?`, [actorId],
    );
    if (!previous || previous.current_session_id === sessionId) return;
    const siblings = this.db.all<{
      role_key: string; binding_generation: number; project_id: string | null; run_id: string | null;
    }>(`SELECT role_key, binding_generation, project_id, run_id FROM assignments
         WHERE actor_id = ? AND status = 'ACTIVE' AND role_key <> ?`, [actorId, initiatingRole]);
    for (const sibling of siblings) {
      this.audit.record({
        kind: "BINDING_RUNTIME_MOVED",
        roleKey: sibling.role_key,
        sessionId,
        projectId: sibling.project_id,
        runId: sibling.run_id,
        evidence: { actorId, generation: sibling.binding_generation, reason, fromSession: previous.current_session_id },
      });
    }
  }

  #notifySwitch(binding: RoleBinding, movedActorId?: string): void {
    // Every currency-changing route (bind, both switchTo exits, revoke) publishes here.
    // Revocation keeps the scope identity but publishes status REVOKED so it also ends authority.
    // The caller receives binding before an outer transaction commits; retain our own snapshot.
    const transferred = { ...binding };
    // A runtime pointer belongs to the actor, so every active assignment sharing it moves.
    // Snapshot siblings now too: a second move before commit must not erase the first one.
    const siblings = movedActorId ? this.db.all<{ role_key: string }>(
      `SELECT role_key FROM assignments WHERE actor_id = ? AND status = 'ACTIVE' AND role_key <> ?`,
      [movedActorId, binding.roleKey],
    ).map(({ role_key }) => this.require(role_key)) : [];
    const publications = [transferred, ...siblings];
    this.db.afterCommit(() => {
      for (const snapshot of publications) {
        for (const listener of this.#switchListeners) listener(snapshot);
      }
    });
  }

  revoke(
    roleKey: string,
    reason: string,
    options: {
      allowBlockedRuns?: boolean;
      /**
       * #246 C1b — also admit runs held for a revision or a human (REVISION_REQUIRED,
       * AWAITING_HUMAN) besides BLOCKED: states in which the owner does no work until someone
       * releases the hold. Only continuity's revocation of a provisioned session whose credential
       * this daemon lost passes it, and that session's recovery gives the same owner back.
       */
      allowHeldRuns?: boolean;
      /**
       * Leave this generation's queued, never-carried peer messages addressed to the outgoing
       * runtime PENDING instead of rejecting them (`Outbox.retargetOrReject`'s hold). Only the
       * canonical self-claim's dead-predecessor recovery passes it, and only because it binds the
       * same actor's next generation in the same transaction and then calls
       * `carryPeerMessagesToSameActorSuccessor`, which carries or rejects every held row. The
       * revoke fills `alreadyCarried` with the queued peer messages it rejected instead because a
       * carry record says an earlier restart already carried them.
       */
      holdPeerMessagesForSameActorSuccessor?: { readonly alreadyCarried: string[] };
      /**
       * Leave this generation's live runs pinned to it instead of refusing
       * REVOCATION_BLOCKED_ACTIVE_RUNS, and name every one in `runIds`. Only the canonical
       * self-claim's dead-predecessor recovery passes it, because it binds the same actor's next
       * generation in the same transaction and then moves exactly these runs to it with
       * `repointLiveRunsToSameActorSuccessor`, which refuses unless the succession is proven and no
       * worker execution of those runs is still RUNNING; that refusal rolls the revoke back with the
       * claim, and so does the claim's own check before commit that this generation owns no live run
       * any more (`liveRunIdsOwnedBy`). Every other revoke refuses as before.
       */
      liveRunsForSameActorSuccessor?: { readonly runIds: string[] };
      /**
       * Hold this generation's PENDING, unclaimed ESCALATION_REPLY rows instead of rejecting them
       * (`Outbox.retargetOrReject`'s escalation-reply hold), for the same session's renewal of the
       * run's owner at the next generation to carry once (`RunEngine.restoreRecoveredBootstrapOwner`).
       * Only continuity's revocation of a BOOTSTRAP_CTO it will recover passes it: a recoverable
       * generation replacement. Every other revoke — a run's end, an abandoned recovery, a release
       * — rejects them as before.
       */
      holdEscalationRepliesForRenewal?: boolean;
      /**
       * Further facts for this revocation's BINDING_REVOKED record, beside `reason` and `generation`,
       * which it never replaces. Continuity's runtime-loss revocation names the refused failover's
       * reason code here. Absent, the record is exactly `{ reason, generation }`.
       */
      evidence?: Readonly<Record<string, string | number | boolean | null>>;
      /**
       * The exact binding the caller decided to revoke, checked in this transaction: anything else
       * holding the role (another assignment, generation, runtime or incarnation) is refused
       * BINDING_GENERATION_STALE and left as it is.
       */
      expectedCurrent?: Pick<RoleBinding, "assignmentId" | "bindingGeneration" | "sessionId" | "sessionIncarnation">;
    } = {},
  ): Decision<void> {
    return this.db.tx(() => {
      const current = this.active(roleKey);
      if (!current) return deny(ReasonCode.NOT_FOUND, "no active binding", { roleKey });
      const expected = options.expectedCurrent;
      if (expected !== undefined && (current.assignmentId !== expected.assignmentId ||
          current.bindingGeneration !== expected.bindingGeneration || current.sessionId !== expected.sessionId ||
          current.sessionIncarnation !== expected.sessionIncarnation)) {
        return deny(ReasonCode.BINDING_GENERATION_STALE, "the role's binding is no longer the one this revocation was for", {
          roleKey,
          expectedGeneration: expected.bindingGeneration,
          currentGeneration: current.bindingGeneration,
        });
      }
      const ownedRuns = this.liveRunsOwnedBy(current);
      const held: readonly string[] = options.allowHeldRuns
        ? ["BLOCKED", "REVISION_REQUIRED", "AWAITING_HUMAN"]
        : options.allowBlockedRuns ? ["BLOCKED"] : [];
      const successorRuns = options.liveRunsForSameActorSuccessor;
      successorRuns?.runIds.push(...ownedRuns.map((run) => run.run_id));
      const orphaned = successorRuns ? [] : ownedRuns.filter((run) => !held.includes(run.state));
      if (orphaned.length > 0) {
        return deny(
          ReasonCode.REVOCATION_BLOCKED_ACTIVE_RUNS,
          "the active binding owns live runs and cannot be revoked without a takeover",
          { roleKey, runs: orphaned.map((run) => run.run_id) },
        );
      }
      this.db.run(
        `UPDATE assignments SET status = 'REVOKED', revoked_at = ?, revoked_reason = ?
          WHERE assignment_id = ?`,
        [this.clock.nowIso(), reason, current.assignmentId],
      );
      const fence = this.outbox.retargetOrReject(
        roleKey,
        current.bindingGeneration,
        current.bindingGeneration,
        current.sessionId,
        {
          ...(options.holdPeerMessagesForSameActorSuccessor === undefined
            ? {}
            : {
              holdPeerMessagesAddressedTo: {
                sessionId: current.sessionId,
                alreadyCarried: options.holdPeerMessagesForSameActorSuccessor.alreadyCarried,
              },
            }),
          ...(options.holdEscalationRepliesForRenewal === true && current.role === Role.BOOTSTRAP_CTO
            ? { holdEscalationRepliesForRenewal: true }
            : {}),
        },
      );
      // Nothing to retarget onto — everything pending for a revoked role is stale.
      for (const id of fence.retargeted) {
        transition(this.db, OUTBOX_LIFECYCLE, {
          from: ["PENDING", "IN_FLIGHT", "SENT"], to: "REJECTED", set: "reason_code = ?",
          setParams: [ReasonCode.OUTBOX_STALE_GENERATION_REJECTED], where: "message_id = ?", params: [id],
        });
      }
      this.audit.record({
        kind: "BINDING_REVOKED",
        roleKey,
        sessionId: current.sessionId,
        evidence: { ...options.evidence, reason, generation: current.bindingGeneration },
      });
      this.#notifySwitch({ ...current, status: "REVOKED" });
      return allow(ReasonCode.OK, undefined);
    });
  }

  /**
   * The second half of `revoke`'s `holdPeerMessagesForSameActorSuccessor`, called by the canonical
   * self-claim inside its claim transaction once the successor generation is bound. Every peer
   * message the hold left at the released generation is carried to the successor once or rejected
   * with its turn settled, and recorded either way; which, is
   * `Outbox.carryPeerMessagesToSameActorSuccessor`'s decision. The authority is the self-claim's,
   * minted for this one succession; nothing else can produce one.
   */
  carryPeerMessagesToSameActorSuccessor(
    authority: PeerMessageCarryAuthority,
    alreadyCarried: readonly string[] = [],
  ): { retargeted: string[]; rejected: string[] } {
    return this.outbox.carryPeerMessagesToSameActorSuccessor(authority, alreadyCarried);
  }

  /**
   * The second half of `revoke`'s `liveRunsForSameActorSuccessor`: the §10.3 takeover's run repoint
   * (`#repointLiveRuns`) for one same-conversation canonical restart, with the moved runs' HELD
   * resource claims. Executions are neither abandoned nor carried here: while any execution of a moved
   * run is still RUNNING, or a candidate pipeline attempt still holds one, this refuses
   * PREDECESSOR_WORKER_TURN_IN_FLIGHT, so the daemon-owned turn or attempt ends under the generation
   * that started it and its result is kept for the next claim. Only the runs' owner pin and their
   * claims' owner move; the run, its tasks, executions, contract, candidate and reviews are left
   * exactly as they are, and no review is passed.
   *
   * The succession comes from the self-claim's authority, never from the caller, and is proven again
   * here against this transaction's rows (`peerMessageSuccessionIsProven`: same actor, conversation
   * UUID, role, project and Buzz identity, N to N + 1, and the predecessor's DEAD DEAD_BINDING_RECOVERED
   * row), not taken from the answer frozen when the authority was minted; unproven, this refuses
   * REVOCATION_BLOCKED_ACTIVE_RUNS, the refusal the revoke would have given. Exactly the runs the revoke
   * named are moved, or nothing is. It runs only inside the caller's (the claim's) transaction.
   */
  repointLiveRunsToSameActorSuccessor(
    authority: PeerMessageCarryAuthority,
    runIds: readonly string[],
  ): Decision<{ runIds: string[]; claims: Array<{ claimId: string; runId: string }> }> {
    if (!this.db.inTransaction) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "a live-run takeover requires the self-claim's transaction", {});
    }
    return this.db.txDecision(() => {
      const succession = peerMessageCarrySuccessionOf(authority, this.db);
      if (succession === null || !peerMessageSuccessionIsProven(this.db, succession)) {
        return deny(
          ReasonCode.REVOCATION_BLOCKED_ACTIVE_RUNS,
          "the released binding owns live runs and its successor is not proven to be the same conversation",
          { roleKey: succession?.roleKey ?? null, runs: [...runIds] },
        );
      }
      const from = {
        roleKey: succession.roleKey,
        boundSessionId: succession.fromSessionId,
        bindingGeneration: succession.fromGeneration,
      };
      const owned = this.liveRunsOwnedBy(from).map((run) => run.run_id).sort();
      if (owned.join("\n") !== [...runIds].sort().join("\n")) {
        return deny(ReasonCode.CONFLICT, "the released generation's live runs changed before they could be moved", {
          roleKey: succession.roleKey,
          expected: [...runIds],
          found: owned,
        });
      }
      // Work the predecessor generation still has in flight on a moved run: a RUNNING worker execution,
      // or a candidate pipeline attempt that still holds the run (RUNNING, unexpired, under exactly the
      // run's pinned owner), whose verification and review would be refused once the pin moves. An
      // expired attempt no longer holds the run whatever this does, so it does not hold the claim back.
      const runList = owned.map(() => "?").join(",");
      const inFlight = owned.length === 0 ? [] : this.db.all<{
        kind: string; id: string; run_id: string; runtime_managed: number | null;
      }>(
        `SELECT 'EXECUTION' AS kind, execution_id AS id, run_id, runtime_managed FROM task_executions
          WHERE status = 'RUNNING' AND run_id IN (${runList})
         UNION ALL
         SELECT 'PIPELINE_ATTEMPT' AS kind, attempt_id AS id, run_id, NULL AS runtime_managed FROM candidate_pipeline_attempts
          WHERE state = 'RUNNING' AND deadline_at > ? AND owner_session_id = ? AND owner_binding_generation = ?
            AND run_id IN (${runList})
         ORDER BY kind, id`,
        [...owned, this.clock.nowIso(), from.boundSessionId, from.bindingGeneration, ...owned],
      );
      if (inFlight.length > 0) {
        return deny(
          ReasonCode.PREDECESSOR_WORKER_TURN_IN_FLIGHT,
          "the predecessor generation still has a worker turn or a candidate pipeline attempt in flight; the claim waits for it to end",
          {
            roleKey: succession.roleKey,
            runs: [...new Set(inFlight.map((row) => row.run_id))],
            // An execution says whether a runtime runs it (`runtimeManaged`): a daemon-run turn ends by
            // itself, a CTO-reported receipt (false) only through its owner's task_receipt_submit or the
            // next daemon restart.
            inFlight: inFlight.map((row) => ({
              kind: row.kind, id: row.id, runId: row.run_id,
              ...(row.runtime_managed === null ? {} : { runtimeManaged: row.runtime_managed === 1 }),
            })),
          },
        );
      }
      // Every refusal is above: the update below matches exactly the rows `owned` read, in this
      // transaction, so it moves all of them.
      const to = {
        roleKey: succession.roleKey,
        sessionId: succession.toSessionId,
        generation: succession.toGeneration,
        incarnation: succession.toSessionIncarnation,
      };
      const moved = this.#repointLiveRuns(from, to);
      // The moved runs' claims follow their owner pin (`moveRunClaimsWithOwnerPin`). Safe here only: the
      // refusal above means no turn or attempt of these runs is in flight.
      const claims = moveRunClaimsWithOwnerPin(
        this.db,
        { sessionId: from.boundSessionId, generation: from.bindingGeneration },
        to,
        owned,
      );
      return allow(ReasonCode.OK, { runIds: moved.runIds, claims });
    });
  }

  /**
   * v57 — the run hand-over of a CEO canonical entitlement transfer, at the new conversation's first
   * self-claim and only inside that claim's transaction: every live run pinned to one of `from` (the
   * transferred-away conversation's generations of `roleKey`) moves to `to` (`#repointLiveRuns`), with its
   * HELD and EXPIRED claims (`moveRunClaimsWithOwnerPin`). The new conversation is another actor, so no
   * same-actor succession is asked for: the transfer record the caller consumes in the same transaction is
   * the authority. Refused PREDECESSOR_WORKER_TURN_IN_FLIGHT while an execution of one of those runs is
   * RUNNING, or a candidate pipeline attempt of one still holds it (RUNNING and unexpired), so that work
   * ends under the generation that started it. Only owner pins and claim owners move; the runs, their
   * tasks, executions, evidence and audit history are left as they are.
   */
  repointLiveRunsToTransferSuccessor(
    roleKey: string,
    from: ReadonlyArray<{ readonly sessionId: string; readonly generation: number }>,
    to: { readonly sessionId: string; readonly generation: number; readonly incarnation: string },
  ): Decision<{
    runIds: string[];
    from: Array<{ runId: string; sessionId: string; generation: number }>;
    claims: Array<{ claimId: string; runId: string; fromGeneration: number }>;
  }> {
    if (!this.db.inTransaction) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "a transfer's run hand-over requires the self-claim's transaction", {});
    }
    return this.db.txDecision(() => {
      const owned = from.flatMap((generation) =>
        this.liveRunsOwnedBy({ roleKey, boundSessionId: generation.sessionId, bindingGeneration: generation.generation })
          .map((run) => run.run_id));
      if (owned.length > 0) {
        const runList = owned.map(() => "?").join(",");
        const inFlight = this.db.all<{ kind: string; id: string; run_id: string }>(
          `SELECT 'EXECUTION' AS kind, execution_id AS id, run_id FROM task_executions
            WHERE status = 'RUNNING' AND run_id IN (${runList})
           UNION ALL
           SELECT 'PIPELINE_ATTEMPT' AS kind, attempt_id AS id, run_id FROM candidate_pipeline_attempts
            WHERE state = 'RUNNING' AND deadline_at > ? AND run_id IN (${runList})
           ORDER BY kind, id`,
          [...owned, this.clock.nowIso(), ...owned],
        );
        if (inFlight.length > 0) {
          return deny(
            ReasonCode.PREDECESSOR_WORKER_TURN_IN_FLIGHT,
            "the transferred-away conversation still has a worker turn or a candidate pipeline attempt in flight; the claim waits for it to end",
            { roleKey, inFlight: inFlight.map((row) => ({ kind: row.kind, id: row.id, runId: row.run_id })) },
          );
        }
      }
      const runIds: string[] = [];
      const movedFrom: Array<{ runId: string; sessionId: string; generation: number }> = [];
      const claims: Array<{ claimId: string; runId: string; fromGeneration: number }> = [];
      for (const generation of from) {
        const moved = this.#repointLiveRuns(
          { roleKey, boundSessionId: generation.sessionId, bindingGeneration: generation.generation },
          { roleKey, sessionId: to.sessionId, generation: to.generation, incarnation: to.incarnation },
        );
        runIds.push(...moved.runIds);
        movedFrom.push(...moved.runIds.map((runId) => ({ runId, sessionId: generation.sessionId, generation: generation.generation })));
        claims.push(...moveRunClaimsWithOwnerPin(this.db, generation, to, moved.runIds)
          .map((claim) => ({ ...claim, fromGeneration: generation.generation })));
      }
      return allow(ReasonCode.OK, { runIds, from: movedFrom, claims });
    });
  }

  /**
   * The live runs `binding` still owns, by id. The self-claim asks it last, before its commit, for the
   * generation it released with `liveRunsForSameActorSuccessor`: one still owning a live run refuses
   * the claim, whatever the steps between said.
   */
  liveRunIdsOwnedBy(binding: Pick<RoleBinding, "roleKey" | "boundSessionId" | "bindingGeneration">): string[] {
    return this.liveRunsOwnedBy(binding).map((run) => run.run_id);
  }

  /**
   * §10.3 — whether `from`'s live runs can be moved onto `to.generation`: refused while a stale
   * RUNNING execution has no task graph to abandon it. Read-only, so a caller refuses before it writes.
   */
  #liveRunsRepointable(
    from: Pick<RoleBinding, "roleKey" | "boundSessionId" | "bindingGeneration">,
    to: { roleKey: string; generation: number },
  ): Decision<void> {
    const affectedRuns = this.liveRunsOwnedBy(from);
    const staleExecutions = affectedRuns.flatMap((affected) => this.db.all<{ execution_id: string }>(
      `SELECT execution_id FROM task_executions
        WHERE run_id = ? AND status = 'RUNNING' AND owner_binding_generation <> ?`,
      [affected.run_id, to.generation],
    ));
    if (staleExecutions.length > 0 && !this.#tasks) {
      return deny(
        ReasonCode.BINDING_GENERATION_STALE,
        "takeover cannot repoint live runs until stale executions can be abandoned",
        {
          roleKey: to.roleKey,
          runs: affectedRuns.map((run) => run.run_id),
          executions: staleExecutions.map((execution) => execution.execution_id),
        },
      );
    }
    return allow(ReasonCode.OK, undefined);
  }

  /**
   * §10.3 — repoints every live run `from` owns onto `to`, in the caller's transaction, so a crash
   * cannot leave a run pinned to a revoked generation. Only the owner pin: `switchTo`'s takeover then
   * abandons the stale executions itself, and `repointLiveRunsToSameActorSuccessor` refuses while any
   * is still RUNNING instead. Each caller asks `#liveRunsRepointable` or refuses first.
   */
  #repointLiveRuns(
    from: Pick<RoleBinding, "roleKey" | "boundSessionId" | "bindingGeneration">,
    to: { roleKey: string; sessionId: string; generation: number; incarnation: string },
  ): { runIds: string[]; repointed: number } {
    const affectedRuns = this.liveRunsOwnedBy(from);
    const repointed = this.db.run(
      `UPDATE runs SET owner_session_id = ?, owner_binding_generation = ?,
                       owner_session_incarnation = ?, owner_role_key = ?
        WHERE owner_session_id = ? AND owner_binding_generation = ? AND owner_role_key = ?
          AND state IN (${LIVE_RUN_STATES.map(() => "?").join(",")})`,
      [
        // Both sides are identity: the new row's own binding-time runtime, and the outgoing
        // binding's. `current.sessionId` is the live view and would fail to match the tuple
        // the run actually holds (#493).
        to.sessionId, to.generation, to.incarnation, to.roleKey,
        from.boundSessionId, from.bindingGeneration, from.roleKey, ...LIVE_RUN_STATES,
      ],
    ).changes;
    return { runIds: affectedRuns.map((run) => run.run_id), repointed };
  }

  active(roleKey: string): RoleBinding | null {
    const row = this.db.get<RawAssignment>(
      `SELECT a.*,
              c.current_session_id AS live_session_id,
              c.current_session_incarnation AS live_session_incarnation
         FROM assignments a
         LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
        WHERE a.role_key = ? AND a.status = 'ACTIVE'`,
      [roleKey],
    );
    return row ? hydrate(row) : null;
  }

  require(roleKey: string): RoleBinding {
    return this.active(roleKey) ?? fail(ReasonCode.NOT_FOUND, "no active binding", { roleKey });
  }

  activePrimaryCto(projectId: string): RoleBinding | null {
    const row = this.db.get<RawAssignment>(
      `SELECT a.*,
              c.current_session_id AS live_session_id,
              c.current_session_incarnation AS live_session_incarnation
         FROM assignments a
         LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
        WHERE a.project_id = ? AND a.role = 'PRIMARY_CTO' AND a.status = 'ACTIVE'`,
      [projectId],
    );
    return row ? hydrate(row) : null;
  }

  /**
   * Every ACTIVE PRIMARY_CTO binding, whatever its project, resolved through `activePrimaryCto`'s
   * assignment/actor join. Reads only: a caller asking how many bindings hold one runtime's
   * identity counts across all projects, not just the projects it can name.
   */
  activePrimaryCtos(): RoleBinding[] {
    return this.db
      .all<RawAssignment>(
        `SELECT a.*,
                c.current_session_id AS live_session_id,
                c.current_session_incarnation AS live_session_incarnation
           FROM assignments a
           LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
          WHERE a.role = 'PRIMARY_CTO' AND a.status = 'ACTIVE'
          ORDER BY a.assignment_id`,
      )
      .map(hydrate);
  }
  bySession(sessionId: string): RoleBinding[] {
    return this.db
      .all<RawAssignment>(`SELECT * FROM assignments WHERE session_id = ? ORDER BY created_at, assignment_id`, [
        sessionId,
      ])
      .map(hydrate);
  }

  /**
   * CP-HI-04 producer set for a run: primary/bootstrap CTO, workers, and any
   * non-blind reviewer. Project-scoped PRIMARY_CTO assignments are included for the
   * run's whole dispatched lifetime, so a takeover never erases the outgoing producer.
   */
  producerSessions(runId: string): Set<string> {
    const history = this.producerHistory(runId);
    if (history.allowed) return history.value;
    return fail(history.reasonCode, history.message, history.evidence);
  }

  private producerHistory(runId: string): Decision<Set<string>> {
    const run = this.db.get<{
      project_id: string | null;
      dispatched_at: string | null;
      ended_at: string | null;
      owner_session_id: string | null;
      owner_binding_generation: number | null;
      owner_role_key: string | null;
    }>(
      `SELECT project_id, dispatched_at, ended_at, owner_session_id, owner_binding_generation, owner_role_key
         FROM runs WHERE run_id = ?`,
      [runId],
    );
    if (!run) return deny(ReasonCode.NOT_FOUND, "unknown run", { runId });
    if (
      !run.dispatched_at ||
      !run.owner_session_id ||
      run.owner_binding_generation === null ||
      !run.owner_role_key
    ) {
      return deny(
        ReasonCode.PRODUCER_HISTORY_UNAVAILABLE,
        "the run has no complete dispatched owner tuple from which producer history can be reconstructed",
        { runId },
      );
    }

    const rows = this.db.all<{ session_id: string; live_session_id: string | null }>(
      `SELECT DISTINCT a.session_id, c.current_session_id AS live_session_id FROM assignments a
        LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
        WHERE (a.run_id = ? OR a.task_id IN (SELECT task_id FROM tasks WHERE run_id = ?))
          AND a.role IN (${PRODUCER_ROLES.map(() => "?").join(",")})`,
      [runId, runId, ...PRODUCER_ROLES],
    );
    const set = new Set(rows.flatMap((row) => row.live_session_id ? [row.session_id, row.live_session_id] : [row.session_id]));

    // PRIMARY_CTO is project-scoped. Its immutable assignment history therefore has to
    // be intersected with the run lifetime rather than merely inspecting current owner.
    if (run.project_id) {
      const until = run.ended_at ?? this.clock.nowIso();
      for (const row of this.db.all<{ session_id: string; live_session_id: string | null }>(
        `SELECT DISTINCT a.session_id, c.current_session_id AS live_session_id FROM assignments a
          LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
          WHERE a.project_id = ? AND a.role = 'PRIMARY_CTO'
            AND a.created_at <= ? AND (a.revoked_at IS NULL OR a.revoked_at >= ?)`,
        [run.project_id, until, run.dispatched_at],
      )) {
        set.add(row.session_id);
        if (row.live_session_id) set.add(row.live_session_id);
      }
    }

    const owner = this.db.get<{ role: Role }>(
      `SELECT role FROM assignments
        WHERE role_key = ? AND binding_generation = ? AND session_id = ?`,
      [run.owner_role_key, run.owner_binding_generation, run.owner_session_id],
    );
    if (!owner || !PRODUCER_ROLES.includes(owner.role)) {
      return deny(
        ReasonCode.PRODUCER_HISTORY_UNAVAILABLE,
        "the run owner cannot be matched to an immutable producer binding",
        {
          runId,
          roleKey: run.owner_role_key,
          bindingGeneration: run.owner_binding_generation,
          sessionId: run.owner_session_id,
        },
      );
    }
    set.add(run.owner_session_id);

    const workers = this.workerProducerHistory(runId);
    if (!workers.allowed) return workers;
    for (const sessionId of workers.value) set.add(sessionId);
    return allow(ReasonCode.OK, set);
  }

  /**
   * CP-HI-04 worker provenance supplements the immutable WORKER bindings already in the
   * producer set with execution rows, rather than trusting a caller to fill
   * `worker_session_id`. A null receipt can still identify the worker through its durable
   * process id; if it has neither that match nor a task-scoped WORKER binding, reviewer
   * admission must fail closed rather than treating the run as producer-free.
   */
  private workerProducerHistory(runId: string): Decision<Set<string>> {
    const workers = new Set<string>();
    const executions = this.db.all<{
      execution_id: string;
      task_id: string;
      worker_session_id: string | null;
      worker_process_id: number | null;
    }>(
      `SELECT execution_id, task_id, worker_session_id, worker_process_id
         FROM task_executions WHERE run_id = ?`,
      [runId],
    );

    for (const execution of executions) {
      const boundWorkers = this.db.all<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM assignments
          WHERE role = ? AND task_id = ?`,
        [Role.WORKER, execution.task_id],
      );
      // #505 — a pid alone does not identify a process. Pids are reused, and resolving one to a
      // session here decides who counts as a producer: if the real producer stops matching, it
      // can be admitted as its own blind reviewer, which is CP-HI-04 defeated. Matching the
      // recorded start time as well makes a reused pid resolve to nothing instead of to the
      // wrong session — unverifiable is the fail-closed answer, not a match.
      const workerProcessIdentity =
        execution.worker_process_id === null ? null : processStartedAt(execution.worker_process_id);
      const processWorkers = execution.worker_process_id === null || workerProcessIdentity === null
        ? []
        : this.db.all<{ session_id: string }>(
            `SELECT DISTINCT session_id FROM sessions
              WHERE os_pid = ? AND os_process_started_at = ?`,
            [execution.worker_process_id, workerProcessIdentity],
          );
      for (const binding of boundWorkers) workers.add(binding.session_id);
      for (const processWorker of processWorkers) workers.add(processWorker.session_id);
      if (execution.worker_session_id) workers.add(execution.worker_session_id);

      if (!execution.worker_session_id && boundWorkers.length === 0 && processWorkers.length === 0) {
        return deny(
          ReasonCode.PRODUCER_HISTORY_UNAVAILABLE,
          "worker execution has no recorded worker session, process identity, or task-scoped WORKER binding",
          {
            runId,
            executionId: execution.execution_id,
            taskId: execution.task_id,
          },
        );
      }
    }
    return allow(ReasonCode.OK, workers);
  }

  assertReviewerIndependence(runId: string, sessionId: string): Decision<void> {
    // A directly recorded producer is already disqualifying even when an older fixture
    // or migrated row lacks enough owner history to reconstruct the whole set.
    const directlyRecorded = this.db.get<{ session_id: string }>(
      `SELECT session_id FROM assignments
        WHERE session_id = ?
          AND (run_id = ? OR task_id IN (SELECT task_id FROM tasks WHERE run_id = ?))
          AND role IN (${PRODUCER_ROLES.map(() => "?").join(",")})
        UNION
       SELECT worker_session_id AS session_id FROM task_executions
        WHERE worker_session_id = ? AND run_id = ?
        LIMIT 1`,
      [sessionId, runId, runId, ...PRODUCER_ROLES, sessionId, runId],
    );
    if (directlyRecorded) {
      return deny(
        ReasonCode.REVIEWER_SESSION_IS_PRODUCER,
        "candidate reviewer session belongs to the run's producer set",
        { runId, sessionId, producers: [sessionId] },
      );
    }

    const producerHistory = this.producerHistory(runId);
    if (!producerHistory.allowed) return producerHistory as Decision<void>;
    const producers = producerHistory.value;
    if (producers.has(sessionId)) {
      return deny(
        ReasonCode.REVIEWER_SESSION_IS_PRODUCER,
        "candidate reviewer session belongs to the run's producer set",
        { runId, sessionId, producers: [...producers] },
      );
    }
    return allow(ReasonCode.OK, undefined);
  }

  /** A reviewer and an implementer remain separate on the same run, across role reuse. */
  private assertReviewSeparation(input: BindInput, movedActorId: string | null): Decision<void> {
    const roles = [input, ...this.db.all<{ role: Role; runId: string | null; taskId: string | null }>(
      `SELECT role, run_id AS runId, task_id AS taskId FROM assignments
        WHERE status = 'ACTIVE' AND actor_id = ?`, [movedActorId],
    )];
    for (const held of roles) {
      const runId = held.runId ?? (held.taskId
        ? this.db.get<{ run_id: string }>("SELECT run_id FROM tasks WHERE task_id = ?", [held.taskId])?.run_id
        : null);
      if (!runId) continue;
      if (held.role === Role.BLIND_REVIEWER) {
        const independent = this.assertReviewerIndependence(runId, input.sessionId);
        if (!independent.allowed) return independent;
      }
      if (held.role === Role.WORKER && this.db.get(
        `SELECT 1 FROM assignments reviewer
          JOIN assignments served ON served.actor_id = reviewer.actor_id
          LEFT JOIN conversational_actors c ON c.actor_id = reviewer.actor_id
          WHERE reviewer.role = 'BLIND_REVIEWER' AND reviewer.run_id = ?
            AND (served.session_id = ? OR c.current_session_id = ? OR reviewer.actor_id = ?
              OR EXISTS (SELECT 1 FROM audit_events move
                WHERE move.kind = 'BINDING_RUNTIME_MOVED' AND move.role_key = served.role_key AND move.session_id = ?))`,
        [runId, input.sessionId, input.sessionId, movedActorId, input.sessionId],
      )) {
        return deny(ReasonCode.WORKER_SESSION_NOT_INDEPENDENT, "a reviewer cannot become a worker on the same run", {
          runId, sessionId: input.sessionId,
        });
      }
    }
    return allow(ReasonCode.OK, undefined);
  }

  assertHeldAlone(binding: RoleBinding): Decision<void> {
    const actorId = this.db.get<{ actor_id: string }>("SELECT actor_id FROM assignments WHERE assignment_id = ?", [binding.assignmentId])?.actor_id ?? null;
    return this.assertReviewSeparation(binding, actorId);
  }

  assertFinalCeoIndependence(_runId: string, _ceoSessionId: string): Decision<void> {
    return allow(ReasonCode.OK, undefined);
  }

  /** True when the generation supplied by a caller is the one currently in force. */
  isCurrent(roleKey: string, generation: number): boolean {
    return this.active(roleKey)?.bindingGeneration === generation;
  }

  /**
   * Returns only raw Hermes evidence that still names the exact live role/session incarnation.
   * It deliberately reparses and rechecks the stored evidence rather than rebuilding it from
   * configuration, and it never asks Hermes to bind again while serving a read.
   */
  currentHermesTargetBindReceipt(input: {
    roleKey: string;
    sessionId: string;
    sessionIncarnation: string;
  }): HermesTargetBindReceipt | null {
    const rows = this.db.all<{
      actor_id: string;
      binding_generation: number;
      target_binding_id: string;
      target_locator: string;
      target_locator_digest: string;
      attestation_digest: string;
      target_bind_receipt_json: string;
      target_bind_executor_runtime_identity: string;
    }>(
      `SELECT a.actor_id, a.binding_generation, b.target_binding_id, b.target_locator, b.target_locator_digest,
              t.attestation_digest, t.target_bind_receipt_json, t.target_bind_executor_runtime_identity
         FROM assignments a
         JOIN conversational_actors c
           ON c.actor_id = a.actor_id
          AND c.current_session_id = a.session_id
          AND c.current_session_incarnation = a.session_incarnation
         JOIN sessions s
           ON s.session_id = a.session_id
          AND s.incarnation = a.session_incarnation
          AND s.lifecycle = 'READY'
         JOIN actor_target_bindings b
           ON b.target_actor_id = a.actor_id
          AND b.executor_kind = 'hermes'
         JOIN actor_target_attestations t
           ON t.target_binding_id = b.target_binding_id
          AND t.assignment_id = a.assignment_id
          AND t.executor_session_id = a.session_id
          AND t.executor_session_incarnation = a.session_incarnation
          AND t.binding_generation = a.binding_generation
          AND t.protocol_version = ?
          AND t.target_bind_receipt_json IS NOT NULL
          AND t.target_bind_executor_runtime_identity IS NOT NULL
        WHERE a.role_key = ?
          AND a.status = 'ACTIVE'
          AND a.session_id = ?
          AND a.session_incarnation = ?`,
      [HERMES_TARGET_BIND_PROTOCOL, input.roleKey, input.sessionId, input.sessionIncarnation],
    );
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.target_bind_receipt_json);
    } catch {
      return null;
    }
    const receipt = this.parseHermesTargetBindReceipt(parsed, {
      actorId: row.actor_id,
      generation: row.binding_generation,
      requestedSessionId: row.target_locator,
      // A receipt names the head that was live when it was attested; a recorded head advance
      // (hermes-target-head.ts) leaves the born locator behind without changing the lineage.
      servedSessionIds: servedHermesHeads(this.db, { target_binding_id: row.target_binding_id,
        target_actor_id: row.actor_id, target_locator: row.target_locator,
        target_locator_digest: row.target_locator_digest }),
      lineageRootDigest: row.target_locator_digest,
      executorRuntimeIdentity: row.target_bind_executor_runtime_identity,
    });
    if (!receipt || receipt.receipt_digest !== row.attestation_digest) return null;
    try {
      return canonicalJson(receipt) === row.target_bind_receipt_json ? receipt : null;
    } catch {
      return null;
    }
  }

  /**
   * Returns the raw canonical target-bind receipt for one persisted attestation identity.
   *
   * This is deliberately historical rather than live: a survived failover moves the actor's
   * runtime pointer but does not alter the execution tuple the attestation recorded. No current
   * assignment or session state participates in this read, and every supplied identity field is
   * an SQL predicate so an absent or ambiguous row is never guessed from a target or generation.
   */
  historicalHermesTargetBindReceipt(input: {
    targetActorId: string;
    bindingGeneration: number;
    targetBindingId: string;
    targetAttestationId: string;
    executorSessionId: string;
    executorSessionIncarnation: string;
  }): HermesTargetBindReceipt | null {
    const rows = this.db.all<{
      actor_id: string;
      binding_generation: number;
      target_binding_id: string;
      target_attestation_id: string;
      executor_session_id: string;
      executor_session_incarnation: string;
      target_locator: string;
      target_locator_digest: string;
      attestation_digest: string;
      target_bind_receipt_json: string | null;
      target_bind_executor_runtime_identity: string | null;
    }>(
      `SELECT b.target_actor_id AS actor_id, t.binding_generation, b.target_binding_id,
              t.target_attestation_id, t.executor_session_id, t.executor_session_incarnation,
              b.target_locator, b.target_locator_digest, t.attestation_digest,
              t.target_bind_receipt_json, t.target_bind_executor_runtime_identity
         FROM actor_target_bindings b
         JOIN actor_target_attestations t ON t.target_binding_id = b.target_binding_id
        WHERE b.executor_kind = 'hermes'
          AND b.target_actor_id = ?
          AND t.binding_generation = ?
          AND b.target_binding_id = ?
          AND t.target_attestation_id = ?
          AND t.executor_session_id = ?
          AND t.executor_session_incarnation = ?
          AND t.protocol_version = ?
          AND t.target_bind_receipt_json IS NOT NULL
          AND t.target_bind_executor_runtime_identity IS NOT NULL`,
      [
        input.targetActorId,
        input.bindingGeneration,
        input.targetBindingId,
        input.targetAttestationId,
        input.executorSessionId,
        input.executorSessionIncarnation,
        HERMES_TARGET_BIND_PROTOCOL,
      ],
    );
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    if (
      row.target_bind_receipt_json === null ||
      row.target_bind_executor_runtime_identity === null
    ) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.target_bind_receipt_json);
    } catch {
      return null;
    }
    const receipt = this.parseHermesTargetBindReceipt(parsed, {
      actorId: row.actor_id,
      generation: row.binding_generation,
      requestedSessionId: row.target_locator,
      // A receipt names the head that was live when it was attested; a recorded head advance
      // (hermes-target-head.ts) leaves the born locator behind without changing the lineage.
      servedSessionIds: servedHermesHeads(this.db, { target_binding_id: row.target_binding_id,
        target_actor_id: row.actor_id, target_locator: row.target_locator,
        target_locator_digest: row.target_locator_digest }),
      lineageRootDigest: row.target_locator_digest,
      executorRuntimeIdentity: row.target_bind_executor_runtime_identity,
    });
    if (!receipt || receipt.receipt_digest !== row.attestation_digest) return null;
    try {
      return canonicalJson(receipt) === row.target_bind_receipt_json ? receipt : null;
    } catch {
      return null;
    }
  }

  /**
   * Authenticates a runtime and fences its authority in one check. The session secret
   * proves the session identity; the active binding tuple proves its current generation.
   */
  authenticateBoundSession(input: {
    roleKey: string;
    sessionId: string;
    sessionSecret: string;
    bindingGeneration: number;
  }): Decision<RoleBinding> {
    const authenticated = this.sessions.verifySecret(input.sessionId, input.sessionSecret);
    if (!authenticated.allowed) return authenticated as Decision<RoleBinding>;

    const binding = this.active(input.roleKey);
    if (
      !binding ||
      binding.sessionId !== input.sessionId ||
      binding.bindingGeneration !== input.bindingGeneration
    ) {
      return deny(ReasonCode.BINDING_GENERATION_STALE, "session is not the current role binding", {
        roleKey: input.roleKey,
        sessionId: input.sessionId,
        expectedGeneration: input.bindingGeneration,
        currentSessionId: binding?.sessionId ?? null,
        currentGeneration: binding?.bindingGeneration ?? null,
      });
    }
    return allow(ReasonCode.OK, binding);
  }

  history(roleKey: string): RoleBinding[] {
    return this.db
      .all<RawAssignment>(`SELECT * FROM assignments WHERE role_key = ? ORDER BY binding_generation`, [
        roleKey,
      ])
      .map(hydrate);
  }

  /**
   * #1486 — the role's newest assignment, whatever its status, on the runtime it last ran: its actor's
   * current session, read as `active` reads an ACTIVE one. `history` keeps each row's recorded session,
   * which a same-generation move leaves behind, so a binding moved and then revoked is read here. Null
   * when the role was never held.
   */
  latest(roleKey: string): RoleBinding | null {
    const row = this.db.get<RawAssignment>(
      `SELECT a.*,
              c.current_session_id AS live_session_id,
              c.current_session_incarnation AS live_session_incarnation
         FROM assignments a
         LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
        WHERE a.role_key = ?
        ORDER BY a.binding_generation DESC
        LIMIT 1`,
      [roleKey],
    );
    return row ? hydrate(row) : null;
  }

  /**
   * Creates the conversational actor a binding names (#449).
   *
   * The actor holds the live runtime pointer, so failover can replace the session without
   * touching the binding. `assignments.session_id` keeps recording the runtime at binding time,
   * which is why the composite owner tuple — and the FK from `runs` onto it — still resolves.
   */

  /**
   * The actor that already owns this target, or null when the target is new or unestablished.
   *
   * Refuses rather than guesses in the one case that would corrupt the bijection: a locator whose
   * binding names an actor that is no longer usable. A retired actor still owns its transcript —
   * `actor_target_bindings` is a lifetime relation, not an active-only one — so this returns it
   * and lets the caller's own lifecycle rules decide, instead of quietly minting a second owner.
   */
  private actorOwning(target: VerifiedTargetBinding | undefined): Decision<string | null> {
    if (!target) return allow(ReasonCode.OK, null);
    const row = this.db.get<{ target_actor_id: string }>(
      `SELECT target_actor_id FROM actor_target_bindings
        WHERE executor_kind = ? AND target_locator_digest = ?`,
      [target.executorKind, target.targetLocatorDigest],
    );
    return allow(ReasonCode.OK, row?.target_actor_id ?? null);
  }

  private sameTarget(
    left: VerifiedTargetBinding,
    right: VerifiedTargetBinding,
  ): boolean {
    return left.executorKind === right.executorKind &&
      left.targetLocator === right.targetLocator &&
      left.targetLocatorDigest === right.targetLocatorDigest;
  }

  /** Validates executor evidence before bind() writes its actor, assignment, or attestation. */
  private validateHermesTargetBindReceipt(
    authenticated: AuthenticatedTargetBinding,
    expected: {
      actorId: string;
      generation: number;
      requestedSessionId: string;
      lineageRootDigest: string;
    },
  ): Decision<ValidatedHermesTargetBindReceipt | null> {
    if (authenticated.protocolVersion !== HERMES_TARGET_BIND_PROTOCOL) return allow(ReasonCode.OK, null);
    if (authenticated.claimed.executorKind !== "hermes") {
      return deny(ReasonCode.CONFLICT, "Hermes target receipt does not name a Hermes target", {});
    }
    const expectedExecutorRuntimeIdentity = authenticated.expectedExecutorRuntimeIdentity;
    if (typeof expectedExecutorRuntimeIdentity !== "string" || expectedExecutorRuntimeIdentity.length === 0) {
      return deny(ReasonCode.CONFLICT, "Hermes target receipt has no expected executor runtime identity", {});
    }
    let receipt: HermesTargetBindReceipt | null;
    try {
      receipt = this.parseHermesTargetBindReceipt(authenticated.targetBindReceipt, {
        ...expected,
        executorRuntimeIdentity: expectedExecutorRuntimeIdentity,
      });
    } catch {
      receipt = null;
    }
    if (!receipt) {
      return deny(ReasonCode.CONFLICT, "Hermes target receipt is malformed or does not match the planned tuple", {});
    }
    let attestationDigest: string;
    try {
      attestationDigest = authenticated.attestationDigest;
    } catch (error) {
      return deny(ReasonCode.CONFLICT, "Hermes target receipt has no readable attestation digest", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (attestationDigest !== receipt.receipt_digest) {
      return deny(ReasonCode.CONFLICT, "Hermes target receipt digest disagrees with its attestation", {});
    }
    return allow(ReasonCode.OK, {
      receipt,
      canonicalJson: canonicalJson(receipt),
      attestationDigest,
      expectedExecutorRuntimeIdentity,
    });
  }

  /** Parses the closed protocol object and recomputes the digest over its seven public fields. */
  private parseHermesTargetBindReceipt(
    input: unknown,
    expected: {
      actorId: string;
      generation: number;
      requestedSessionId: string;
      /** Other heads the binding has served in its lineage; any of them may be the one requested. */
      servedSessionIds?: ReadonlySet<string>;
      lineageRootDigest: string;
      executorRuntimeIdentity?: string;
    },
  ): HermesTargetBindReceipt | null {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length !== HERMES_TARGET_BIND_RECEIPT_KEYS.length ||
      HERMES_TARGET_BIND_RECEIPT_KEYS.some((key) => !Object.hasOwn(record, key))
    ) return null;
    if (
      record.domain !== "hermes.target-bind" ||
      record.version !== 1 ||
      record.actor_id !== expected.actorId ||
      record.binding_generation !== expected.generation ||
      (record.requested_session_id !== expected.requestedSessionId &&
        !(typeof record.requested_session_id === "string" &&
          expected.servedSessionIds?.has(record.requested_session_id) === true)) ||
      record.lineage_root_digest !== expected.lineageRootDigest ||
      (expected.executorRuntimeIdentity !== undefined &&
        record.executor_runtime_identity !== expected.executorRuntimeIdentity) ||
      typeof record.executor_runtime_identity !== "string" ||
      record.executor_runtime_identity.length === 0 ||
      !Number.isSafeInteger(record.binding_generation) ||
      !isDigest(record.lineage_root_digest) ||
      !isDigest(record.receipt_digest)
    ) return null;
    const receipt: HermesTargetBindReceipt = {
      domain: record.domain,
      version: record.version,
      actor_id: record.actor_id,
      binding_generation: record.binding_generation,
      executor_runtime_identity: record.executor_runtime_identity,
      requested_session_id: record.requested_session_id,
      lineage_root_digest: record.lineage_root_digest,
      receipt_digest: record.receipt_digest,
    };
    const publicFields = {
      domain: receipt.domain,
      version: receipt.version,
      actor_id: receipt.actor_id,
      binding_generation: receipt.binding_generation,
      executor_runtime_identity: receipt.executor_runtime_identity,
      requested_session_id: receipt.requested_session_id,
      lineage_root_digest: receipt.lineage_root_digest,
    };
    return receipt.receipt_digest === digestOf(publicFields) ? receipt : null;
  }

  private restoredCeoActor(input: BindInput): Decision<string | null> {
    const restore = input.restoreCeo!;
    const target = input.authenticatedTarget;
    if (input.role !== Role.CEO || input.projectId || input.runId || input.taskId ||
        target?.protocolVersion !== HERMES_TARGET_BIND_PROTOCOL || target.claimed.executorKind !== "hermes") {
      return deny(ReasonCode.CONFLICT, "CEO restoration requires authenticated Hermes target proof", {});
    }
    const previous = this.db.get<{
      actor_id: string; binding_generation: number; session_id: string;
      session_incarnation: string; status: string;
    }>(`SELECT actor_id, binding_generation, session_id, session_incarnation, status
          FROM assignments WHERE role_key = 'CEO' ORDER BY binding_generation DESC LIMIT 1`);
    const actor = this.db.get<{
      kind: string; current_session_id: string; current_session_incarnation: string; retired_at: string | null;
    }>(`SELECT kind, current_session_id, current_session_incarnation, retired_at
          FROM conversational_actors WHERE actor_id = ?`, [restore.actorId]);
    if (!previous || previous.status !== "REVOKED" || previous.actor_id !== restore.actorId ||
        previous.binding_generation !== restore.generation || previous.session_id !== restore.sessionId ||
        previous.session_incarnation !== restore.incarnation || !actor || actor.kind !== Role.CEO ||
        actor.retired_at !== null || actor.current_session_id !== restore.sessionId ||
        actor.current_session_incarnation !== restore.incarnation) {
      return deny(ReasonCode.CONFLICT, "CEO restoration incumbent tuple changed", {});
    }
    const incumbent = this.sessions.get(restore.sessionId);
    const replacement = this.sessions.get(input.sessionId);
    if (!incumbent || incumbent.incarnation !== restore.incarnation ||
        !replacement || replacement.provider !== "hermes" || replacement.lifecycle !== SessionLifecycle.READY ||
        probeSessionLiveness(incumbent.osPid, incumbent.osProcessStartedAt) !== "DEAD" ||
        probeSessionLiveness(replacement.osPid, replacement.osProcessStartedAt) !== "ALIVE") {
      return deny(ReasonCode.CONFLICT, "CEO restoration requires a dead incumbent and live replacement", {});
    }
    const owner = this.actorOwning(target.claimed);
    if (!owner.allowed) return owner;
    if (owner.value !== null && owner.value !== restore.actorId) {
      return deny(ReasonCode.CONFLICT, "CEO restoration target belongs to another actor", {});
    }
    const existing = this.db.get<{ executor_kind: string; target_locator_digest: string }>(
      `SELECT executor_kind, target_locator_digest FROM actor_target_bindings WHERE target_actor_id = ?`,
      [restore.actorId],
    );
    if (existing && (existing.executor_kind !== target.claimed.executorKind ||
        existing.target_locator_digest !== target.claimed.targetLocatorDigest)) {
      return deny(ReasonCode.CONFLICT, "CEO restoration cannot change the actor lineage", {});
    }
    return allow(ReasonCode.OK, restore.actorId);
  }

  /** Finds the exact existing target-binding id or records a new one for this actor. */
  private targetBindingId(actorId: string, target: VerifiedTargetBinding): Decision<string> {
    const existing = this.db.get<{ target_binding_id: string; target_actor_id: string }>(
      `SELECT target_binding_id, target_actor_id FROM actor_target_bindings
        WHERE executor_kind = ? AND target_locator_digest = ?`,
      [target.executorKind, target.targetLocatorDigest],
    );
    if (existing) {
      if (existing.target_actor_id !== actorId) {
        return deny(ReasonCode.CONFLICT, "target is already bound to another actor", {
          actorId,
          targetActorId: existing.target_actor_id,
          executorKind: target.executorKind,
        });
      }
      return allow(ReasonCode.OK, existing.target_binding_id);
    }

    const targetBindingId = `tb_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    try {
      this.db.run(
        `INSERT INTO actor_target_bindings
           (target_binding_id, target_actor_id, executor_kind, target_locator,
            target_locator_digest, bound_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          targetBindingId,
          actorId,
          target.executorKind,
          target.targetLocator,
          target.targetLocatorDigest,
          this.clock.nowIso(),
        ],
      );
      return allow(ReasonCode.OK, targetBindingId);
    } catch (error) {
      return deny(
        ReasonCode.INTERNAL_ERROR,
        "target binding could not be recorded",
        { actorId, executorKind: target.executorKind, error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  private recordTargetAttestation(input: {
    targetBindingId: string;
    generation: number;
    assignmentId: string;
    sessionId: string;
    incarnation: string;
    protocolVersion: string;
    attestationDigest: string;
    targetBindReceiptJson: string | null;
    targetBindExecutorRuntimeIdentity: string | null;
  }): Decision<void> {
    try {
      this.db.run(
        `INSERT INTO actor_target_attestations
           (target_attestation_id, target_binding_id, binding_generation, assignment_id, executor_session_id,
            executor_session_incarnation, protocol_version, attestation_digest, target_bind_receipt_json,
            target_bind_executor_runtime_identity, attested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `ta_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          input.targetBindingId,
          input.generation,
          input.assignmentId,
          input.sessionId,
          input.incarnation,
          input.protocolVersion,
          input.attestationDigest,
          input.targetBindReceiptJson,
          input.targetBindExecutorRuntimeIdentity,
          this.clock.nowIso(),
        ],
      );
      return allow(ReasonCode.OK, undefined);
    } catch (error) {
      return deny(ReasonCode.INTERNAL_ERROR, "target attestation could not be recorded", {
        targetBindingId: input.targetBindingId,
        assignmentId: input.assignmentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private mintActor(role: string, sessionId: string, incarnation: string, actorId?: string): string {
    const exactActorId = actorId ?? `actor:${newAssignmentId()}`;
    this.db.run(
      `INSERT INTO conversational_actors
         (actor_id, kind, current_session_id, current_session_incarnation, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [exactActorId, role, sessionId, incarnation, this.clock.nowIso()],
    );
    return exactActorId;
  }

  private nextGeneration(roleKey: string): number {
    const row = this.db.get<{ maximum: number | null }>(
      `SELECT MAX(binding_generation) AS maximum FROM assignments WHERE role_key = ?`,
      [roleKey],
    );
    return (row?.maximum ?? 0) + 1;
  }

  private liveRunsOwnedBy(
    binding: Pick<RoleBinding, "roleKey" | "boundSessionId" | "bindingGeneration">,
  ): Array<{ run_id: string; state: string }> {
    return this.db.all<{ run_id: string; state: string }>(
      `SELECT run_id, state FROM runs
        WHERE owner_session_id = ? AND owner_binding_generation = ? AND owner_role_key = ?
          AND state IN (${LIVE_RUN_STATES.map(() => "?").join(",")})`,
      [binding.boundSessionId, binding.bindingGeneration, binding.roleKey, ...LIVE_RUN_STATES],
    );
  }
}

interface RawAssignment {
  assignment_id: string;
  role_key: string;
  role: Role;
  project_id: string | null;
  run_id: string | null;
  task_id: string | null;
  session_id: string;
  session_incarnation: string;
  binding_generation: number;
  mode: "PREFERRED" | "FALLBACK";
  status: "ACTIVE" | "REVOKED";
  created_at: string;
  /** Joined from the actor; null only where a binding's actor has no runtime yet. */
  live_session_id: string | null;
  live_session_incarnation: string | null;
}

const hydrate = (row: RawAssignment): RoleBinding => ({
  assignmentId: row.assignment_id,
  roleKey: row.role_key,
  role: row.role,
  projectId: row.project_id,
  runId: row.run_id,
  taskId: row.task_id,
  // The live runtime, resolved through the actor. COALESCE covers an actor that has not been
  // given a runtime yet; the binding's own value is the correct answer there.
  sessionId: row.live_session_id ?? row.session_id,
  sessionIncarnation: row.live_session_incarnation ?? row.session_incarnation,
  boundSessionId: row.session_id,
  boundSessionIncarnation: row.session_incarnation,
  bindingGeneration: row.binding_generation,
  mode: row.mode,
  status: row.status,
  createdAt: row.created_at,
});
