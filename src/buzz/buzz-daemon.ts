import { readBuzzSubscriberConfig } from "./buzz-mention-subscriber.ts";
import { watchSubscriberConfig } from "./subscriber-config-watch.ts";
import { CanonicalSessionRegistry } from "../registry/canonical-session-registry.ts";
import { ProvisionedSessionRuntime } from "../runtime/provisioned-session-runtime.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ControlPlane } from "../app/control-plane.ts";
import { SELF_CLAIM_EXECUTOR_KIND, canonicalBuzzChannelFor, unsubscribedRoomRefusal, type CanonicalAdoptableSession, type SubscribedBuzzRooms } from "../registry/canonical-self-claim.ts";
import { BuzzBindChallenges, buzzBindContentOf } from "./buzz-bind-challenge.ts";
import { watchChannelReceipts, type ChannelQueueDeps } from "./buzz-channel-queue.ts";
import { REPLY_KIND_TAG, replyParentOf } from "./buzz-channel.ts";
import { closeAnsweredCtoQuestions, recordCtoQuestion } from "./cto-question-reminders.ts";
import { enqueueAdHocNotice, NotificationKind } from "../ceo/ceo-incident-notices.ts";
import { appendChannelInbox } from "./buzz-channel-files.ts";
import { BUZZ_MENTION_ADDRESSED_TO, nativeStallReporter, startBuzzMentionSubscriberFromStateDir, type BuzzMentionAdmission, type BuzzMentionAdmissionReporter, type BuzzMentionAdmissionRequest, type BuzzMentionDeliveryBinding, type BuzzMentionEvent, type BuzzMentionIdentityJudgement, type BuzzMentionRegistry, type BuzzMentionSink, type BuzzMentionProbeRefusalReporter, type BuzzMentionRecoveryScope, type BuzzMentionStallReport, type BuzzMentionStallReporter, type BuzzMentionStallRouter, type BuzzMentionSubscriberHandle, type BuzzMentionVerdict, type BuzzRelaySocketFactory, type BuzzSubscriberIdentityRooms, type BuzzSubscriberScheduler } from "./buzz-mention-subscriber.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { readCeoRecord } from "../session/ceo-buzz-identity.ts";
import { isReasonCode, ReasonCode } from "../core/reason-codes.ts";
import { wholeSecondFloor } from "../db/migrations.ts";
import { IngressGuard, ingressSignature, type IngressPolicy } from "../ingress/ingress-guard.ts";
import { BuzzMessageIngress, buzzMessageNonce, buzzMessageSigningRequest, deliverBuzzMessage, ownerMessagePointerOf, type BuzzMentionRouter, type BuzzMessageIngressInput, type BuzzMessageTurnPort, type BuzzPeerRegistry, type CeoTurnDelivery } from "../ingress/buzz-message.ts";
import { Role, SessionLifecycle, roleKeyFor, type FailureClass, type RoleBinding } from "../domain/types.ts";
import { OUTBOX_LIFECYCLE, transition, type OutboxStatus } from "../domain/lifecycles.ts";
import type { CeoTurnOutcome, GatewayEventSource } from "../runtime/hermes-gateway-conversation.ts";
import type { RoleConversationPort } from "../mcp/role-conversation.ts";
import { digestOf, sha256 } from "../core/digest.ts";
import { MessageKind } from "../outbox/envelope.ts";
import { HOLDER_CLAIMED_KIND_SQL, outboxDeliveryReadback } from "../outbox/outbox.ts";

/** #1449 — the daemon's Buzz wiring: mention admission, the subscriber, message ingress and room checks, over the composition root. */

/**
 * #246 C1b — one wake, routed by who holds the role now: a provisioned session's headless runtime
 * runs (or coalesces) a turn of its conversation; a PRIMARY_CTO's window has its channel rung
 * (#1441); anyone else is not written to at all and reads its own mail. A wake names what it is
 * for, so the runtime can refuse one it already ran; a wake that names nothing is its own trigger.
 * `ring` names the rows to ring the window for when they are not `ids` (an owner message's wake
 * names no runtime trigger, but its row).
 */
export const wakeRoleHolder = async (
  cp: Pick<ControlPlane, "bindings" | "sessionRuntime" | "config">,
  roleKey: string,
  cause: { kind: string; ids: readonly string[]; ring?: readonly string[]; stillAdmissible?: () => boolean; served?: () => boolean },
): Promise<Decision<void>> => {
  const holder = cp.bindings.active(roleKey);
  // Only a run's BOOTSTRAP_CTO is driven here. Nothing is written into any other session: a PRIMARY_CTO's channel is rung
  // and reads the rows from the daemon's records itself (`windowBacklog`), and the row waits durably either way.
  if (!holder || !ProvisionedSessionRuntime.drives(holder.role)) {
    if (holder?.role === Role.PRIMARY_CTO && holder.projectId !== null) ringWindow(cp.config.databasePath, holder.projectId, cause.ring ?? cause.ids);
    return allow(ReasonCode.OK, undefined);
  }
  const ids = cause.ids.length > 0 ? cause.ids : [`${cause.kind}:${randomUUID()}`];
  const woke = cp.sessionRuntime.wake(roleKey, ids.map((id) => ({
    id,
    kind: cause.kind,
    // A mention's gate rides with its trigger to the runtime's final check before the provider call.
    ...(cause.stillAdmissible === undefined ? {} : { stillAdmissible: cause.stillAdmissible }),
    ...(cause.served === undefined ? {} : { served: cause.served }),
  })));
  return woke.allowed ? allow(ReasonCode.OK, undefined) : (woke as Decision<void>);
};

/**
 * Rings a CTO window's channel through the inbox beside the database it reads, `<stateDir>/state.sqlite`; a database kept
 * anywhere else has no channel reading it. A ring that cannot be written loses nothing: the rows stay PENDING, and the
 * channel drains them at its start and on the next ring.
 */
const ringWindow = (databasePath: string, projectId: string, messageIds: readonly string[]): void => {
  if (basename(databasePath) !== "state.sqlite") return;
  try {
    appendChannelInbox(dirname(databasePath), projectId, messageIds);
  } catch {
    process.stderr.write("Buzz channel inbox: a ring could not be written; the rows stay pending\n");
  }
};

/**
 * Rings a PRIMARY_CTO window's channel after every committed switch that leaves the role ACTIVE (#1610). A switch carries the
 * role's PENDING and SENT owner and CEO messages to the new holder by id, and the new holder's channel can have run its first
 * drain before the switch committed: rung, it reads them again. Off the committing call stack; nothing to carry, no ring.
 */
export const ringWindowOnBindingSwitch = (cp: Pick<ControlPlane, "bindings" | "config" | "db">): void => {
  cp.bindings.onSwitch((binding) => {
    if (binding.role !== Role.PRIMARY_CTO || binding.projectId === null || binding.status !== "ACTIVE") return;
    const projectId = binding.projectId;
    setImmediate(() => {
      let carried: string[];
      try {
        carried = cp.db.all<{ message_id: string }>(
          `SELECT message_id FROM outbox WHERE role_key = ? AND binding_generation = ? AND status IN ('PENDING','SENT')
              AND kind IN (${HOLDER_CLAIMED_KIND_SQL})`,
          [binding.roleKey, binding.bindingGeneration],
        ).map((row) => row.message_id);
      } catch {
        return;
      }
      // Rung whether or not anything is carried: the conversation the role left learns of the move now, not at the next message.
      ringWindow(cp.config.databasePath, projectId, carried.length > 0 ? carried : [`role-switch:${binding.roleKey}:${binding.bindingGeneration}`]);
    });
  });
};

/** A daemon-owned local hop from the authenticated Buzz relay to the CEO conversation port. */
export interface LocalBuzzMessageIngress {
  socketPath: string;
  /** Whether the ingress socket is accepting connections now: its server's own state, false once closed. */
  readonly listening: boolean;
  /**
   * The exact admission seam this socket serves (#760 Part C).
   *
   * Exposed rather than rebuilt, because the daemon's own relay subscriber now feeds the same
   * path a person's CLI feeds, and *one* seam is the whole requirement: replay refusal, the owner
   * allowlist, the `(buzz, nonce)` slot and the `OWNER_MESSAGE` row all have exactly one authority
   * today. A subscriber that constructed a second ingress and a second port would have made a
   * second one — and the two would agree until the first time a message arrived on both.
   */
  readonly seam: {
    readonly ingress: BuzzMessageIngress;
    readonly port: BuzzMessageTurnPort;
    /** The role port `port.wakeRole` wakes, so a mention's wake can carry its context to it. */
    readonly roleConversation: RoleConversationPort | null;
  };
  close(): Promise<void>;
}

/**
 * The roles a Buzz `p` tag may address.
 *
 * Every role the daemon binds, not the subset that happens to have a live-peer port today. The
 * two questions are different: which role a tag names is a fact about the registry, and whether
 * that role can be reached is a fact about who is attached. Narrowing the first by the second
 * would turn a session that is CTO of two projects into an unambiguous single answer whenever
 * only one of them had a peer — the ambiguity would disappear at exactly the moment it matters.
 */
const MENTIONABLE_ROLES: readonly Role[] = [Role.CEO, Role.PRIMARY_CTO, Role.BOOTSTRAP_CTO];

/**
 * `p` tag → role, through the two things that already know the answer.
 *
 * `sessions.buzz_actor_id` is the mapping — written only by an authenticated `bindBuzzActor`,
 * unique across live sessions, and never a display name or a room address. `currentBindingsForRoles` is the registry's answer
 * to "who holds which role right now", resolved through the actor rather than through the
 * assignment's own session column, so a conversation that survived a failover is found on the
 * runtime it is on rather than the one it was created on.
 *
 * One session legitimately holds several roles — the CTO of two projects, or a bootstrap binding
 * beside a primary one — so this returns all of them and lets the ingress refuse.
 */
const buzzMentionRouter = (cp: ControlPlane): BuzzMentionRouter => ({
  rolesFor: (mention) => {
    const actor = mention.trim();
    if (actor.length === 0) return [];
    // A live session only. A stopped one may still carry the column — the unique index excludes
    // terminal lifecycles precisely so a respawn can take the identity back — and mail for a
    // role must not be resolved onto a runtime that has gone.
    const session = cp.db.get<{ session_id: string }>(
      `SELECT session_id FROM sessions
        WHERE buzz_actor_id = ? AND lifecycle IN ('READY','DRAINING')`,
      [actor],
    );
    if (!session) return [];
    return currentBindingsForRoles(cp, MENTIONABLE_ROLES)
      .filter((binding) => binding.sessionId === session.session_id)
      .map((binding) => binding.roleKey);
  },
  retainEvent: (event) => {
    const existing = cp.db.get<{ payload_json: string }>("SELECT payload_json FROM buzz_events WHERE event_id = ?", [event.id]);
    if (existing) return digestOf(JSON.parse(existing.payload_json)) === digestOf(event)
      ? allow(ReasonCode.OK, undefined)
      : deny(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "the event ID already names different signed bytes");
    cp.db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [event.id, JSON.stringify(event)]);
    return allow(ReasonCode.OK, undefined);
  },
  journalUnbound: (record) => {
    cp.audit.record({
      kind: "BUZZ_MENTION_TARGET_UNBOUND",
      reasonCode: ReasonCode.MENTION_TARGET_UNBOUND,
      actor: record.actor,
      evidence: {
        channel: "buzz",
        conversation: record.conversation,
        nonce: buzzMessageNonce(record.eventId),
        target: record.mention,
        // The count, not the keys. Which roles a tag nearly reached is the operator's question
        // and the registry answers it; putting them on the relay's side of this boundary would
        // tell an unaddressed sender the deployment's role topology.
        candidates: record.candidates.length,
        // Which of the five failures this was. A bare count of unbound events cannot separate
        // "the relay stopped attaching tags" from "this runtime is the CTO of two projects", and
        // those are different repairs.
        shape: record.shape,
      },
    });
  },
});

/**
 * The CEO as the daemon's one record names it (`readCeoRecord`, the same read every CTO channel makes): the newest CEO
 * assignment, its Buzz identity and its standing, whether or not a runtime is bound now. `active` is a bound CEO;
 * `runtime-lost` keeps mail queued for the same identity's return; `decision` is refused by the peer rule.
 */
export const buzzPeerRegistry = (cp: ControlPlane): BuzzPeerRegistry => ({
  currentCeo: () => {
    const ceo = readCeoRecord(cp.db);
    if (!ceo) return null;
    return {
      bindingGeneration: ceo.generation,
      sessionId: ceo.sessionId,
      channelIdentity: ceo.identity,
      standing: ceo.standing,
      sameIdentitySince: ceo.sameIdentitySince,
      generationStartedAt: ceo.createdAt,
      recoveryBoundary: null,
      channelIdentityReused: false,
    };
  },
  primaryCtoFor: (mention) => {
    const channelIdentity = mention.trim();
    if (channelIdentity.length === 0) return null;
    const session = cp.db.get<{ session_id: string; buzz_address: string | null }>(
      `SELECT session_id, buzz_address FROM sessions
        WHERE buzz_actor_id = ? AND lifecycle IN ('READY','DRAINING')`,
      [channelIdentity],
    );
    if (!session) return null;
    const held = currentBindingsForRoles(cp, MENTIONABLE_ROLES).filter(
      (binding) => binding.sessionId === session.session_id,
    );
    const only = held.length === 1 ? held[0] : undefined;
    if (!only || only.role !== Role.PRIMARY_CTO) return null;
    return {
      roleKey: only.roleKey,
      bindingGeneration: only.bindingGeneration,
      sessionId: only.sessionId,
      channel: session.buzz_address,
    };
  },
  nowMs: () => cp.clock.now().getTime(),
});

export interface BuzzMessageIngressOptions {
  ownerActors: readonly string[];
  /** The CEO's one turn transport, the Hermes Gateway; absent, a turn is refused before it reaches anyone. */
  gatewayConversation?: (text: string, source: GatewayEventSource) => Promise<CeoTurnOutcome>;
  /**
   * B2's live-peer port, for events addressed to a role by `p` tag.
   *
   * Optional, and its absence fails closed rather than open: with no port every resolved role
   * is unreachable, so a mention is refused with `ROLE_PEER_ABSENT` and nothing is delivered.
   * A composition that forgets to wire it loses delivery, never gains a wrong recipient.
   */
  roleConversation?: RoleConversationPort;
}

/** Build the shared daemon/relay admission path independently of its local socket transport. */
export const createBuzzMessageIngress = (
  cp: ControlPlane,
  policy: IngressPolicy,
  options: BuzzMessageIngressOptions,
): LocalBuzzMessageIngress["seam"] => {
  if (!policy.secret || policy.secret.trim().length === 0) {
    throw new Error("Buzz message ingress requires a non-empty signing secret");
  }

  const guard = new IngressGuard(cp.db, cp.clock, cp.audit, { buzz: policy });
  // `policy.allowedActors` is the relay credential's list and admits every ACTIVE Buzz channel
  // identity; `ownerActors` is who may speak to the CEO as the owner. Passing the first for the
  // second is the defect this argument exists to make impossible to write by accident.
  //
  // The fourth is the peer rule (#1038), and it is how the CEO reaches the CTO without being on the
  // owner list: the CEO binding's own Buzz channel identity, toward its bound PRIMARY_CTO only.
  const ingress = new BuzzMessageIngress(
    guard,
    options.ownerActors,
    buzzMentionRouter(cp),
    buzzPeerRegistry(cp),
  );
  const roleConversation = options.roleConversation ?? null;
  const port: BuzzMessageTurnPort = {
    deliverToCeo: (text, source) =>
      deliverAsCeoTurn(text, source, options.gatewayConversation),
    // Read at claim time, from the binding registry rather than from the peer: the fence is
    // "which CEO generation was this turn claimed under", and the peer cannot be its own
    // authority for that. Telegram's production composition still passes none (#639's seam is
    // unwired there), so this is the first path that records a real generation on a claim.
    bindingGeneration: () => cp.bindings.active(roleKeyFor(Role.CEO))?.bindingGeneration ?? null,
    // The database's own transaction, not a second one built here. `Db.tx` joins an outer
    // transaction rather than opening a nested one, so the guard's insert, the outbox's insert and
    // the claim's compare-and-set all land inside this single BEGIN IMMEDIATE.
    atomically: (body) => cp.db.tx(body),
    activeRoleTarget: (roleKey) => {
      const binding = cp.bindings.active(roleKey);
      return binding
        ? {
            bindingGeneration: binding.bindingGeneration,
            targetSessionId: binding.sessionId,
            createdAt: binding.createdAt,
          }
        : null;
    },
    // ACP-R1-04 — the role's own membership history in this room (`role_room_memberships`): its
    // first join there, recorded when a binding, a runtime move or an address change put its runtime
    // on the room. Never a session's current address or the current runtime pointer read now, so
    // moving into a room does not backdate the role's history there, a later runtime in the same
    // room keeps the first join, and unread same-room mail survives generation changes (#5).
    //
    // CEO decision 5f6ab731 (c): a room v51 anchored (`role_room_history_unknown`) admits mail signed
    // before the migration — the deploy's stop window — only on that anchor's own authority, and only
    // while nothing has changed since the migration: the role's binding generation, runtime session and
    // room are exactly the anchored ones, no SESSION_BUZZ_ADDRESS_CHANGED for that session was
    // recorded since (A→B→A cannot hide), and no runtime move of the role was recorded after it
    // (S→T→S cannot hide). Unrelated session writes at restart do not change this proof. Each change
    // record commits in the transaction that changes the address or runtime; new bindings advance
    // the generation. This is read from the records each time, never from a
    // remembered flag; change ordering uses the migration's durable audit high-water, never wall-clock
    // equality. Otherwise the floor there is the migration itself. Only migration-derived floors
    // round up (`wholeSecondFloor`; FCR-12), refusing and recording mail in a fractional floor's
    // own second. Stored timestamps keep their precision.
    // CEO bc1d8d46: fresh memberships and plain bindings keep signedSince's round-down contract.
    // Buzz signs whole seconds, so mail signed less than one second BEFORE a fresh binding can
    // be admitted. This time boundary never bypasses signature, room, current-binding, generation
    // or revoke checks; it never applies to a migration-derived floor.
    recipientHistorySince: (roleKey, conversation) => {
      const row = cp.db.get<{
        joined_at: string; unknown_before: string | null; known_since: string | null; anchored_room: string | null; anchored_generation: number | null;
        anchored_session: string | null; current_generation: number | null; current_session: string | null; current_room: string | null;
        audit_high_water: number | null; last_address_change_id: number | null; last_move_id: number | null;
      }>(
        `SELECT m.joined_at, u.unknown_before, u.known_since, u.audit_high_water, u.room AS anchored_room, u.binding_generation AS anchored_generation,
                u.session_id AS anchored_session, a.binding_generation AS current_generation,
                s.session_id AS current_session, s.buzz_address AS current_room,
                (SELECT MAX(e.event_id) FROM audit_events e WHERE e.kind = 'SESSION_BUZZ_ADDRESS_CHANGED' AND e.session_id = u.session_id) AS last_address_change_id,
                (SELECT MAX(e.event_id) FROM audit_events e WHERE e.kind = 'BINDING_RUNTIME_MOVED' AND e.role_key = m.role_key) AS last_move_id
           FROM role_room_memberships m
           LEFT JOIN role_room_history_unknown u ON u.role_key = m.role_key
           LEFT JOIN assignments a ON a.role_key = m.role_key AND a.status = 'ACTIVE'
           LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
           LEFT JOIN sessions s ON s.session_id = COALESCE(c.current_session_id, a.session_id)
          WHERE m.role_key = ? AND m.conversation = ?`,
        [roleKey, conversation],
      );
      if (!row) return null;
      // A role's migration marker also survives joins to new rooms; only its backfilled membership
      // is migration-derived. Fallback and future anchors may equal unknown_before, so keep them here.
      if (row.unknown_before === null || row.anchored_room !== conversation || row.known_since !== row.joined_at) {
        return row.joined_at;
      }
      if (Date.parse(row.joined_at) >= Date.parse(row.unknown_before)) {
        return wholeSecondFloor(row.joined_at);
      }
      const unchangedSinceMigration = row.anchored_room === conversation && row.current_room === conversation &&
        row.anchored_generation !== null && row.anchored_generation === row.current_generation &&
        row.anchored_session !== null && row.anchored_session === row.current_session &&
        row.audit_high_water !== null &&
        (row.last_address_change_id === null || row.last_address_change_id <= row.audit_high_water) &&
        (row.last_move_id === null || row.last_move_id <= row.audit_high_water);
      return wholeSecondFloor(unchangedSinceMigration ? row.joined_at : row.unknown_before);
    },
    existingRoleMessage: (input) => {
      const row = cp.db.get<{ message_id: string }>(`SELECT message_id FROM outbox
        WHERE role_key = ? AND kind IN ('OWNER_MESSAGE','PEER_MESSAGE')
          AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.sourceNonce') END) IN (?, ?) ORDER BY created_at, rowid LIMIT 1`,
        [input.roleKey, buzzMessageNonce(input.eventId), buzzMessageNonce(input.eventId, input.roleKey)]);
      const message = row ? cp.outbox.get(row.message_id) : null;
      if (!message) return allow(ReasonCode.OK, null);
      if (!["PENDING", "SENT"].includes(message.status)) return allow(ReasonCode.OK,
        { messageId: message.messageId, status: message.status });
      const pointer = ownerMessagePointerOf(message.payload);
      const source = pointer ? cp.db.get<{ actor: string; payload_json: string }>(
        "SELECT actor, payload_json FROM inbound_messages WHERE channel = ? AND nonce = ?",
        [pointer.sourceChannel, pointer.sourceNonce]) : null;
      let payload: Record<string, unknown> | null = null;
      try { payload = source ? JSON.parse(source.payload_json) as Record<string, unknown> : null; } catch { /* refused below */ }
      let text = payload?.["text"];
      if (typeof payload?.["sourceEventId"] === "string") {
        const shared = cp.db.get<{ payload_json: string }>("SELECT payload_json FROM buzz_events WHERE event_id = ?", [payload["sourceEventId"]]);
        const event = shared ? JSON.parse(shared.payload_json) as Record<string, unknown> : null;
        text = event && digestOf(event) === payload["sourceEventDigest"] ? event["content"] : null;
      }
      return source?.actor === input.actor && payload?.["conversation"] === input.conversation && text === input.text &&
        pointer?.sourcePayloadDigest === digestOf(payload)
        ? allow(ReasonCode.OK, { messageId: message.messageId, status: message.status })
        : deny(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "the event already names a different admitted delivery");
    },
    queuedRoleMessage: (nonce) => {
      const row = cp.db.get<{ message_id: string }>(`SELECT message_id FROM outbox
        WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE')
          AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.sourceNonce') END) = ? LIMIT 1`, [nonce]);
      return row ? cp.outbox.get(row.message_id) : null;
    },
    enqueueOwnerMessage: (input) => {
      const enqueued = cp.outbox.enqueue({
        // The `(buzz, nonce)` slot the guard just consumed *is* the idempotency of this row. A
        // fresh key would let one event id enqueue twice if it ever reached here twice, and the
        // outbox's own duplicate suppression is the second line under the ingress replay refusal
        // rather than a different rule.
        idempotencyKey: `${input.principal}-message:${input.nonce}`,
        roleKey: input.roleKey,
        bindingGeneration: input.bindingGeneration,
        targetSessionId: input.targetSessionId,
        runId: null,
        // #1038: a peer's row is a kind of its own, so its holder is told it is not the owner's.
        kind: input.principal === "peer" ? MessageKind.PEER_MESSAGE : MessageKind.OWNER_MESSAGE,
        payload: input.pointer,
      });
      if (!enqueued.allowed) return enqueued as Decision<{ messageId: string }>;
      // Suppression is a *replay* answer, and on this path it can only be reached by a redelivery
      // whose ingress row is gone: `admit` refuses a live `(buzz, nonce)` slot as a replay long
      // before anything reaches here, and `IngressGuard.prune` keeps that slot alive for as long as
      // its turn claim is unresolved. So the row this hands back is one whose claim has already
      // been resolved and pruned — 24 hours and one settled turn ago.
      //
      // Returning it would be the fourth way an owner loses a message: outbox rows are never
      // pruned, so the caller would be handed a terminal row's id, told "Stored for the role", and
      // a *fresh* turn claim would be attached to an outbox row nothing can ever settle. Refusing
      // rolls the whole admission back, which leaves no spent nonce and no claim — the relay is
      // told plainly that this event id is spent rather than being told it was queued.
      if (enqueued.reasonCode === ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED) {
        return deny(
          ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED,
          "this event id already has an owner-message row, so nothing new was queued for it",
          { messageId: enqueued.value.messageId, ...outboxDeliveryReadback(enqueued.value) },
        );
      }
      return allow(enqueued.reasonCode, { messageId: enqueued.value.messageId });
    },
    wakeRole: async (roleKey, messageId) =>
      roleConversation
        ? await wakeRoleHolder(cp, roleKey, { kind: "owner message", ids: [], ring: [messageId] })
        : deny(ReasonCode.ROLE_PEER_ABSENT, "no role conversation listener is configured", {
            roleKey,
          }),
  };
  return { ingress, port, roleConversation };
};

/** The canonical session entries, when canonical activation is configured: one per CTO identity. */
export interface BuzzMentionCanonicalEntries {
  readonly sessions: readonly CanonicalAdoptableSession[];
}

/**
 * One identity's admission, with the line `primaryCtoBindingFor` prints when it refuses.
 *
 * Every condition is read here, in one place, because neither half is enough alone: an ACTIVE
 * PRIMARY_CTO assignment whose live runtime is not this READY session, and a READY session holding
 * no such assignment, are both refused. When canonical activation names this identity, the
 * binding's project must also be the one its entry names. The session's room is reported, and the
 * subscriber requires it to be one of the rooms its identity listens in.
 */
export const judgeBuzzMentionIdentity = (
  cp: ControlPlane,
  canonical: BuzzMentionCanonicalEntries | null,
  pubkey: string,
): { judgement: BuzzMentionIdentityJudgement; said: string; detail: Record<string, unknown> } => {
  const refuse = (reason: string, said: string, detail: Record<string, unknown> = {}) => ({
    judgement: { verdict: "EXCLUDED", reason } as const,
    said,
    detail,
  });
  const channelIdentity = pubkey.trim();
  if (channelIdentity.length === 0) return refuse("CHANNEL_IDENTITY_EMPTY", "the channel identity is empty");
  const session = cp.db.get<{
    session_id: string;
    incarnation: string;
    buzz_actor_id: string | null;
    buzz_address: string | null;
  }>(
    `SELECT session_id, incarnation, buzz_actor_id, buzz_address FROM sessions
      WHERE buzz_actor_id = ? AND lifecycle IN ('READY','DRAINING')`,
    [channelIdentity],
  );
  // effective() lists positive entitlements only. Read negative authority before that projection:
  // neither an env override nor a new channel key for the same canonical conversation revives it.
  const configured = canonical?.sessions.find((entry) => entry.buzzActorId === channelIdentity);
  // v57: a row a claimed, unrevoked transfer of the same project and Buzz actor superseded is the moved-away
  // conversation's tombstone, not the project's or its actor's, so it no longer speaks against the channel;
  // it still does against a session that is that conversation's runtime, and retirement still does.
  const revoked = cp.db.get(
    `SELECT 1 FROM canonical_session_entitlements e
      WHERE (e.revoked_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM project_retirements r WHERE r.project_id = e.project_id)
        OR EXISTS (SELECT 1 FROM projects p WHERE p.project_id = e.project_id AND p.retired_at IS NOT NULL))
        AND (((e.buzz_actor_id = ? OR e.session_uuid = ? OR e.project_id = ?)
            AND NOT EXISTS (SELECT 1 FROM canonical_entitlement_transfers t
              WHERE t.project_id = e.project_id AND t.buzz_actor_id = ? AND t.claimed_at IS NOT NULL AND t.revoked_at IS NULL))
          OR EXISTS (SELECT 1 FROM conversational_actors c
            JOIN actor_target_bindings tb ON tb.target_actor_id = c.actor_id
            WHERE c.current_session_id = ? AND tb.executor_kind = ? AND tb.target_locator = e.session_uuid))`,
    [channelIdentity, configured?.sessionUuid ?? null, configured?.projectId ?? null, channelIdentity,
      session?.session_id ?? null, SELF_CLAIM_EXECUTOR_KIND],
  ) || (configured && cp.db.get(
    `SELECT 1 FROM project_retirements WHERE project_id = ?
      UNION SELECT 1 FROM projects WHERE project_id = ? AND retired_at IS NOT NULL`,
    [configured.projectId, configured.projectId],
  ));
  if (revoked) return refuse("CANONICAL_ENTITLEMENT_REVOKED", "the canonical entitlement is revoked or its project is retiring");
  if (!session || session.buzz_actor_id === null) {
    return refuse("NO_LIVE_SESSION", "no READY or DRAINING session carries this channel identity", {
      sessionsWithThisActor: cp.db.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sessions WHERE buzz_actor_id = ?`,
        [channelIdentity],
      )[0]?.n ?? 0,
    });
  }
  const held = currentBindingsForRoles(cp, MENTIONABLE_ROLES).filter(
    (binding) => binding.sessionId === session.session_id,
  );
  const only = held.length === 1 ? held[0] : undefined;
  if (!only) {
    return refuse("NO_SINGLE_MENTIONABLE_ROLE", "that session holds no single mentionable role", {
      heldForSession: held.length,
      roles: held.map((binding) => binding.role),
      projects: cp.projects.list().length,
    });
  }
  if (only.role !== Role.PRIMARY_CTO) {
    return refuse("NOT_PRIMARY_CTO", "the one role that session holds is not PRIMARY_CTO", { role: only.role });
  }
  const entry = new CanonicalSessionRegistry(cp.db).effective(canonical?.sessions ?? [])
    .find((one) => one.buzzActorId === channelIdentity);
  if (entry && entry.projectId !== only.projectId) {
    return refuse("PROJECT_MISMATCH", "the binding's project is not the one its canonical entry names");
  }
  // A canonical entry names one conversation. The binding must be that conversation's, by the same
  // authority the reattach admits a holder with: the assignment's actor carries the claude-cli
  // target for the entry's session UUID and digest, and that actor's live runtime is this exact
  // session and incarnation. A READY runtime under an ACTIVE assignment without it is not the
  // canonical session, and missing evidence is refused, never assumed.
  if (entry && !canonicalTargetHolds(cp, only.assignmentId, entry.sessionUuid, session.session_id, session.incarnation)) {
    return refuse("CANONICAL_TARGET_UNVERIFIED", "the binding is not the canonical session its entry names");
  }
  // The stored column travels back with the answer rather than being assumed equal to the lookup
  // key. `WHERE buzz_actor_id = ?` is SQLite's comparison, and the subscriber re-runs it in
  // constant time before it will speak for the role.
  return {
    judgement: {
      verdict: "ADMITTED",
      binding: {
        roleKey: only.roleKey,
        buzzActorId: session.buzz_actor_id,
        bindingGeneration: only.bindingGeneration,
        sessionId: only.sessionId,
        ...(only.projectId === null ? {} : { projectId: only.projectId }),
        room: session.buzz_address,
      },
    },
    said: "",
    detail: {},
  };
};

/**
 * Whether `assignmentId` is an ACTIVE PRIMARY_CTO assignment whose actor is bound to the canonical
 * conversation `sessionUuid` (executor, locator and digest) and is served right now by exactly
 * `sessionId` at `incarnation`. The join is the one canonical reattach admits a holder by.
 */
const canonicalTargetHolds = (
  cp: ControlPlane,
  assignmentId: string,
  sessionUuid: string,
  sessionId: string,
  incarnation: string,
): boolean =>
  (cp.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM assignments a
       JOIN conversational_actors c ON c.actor_id = a.actor_id AND c.retired_at IS NULL
       JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
      WHERE a.assignment_id = ? AND a.role = ? AND a.status = 'ACTIVE'
        AND tb.executor_kind = ? AND tb.target_locator = ? AND tb.target_locator_digest = ?
        AND c.current_session_id = ? AND c.current_session_incarnation = ?`,
    [assignmentId, Role.PRIMARY_CTO, SELF_CLAIM_EXECUTOR_KIND, sessionUuid, sha256(sessionUuid), sessionId, incarnation],
  )?.n ?? 0) === 1;

/**
 * The registry answer the relay subscriber preflights against (#760 Part C).
 *
 * Deliberately narrower than `buzzMentionRouter`'s. That one answers "which roles does this tag
 * name", for an envelope somebody else already decided to send; this one answers "may this daemon
 * open a socket and speak *as* this identity", and the two are not the same question. A session
 * holding the CEO binding as well as a CTO one is a perfectly good delivery address and is not
 * something this daemon may subscribe as: the subscriber asserts one role over one NIP-42
 * connection, and an identity with a second role has no single thing to assert.
 *
 * So: a live session, exactly one mentionable binding, and that binding a `PRIMARY_CTO`. Anything
 * else is `null` (or, asked through `judgeIdentity`, an exclusion with its reason), and it excludes
 * that identity alone: the subscriber's other identities are judged on their own answers.
 */
export const buzzMentionSubscriberRegistry = (
  cp: ControlPlane,
  canonical: BuzzMentionCanonicalEntries | null = null,
): BuzzMentionRegistry => ({
  // Four ways to answer `null`, and until 2026-09-16 they were one silent `null` between them.
  //
  // Measured that day: the subscriber refused at every start with "identities[0] does not currently
  // hold a live PRIMARY_CTO binding", while the same question answered *yes* everywhere it could be
  // asked from outside — the live database's rows, this exact code against a copy of them, the
  // deployed generation's own build of it, and a `ControlPlane` built over the copy. Five
  // hypotheses were eliminated by measurement (identity mismatch, key derivation, startup
  // ordering, database preconditions, deployed-versus-current build) and the refusal still could
  // not be attributed, because the one thing nobody could see was which of these four lines the
  // live process took.
  //
  // A refusal that does not say what it refused costs a day of narrowing from the outside. So each
  // return says which condition failed and what it saw. `reason` is a fixed string, never a value
  // read from the request, and the numbers are counts — a pubkey is public but this stays a
  // diagnostic about the deployment's own shape rather than an echo of its input.
  primaryCtoBindingFor: (pubkey) => {
    const judged = judgeBuzzMentionIdentity(cp, canonical ?? null, pubkey);
    if (judged.judgement.verdict === "ADMITTED") return judged.judgement.binding;
    process.stderr.write(`Buzz mention binding lookup refused (${judged.judgement.reason}): ${judged.said} ${JSON.stringify(judged.detail)}\n`);
    return null;
  },
  // The same judgement with its reason code and without the line above: the subscriber asks it at
  // startup, on every re-judgement and before every delivery, and writes the reason into health.
  judgeIdentity: (pubkey) => judgeBuzzMentionIdentity(cp, canonical ?? null, pubkey).judgement,
  // #1044. Read when a frame arrives, before it queues: the CEO binding and this role's binding as
  // they stand at that moment. The seam compares it with the registry when the frame is processed.
  peerReceiptFor: (roleKey) => {
    // The CEO record, not an active binding: mail from a CEO whose runtime is lost is still received and queued.
    const ceo = buzzPeerRegistry(cp).currentCeo();
    const cto = cp.bindings.active(roleKey);
    return ceo && ceo.standing !== "decision" && cto
      ? {
          ceoBindingGeneration: ceo.bindingGeneration,
          ceoSessionId: ceo.sessionId,
          ctoRoleKey: cto.roleKey,
          ctoBindingGeneration: cto.bindingGeneration,
          ctoSessionId: cto.sessionId,
        }
      : null;
  },
});

/**
 * A retry is a statement that the answer may change; a refusal is a statement about one event and
 * about nothing else.
 *
 * Only one refusal on this path is transient: the addressed role is between holders, so the
 * admission rolled back, nothing was spent, and the same event admitted a minute later is the
 * message arriving rather than a duplicate.
 *
 * The `ALREADY_DURABLE` codes are the ones where the durable copy demonstrably exists — a replay
 * of a message this daemon already has, a claimed turn whose outcome nobody recorded, an event id
 * that already owns an outbox row. Those are as good as a success for the purpose the subscriber
 * uses this answer for, which is deciding how far its request window may move.
 *
 * **Everything else is `REFUSED`, and that is deliberately not cursor-trusted.** The list of ways
 * a stranger reaches this function is short and it is not empty: the relay's `p` filter authorizes
 * nobody, so anyone who can sign a kind-9 event can address one here and collect an
 * `INGRESS_ACTOR_NOT_ALLOWLISTED`. If that answer advanced the window, a stranger could choose it
 * — one far-future timestamp and the owner's real messages fall outside the next request. So the
 * default is the answer that changes nothing, and a code has to be named above to be trusted with
 * the cursor rather than merely to avoid a reconnect loop.
 */
const SUBSCRIBER_RETRY_CODES: readonly string[] = [ReasonCode.ROLE_PEER_ABSENT];

const SUBSCRIBER_ALREADY_DURABLE_CODES: readonly string[] = [
  ReasonCode.INGRESS_REPLAY_IGNORED,
  ReasonCode.INGRESS_TURN_OUTCOME_UNKNOWN,
  ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED,
];

/** What the admission seam's `Decision` means to a subscriber holding a volatile cursor. */
export const buzzMentionAdmissionOf = (decision: Decision<unknown>): BuzzMentionAdmission => {
  if (decision.allowed) return decision.reasonCode === ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED ? "ALREADY_DURABLE" : "DURABLE";
  if (SUBSCRIBER_ALREADY_DURABLE_CODES.includes(decision.reasonCode)) return "ALREADY_DURABLE";
  if (SUBSCRIBER_RETRY_CODES.includes(decision.reasonCode)) return "RETRY";
  // Terminal, and trusted with the cursor: the event was signed before the addressed role's binding
  // generation, so it moves the window only to a time before that binding, where nothing this
  // binding may be handed can be. Only an owner or the current CEO as a peer reaches this refusal —
  // a stranger is refused before admission — and floors only move forward, because a later
  // generation is created later.
  if (decision.reasonCode === ReasonCode.BUZZ_MENTION_PRECEDES_BINDING) return "PRECEDES_BINDING";
  return "REFUSED";
};

/**
 * `buzzMentionAdmissionOf`, with a refusal's reason code kept for health (#1038).
 *
 * The cursor still reads only the four-valued answer. The code is for the operator: on the live
 * daemon 710 of 721 `admission-refused` frames were the CEO's own mentions, and the bare count
 * could not say so.
 */
export const buzzMentionVerdictOf = (decision: Decision<unknown>): BuzzMentionVerdict => {
  const admission = buzzMentionAdmissionOf(decision);
  return admission === "REFUSED" ? { admission, reasonCode: decision.reasonCode } : { admission };
};

/** Record a refused CEO envelope at the daemon boundary, without retaining its content. */
export const auditBuzzPeerRefusal = (
  cp: ControlPlane,
  author: string,
  eventId: string,
  reasonCode: string | undefined,
): void => {
  if (author.trim() !== buzzPeerRegistry(cp).currentCeo()?.channelIdentity) return;
  cp.audit.record({
    kind: "BUZZ_PEER_REFUSED",
    reasonCode: reasonCode !== undefined && isReasonCode(reasonCode) ? reasonCode : ReasonCode.INVALID_ARGUMENT,
    actor: author,
    evidence: { eventId },
  });
};

/**
 * CEO decisions f42efb13 and 1fd967e8 — record, durably and for every author, each mention refused
 * whose refusal unknown history decides. v51 inferred no Buzz room history for a role on record at
 * the migration (`role_room_history_unknown`): what the role was addressed before then is unknown,
 * so a mention signed before then and refused as `BUZZ_MENTION_PRECEDES_BINDING` — before the role's
 * anchor in its current room, or in any room it joins later — may have been the role's. Such a
 * refusal is never a delivery and never silent: this row names the event, its room, the role, when it
 * was signed, the role's known-since time in that room and the cause, so the event can be fetched
 * from the relay again; it is never replayed on inferred authority. Its content is not kept. A
 * refusal of mail signed after the migration rests on history v51 recorded as it happened, and
 * writes nothing here.
 */
const auditUnknownHistoryRefusal = (cp: ControlPlane, request: BuzzMentionAdmissionRequest): void => {
  const signedAt = new Date(request.event.created_at * 1000);
  const signed = Number.isNaN(signedAt.getTime()) ? null : signedAt.toISOString();
  const marker = cp.db.get<{ unknown_before: string | null }>(
    "SELECT unknown_before FROM role_room_history_unknown WHERE role_key = ?",
    [request.roleKey],
  );
  if (!marker) return;
  // An unreadable signed time or record is recorded too: it cannot be shown to postdate the unknown history.
  if (signed !== null && typeof marker.unknown_before === "string" && Date.parse(signed) >= Date.parse(marker.unknown_before)) return;
  const knownSince = cp.db.get<{ joined_at: string }>(
    "SELECT joined_at FROM role_room_memberships WHERE role_key = ? AND conversation = ?",
    [request.roleKey, request.conversation],
  )?.joined_at ?? null;
  cp.audit.record({
    kind: "BUZZ_MENTION_REFUSED",
    reasonCode: ReasonCode.BUZZ_MENTION_PRECEDES_BINDING,
    actor: request.event.pubkey,
    roleKey: request.roleKey,
    evidence: {
      eventId: request.event.id,
      room: request.conversation,
      signedAt: signed,
      cause: "SIGNED_BEFORE_KNOWN_ROOM_HISTORY",
      knownSince,
      unknownBefore: marker.unknown_before,
    },
  });
};

/**
 * The envelope the daemon's sink presents for one verified relay event (#760 Part C, #1038).
 *
 * The event's author is presented as the actor and the seam decides what it is: an owner, the
 * current CEO binding speaking as a peer, or nobody. The receipt preserves the addressed CTO
 * across queueing; a CEO generation change does not invalidate it. Exported so a test can exercise
 * "built at receipt, dispatched later" against the exact envelope the sink builds.
 */
export const buzzMentionInputFor = (
  ingress: BuzzMessageIngress,
  secret: string,
  request: BuzzMentionAdmissionRequest,
): BuzzMessageIngressInput => {
  const replyToEventId = request.event.tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1];
  const input: BuzzMessageIngressInput = {
    // The event's own author, checked against the declared buzz owners by the seam. A
    // subscriber cannot widen that: it presents who signed the event and nothing else.
    actor: request.event.pubkey,
    conversation: request.conversation,
    eventId: request.event.id,
    signedEvent: { ...request.event, tags: request.event.tags.map((tag) => [...tag]) },
    recipientRoleKey: request.roleKey,
    ...(replyToEventId ? { replyToEventId } : {}),
    addressedTo: BUZZ_MENTION_ADDRESSED_TO,
    // The subscribed recipient: the mention target, or the room's CTO for an un-mentioned owner.
    mention: request.identityPubkey,
    text: request.event.content,
    // The signed time, which is inside the payload only once a generation proof is attached.
    createdAt: request.event.created_at,
  };
  // Preserve the receipt's CTO target across queueing. `observePeer` decides whether the author
  // is the resolved CEO, so an owner's payload stays exactly what it was.
  const peer = ingress.observePeer(input).allowed ? request.receipt : null;
  const bound = peer ? { ...input, peer } : input;
  return { ...bound, signature: ingressSignature(secret, buzzMessageSigningRequest(bound)) };
};

/**
 * The adopted CEO's Buzz binding challenges (`BuzzBindChallenges`), over this daemon's registries:
 * minted on the adopted CEO tool socket, answered through the mention subscriber, written by the one
 * writer of `sessions.buzz_actor_id` with the relay credential's allowlist as its authenticator.
 *
 * A refused answer leaves one `SESSION_BUZZ_ACTOR_BIND_REFUSED` row per challenge and cause.
 */
export const createDaemonBuzzBindChallenges = (cp: ControlPlane, policy: IngressPolicy): BuzzBindChallenges => {
  const guard = new IngressGuard(cp.db, cp.clock, cp.audit, { buzz: policy });
  return new BuzzBindChallenges({
    nowMs: () => cp.clock.now().getTime(),
    currentCeo: () => {
      const ceo = cp.bindings.active(roleKeyFor(Role.CEO));
      if (!ceo) return null;
      const lifecycle = cp.sessions.get(ceo.sessionId)?.lifecycle;
      return {
        sessionId: ceo.sessionId,
        sessionIncarnation: ceo.sessionIncarnation,
        bindingGeneration: ceo.bindingGeneration,
        live: lifecycle === SessionLifecycle.READY || lifecycle === SessionLifecycle.DRAINING,
      };
    },
    // The refusals the writer would give, asked before a challenge exists so the CEO hears them
    // from the tool call rather than from a message that silently binds nothing.
    bindable: (sessionId, actor) => {
      if (!guard.isAllowedActor("buzz", actor)) {
        return deny(
          ReasonCode.SESSION_BUZZ_ACTOR_NOT_AUTHENTICATED,
          "buzz channel identity is not authenticated by the deployment's ingress policy",
          { sessionId, buzzActorId: actor },
        );
      }
      const held = cp.sessions.get(sessionId)?.buzzActorId ?? null;
      if (held !== null && held !== actor) {
        return deny(ReasonCode.SESSION_BUZZ_ACTOR_IMMUTABLE, "session already speaks as a different buzz channel identity", {
          sessionId,
        });
      }
      // A terminal earlier CEO row is history the possession-proven write may take the key past
      // (CEO 1791632040); any other holder is refused here, before a challenge exists.
      if (cp.sessions.buzzActorHolders(actor, sessionId).blocking !== null) {
        return deny(ReasonCode.SESSION_BUZZ_ACTOR_ALREADY_BOUND, "another session row already carries this identity", {
          sessionId,
        });
      }
      return allow(ReasonCode.OK, undefined);
    },
    bind: (possession) => cp.sessions.bindBuzzActor({ possession }, guard),
    recordRefusal: (refusal) => {
      cp.audit.record({
        kind: "SESSION_BUZZ_ACTOR_BIND_REFUSED",
        reasonCode: refusal.reasonCode,
        sessionId: refusal.sessionId,
        actor: `buzz:${refusal.author}`,
        evidence: {
          channel: "buzz",
          cause: refusal.cause,
          nonce: buzzMessageNonce(refusal.eventId),
          generation: refusal.ceoBindingGeneration,
        },
      });
    },
  });
};

/** The production admission/audit sink, also usable without relay credentials on an offline copy. */
export const createDaemonBuzzMentionSink = (
  cp: ControlPlane,
  policy: IngressPolicy,
  messageIngress: Pick<LocalBuzzMessageIngress, "seam">,
  options: { bindChallenges?: BuzzBindChallenges } = {},
): BuzzMentionSink => {
  const secret = policy.secret?.trim() ?? "";
  if (secret.length === 0) {
    throw new Error("Buzz mention subscriber requires a non-empty signing secret");
  }
  const messageSink: BuzzMentionSink = {
    admit: async (request) => {
      // Binding and mention admission are independent effects of the same signed event. Settle
      // first so a successful CEO bind is visible to the ordinary peer rule below. A refused
      // challenge grants nothing and cannot veto an otherwise authorized mention.
      if (buzzBindContentOf(request.event.content).kind !== "NONE") {
        // An event without a mention retains its binding-only outcome.
        if (!request.event.tags.some((tag) => tag[0] === "p")) {
          return buzzMentionVerdictOf(options.bindChallenges?.settle(request.event) ??
            deny(ReasonCode.INVALID_ARGUMENT, "this daemon serves no Buzz binding challenge"));
        }
        try {
          options.bindChallenges?.settle(request.event);
        } catch {
          // The binding writer rolls back and its nonce remains spent. Admission still judges
          // the signed author against the resulting state; a binding failure grants no authority.
        }
      }
      // The subscriber judged this delivery against the binding it names, immediately before
      // calling here. Read once more before the seam's first write: a re-claim or a session change
      // committed in between makes this a retry, never a delivery on the strength of a binding that
      // has moved. The retry asks the relay again and is judged against the binding that holds then.
      if (request.binding !== undefined && buzzMentionBindingMoved(cp, request.roleKey, request.binding, request)) {
        return "RETRY";
      }
      // The seam's own port, with its wake replaced for this one delivery: the wake this admission
      // causes is a mention's, and carries the context this path verified. Nothing a caller says
      // decides that; only this path builds it.
      const mention: MentionWakeContext = {
        actorId: request.identityPubkey,
        roleKey: request.roleKey,
        room: request.conversation,
        eventId: request.event.id,
      };
      const delivered = await deliverBuzzMessage(
        messageIngress.seam.ingress,
        {
          ...messageIngress.seam.port,
          wakeRole: (roleKey, messageId) => wakeForMention(cp, roleKey, mention, messageId),
        },
        buzzMentionInputFor(messageIngress.seam.ingress, secret, request),
      );
      return buzzMentionVerdictOf(delivered);
    },
  };
  const sink: BuzzMentionSink = {
    // The record that refuses the event's re-admission (#1283): its `(buzz, nonce)` replay slot, or
    // the role message it became once that slot has expired. Read for the liveness probe only.
    held: ({ roleKey, eventId }) => {
      const nonces = [buzzMessageNonce(eventId), buzzMessageNonce(eventId, roleKey)];
      return cp.db.get(`SELECT 1 FROM inbound_messages WHERE channel = 'buzz' AND nonce IN (?, ?)`, nonces) !== undefined ||
        cp.db.get(`SELECT 1 FROM outbox WHERE role_key = ? AND kind IN ('OWNER_MESSAGE','PEER_MESSAGE')
          AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.sourceNonce') END) IN (?, ?)`,
        [roleKey, ...nonces]) !== undefined;
    },
    // Where a start asks from: one audit row per completed first recovery, the newest for this
    // identity, role and room set. No schema change, and `audit_events` is never pruned.
    recoveredThrough: (scope) => {
      const row = cp.db.get<{ through: unknown }>(
        `SELECT json_extract(evidence_json, '$.through') AS through FROM audit_events
          WHERE kind = ? AND json_extract(evidence_json, '$.scope') = ? ORDER BY event_id DESC LIMIT 1`,
        [BUZZ_MENTION_HISTORY_RECOVERED, buzzMentionRecoveryScope(scope)],
      );
      return typeof row?.through === "number" ? row.through : null;
    },
    recordRecoveredThrough: ({ through, ...scope }) => {
      cp.audit.record({ kind: BUZZ_MENTION_HISTORY_RECOVERED, runId: null, roleKey: scope.roleKey,
        evidence: { scope: buzzMentionRecoveryScope(scope), through } });
    },
    admit: async (request) => {
      const verdict = await messageSink.admit(request);
      if (typeof verdict === "object" && (verdict.admission === "REFUSED" || verdict.admission === "PRECEDES_BINDING")) {
        auditBuzzPeerRefusal(cp, request.event.pubkey, request.event.id,
          verdict.admission === "PRECEDES_BINDING" ? ReasonCode.BUZZ_MENTION_PRECEDES_BINDING : verdict.reasonCode);
      }
      if (typeof verdict === "object" && verdict.admission === "PRECEDES_BINDING") auditUnknownHistoryRefusal(cp, request);
      return verdict;
    },
  };
  return sink;
};

/**
 * The daemon's own front door on the relay, feeding the seam a person's CLI feeds (#760 Part C).
 *
 * Two things are worth stating about the signature this composes. The subscriber has already
 * verified the *event's* signature — that is what says the owner wrote these words — and the
 * envelope it hands the seam is then signed with the deployment's ingress secret, because that is
 * the credential `IngressGuard` authenticates a local submission with. The daemon is standing
 * where the relay-side CLI stood, so it presents the credential that surface has always presented.
 *
 * What it deliberately does not do is skip the seam. Calling `enqueue` directly would be shorter
 * and would bypass the owner allowlist, the `(buzz, nonce)` replay slot, the address resolution
 * and the single-transaction admission — every one of which is a refusal this path is required to
 * make, and none of which this module is allowed to be a second authority for.
 *
 * A daemon with no `buzz-nostr-subscriber.json` gets a handle reporting zero sockets. That is the
 * configured-off state, and it is a value rather than a `null` so a caller cannot read "absent"
 * as "running".
 */
/** The audit kind recording that an identity's mention history was recovered through a local time. */
const BUZZ_MENTION_HISTORY_RECOVERED = "BUZZ_MENTION_HISTORY_RECOVERED";

/** One digest for identity, role and room set, so audit redaction of key-named fields cannot touch it. */
const buzzMentionRecoveryScope = (scope: BuzzMentionRecoveryScope): string =>
  digestOf({ identityPubkey: scope.identityPubkey, roleKey: scope.roleKey, rooms: [...scope.rooms].sort() });

/** The audit kind that records an outage's CEO notice as owed (#1283); the notice itself is `CEO_NOTIFICATION`. */
const BUZZ_MENTION_STALL_NOTICE_OWED = "BUZZ_MENTION_STALL_NOTICE_OWED";

/** What an outage's notice says, from the fields its owed record keeps. */
type BuzzMentionStallNotice = Pick<
  BuzzMentionStallReport,
  "identity" | "roleKey" | "cause" | "quietSeconds" | "boundSeconds" | "outageSinceSeconds"
>;

/** The code a notice and its owed record carry: doctor's finding of the same name says whether it is still open. */
const buzzMentionStallCode = (cause: BuzzMentionStallNotice["cause"]): string =>
  cause === "HISTORY_FAILING" ? "BUZZ_MENTION_HISTORY_FAILING" : "BUZZ_MENTION_SUBSCRIBER_STALE";

/**
 * The notice's payload. One function for the first offer and every retry, so a notice delivered after
 * a restart says what it would have said at once, under the same outbox idempotency key.
 */
const buzzMentionStallNoticePayload = (notice: BuzzMentionStallNotice): Record<string, unknown> => ({
  code: buzzMentionStallCode(notice.cause),
  identity: notice.identity,
  roleKey: notice.roleKey,
  cause: notice.cause,
  quietSeconds: notice.quietSeconds,
  boundSeconds: notice.boundSeconds,
  outageSinceSeconds: notice.outageSinceSeconds,
  whyItMatters: notice.cause === "HISTORY_FAILING"
    ? `New Buzz mentions for ${notice.roleKey ?? notice.identity} still arrive, but no query for stored ones was answered ` +
      `for ${notice.quietSeconds}s: one missed while the daemon was not connected waits until a query succeeds. The daemon ` +
      "asks again on every health tick and has not moved its recovery point; doctor's BUZZ_MENTION_HISTORY_FAILING " +
      "finding says whether it is still open."
    : `Buzz mentions for ${notice.roleKey ?? notice.identity} are not being delivered: ` +
    (notice.cause === "UNANSWERED"
      ? `the relay had not answered its subscription for ${notice.quietSeconds}s on an open connection.`
      : notice.cause === "MISSED_EVENTS"
        ? "a probe found a stored mention its subscription never delivered."
        : "a probe met a second holding more than a full page of stored mentions, so their delivery could not be shown.") +
    " The daemon keeps reconnecting from the preserved window, so missed mentions arrive once it answers; " +
    "doctor's BUZZ_MENTION_SUBSCRIBER_STALE finding says whether the outage is still open.",
});

/**
 * Every outage notice owed and not yet taken, oldest first: an owed record with no `CEO_NOTIFICATION`
 * for the same identity and outage. Both are append-only audit rows, so this answer survives a restart
 * and any length of downtime, and an outage, once noticed, is never owed again. The role is read from
 * the owed row's own column, because audit evidence redacts every `*Key` field. A notice is written
 * after its owed row, so only notices from then on are asked: the `(kind, at)` index's range, not every
 * notice ever, on each health tick. (Were the wall clock set back in between, the notice would be
 * offered once more; the outbox's idempotency key keeps that to the one row.)
 */
const owedBuzzMentionStallNotices = (cp: ControlPlane, only?: BuzzMentionStallNotice): BuzzMentionStallNotice[] =>
  cp.db
    .all<{ role_key: string | null; evidence_json: string }>(
      `SELECT o.role_key, o.evidence_json FROM audit_events o
        WHERE o.kind = ?
          AND json_extract(o.evidence_json, '$.outageSinceSeconds') IS NOT NULL
          AND (? IS NULL OR (json_extract(o.evidence_json, '$.identity') = ?
                             AND json_extract(o.evidence_json, '$.outageSinceSeconds') = ?))
          AND NOT EXISTS (
            SELECT 1 FROM audit_events n
             WHERE n.kind = 'CEO_NOTIFICATION' AND n.at >= o.at
               AND json_extract(n.evidence_json, '$.code') = json_extract(o.evidence_json, '$.code')
               AND json_extract(n.evidence_json, '$.identity') = json_extract(o.evidence_json, '$.identity')
               AND json_extract(n.evidence_json, '$.outageSinceSeconds') = json_extract(o.evidence_json, '$.outageSinceSeconds'))
        ORDER BY o.event_id`,
      [BUZZ_MENTION_STALL_NOTICE_OWED, only?.identity ?? null, only?.identity ?? null, only?.outageSinceSeconds ?? null],
    )
    .map((row) => {
      const evidence = JSON.parse(row.evidence_json) as Record<string, unknown>;
      return {
        identity: String(evidence["identity"]),
        roleKey: row.role_key,
        cause: evidence["cause"] as BuzzMentionStallReport["cause"],
        quietSeconds: Number(evidence["quietSeconds"]),
        boundSeconds: Number(evidence["boundSeconds"]),
        outageSinceSeconds: Number(evidence["outageSinceSeconds"]),
      };
    })
    // One per outage, even were it recorded owed twice.
    .filter((one, index, all) =>
      all.findIndex((other) => other.identity === one.identity && other.outageSinceSeconds === one.outageSinceSeconds) === index);

/**
 * #1283 — an outage of a Buzz mention subscription, routed to the CEO as the one §19.3 notification
 * for it, `CRITICAL_SYSTEM_FAILURE`, beside the subscriber's stderr line.
 *
 * The subscriber's incident route. An outage's first report is recorded as owed
 * (`BUZZ_MENTION_STALL_NOTICE_OWED`, an audit row) before it is offered, so the debt is durable from
 * the moment the outage is found: refused (no live CEO binding, say: `notify` records
 * CEO_NOTIFICATION_BLOCKED), it stays owed through recovery, a restart and any downtime, and on every
 * health tick from then on, while a CEO is bound, each notice still owed is enqueued. One notice per
 * outage: the owed record is matched against the `CEO_NOTIFICATION` audit row `notify` writes with the
 * outbox row, in the same transaction as the enqueue, and the outbox row's idempotency key covers the
 * outage's identity and the second it was found. No run owns it, so it names none. A refusal is said
 * on stderr at the first offer only; a retry with no CEO bound writes nothing; the subscriber is never
 * stopped by its own report.
 */
const buzzMentionStallRoute = (cp: ControlPlane): BuzzMentionStallRouter => {
  /** Enqueues `notice` unless it is no longer owed; `recorded: false` is a first offer whose owed row could not be written. */
  const deliver = (notice: BuzzMentionStallNotice, first: boolean, recorded = true): void => {
    const refused = (why: string): void => {
      if (!first) return;
      process.stderr.write(
        `Buzz mention subscriber outage for ${notice.identity} was not routed to the CEO: ${why}; ` +
          "it stays owed, and is offered again on every health tick until it is taken\n",
      );
    };
    try {
      const notified = cp.db.tx(() => recorded && owedBuzzMentionStallNotices(cp, notice).length === 0
        ? null
        : enqueueAdHocNotice(cp, NotificationKind.CRITICAL_SYSTEM_FAILURE, null, buzzMentionStallNoticePayload(notice)));
      if (notified !== null && !notified.allowed) refused(notified.reasonCode);
    } catch (error) {
      refused(error instanceof Error ? error.message : String(error));
    }
  };
  return {
    offer: (report) => {
      const notice: BuzzMentionStallNotice = {
        identity: report.identity,
        roleKey: report.roleKey,
        cause: report.cause,
        quietSeconds: report.quietSeconds,
        boundSeconds: report.boundSeconds,
        outageSinceSeconds: report.outageSinceSeconds,
      };
      let recorded = false;
      try {
        // Its own transaction, so the debt is recorded even if delivering it then fails.
        const owed = cp.audit.record({
          kind: BUZZ_MENTION_STALL_NOTICE_OWED,
          runId: null,
          roleKey: notice.roleKey,
          evidence: {
            code: buzzMentionStallCode(notice.cause),
            identity: notice.identity,
            cause: notice.cause,
            quietSeconds: notice.quietSeconds,
            boundSeconds: notice.boundSeconds,
            outageSinceSeconds: notice.outageSinceSeconds,
          },
        });
        recorded = owed.allowed;
        if (!owed.allowed) {
          process.stderr.write(
            `Buzz mention subscriber outage for ${notice.identity} could not be recorded as owed to the CEO: ` +
              `${owed.reasonCode}\n`,
          );
        }
      } catch (error) {
        process.stderr.write(
          `Buzz mention subscriber outage for ${notice.identity} could not be recorded as owed to the CEO: ` +
            `${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      // Unrecorded, it is offered this once, as it would have been before it could be owed.
      deliver(notice, true, recorded);
    },
    retry: () => {
      // With no CEO bound nothing can take a notice, and asking would only record that again.
      if (!cp.bindings.active(roleKeyFor(Role.CEO))) return;
      for (const notice of owedBuzzMentionStallNotices(cp)) deliver(notice, false);
    },
  };
};

/** What one direct reply's target allows: close it now (`READY`), wait for its row to be delivered, or nothing. */
type DirectReplyTarget =
  | { readonly state: "NONE" | "WAITING" }
  | { readonly state: "READY"; readonly nonce: string; readonly messageId: string; readonly ack: boolean };

/** Read-only: the unresolved turn whose source event a direct reply names, by one indexed lookup, and what it allows. */
const directReplyTarget = (cp: ControlPlane, roleKey: string, parent: string, room: string, signer: string): DirectReplyTarget => {
  const turn = cp.db.get<{ nonce: string; payload_json: string | null; message_id: string; status: OutboxStatus; failure_class: FailureClass | null }>(
    `SELECT i.nonce, i.payload_json, o.message_id, o.status, o.failure_class
       FROM inbound_messages i
       JOIN outbox o ON o.message_id = json_extract(i.turn_claim_json, '$.turnRequestId')
      WHERE i.channel = 'buzz' AND i.nonce IN (?, ?) AND json_valid(i.turn_claim_json) = 1
        AND json_extract(i.turn_claim_json, '$.repliedAt') IS NULL
        AND json_extract(i.turn_claim_json, '$.noReplyAt') IS NULL
        AND json_extract(i.turn_claim_json, '$.settledAt') IS NULL
        AND o.role_key = ? AND o.kind IN ('OWNER_MESSAGE','PEER_MESSAGE')`,
    [buzzMessageNonce(parent, roleKey), buzzMessageNonce(parent), roleKey],
  );
  if (turn === undefined) return { state: "NONE" };
  let conversation: unknown = null;
  try {
    conversation = turn.payload_json === null ? null : (JSON.parse(turn.payload_json) as { conversation?: unknown }).conversation;
  } catch {
    conversation = null;
  }
  const holder = cp.bindings.active(roleKey);
  const actor = holder === null ? null : cp.sessions.get(holder.sessionId)?.buzzActorId ?? null;
  if (conversation !== room || actor === null || actor !== signer) return { state: "NONE" };
  const delivery = outboxDeliveryReadback({ status: turn.status, failureClass: turn.failure_class });
  if (delivery.delivered || turn.status === "EXPIRED" || turn.status === "REJECTED") {
    return { state: "READY", nonce: turn.nonce, messageId: turn.message_id, ack: delivery.delivered && !delivery.completed };
  }
  // Not yet delivered: the CTO may still be shown it, and its row's delivery is when this reply can close it.
  return { state: turn.status === "PENDING" || turn.status === "IN_FLIGHT" ? "WAITING" : "NONE" };
};

/**
 * #1608 — a CTO's own post seen on its relay subscription, whatever sent it (the buzz CLI, or a reply after the channel forgot
 * the event), closes the one turn its NIP-10 `reply` marker names, as answered by that post: the turn still unresolved, its
 * message addressed to `roleKey` and written in the post's room, and the post signed by the Buzz actor that role is bound to.
 * Never through the holder's session: the turns this is for are old ones whose CTO has since restarted. So, as
 * `settle_unknown_turn` does, a message still SENT becomes ACKED beside the settlement in one transaction. One not yet
 * delivered is `WAITING`: the caller asks again once its row is delivered. A lone `root` marker, a reply to another message,
 * or a reply-tool post (`acp-kind`, closed by its own receipt) closes nothing. The target is read before any transaction, so a
 * replayed post with nothing to close costs one indexed lookup and never takes the writer lock.
 */
export const settleDirectReply = (cp: ControlPlane, roleKey: string, event: BuzzMentionEvent): "SETTLED" | "WAITING" | "NONE" => {
  const parent = replyParentOf(event);
  const rooms = event.tags.filter((tag) => tag[0] === "h");
  if (parent === null || rooms.length !== 1 || event.tags.some((tag) => tag[0] === REPLY_KIND_TAG)) return "NONE";
  const room = rooms[0]![1] ?? "";
  const seen = directReplyTarget(cp, roleKey, parent, room, event.pubkey);
  if (seen.state !== "READY") return seen.state;
  const settled = cp.db.txDecision((): Decision<boolean> => {
    // Read again under the writer lock: only the turn and row just seen, still eligible, are closed.
    const current = directReplyTarget(cp, roleKey, parent, room, event.pubkey);
    if (current.state !== "READY" || current.messageId !== seen.messageId) return allow(ReasonCode.OK, false);
    if (current.ack) {
      const acked = transition(cp.db, OUTBOX_LIFECYCLE, {
        from: ["SENT"], to: "ACKED", set: "acked_at = ?", setParams: [cp.clock.nowIso()],
        where: "message_id = ?", params: [current.messageId],
      });
      if (acked !== 1) return deny(ReasonCode.RESOURCE_COLLISION, "the turn's message was not acknowledged", { messageId: current.messageId });
    }
    const closed = new IngressGuard(cp.db, cp.clock, cp.audit, {}).settleTurn("buzz", current.nonce, { kind: "ANSWERED_BY_REPLY", replyEventId: event.id });
    return closed.allowed ? allow(ReasonCode.OK, true) : (closed as unknown as Decision<boolean>);
  });
  return settled.allowed && settled.value ? "SETTLED" : "NONE";
};

/** The most direct replies kept waiting for their message's delivery; the oldest goes first. */
const AWAITING_DELIVERY_LIMIT = 256;

export const startDaemonBuzzMentionSubscriber = (
  cp: ControlPlane,
  stateDir: string,
  policy: IngressPolicy,
  messageIngress: Pick<LocalBuzzMessageIngress, "seam">,
  /** The durable queue's side of a CTO's Buzz channel (`channelQueueDepsFor`). */
  channelQueueDeps: ChannelQueueDeps,
  options: {
    openSocket?: BuzzRelaySocketFactory;
    scheduler?: BuzzSubscriberScheduler;
    /** The adopted CEO's pending Buzz binding challenges, shared with its tool socket. */
    bindChallenges?: BuzzBindChallenges;
    /** The canonical session entries, so an identity's binding must be on its entry's project. */
    canonical?: BuzzMentionCanonicalEntries | null;
    /** Where admission changes are reported; the subscriber's own stderr line when absent. */
    reportAdmission?: BuzzMentionAdmissionReporter;
    /** Where a stalled subscription is reported (#1283); the subscriber's own stderr line when absent. */
    reportStall?: BuzzMentionStallReporter;
    /** Where a probe the relay refused is reported; the subscriber's own stderr line when absent. */
    reportProbeRefusal?: BuzzMentionProbeRefusalReporter;

  } = {},
): BuzzMentionSubscriberHandle => {
  const baseSink = createDaemonBuzzMentionSink(cp, policy, messageIngress, options);
  // A CTO session's Buzz channel reports what it showed its session in files beside this daemon's
  // state; the queue below moves those messages. A receipt can land before the mention is admitted,
  // so every admission asks for the receipts to be applied again; a start replays every mention it
  // missed, and that burst is one pass, not one per mention.
  // #1608 — a direct reply that named a message the channel showed before its emitted receipt was applied (the row still
  // PENDING), by target event id. Settled once the receipt path delivers that row. In memory only: a start replays the reply.
  const awaitingDelivery = new Map<string, { roleKey: string; event: BuzzMentionEvent }>();
  const queueDeps: ChannelQueueDeps = {
    ...channelQueueDeps,
    deliver: (message) => {
      const delivered = channelQueueDeps.deliver(message);
      const waiting = awaitingDelivery.get(message.eventId);
      if (delivered.allowed && waiting !== undefined) {
        awaitingDelivery.delete(message.eventId);
        try {
          settleDirectReply(cp, waiting.roleKey, waiting.event);
        } catch {
          process.stderr.write("Buzz direct reply: a delivered message's reply could not be settled\n");
        }
      }
      return delivered;
    },
  };
  const channelQueue = watchChannelReceipts(
    stateDir,
    (projectId) => roleKeyFor(Role.PRIMARY_CTO, { projectId }),
    queueDeps,
    (error) => process.stderr.write(`Buzz channel receipts: ${error instanceof Error ? error.name : "error"}\n`),
    (projectId, line) => process.stderr.write(`Buzz channel receipts: skipped a malformed receipt (${projectId}, line ${line})\n`),
  );
  const sink: BuzzMentionSink = {
    ...baseSink,
    admit: async (request) => {
      const verdict = await baseSink.admit(request);
      channelQueue.request();
      return verdict;
    },
    roomPost: (event) => closeAnsweredCtoQuestions(cp, event, buzzPeerRegistry(cp).currentCeo()?.channelIdentity ?? null),
    ownPost: ({ roleKey, event }) => {
      // A question to the CEO is remembered, so it comes back to the CEO while it stays unanswered.
      try {
        recordCtoQuestion(cp, roleKey, event, buzzPeerRegistry(cp).currentCeo()?.channelIdentity ?? null);
      } catch {
        /* the subscriber's history window offers the post again */
      }
      if (settleDirectReply(cp, roleKey, event) !== "WAITING") return;
      const target = replyParentOf(event)!;
      awaitingDelivery.delete(target);
      awaitingDelivery.set(target, { roleKey, event });
      if (awaitingDelivery.size > AWAITING_DELIVERY_LIMIT) awaitingDelivery.delete(awaitingDelivery.keys().next().value!);
    },
  };
  const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
    ownerAuthors: messageIngress.seam.ingress.ownerActors,
    ceoAuthors: () => {
      const ceo = buzzPeerRegistry(cp).currentCeo();
      return ceo?.channelIdentity && ceo.standing !== "decision" ? [ceo.channelIdentity] : [];
    },
    reportEventRefusal: ({ author, eventId, reasonCode }) => auditBuzzPeerRefusal(
      cp,
      author,
      eventId,
      reasonCode === "event-room-not-bound" ? ReasonCode.BUZZ_PEER_CHANNEL_MISMATCH
        : reasonCode === "event-not-addressed" ? ReasonCode.BUZZ_PEER_TARGET_NOT_BOUND_CTO
        : reasonCode === "precedes-binding-not-resubmitted" ? ReasonCode.BUZZ_MENTION_PRECEDES_BINDING : reasonCode,
    ),
    registry: buzzMentionSubscriberRegistry(cp, options.canonical ?? null),
    sink,
    ...(options.openSocket ? { openSocket: options.openSocket } : {}),
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
    ...(options.reportAdmission ? { reportAdmission: options.reportAdmission } : {}),
    reportStall: options.reportStall ?? nativeStallReporter,
    ...(options.reportProbeRefusal ? { reportProbeRefusal: options.reportProbeRefusal } : {}),
    routeStall: buzzMentionStallRoute(cp),

  }, process.env["ACP_BUZZ_RELAY_URL"]);
  // The file remains the deployment baseline; resident allocations are merged dynamically. #1593 — read again on every
  // reconcile: retirement removes a retired identity from the file when it moves that key aside.
  const reconcileManaged = (): boolean => {
    const baseline = readBuzzSubscriberConfig(stateDir)?.identities ?? [];
    const rows = cp.db.all<{allocation_json:string;steps_json:string}>(`SELECT allocation_json,steps_json FROM resident_project_provisioning WHERE status IN ('PENDING','COMPLETE') ORDER BY run_id`);
    const managed = rows.flatMap(row => {
      const a = JSON.parse(row.allocation_json) as {privateKeyFile?:string;roomId?:string};
      const roomBinding = (JSON.parse(row.steps_json) as {roomBinding?:{roomId:string}}).roomBinding;
      if (roomBinding) a.roomId = roomBinding.roomId;
      return a.privateKeyFile && a.roomId && cp.residentProjects.confirmedRoom(a.roomId) && existsSync(a.privateKeyFile) ? [{privateKeyFile:a.privateKeyFile,encoding:"hex" as const,rooms:[a.roomId]}] : [];
    });
    if (!handle.reconcile) return false;
    handle.reconcile([...baseline,...managed.filter(m => !baseline.some(b => b.privateKeyFile === m.privateKeyFile))]);
    handle.rejudge();
    return true;
  };
  reconcileManaged();
  // A CTO made while the daemon runs (`agentctl cto create`) adds its identity to the file: heard without a restart.
  const unwatch = watchSubscriberConfig(stateDir, () => void reconcileManaged());
  const residentSubscriberReady = (allocation: {projectId:string},pubkey:string): boolean => Boolean(pubkey && handle.deliveryEligibility({actorId:pubkey,roleKey:roleKeyFor(Role.PRIMARY_CTO,{projectId:allocation.projectId})})?.eligible && handle.replies.ready(pubkey));
  cp.residentProjects.attachSubscriber(async (allocation,pubkey) => {
    if (!reconcileManaged()) return false;
    await handle.settled();
    return residentSubscriberReady(allocation,pubkey);
  },residentSubscriberReady);
  const closeSubscriber = handle.close;
  const closing: BuzzMentionSubscriberHandle = {
    ...handle,
    close: () => {
      unwatch();
      channelQueue.close();
      closeSubscriber();
    },
  };
  runningMentionSubscribers.set(cp, closing);
  return closing;
};

/**
 * The mention subscriber started over each control plane, read by the CTO port's wake eligibility.
 * The latest start wins; a closed subscriber answers no eligibility, so it gates nothing.
 */
export const runningMentionSubscribers = new WeakMap<ControlPlane, BuzzMentionSubscriberHandle>();

/**
 * Whether `roleKey`'s live binding is no longer the generation and serving session a delivery names.
 * Exported so the sink's last check is a row a test can write without racing the subscriber.
 */
export const buzzMentionBindingMoved = (
  cp: ControlPlane,
  roleKey: string,
  binding: BuzzMentionDeliveryBinding,
  delivery?: Pick<BuzzMentionAdmissionRequest, "identityPubkey" | "conversation">,
): boolean => {
  const current = cp.bindings.active(roleKey);
  if (!current) return true;
  if (binding.bindingGeneration !== null && current.bindingGeneration !== binding.bindingGeneration) return true;
  if (binding.sessionId !== null && current.sessionId !== binding.sessionId) return true;
  if (delivery !== undefined) {
    const session = cp.sessions.get(current.sessionId);
    if (session?.buzzActorId !== delivery.identityPubkey || session.buzzAddress !== delivery.conversation) return true;
  }
  return false;
};

/**
 * What a mention's wake of a driven holder carries: the channel identity the mention named, the role
 * it was admitted for, the room it arrived in and its event id, as the daemon's own subscriber
 * verified and admitted them. Supplied only by that delivery path.
 */
export interface MentionWakeContext {
  readonly actorId: string;
  readonly roleKey: string;
  readonly room: string;
  readonly eventId: string;
}

/** Whether a mention's wake may still be handed to `binding`'s holder, as the composition judges. */
export type MentionWakeGate = (binding: RoleBinding, mention: MentionWakeContext) => boolean;

/**
 * The gate a mention's wake must pass: the holder's current session carries exactly the channel
 * identity the mention named, for the role it was admitted for, and the mention subscriber judges
 * that identity admitted, answering in the room the mention arrived in. The holder's own identity
 * is read from its current session; no other subscription's role pin stands in for it.
 */
export const buzzMentionWakeGate = (
  cp: ControlPlane,
  running: () => Pick<BuzzMentionSubscriberHandle, "deliveryEligibility"> | null,
): MentionWakeGate => (binding, mention) => {
  const actorId =
    cp.db.get<{ buzz_actor_id: string | null }>(`SELECT buzz_actor_id FROM sessions WHERE session_id = ?`, [
      binding.sessionId,
    ])?.buzz_actor_id ?? null;
  if (actorId !== mention.actorId || binding.roleKey !== mention.roleKey) return false;
  const eligibility = running()?.deliveryEligibility({ actorId, roleKey: binding.roleKey }) ?? null;
  return eligibility !== null && eligibility.eligible && eligibility.room === mention.room;
};

/**
 * The wake for a mention the daemon's own subscriber delivered, carrying that mention's verified
 * context. It goes through `wakeRoleHolder` like every role wake, so a driven holder is woken
 * through its runtime, judged against the mention's identity and room, and an interactive holder is
 * not written to: it reads the message over its own connection. A context this path cannot state
 * refuses the wake.
 */
const wakeForMention = (
  cp: ControlPlane,
  roleKey: string,
  mention: MentionWakeContext,
  messageId: string,
): Promise<Decision<void>> => {
  if (mention.roleKey !== roleKey || [mention.actorId, mention.room, mention.eventId].some((value) => value.length === 0)) {
    return Promise.resolve(deny(ReasonCode.ROLE_PEER_STALE, "a mention's wake carried no usable mention context", { roleKey }));
  }
  // The same gate the conversation port applies, for the driven route: it rides with the runtime
  // trigger and is asked again immediately before the provider call. Judged against the role's
  // current holder each time it is asked.
  const gate = buzzMentionWakeGate(cp, () => runningMentionSubscribers.get(cp) ?? null);
  const stillAdmissible = (): boolean => {
    const holder = cp.bindings.active(roleKey);
    return holder !== null && gate(holder, mention);
  };
  if (!stillAdmissible()) {
    return Promise.resolve(deny(ReasonCode.ROLE_PEER_STALE, "the mention's identity, role or room no longer stands behind this holder", { roleKey }));
  }
  // Served once this mention's own event is spent: a row pointing at it left PENDING (its claim, the
  // holder's rejection or a fence), whatever its kind (an owner's mention is an OWNER_MESSAGE, the
  // CEO's a PEER_MESSAGE), or its turn held a terminal fact. Keyed by the verified event and read
  // from the append-only departure record the hand-over rule refuses on, rather than from a row's
  // writable pointer or status. A claim refused mid-turn spends nothing, so the trigger is released.
  const served = (): boolean => cp.outbox.sourceEventSpent("buzz", buzzMessageNonce(mention.eventId, roleKey)) ||
    cp.db.get(`SELECT 1 FROM holder_message_source_departures d JOIN outbox o ON o.message_id = d.message_id
      WHERE d.source_channel = 'buzz' AND d.source_nonce = ? AND o.role_key = ?`,
      [buzzMessageNonce(mention.eventId), roleKey]) !== undefined;
  return wakeRoleHolder(cp, roleKey, {
    kind: "owner message",
    ids: [],
    ring: [messageId],
    stillAdmissible,
    served,
  });
};

/**
 * Re-judges the mention subscriber's identities after every committed binding switch: a bind, a
 * re-claim, a session change and a revoke all publish one (`BindingRegistry.onSwitch`). Off the
 * committing call stack, and against whichever subscriber is running when it fires, so a switch
 * before the subscriber starts or after it closes does nothing.
 *
 * The subscriber's own judgement timer covers what no switch announces — a session taking its
 * channel identity, or its room, after its binding — on the reconnect schedule.
 */
export const rejudgeBuzzMentionSubscriberOnBindingSwitch = (
  cp: ControlPlane,
  running: () => Pick<BuzzMentionSubscriberHandle, "rejudge"> | null,
): void => {
  cp.bindings.onSwitch(() => {
    setImmediate(() => {
      running()?.rejudge();
    });
  });
};

/**
 * The daemon's own room and the mention subscriber's rooms, cross-checked.
 *
 * A pure comparison, deliberately: `ACP_BUZZ_CHANNEL` is read once, by `main()`, and the
 * subscriber's handle carries its own configured rooms without ever touching the environment
 * itself (`src/buzz/buzz-mention-subscriber.ts`) — so this is where the two meet, and it is
 * exported specifically so that meeting is testable without a daemon subprocess.
 *
 * Refuses only when both sides have something to disagree about: an unset `ACP_BUZZ_CHANNEL` or
 * an unconfigured subscriber (`rooms.length === 0`, meaning no `buzz-nostr-subscriber.json`) leave
 * nothing to cross-check, and `buzz-adapter.ts`'s own refusal already covers the outbound-only
 * case. A mismatch here means the daemon would answer a reply in one room while its subscriber
 * listens in another — silent on both sides, since neither adapter can see the other's binding.
 */
export const assertBuzzChannelMatchesSubscriberRooms = (
  answeringBuzzChannel: string | undefined,
  subscriberRooms: readonly string[],
): void => {
  if (!answeringBuzzChannel || subscriberRooms.length === 0) return;
  if (subscriberRooms.includes(answeringBuzzChannel)) return;
  throw new Error(
    `ACP_BUZZ_CHANNEL (${answeringBuzzChannel}) is not among the Buzz mention subscriber's ` +
      `configured rooms (${subscriberRooms.join(", ")}); the daemon would answer in one room and ` +
      "listen in another",
  );
};

/** The subscriber's per-identity rooms as the lookup `unsubscribedRoomRefusal` asks. */
export const subscribedBuzzRoomsFrom = (identityRooms: readonly BuzzSubscriberIdentityRooms[]): SubscribedBuzzRooms =>
  (buzzActorId) => identityRooms.find((identity) => identity.actorId === buzzActorId)?.rooms ?? null;

/**
 * Every adopted session's room, cross-checked against the rooms its own subscriber identity
 * listens in.
 *
 * `assertBuzzChannelMatchesSubscriberRooms` above compares one room with the union of all of them,
 * which was the whole question while every canonical CTO was written into `ACP_BUZZ_CHANNEL`. An
 * entry may now name its own room (`buzzAddress`), and the claim and the reattach's correction write
 * that room into the CTO's row, where the peer rule admits its CEO's mentions from that room only.
 * The subscriber asks the relay for each identity's own rooms, so an entry routed to room B whose
 * identity listens in A alone passes the union check and then never hears a mention in B.
 *
 * Per entry, its effective room (its `buzzAddress`, else `ACP_BUZZ_CHANNEL`) must be among the rooms
 * of the identity that listens as its `buzzActorId`. An entry no identity listens as is not checked,
 * and neither is anything when no subscriber runs: there is nothing to be deaf in either case. The
 * refusal names the project and both rooms, never the session, the actor or a key.
 *
 * Refused, not repaired: the subscription keeps the rooms its own file declares instead of following
 * the entry's room, as `ACP_BUZZ_CHANNEL` above is refused rather than added. It reads configuration
 * only, never a session's `buzz_address`, so a row left in a room no entry names any more is not
 * found here.
 */
export const assertCanonicalRoomsAreSubscribed = (
  canonicalSessions: readonly CanonicalAdoptableSession[],
  canonicalBuzzChannelId: string,
  subscribedRooms: SubscribedBuzzRooms,
): void => {
  for (const entry of canonicalSessions) {
    const deaf = unsubscribedRoomRefusal(entry, canonicalBuzzChannelFor(entry, canonicalBuzzChannelId), subscribedRooms);
    if (deaf !== null) throw new Error(`ACP_CANONICAL_SESSIONS_JSON does not match the Buzz mention subscriber: ${deaf}`);
  }
};

/**
 * Every ACTIVE binding of these roles, as the registry currently holds it (`#760` Part B).
 *
 * The question is "who holds this role right now", and only the registry answers it. An
 * assignment row keeps the session it was created for, and `BindingRegistry.switchTo`'s
 * `SURVIVED` failover moves an actor's live runtime without rewriting that column — so a lookup
 * keyed on it is wrong in both directions: it names roles a session has lost and omits roles it
 * has gained. `activePrimaryCto` and `active` resolve the live runtime through the actor, which
 * is the routing answer.
 *
 * Callers filter this list themselves. Narrowing it here as well would put one rule in two
 * places, and then removing either changes nothing a test can see.
 */
export const currentBindingsForRoles = (cp: ControlPlane, roles: readonly Role[]): RoleBinding[] => {
  const out: RoleBinding[] = [];
  for (const role of roles) {
    if (role === Role.CEO) {
      const ceo = cp.bindings.active(roleKeyFor(Role.CEO));
      if (ceo) out.push(ceo);
    } else if (role === Role.PRIMARY_CTO) {
      for (const project of cp.projects.list()) {
        const cto = cp.bindings.activePrimaryCto(project.projectId);
        if (cto) out.push(cto);
      }
    } else if (role === Role.BOOTSTRAP_CTO) {
      for (const run of cp.runs.list()) {
        const bootstrap = cp.bindings.active(roleKeyFor(Role.BOOTSTRAP_CTO, { runId: run.runId }));
        if (bootstrap) out.push(bootstrap);
      }
    }
  }
  return out;
};

/**
 * Delivers an owner's text as a CEO turn, keeping the contact boundary.
 *
 * Whether the request crossed to the CEO peer is not derivable from the reason code — that is
 * the whole of #652 — and it decides whether the ingress claim closes or stays outstanding. A
 * string return value throws that fact away, so this returns it beside the text.
 */
export const deliverAsCeoTurn = async (
  text: string,
  // Provenance reaches this delivery boundary; do not add it to the runtime prompt/transport.
  source: Pick<BuzzMessageIngressInput, "eventId" | "actor" | "conversation">,
  gatewayConversation?: (text: string, source: GatewayEventSource) => Promise<CeoTurnOutcome>,
): Promise<CeoTurnDelivery> => {
  // The Hermes Gateway is the CEO's one turn transport. Without one configured nothing is asked of anyone.
  const outcome: CeoTurnOutcome = gatewayConversation
    ? await gatewayConversation(text, source)
    : { contact: "NEVER_REACHED", answered: deny(ReasonCode.CEO_CONVERSATION_UNAVAILABLE, "no Gateway CEO turn transport is configured") };
  const reachedCeo = outcome.contact === "REACHED";
  if (outcome.answered.allowed) {
    return { answer: outcome.answered.value, reachedCeo, reasonCode: ReasonCode.OK };
  }
  return {
    answer: `${ceoUnavailableSentence(outcome.answered.reasonCode)} (${outcome.answered.reasonCode})`,
    reachedCeo,
    reasonCode: outcome.answered.reasonCode,
  };
};

/**
 * Exported for test: these sentences are the only thing the owner sees when the CEO route
 * refuses, and one of them used to assert something this seam cannot observe. A sentence with no
 * test is a sentence that drifts back.
 */
export const ceoUnavailableSentence = (reasonCode: string): string => {
  if (reasonCode === ReasonCode.CEO_CONVERSATION_UNAVAILABLE) {
    return "No CEO session is connected right now, so there is nobody to answer this. Commands and owner decisions still work.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_UNSUPPORTED) {
    return "The connected CEO session cannot hold a conversation over this route — it did not offer sampling at handshake.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_TIMEOUT) {
    // Three corrections have landed on this one sentence, and each was the same mistake in a
    // different place.
    //
    // It said "Nothing was lost; ask again". The first correction was that this seam cannot see
    // whether anything was lost — the reply command resumes the owner's own conversation, so the
    // CEO may already have written part of an answer into it (#633).
    //
    // The second is that "ask again" is not advice, it is a mechanism. A resent message is a new
    // update with a new nonce and a new turn id, so nothing in the duplicate protection treats
    // it as the same turn — and the transcript gets the exchange twice (#641). The sentence that
    // was meant to help the owner recover was the path by which the thing being prevented
    // happened.
    //
    // So it no longer invites it. What it must not do instead is promise the mechanism that
    // replaces it: an earlier draft said a later message "is held rather than run", and the gate
    // that would hold it does not exist yet (#641). That sentence would have been false in the
    // other direction — the same defect, pointed the other way — and a blind review caught it
    // before it shipped.
    //
    // So it says only what is true now and stays true after the gate lands: the turn is
    // unresolved rather than failed, and a resend is a second turn rather than a retry. Asking
    // again remains the owner's call; it is not something this sentence asks for on their
    // behalf, before anyone knows whether the first turn landed.
    return "The CEO session has not answered yet. Its turn is unresolved rather than abandoned — an answer may still be arriving in the conversation. Sending the same message again starts a second turn rather than retrying this one.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_TRANSPORT_FAILED) {
    // Not a timeout: the connection itself closed, or was already gone, rather than this
    // daemon's own clock running out. Same lesson as the sentence above — this seam cannot see
    // whether the turn reached the CEO before the connection dropped, so it does not claim
    // either way, and "ask again" is a new turn rather than advice to retry the old one.
    return "The connection to the CEO session dropped before it answered. Whether this message reached it is not known from here. Sending the same message again starts a new turn rather than retrying this one.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_PEER_FAILED) {
    // This one the seam can say more about than the two above: the turn did reach the CEO
    // session, and it answered with an error instead of a reply. The peer's own error text is
    // not repeated here — it is written by the CEO runtime and may quote whatever it was
    // handling when it failed (see the port's catch block).
    return "The CEO session received this message and its reply failed. Sending the same message again starts a new turn rather than retrying this one.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_BUSY) {
    // Not "send it again", and not a queue. The single-flight port refuses before this turn
    // reaches the canonical session; #631 may add durable ordering later, but #630 must tell the
    // owner only what exists now.
    return "The CEO is still working on the previous message. This one was not started.";
  }
  if (reasonCode === ReasonCode.CEO_CONVERSATION_STALE) {
    // This used to fall through to the sentence below, which says the CEO answered. It did not:
    // `ask` refuses a superseded socket before speaking to it at all, and the existing port test
    // asserts the peer received nothing. The owner was being told about an answer that was never
    // requested, on the one occasion when the identity of who answers had just changed.
    return "The CEO role moved to a new session, and the one this route was holding is no longer it. Nothing was asked of either; send the message again.";
  }
  if (reasonCode === ReasonCode.INTERNAL_ERROR) {
    // The port's catch block reaches this only when a rejection is none of the three it
    // classifies (timeout, transport failure, peer error). Falling through to the sentence below
    // would tell the owner the CEO answered, which is exactly the unearned claim this issue
    // exists to remove — an unclassified failure is not an answer.
    return "This message to the CEO session failed in a way that was not recognized. Sending the same message again starts a new turn rather than retrying this one.";
  }
  return "The CEO session answered with something this route cannot deliver as a message.";
};
