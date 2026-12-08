import { frontierReviewPolicy } from "../review/frontier-simplify-policy.ts";
import { MCP_MUTATION_RECOVERY } from "../core/mcp-recovery.ts";
import { randomUUID } from "node:crypto";

import { processGroupEmpty } from "../bootstrap/attempt-writer-group.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { readProcessStartToken } from "../core/process-argv.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { SessionLaunchCredential } from "../cto/cto-lifecycle.ts";
import { probeSessionLiveness } from "../daemon/dead-binding-recovery.ts";
import type { AuditLog } from "../db/audit.ts";
import { isTerminal } from "../domain/run-state.ts";
import { Role, type RoleBinding } from "../domain/types.ts";
import { HOLDER_CLAIMED_KINDS, MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import type { RunEngine } from "../run/run-engine.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import type { SessionAttestations } from "../session/session-attestations.ts";
import type { SessionRecord, SessionRegistry } from "../session/session-registry.ts";
import type {
  ConversationStep,
  ProviderAdapter,
  ProviderRegistry,
  SessionHandle,
  SessionRelayRoute,
  SessionTurnResult,
} from "./provider.ts";
import type { SessionTurnSpawnRequest } from "./cli-adapters.ts";

/**
 * The daemon's take-once launch channel, as the runtime driver uses it: open it, offer one
 * session's credential for exactly one turn, and take back whatever that turn's relay did not.
 */
export interface SessionCredentialDelivery {
  prepare(): Promise<Decision<void>>;
  provision(input: SessionLaunchCredential): Promise<Decision<void>>;
  /** True when the credential was still there to withdraw: the turn's relay never took it. */
  withdraw(externalSessionId: string): boolean;
}

export interface ProvisionedSessionRuntimePorts {
  readonly providers: Pick<ProviderRegistry, "requireForRole">;
  readonly sessions: Pick<SessionRegistry, "get">;
  readonly bindings: Pick<BindingRegistry, "active">;
  readonly attestations: SessionAttestations;
  readonly audit: AuditLog;
  /**
   * Where an in-band envelope's settlement is read. A trigger that names an outbox row is done when
   * that row has left PENDING — acknowledged over the authenticated relay, or rejected or expired —
   * and not when a turn for it exited 0.
   */
  readonly outbox: Pick<Outbox, "get" | "hasHolderMessagesFor">;
  /** Where a turn's in-band envelope's run is read, so an envelope naming an ended run is not served. */
  readonly runs: Pick<RunEngine, "get">;
}

export interface ProvisionedSessionRuntimeOptions {
  turnTimeoutMs?: number;
}

/** What a turn is for; each has its own conditions, read again immediately before the provider call. */
export type TurnPurpose = "attestation" | "probe" | "work";

/** One reason a role's session is woken; `id` is what makes a second wake for it a duplicate. */
export interface SessionWakeTrigger {
  id: string;
  kind: string;
  /**
   * A trigger caused by a verified Buzz mention carries the mention's gate: whether the mention's
   * identity, role and room still stand behind the role's current holder. A bootstrap PLAN recovery
   * trigger carries its own: whether its run still needs a PLAN from that exact owner; a bootstrap
   * result recovery trigger, whether its run still needs a result for that PLAN from that exact
   * owner. It is asked again at the turn's final check, immediately before the provider call, and a
   * turn none of whose triggers still holds is refused there. Absent on every other trigger, which
   * the final check never asks.
   */
  stillAdmissible?: () => boolean;
  /**
   * For a mention's trigger: whether the work it stands for was taken up, which for a mention is
   * whether its event is spent. Read when its turn has ended: such a trigger is marked handled only
   * when this answers true; otherwise it is released, as a refused turn's are. Read again when a
   * wake names it, and at its turn's final check before the provider call: a true answer refuses
   * it as a duplicate, however its event came to be spent.
   */
  served?: () => boolean;
}

/** The roles all of whose sessions this runtime drives: a run's BOOTSTRAP_CTO. Never a canonical role. */
const DRIVEN_ROLES: ReadonlySet<Role> = new Set([Role.BOOTSTRAP_CTO]);

interface HeldCredential {
  role: Role;
  sessionSecret: string;
  credentialEpoch: number;
}

interface TurnLane {
  /** The turn running now, and every one queued behind it; never two at once. */
  tail: Promise<unknown>;
  /** How many serialized operations are running or queued. */
  pending: number;
  /** The role key the session was last woken for; a coalesced follow-up turn is run for it. */
  roleKey: string | null;
  /** Triggers that arrived while a turn ran; they are served together by one follow-up turn. */
  coalesced: SessionWakeTrigger[];
  /**
   * Triggers queued (coalesced) or in the turn running now. A wake for one is refused: it would be a
   * second turn for work already on its way. Released when its turn ends, however it ended.
   */
  claimed: Set<string>;
  /**
   * Triggers that name no outbox row (an owner-message wake) whose turn completed: never run again.
   * An envelope trigger is never here: whether it is done is the outbox row's status, read at each
   * wake, so one a completed turn left PENDING — the model made no tool call, or its relay never
   * took the credential — is run again by the outbox's re-wake (review ROUND1-ESCAPE-01), and one a
   * failed turn left PENDING is too (review ACP-C1B-01).
   */
  handled: Set<string>;
}

/** Durable proof that one non-envelope wake trigger's work turn completed and handled it. */
export const SESSION_WAKE_TRIGGER_COMPLETED = "SESSION_WAKE_TRIGGER_COMPLETED";

/**
 * O4 (D2) — a work turn about to reach its provider, recorded before the spawn. Its `SESSION_TURN` names
 * it (`startedEventId`) once the provider has answered; one with no `SESSION_TURN` was started by a runtime
 * that never saw it end.
 */
export const SESSION_TURN_STARTED = "SESSION_TURN_STARTED";

/**
 * O4 (D2) — the process that turn's own spawn created (`pid`, and `startedAt`, its start token as the daemon
 * read it), recorded in the spawn's tick. While it is still that process the turn may still be running.
 */
export const SESSION_TURN_SPAWNED = "SESSION_TURN_SPAWNED";

/**
 * #246 C1b — drives a provisioned (non-canonical) CTO session's real headless runtime: the daemon's
 * one source of its turns, the holder of its credential, and the judge of its readiness.
 *
 * - **One conversation.** Every turn is a turn of the session's own provider conversation, in the
 *   session's fixed workdir. The caller says whether a turn opens it (`"new"`, the spawn's
 *   attestation) or continues it (`"resume"`, everything after), and the adapter passes exactly that.
 * - **The credential never travels as data.** The daemon keeps the plaintext in memory, offers it on
 *   the take-once launch channel for the length of one turn, and withdraws whatever that turn's
 *   relay did not take. Argv carries socket paths and the provider's conversation id; nothing else.
 * - **Readiness is authenticated.** `attest` checks the current credential and runtime liveness
 *   directly. The first work turn opens the conversation; readiness consumes no model turn.
 * - **Serialized.** A session runs one turn at a time. A wake that arrives while a turn runs is
 *   coalesced into one follow-up turn; a wake for a trigger queued or running is refused
 *   `SESSION_TURN_DUPLICATE`, and so is one for an envelope already settled, for an owner-message
 *   trigger a turn completed, or for a mention whose event is already spent. **Settled is the
 *   outbox's word, not the CLI's:** a turn that exited 0 without acknowledging its envelope
 *   settled nothing, so when its turn ends, however it ended, a
 *   still-PENDING envelope is released for the next wake that names it. That wake is the outbox's
 *   own re-wake, at most once per row per `IN_BAND_REWAKE_MS` and never past the row's TTL, so
 *   unacknowledged work is retried at that pace and never in a loop here. Turns start only from
 *   the existing event paths (an in-band dispatch, an owner message, a wake) and from the control
 *   plane's own spawn and recovery, the daemon's once-per-dispatch bootstrap PLAN recovery wake and
 *   once-per-PLAN bootstrap result recovery wake included; there is no timer here.
 *
 * In memory only: a restarted daemon holds no credential, and a session it holds none for cannot
 * run a turn until its credential is rotated and delivered again.
 */
export class ProvisionedSessionRuntime {
  #delivery: SessionCredentialDelivery | null = null;
  #route: SessionRelayRoute | null = null;
  readonly #held = new Map<string, HeldCredential>();
  /** Conversations not opened by a work turn yet; readiness no longer opens them. */
  readonly #newConversations = new Set<string>();
  readonly #lanes = new Map<string, TurnLane>();
  /** O4 (D2) — the `SESSION_TURN_STARTED` event ids of every turn this runtime started. */
  readonly #ownTurns = new Set<number>();
  /** O4 (D2) — those of them still running: the lane's current turn, never judged against itself. */
  readonly #runningTurns = new Set<number>();

  constructor(
    private readonly ports: ProvisionedSessionRuntimePorts,
    private readonly options: ProvisionedSessionRuntimeOptions = {},
  ) {}

  /** Whether every session of this role is driven here: a run's BOOTSTRAP_CTO, and no other role. */
  static drives(role: Role): boolean {
    return DRIVEN_ROLES.has(role);
  }

  /** The daemon's launch channel and socket paths. Until both are attached no turn can run. */
  attach(ports: { delivery?: SessionCredentialDelivery; route?: SessionRelayRoute }): void {
    if (ports.delivery) this.#delivery = ports.delivery;
    if (ports.route) this.#route = ports.route;
  }

  /** Whether the daemon holds this session's current credential to deliver. */
  holds(sessionId: string): boolean {
    const held = this.#held.get(sessionId);
    return held !== undefined && held.credentialEpoch === this.ports.sessions.get(sessionId)?.credentialEpoch;
  }

  /** Whether the daemon's launch channel and socket paths are attached: without both no relayed turn runs. */
  attachedToDaemon(): boolean {
    return this.#delivery !== null && this.#route !== null;
  }

  /**
   * Whether a turn of this session is running or queued here: any serialized operation (a work
   * turn, an attestation, a probe) or a coalesced follow-up still to run.
   */
  turnInProgress(sessionId: string): boolean {
    const lane = this.#lanes.get(sessionId);
    return lane !== undefined && (lane.pending > 0 || lane.coalesced.length > 0);
  }

  /**
   * Takes custody of a session's credential: the plaintext a spawn just issued, or the one a
   * rotation just replaced it with. Replaces any earlier one for the session.
   */
  adopt(sessionId: string, role: Role, sessionSecret: string, credentialEpoch: number): Decision<void> {
    if (!DRIVEN_ROLES.has(role)) {
      return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "this runtime drives provisioned sessions only: a bootstrap CTO", {
        sessionId,
        role,
      });
    }
    this.#held.set(sessionId, { role, sessionSecret, credentialEpoch });
    return allow(ReasonCode.OK, undefined);
  }

  /** Forgets a session's credential and the record of its triggers; a running turn finishes. */
  release(sessionId: string): void {
    this.#held.delete(sessionId);
    this.#newConversations.delete(sessionId);
    this.#lanes.delete(sessionId);
  }

  /** Authenticate the current credential and check runtime liveness without a model turn. */
  async attest(sessionId: string, conversation: ConversationStep): Promise<Decision<void>> {
    return this.#serialized(sessionId, async () => {
      const session = this.ports.sessions.get(sessionId);
      const held = this.#held.get(sessionId);
      if (!session || !held || held.credentialEpoch !== session.credentialEpoch || !this.#delivery || !this.#route) {
        return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "no current authenticated runtime route for this session", { sessionId });
      }
      const peer = { sessionId, sessionIncarnation: session.incarnation, sessionSecret: held.sessionSecret };
      const live = await this.#runtimeLiveness(session, held.role, conversation === "resume");
      if (!live.allowed) return live;
      // Keep the credential fence across the liveness await.
      const still = this.ports.attestations.attest(peer);
      if (!still.allowed) return still;
      if (this.#held.get(sessionId) !== held) {
        return deny(ReasonCode.SESSION_CREDENTIAL_EPOCH_STALE, "runtime credential custody changed", { sessionId });
      }
      if (conversation === "new" || !this.#turnAttempted(sessionId)) {
        this.#newConversations.add(sessionId);
      }
      return allow(ReasonCode.OK, undefined);
    });
  }

  /** Recovery checks runtime liveness directly; it never spends a model turn proving readiness. */
  async probe(sessionId: string): Promise<Decision<void>> {
    return this.#serialized(sessionId, async () => {
      const session = this.ports.sessions.get(sessionId);
      if (!session) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId });
      const role = this.#held.get(sessionId)?.role ?? Role.BOOTSTRAP_CTO;
      const live = await this.#runtimeLiveness(session, role, true);
      return live;
    });
  }

  async #runtimeLiveness(session: SessionRecord, role: Role, resume: boolean): Promise<Decision<void>> {
    const adapter = this.#adapterFor(session, role);
    if (!adapter.allowed) return adapter as Decision<void>;
    try {
      if (await adapter.value.probeRuntime() === "UNAVAILABLE") {
        return deny(ReasonCode.SESSION_NOT_READY, "the selected runtime is unavailable", { sessionId: session.sessionId });
      }
      const attempted = this.#turnAttempted(session.sessionId);
      const conversation = resume && attempted ? "resume" : "new";
      if (await adapter.value.probeSession(handleFor(session), { conversation }) === "UNAVAILABLE") {
        return deny(ReasonCode.SESSION_NOT_READY, "the provider no longer has this session", { sessionId: session.sessionId });
      }
      return allow(ReasonCode.OK, undefined);
    } catch (error) {
      return deny(ReasonCode.SESSION_NOT_READY, "the selected runtime liveness check failed", {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.name === "ProbeProcessGroupUnconfirmed" && "reap" in error
          ? { processGroup: error.reap } : {}),
      });
    }
  }

  /**
   * Runs a turn for the role's current holder because of `triggers`, or folds them into the turn
   * that follows the one already running. A trigger queued, running, or completed by an earlier
   * turn is dropped, as is one whose `served` already answers true, and a wake whose every trigger
   * is refused `SESSION_TURN_DUPLICATE`; a trigger whose turn failed is taken again. Answers at
   * once with what happened; the turn itself runs behind the answer.
   */
  wake(roleKey: string, triggers: readonly SessionWakeTrigger[]): Decision<"STARTED" | "COALESCED"> {
    const binding = this.ports.bindings.active(roleKey);
    if (!binding || !DRIVEN_ROLES.has(binding.role)) {
      return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "no provisioned session holds this role", { roleKey });
    }
    if (!this.holds(binding.sessionId)) {
      return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "the daemon holds no current credential for this session", {
        roleKey,
        sessionId: binding.sessionId,
      });
    }
    const settled = this.#turnInDoubt(binding.sessionId);
    if (!settled.allowed) return settled as Decision<"STARTED" | "COALESCED">;
    const lane = this.#lane(binding.sessionId);
    const fresh = triggers.filter((trigger, index) =>
      (!lane.claimed.has(trigger.id) || (lane.pending > 0 && (this.#isEnvelope(trigger.id) || trigger.served !== undefined) && !lane.coalesced.some((queued) => queued.id === trigger.id))) &&
      !lane.handled.has(trigger.id) &&
      !this.#settled(trigger.id) &&
      !this.#servedAlready(trigger, lane) &&
      triggers.findIndex((other) => other.id === trigger.id) === index);
    if (fresh.length === 0) {
      return deny(ReasonCode.SESSION_TURN_DUPLICATE, "every trigger of this wake is queued, running, settled or already handled; none is run twice", {
        roleKey,
        sessionId: binding.sessionId,
        triggers: triggers.map((trigger) => trigger.id),
      });
    }
    for (const trigger of fresh) lane.claimed.add(trigger.id);
    lane.roleKey = roleKey;
    if (lane.pending > 0) {
      lane.coalesced.push(...fresh);
      return allow(ReasonCode.OK, "COALESCED");
    }
    void this.#serialized(binding.sessionId, () => this.#workTurn(binding, fresh, lane));
    return allow(ReasonCode.OK, "STARTED");
  }

  /**
   * One work turn for the role's holder, serving every trigger handed to it. When it ends the
   * triggers are released. A completed turn marks handled only the triggers that name no outbox
   * row and records their exact ids durably; an envelope's own status says whether it is done, so
   * one the turn did not settle is left for the next wake that names it, as is every trigger of a
   * failed turn.
   */
  async #workTurn(
    binding: RoleBinding,
    triggers: readonly SessionWakeTrigger[],
    lane: TurnLane,
  ): Promise<Decision<void>> {
    let completed = false;
    // The mention triggers whose gate did not hold at the final check. The turn may still run for
    // the others, but these were not served by it: they are released, never marked handled.
    const notAdmitted = new Set<string>();
    // The triggers whose `served` already answered true at the final check: spent by another turn
    // (a running one that claimed a coalesced mention's message), so this turn drops them and they
    // are marked handled whether or not it runs for the others.
    const servedBefore = new Set<string>();
    // The envelopes no longer deliverable at the final check: settled since the wake (a revision withdrawn when its run
    // ended included), or naming a run that has ended. This turn does not serve them; they are released.
    const envelopesGone = new Set<string>();
    try {
      // A refused turn is not a completed one: its triggers are released, never marked handled.
      // The prompt is written after the final check, so a gated trigger dropped there without a
      // `served` answer (a plan recovery whose run moved on) is not named in it. A mention's trigger
      // keeps its place in the prompt whatever its gate answered, as it always has.
      const prompt = () => {
        const admitted = triggers.filter((trigger) =>
          !envelopesGone.has(trigger.id) && (trigger.served !== undefined || !notAdmitted.has(trigger.id)));
        const ownerMail = this.ports.outbox.hasHolderMessagesFor({ roleKey: binding.roleKey,
          bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
          sessionIncarnation: binding.sessionIncarnation });
        return workPrompt(binding, admitted, ownerMail, admitted.some((trigger) => this.#isUnjudgedReviewNotice(trigger)));
      };
      const turn = await this.#turn(binding.sessionId, "resume", prompt, {
        relay: true,
        timeoutMs: this.options.turnTimeoutMs ?? 30 * 60_000,
        purpose: "work",
        // Served while any trigger still wants it: an ordinary one always does, and a mention's
        // only while it is not already served and its gate holds, read at the final check below.
        admissible: () => {
          notAdmitted.clear();
          servedBefore.clear();
          envelopesGone.clear();
          for (const trigger of triggers) {
            if (trigger.served?.() === true) servedBefore.add(trigger.id);
            else if (this.#envelopeGone(trigger.id) !== null) envelopesGone.add(trigger.id);
            else if (trigger.stillAdmissible !== undefined && !trigger.stillAdmissible()) notAdmitted.add(trigger.id);
          }
          if (triggers.some((trigger) => !notAdmitted.has(trigger.id) && !servedBefore.has(trigger.id) && !envelopesGone.has(trigger.id))) {
            return allow(ReasonCode.OK, undefined);
          }
          if (envelopesGone.size > 0 && notAdmitted.size === 0) {
            const ended = [...envelopesGone].some((id) => this.#envelopeGone(id) === "RUN_ENDED");
            return deny(ended ? ReasonCode.RUN_ALREADY_TERMINAL : ReasonCode.SESSION_TURN_DUPLICATE,
              "the message that woke this turn was settled or its run ended before its provider call", {
              sessionId: binding.sessionId,
              purpose: "work",
              triggers: [...envelopesGone],
            });
          }
          return notAdmitted.size > 0
            ? deny(ReasonCode.ROLE_PEER_STALE, "the mention that woke this turn no longer stands behind its holder", {
                sessionId: binding.sessionId,
                purpose: "work",
              })
            : deny(ReasonCode.SESSION_TURN_DUPLICATE, "every trigger of this turn was already served before its provider call", {
                sessionId: binding.sessionId,
                triggers: [...servedBefore],
              });
        },
      });
      completed = turn.allowed;
      return turn.allowed ? allow(ReasonCode.OK, undefined) : (turn as Decision<void>);
    } finally {
      for (const trigger of triggers) lane.claimed.delete(trigger.id);
      for (const id of servedBefore) lane.handled.add(id);
      if (completed) {
        for (const trigger of triggers) {
          if (this.#isEnvelope(trigger.id) || notAdmitted.has(trigger.id)) continue;
          // A mention's trigger is handled by what actually happened in the turn, not by the gate's
          // answer before the provider call: a claim refused mid-turn, or never made, leaves its
          // message PENDING and the trigger released. A gated trigger with no `served` (a plan
          // recovery) that its turn ran for is handled like an ordinary one.
          if (trigger.served !== undefined && trigger.served() !== true) continue;
          lane.handled.add(trigger.id);
          this.ports.audit.record({
            kind: SESSION_WAKE_TRIGGER_COMPLETED,
            reasonCode: ReasonCode.OK,
            sessionId: binding.sessionId,
            roleKey: binding.roleKey,
            evidence: {
              triggerId: trigger.id,
              bindingGeneration: binding.bindingGeneration,
            },
          });
        }
      }
    }
  }

  /**
   * F1 — whether a trigger names a review-unavailable notice (`CandidatePipeline.noticeUnjudgedReview`): a
   * REVISION_REQUEST that asks for no revision. Only such a turn's prompt carries the line that says so, so every
   * other turn's prompt is exactly what it was.
   */
  #isUnjudgedReviewNotice(trigger: SessionWakeTrigger): boolean {
    const message = this.ports.outbox.get(trigger.id);
    return message?.kind === MessageKind.REVISION_REQUEST && (message.payload as { stage?: unknown } | null)?.stage === "review-unavailable";
  }

  /** Whether this trigger names an outbox row: its settlement is then the row's, not this lane's. */
  #isEnvelope(triggerId: string): boolean {
    return this.ports.outbox.get(triggerId) !== null;
  }

  /**
   * A trigger whose `served` already answers true has nothing left to run, whichever turn served it
   * (a mention released mid-call whose event a later ordinary turn claimed included), rather than
   * only one this lane's own turn marked handled: a wake that names it is a duplicate, and it is
   * marked handled so the next one is refused without asking again. A trigger with no `served`
   * (every ordinary one) is never judged here.
   */
  #servedAlready(trigger: SessionWakeTrigger, lane: TurnLane): boolean {
    if (trigger.served?.() !== true) return false;
    lane.handled.add(trigger.id);
    return true;
  }

  /** An envelope that has left PENDING — acknowledged, rejected or expired — has nothing left to run. */
  #settled(triggerId: string): boolean {
    const envelope = this.ports.outbox.get(triggerId);
    return envelope !== null && envelope.status !== "PENDING" &&
      !(HOLDER_CLAIMED_KINDS.has(envelope.kind) && envelope.status === "SENT");
  }

  /**
   * At a turn's final check: why the envelope a trigger names is no longer deliverable — SETTLED since the wake,
   * or RUN_ENDED (it names a run that has ended) — or null while it still is, or when the trigger names no row.
   */
  #envelopeGone(triggerId: string): "SETTLED" | "RUN_ENDED" | null {
    const envelope = this.ports.outbox.get(triggerId);
    if (envelope === null) return null;
    if (this.#settled(triggerId)) return "SETTLED";
    const run = envelope.runId === null ? undefined : this.ports.runs.get(envelope.runId);
    return run && isTerminal(run.state) ? "RUN_ENDED" : null;
  }

  /**
   * Runs `body` after every earlier operation on this session. When the last queued operation
   * finishes, the triggers that coalesced meanwhile are served by exactly one follow-up turn,
   * provided the session still holds the role they woke.
   */
  #serialized<T>(sessionId: string, body: () => Promise<Decision<T>>): Promise<Decision<T>> {
    const lane = this.#lane(sessionId);
    lane.pending += 1;
    const run = lane.tail.then(body, body);
    lane.tail = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      lane.pending -= 1;
      if (lane.pending > 0 || lane.coalesced.length === 0 || this.#lanes.get(sessionId) !== lane) return;
      const binding = lane.roleKey === null ? null : this.ports.bindings.active(lane.roleKey);
      const triggers = lane.coalesced.splice(0).filter((trigger) => !this.#settled(trigger.id) && trigger.served?.() !== true);
      if (triggers.length === 0) return;
      if (!binding || binding.sessionId !== sessionId || !this.holds(sessionId)) {
        // Nothing can run them now; they are released, so a later wake that names them is taken.
        for (const trigger of triggers) lane.claimed.delete(trigger.id);
        return;
      }
      void this.#serialized(sessionId, () => this.#workTurn(binding, triggers, lane));
    });
    return run;
  }

  #lane(sessionId: string): TurnLane {
    let lane = this.#lanes.get(sessionId);
    if (!lane) {
      lane = { tail: Promise.resolve(), pending: 0, roleKey: null, coalesced: [], claimed: new Set(), handled: new Set() };
      this.#lanes.set(sessionId, lane);
    }
    return lane;
  }

  /**
   * One turn. With the relay, the held credential is offered on the launch channel for exactly
   * this turn and withdrawn after it, taken or not; without it the turn reaches nothing.
   */
  async #turn(
    sessionId: string,
    conversation: ConversationStep,
    /** The prompt, or how to write it once the final check below has passed. */
    prompt: string | (() => string),
    turn: {
      relay: boolean;
      timeoutMs: number;
      purpose: TurnPurpose;
      /** Whether the turn's triggers still want it, asked last before the provider call; a refusal is the turn's. */
      admissible?: () => Decision<void>;
    },
  ): Promise<Decision<SessionTurnResult>> {
    const refused = (decision: Decision<void>): Decision<SessionTurnResult> => {
      this.ports.audit.record({
        kind: "SESSION_TURN_REFUSED",
        reasonCode: decision.reasonCode,
        sessionId,
        evidence: { purpose: turn.purpose, step: conversation },
      });
      return decision as Decision<SessionTurnResult>;
    };
    const session = this.ports.sessions.get(sessionId);
    if (!session) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId });
    const held = this.#held.get(sessionId);
    // With no credential held (a recovery's `probe`), the adapter is the bootstrap CTO's, the one role driven here.
    const adapter = this.#adapterFor(session, held?.role ?? Role.BOOTSTRAP_CTO);
    if (!adapter.allowed) return adapter as Decision<SessionTurnResult>;
    const provider = adapter.value;
    if (!provider.runSessionTurn) {
      return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "the provider adapter cannot run a session turn", {
        sessionId,
        provider: session.provider,
      });
    }
    const handle = handleFor(session);
    let delivered = false;
    // O4 — the entry this turn's credential waits in on the launch channel, kept so that the turn's own
    // spawn can be pinned in it (`pinTurn`).
    let launch: SessionLaunchCredential | null = null;
    if (turn.relay) {
      if (!this.#route || !this.#delivery) {
        return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "no route to the daemon is attached for a session turn", {
          sessionId,
        });
      }
      if (!held || held.credentialEpoch !== session.credentialEpoch) {
        return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "the daemon holds no current credential for this session", {
          sessionId,
          credentialEpoch: session.credentialEpoch,
        });
      }
      const prepared = await this.#delivery.prepare();
      if (!prepared.allowed) return prepared as Decision<SessionTurnResult>;
      // A credential left over from a turn that never withdrew it is not this turn's to reuse.
      this.#delivery.withdraw(handle.externalSessionId);
      launch = {
        sessionId,
        sessionIncarnation: session.incarnation,
        externalSessionId: handle.externalSessionId,
        sessionSecret: held.sessionSecret,
      };
      const provisioned = await this.#delivery.provision(launch);
      if (!provisioned.allowed) return provisioned as Decision<SessionTurnResult>;
      delivered = true;
    }
    // #246 C4 — immediately before the provider call, after every await above: the answer on entry
    // is not reused. A turn refused here never reaches the provider, and its credential is taken back.
    // The credential it prepared must still be the session's: the same epoch (no rotation during the
    // awaits) and the same custody (nothing adopted over it or released).
    if (turn.relay) {
      const current = this.ports.sessions.get(sessionId);
      if (current?.credentialEpoch !== session.credentialEpoch || this.#held.get(sessionId) !== held) {
        if (delivered) this.#delivery!.withdraw(handle.externalSessionId);
        return refused(deny(ReasonCode.SESSION_CREDENTIAL_EPOCH_STALE, "the credential this turn prepared is no longer the session's", {
          sessionId,
          preparedEpoch: session.credentialEpoch,
          currentEpoch: current?.credentialEpoch ?? null,
        }));
      }
    }
    // O4 (D2) — never a second turn of a conversation while an earlier runtime's turn of it may still run.
    const settled = this.#turnInDoubt(sessionId);
    if (!settled.allowed) {
      if (delivered) this.#delivery!.withdraw(handle.externalSessionId);
      return refused(settled);
    }
    // And, last, the triggers' own gate: a turn left with no trigger to serve (woken only by
    // mentions whose identity, role or room no longer stands behind this holder, or that another
    // turn has already served) is refused here with the gate's own answer, after every await and
    // with no provider contact. Like every refusal above it is not a completed turn.
    const wanted = turn.admissible?.();
    if (wanted !== undefined && !wanted.allowed) {
      if (delivered) this.#delivery!.withdraw(handle.externalSessionId);
      return refused(wanted);
    }
    const text = typeof prompt === "string" ? prompt : prompt();
    const opens = turn.purpose === "work" && this.#newConversations.has(sessionId);
    // O4 (D2) — the turn's intent, durable before its provider spawns: a runtime that starts after this
    // one died sees that the conversation was attempted (`#turnAttempted`) and that this turn may still be
    // running (`#turnInDoubt`), not only what a returned turn recorded.
    const intent = this.ports.audit.record({
      kind: SESSION_TURN_STARTED,
      sessionId,
      evidence: { purpose: turn.purpose, step: opens ? "new" : conversation },
    });
    if (!intent.allowed) {
      if (delivered) this.#delivery!.withdraw(handle.externalSessionId);
      return refused(intent as Decision<unknown> as Decision<void>);
    }
    const startedEventId = intent.value;
    this.#ownTurns.add(startedEventId);
    this.#runningTurns.add(startedEventId);
    // D2-R2 — set only by the adapter's positive statement that nothing of this turn outlives it.
    let processGroupEnded = false;
    if (opens) {
      this.#newConversations.delete(sessionId);
      conversation = "new";
    }
    let result: SessionTurnResult;
    try {
      const request: SessionTurnSpawnRequest = {
        handle,
        conversation,
        prompt: text,
        timeoutMs: turn.timeoutMs,
        correlationId: `turn_${randomUUID()}`,
        relay: turn.relay ? this.#route : null,
        onSpawn: (pid) => this.#recordTurnProcess(sessionId, startedEventId, pid, launch),
        onProcessGroupEnded: () => {
          processGroupEnded = true;
        },
      };
      result = await provider.runSessionTurn(request);
    } catch (error) {
      result = {
        ok: false,
        text: "",
        exitCode: null,
        error: error instanceof Error ? error.message : String(error),
        providerSessionId: null,
        durationMs: 0,
      };
    } finally {
      if (delivered) {
        const untaken = this.#delivery!.withdraw(handle.externalSessionId);
        if (untaken) {
          this.ports.audit.record({
            kind: "SESSION_CREDENTIAL_NOT_TAKEN",
            reasonCode: ReasonCode.SESSION_ATTESTATION_FAILED,
            sessionId,
            evidence: { purpose: turn.purpose, step: conversation },
          });
        }
      }
    }
    // #1104 — a turn that left its own process group unconfirmed is not a completed turn, whatever it
    // answered: it is refused below with the group named, and nothing more is signalled to it.
    const completed = result.ok && result.processGroup === undefined;
    this.ports.audit.record({
      kind: "SESSION_TURN",
      reasonCode: completed ? ReasonCode.OK : ReasonCode.SESSION_TURN_FAILED,
      sessionId,
      // `step` and `sameConversationId`, not "conversation": the audit stores no field named for
      // a conversation's content, and a key ending in it is redacted as one.
      evidence: {
        purpose: turn.purpose,
        step: conversation,
        relay: turn.relay,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        sameConversationId: result.providerSessionId === handle.externalSessionId,
        // #1104 — the turn's own process group, when its cleanup could not confirm it ended.
        ...(result.processGroup === undefined ? {} : { processGroup: result.processGroup }),
        // O4 (D2) — the start this turn ends, and (D2-R2) only when the adapter confirmed it, that its
        // process group ended with it. An unconfirmed cleanup is never recorded as an end.
        startedEventId,
        ...(processGroupEnded && result.processGroup === undefined ? { processGroupEnded: true } : {}),
      },
    });
    this.#runningTurns.delete(startedEventId);
    if (!completed) {
      return deny(
        ReasonCode.SESSION_TURN_FAILED,
        result.processGroup === undefined
          ? "the session's turn did not complete as its own conversation"
          : `the session's turn did not confirm its own process group ${result.processGroup.pgid} ended`,
        {
          sessionId,
          purpose: turn.purpose,
          step: conversation,
          exitCode: result.exitCode,
          sameConversationId: result.providerSessionId === handle.externalSessionId,
          ...(result.processGroup === undefined ? {} : { processGroup: result.processGroup }),
        },
      );
    }
    return allow(ReasonCode.OK, result);
  }

  /**
   * O4 — a turn's spawn, reported in its own tick (`SessionTurnSpawnRequest`): the pid the daemon's own
   * spawn returned and that process's start token, read here from the kernel and never taken from a
   * report. A relayed turn's pending launch entry is pinned to it before the CLI can start the MCP child
   * that asks for the credential; and (D2) it is recorded durably, so a restarted daemon can tell whether
   * the turn is still running. The session never reports either value.
   */
  #recordTurnProcess(sessionId: string, startedEventId: number, pid: number, launch: SessionLaunchCredential | null): void {
    const startedAt = readProcessStartToken(pid);
    if (launch !== null) launch.pin = { pid, startToken: startedAt };
    this.ports.audit.record({ kind: SESSION_TURN_SPAWNED, sessionId, evidence: { startedEventId, pid, startedAt } });
  }

  /** O4 (D2) — whether a turn of this session's conversation was ever started, returned or not. */
  #turnAttempted(sessionId: string): boolean {
    return [SESSION_TURN_STARTED, "SESSION_TURN"].some((kind) =>
      this.ports.audit.byKind(kind).some((event) => event.sessionId === sessionId));
  }

  /**
   * O4 (D2, D2-R2) — refuses while an earlier turn of this session's conversation may still be running.
   * Fails closed: an earlier turn counts as ended only on positive evidence, and everything else keeps the
   * conversation in doubt (`CONVERSATION_TURN_IN_DOUBT`) until that evidence exists.
   *
   * - Its `SESSION_TURN` records `processGroupEnded`: the adapter confirmed its group was seen empty after
   *   its signal, or that it spawned nothing. A failed turn with an unconfirmed cleanup records no end.
   * - Or the process its spawn recorded is observed gone: its group (the leader's pid) is empty, `kill(-pgid,
   *   0)` ESRCH (`processGroupEmpty`), and the leader is DEAD by `probeSessionLiveness` (ESRCH, or a start
   *   token read back that differs). A live member, EPERM, a token that cannot be read, or an unrecognised
   *   one is not that evidence.
   *
   * A start with neither is in doubt — including one whose spawn was never recorded — with one exception:
   * a turn this very runtime started, saw return, and whose adapter reported no process (a provider that
   * does not report spawns). That one is serialized by this runtime's own lane, as every turn was before
   * D2. The lane's current turn is never judged against itself.
   */
  #turnInDoubt(sessionId: string): Decision<void> {
    const ofSession = (kind: string) => this.ports.audit.byKind(kind).filter((event) => event.sessionId === sessionId);
    const ends = new Map(ofSession("SESSION_TURN").map((event) => [event.evidence["startedEventId"], event.evidence] as const));
    const spawns = new Map(ofSession(SESSION_TURN_SPAWNED).map((event) => [event.evidence["startedEventId"], event.evidence] as const));
    for (const started of ofSession(SESSION_TURN_STARTED)) {
      const startedEventId = started.eventId;
      if (this.#runningTurns.has(startedEventId)) continue;
      const end = ends.get(startedEventId);
      if (end?.["processGroupEnded"] === true) continue;
      const spawn = spawns.get(startedEventId);
      const pid = spawn?.["pid"];
      if (typeof pid === "number") {
        const startedAt = spawn?.["startedAt"];
        if (processGroupEmpty(pid) === true &&
          probeSessionLiveness(pid, typeof startedAt === "string" ? startedAt : null) === "DEAD") continue;
      } else if (spawn === undefined && end !== undefined && this.#ownTurns.has(startedEventId)) {
        continue;
      }
      return deny(ReasonCode.CONVERSATION_TURN_IN_DOUBT, "an earlier turn of this conversation is not proven to have ended", {
        sessionId,
        startedEventId,
        pid: typeof pid === "number" ? pid : null,
        ended: end !== undefined,
      });
    }
    return allow(ReasonCode.OK, undefined);
  }

  #adapterFor(session: SessionRecord, role: Role): Decision<ProviderAdapter> {
    try {
      return allow(ReasonCode.OK, this.ports.providers.requireForRole(session.provider, role));
    } catch {
      return deny(ReasonCode.SESSION_RUNTIME_UNAVAILABLE, "no adapter is registered for the session's provider and role", {
        sessionId: session.sessionId,
        provider: session.provider,
        role,
      });
    }
  }
}

/**
 * The provider's own conversation id is the incarnation's prefix (`CtoLifecycle.spawn` records
 * `<externalSessionId>#<spawn time>`); the control plane's `ses_cto_…` alias means nothing to it.
 */
const handleFor = (session: SessionRecord): SessionHandle => ({
  externalSessionId: session.incarnation.split("#")[0] ?? session.sessionId,
  provider: session.provider,
  model: session.model,
  effort: session.effort,
  pid: null,
  ...(session.workdir ? { workdir: session.workdir } : {}),
});

/** How many `plan_submit` calls one turn makes for one run before it stops correcting its PLAN. */
export const PLAN_SUBMISSIONS_PER_TURN = 4;

/**
 * What planning a run means, in the words both the RUN_DISPATCH line and the recovery line use: the
 * contract is read through `contract_get`, which for a project-less bootstrap also carries the
 * `bootstrapPlanGuide`, and a refused PLAN is corrected from the refusal's own evidence.
 */
const PLAN_STEPS =
  "read mcp__acp-cto__contract_get for that run; if it carries bootstrapPlanDigest, read mcp__acp-cto__bootstrap_plan_get and submit that digest with runId and idempotencyKey, without plan or tasks; otherwise write a PLAN that satisfies its contract, following the bootstrapPlanGuide it returns when there is one; " +
  "submit the PLAN with mcp__acp-cto__plan_submit; use the same key for an identical retry. " + MCP_MUTATION_RECOVERY + " " +
  `Only after proving non-execution, correct a refused PLAN from its evidence and submit the new request with a new key, at most ${PLAN_SUBMISSIONS_PER_TURN} plan_submit calls for that run in this turn`;

/**
 * The audit kind that records one bootstrap PLAN recovery wake, for its run, the owner's binding
 * generation and the acknowledged RUN_DISPATCH (`evidence.bindingGeneration`, `evidence.messageId`).
 * `audit_events` is append only, so a daemon that starts again reads the wake as already made.
 */
export const BOOTSTRAP_PLAN_RECOVERY_WAKE = "BOOTSTRAP_PLAN_RECOVERY_WAKE";

const PLAN_RECOVERY_KIND_PREFIX = "plan recovery: run ";

/** The wake kind that tells a run's owner why it was woken: its run still has no PLAN. */
export const planRecoveryTriggerKind = (runId: string): string => `${PLAN_RECOVERY_KIND_PREFIX}${runId} has no PLAN`;

/** The trigger id of one recovery wake: the runtime refuses a second wake for it as a duplicate. */
export const planRecoveryTriggerId = (runId: string, bindingGeneration: number, messageId: string): string =>
  `bootstrap-plan-recovery:${runId}:${bindingGeneration}:${messageId}`;

/**
 * What submitting a project-less bootstrap run's result means once its PLAN is accepted, in the words
 * both the result directive and the result recovery line use. Review entry needs no task success: the
 * PLAN's task is the external create, which the control plane settles at CEO CONFIRM from the
 * producer's create receipt and the activation result (CEO 1792120507). The blind review runs inside
 * `result_submit`; it needs nothing more.
 */
const RESULT_STEPS =
  "submit the result of its current PLAN with mcp__acp-cto__result_submit, its resultSummary and recommendation taken from that PLAN and a new idempotencyKey; " +
  "result_submit runs the blind review itself and answers when it is done. " +
  "Do not provision a worker or submit a task receipt for that run: its task is settled by the control plane at CEO CONFIRM";

/**
 * The audit kind that records one bootstrap result recovery wake, for its run, the owner's binding
 * generation and the PLAN it has no result for (`evidence.bindingGeneration`, `evidence.planDigest`).
 * `audit_events` is append only, so a daemon that starts again reads the wake as already made.
 */
export const BOOTSTRAP_RESULT_RECOVERY_WAKE = "BOOTSTRAP_RESULT_RECOVERY_WAKE";

const RESULT_RECOVERY_KIND_PREFIX = "result recovery: run ";

/** The wake kind that tells a run's owner why it was woken: its run has a PLAN and no result for it. */
export const resultRecoveryTriggerKind = (runId: string): string => `${RESULT_RECOVERY_KIND_PREFIX}${runId} has a PLAN and no result`;

/** The trigger id of one result recovery wake: the runtime refuses a second wake for it as a duplicate. */
export const resultRecoveryTriggerId = (runId: string, bindingGeneration: number, planDigest: string): string =>
  `bootstrap-result-recovery:${runId}:${bindingGeneration}:${planDigest}`;

/**
 * The audit kind that records one bootstrap review retry wake: the run's current candidate, frozen
 * from its current PLAN, whose latest blind review ended unavailable (`evidence.bindingGeneration`,
 * `evidence.candidateSnapshotDigest`, `evidence.unavailableEventId`). Append only, as above.
 */
export const BOOTSTRAP_REVIEW_RETRY_WAKE = "BOOTSTRAP_REVIEW_RETRY_WAKE";

const REVIEW_RETRY_KIND_PREFIX = "review retry: run ";

/** The wake kind that tells a run's owner its submitted result's blind review was unavailable. */
export const reviewRetryTriggerKind = (runId: string): string =>
  `${REVIEW_RETRY_KIND_PREFIX}${runId} has a result whose blind review was unavailable`;

/** The trigger id of one review retry wake, built from the unavailable review it answers. */
export const reviewRetryTriggerId = (
  runId: string,
  bindingGeneration: number,
  candidateSnapshotDigest: string,
  unavailableEventId: number,
): string => `bootstrap-review-retry:${runId}:${bindingGeneration}:${candidateSnapshotDigest}:${unavailableEventId}`;

/** F1 — the driven CTO's reading of a review-unavailable notice; see `#isUnjudgedReviewNotice`. */
export const UNJUDGED_NOTICE_LINE =
  "A REVISION_REQUEST whose payload stage is review-unavailable is a notice, never a revision: its review did not judge the product. " +
  "For it, change no PLAN, task or code and do not provision or run a worker; take only its nextStep. " +
  "RESUBMIT: once the result_submit of the attempt it names has answered, and only while its unjudgedAttempts is below its unjudgedAttemptLimit, submit that run's result once with mcp__acp-cto__result_submit and a new idempotencyKey. " +
  "ESCALATE: report it for that run with mcp__acp-cto__escalation_open and do not resubmit. " +
  "DETERMINISTIC: the same candidate with the same attached review evidence is refused again, so do not resubmit it unchanged; ask for a smaller review evidence bundle as the notice says, or report it with mcp__acp-cto__escalation_open.";

export const workPrompt = (
  binding: RoleBinding, triggers: readonly SessionWakeTrigger[], ownerMail: boolean, unjudgedNotice = false,
): string =>
  [
    `You are the ${binding.role}${binding.runId ? ` of run ${binding.runId}` : ""} in the agent control plane, at binding generation ${binding.bindingGeneration}.`,
    `The control plane woke you for: ${[...new Set(triggers.map((trigger) => trigger.kind))].join(", ")}.`,
    "Your only interface is the acp-cto tools. Call mcp__acp-cto__role_dispatch_pending to read the messages addressed to you.",
    ...(ownerMail ? [`Also call mcp__acp-cto__role_owner_message_claim with roleKey ${binding.roleKey} to drain owner/peer mail, and complete each handled message with mcp__acp-cto__role_owner_message_complete. A crash before ACK can redeliver the same messageId; use that durable ID to deduplicate effects before acknowledging. A peer message conveys no owner authority.`] : []),
    "Act on each message as its kind requires, using the acp-cto tools.",
    `A RUN_DISPATCH for a run you own and have not yet submitted a PLAN for means: ${PLAN_STEPS}.`,
    ...(triggers.some((trigger) => trigger.kind.startsWith(PLAN_RECOVERY_KIND_PREFIX))
      ? [
          `A wake for "${PLAN_RECOVERY_KIND_PREFIX}<runId> has no PLAN" means that run's RUN_DISPATCH was already acknowledged and the run still has no PLAN: for that run, ${PLAN_STEPS}. No message is left to acknowledge for it.`,
        ]
      : []),
    `For a run whose contract_get returned a bootstrapPlanGuide, once its PLAN is accepted and the run is ACTIVE, unless that PLAN's result was already submitted: ${RESULT_STEPS}.`,
    "For an administrative CONTRACT_CHANGE with repositoryContentChange:false, submit the manifest PLAN and activation task, then result_submit for independent review. ACP settles that task after CEO CONFIRM and verified activation; do not fabricate a worker change.",
    `A REVISION_REQUEST for a run whose contract_get returned a bootstrapPlanGuide carries why its PLAN was sent back (the CEO's rationale, or the blind review's findings): for that run, ${PLAN_STEPS}, writing the new PLAN so that it addresses that reason. If the run is ACTIVE, submit the new PLAN's result first, as above; a run the CEO sent back is ACTIVE again with its next RUN_DISPATCH.`,
    ...(unjudgedNotice ? [UNJUDGED_NOTICE_LINE] : []),
    "An ESCALATION_REPLY is the CEO's resolution of the escalation it names (its escalationId) for a run you are the current owner of: act on it only when it is addressed to you as that run's current owner and names that run's escalation, and then only for that run. " +
      "Carry out its resolution, for example by planning that run again or submitting its result again as the lines above direct. " +
      "The resolution never bypasses the blind review or the CEO's CONFIRM: a new PLAN still goes through mcp__acp-cto__plan_submit and a result through mcp__acp-cto__result_submit, each with its normal gates. " +
      "If carrying out the resolution fails or is refused, report the refusal or failure for that run with mcp__acp-cto__escalation_open.",
    ...(triggers.some((trigger) => trigger.kind.startsWith(RESULT_RECOVERY_KIND_PREFIX))
      ? [
          `A wake for "${RESULT_RECOVERY_KIND_PREFIX}<runId> has a PLAN and no result" means that run's current PLAN was accepted and no result was submitted for it: for that run, ${RESULT_STEPS}. No message is left to acknowledge for it.`,
        ]
      : []),
    ...(triggers.some((trigger) => trigger.kind.startsWith(REVIEW_RETRY_KIND_PREFIX))
      ? [
          `A wake for "${REVIEW_RETRY_KIND_PREFIX}<runId> has a result whose blind review was unavailable" means the blind review of that run's submitted result could not be constituted and can now be retried: for that run, even though its result was already submitted, ${RESULT_STEPS}. Its PLAN is unchanged: do not submit a new PLAN, since submitting the same result again reviews the same frozen candidate. No message is left to acknowledge for it.`,
        ]
      : []),
    "A HANDOFF_PACKAGE is accepted with mcp__acp-cto__handoff_ack for its handoffId.",
    "When nothing addressed to you remains, reply with a one-line summary of what you did.",
    frontierReviewPolicy(),
  ].join("\n");
