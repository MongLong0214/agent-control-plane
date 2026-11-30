import { randomUUID, timingSafeEqual } from "node:crypto";
import { verifyEvent, type Event } from "nostr-tools/pure";

import { digestOf } from "../core/digest.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import { SELF_CLAIM_EXECUTOR_KIND } from "../registry/canonical-self-claim.ts";

import type { IngressGuard, IngressRequest, TurnClaim, TurnIdentity } from "./ingress-guard.ts";

/**
 * The only recipient this path will turn a Buzz event into a conversational turn for.
 *
 * The CEO room is not owner-exclusive — `run-ceo-bridge.sh` puts the orchestrator in it, and
 * SSOT §114 records that a CEO↔CTO exchange in that room is the journal of a conversation that
 * already happened, not a second CEO turn. Re-injecting one as a user turn is the loop this
 * whole issue exists to close, so the recipient is part of the signed envelope: the relay has
 * to say, under the shared secret, that this event was addressed to the CEO.
 */
export const BUZZ_MESSAGE_RECIPIENT_CEO = "CEO";

/**
 * Nonces for this path are prefixed so they cannot collide with the actor-binding path's.
 *
 * Both paths are the `buzz` channel and therefore share one `(channel, nonce)` dedup space in
 * `inbound_messages`. The binding path takes its nonce straight from the relay, so without a
 * namespace of its own a message could consume a binding's nonce (or the reverse) and the
 * second one would be refused as a replay of something it has nothing to do with.
 */
export const BUZZ_MESSAGE_NONCE_PREFIX = "buzz-message:";

/** One Buzz event the relay is asking the daemon to deliver as a turn. */
export interface BuzzMessageIngressInput {
  /** Buzz channel identity (the relay's authenticated pubkey), not a role. */
  actor: string;
  /** Verified relay event, stored once; routing and claims are per stable recipient role. */
  signedEvent?: Event;
  recipientRoleKey?: string;
  /** The Buzz room/thread the event arrived on, and the one its answer goes back to. */
  conversation: string;
  /** The relay's own event id; the durable replay key for this message. */
  eventId: string;
  /** The signed event's explicit `e` reply tag, retained as provenance when present. */
  replyToEventId?: string;
  /**
   * Which recipient class the relay addressed the event to, and the only thing that decides
   * whether this envelope is for the CEO room or for a role.
   *
   * The CEO room is the one recipient reachable without a `p` tag, so `"CEO"` here means the CEO
   * and `mention` is not consulted. Anything else means the event was addressed to a role, and
   * then the `p` tag is the address — a role-addressed envelope that carries no usable tag names
   * nobody and is refused rather than falling back to the CEO.
   */
  addressedTo: string;
  /**
   * The relay's own resolved `p` tag — the Buzz channel identity this event named (`#760` B4).
   *
   * The wire form of a Buzz mention is a `p` tag holding a pubkey, and the relay reports which
   * ones it actually resolved (`mention_pubkeys`). That resolved value is what arrives here: a
   * channel identity, never a role name. Turning it into a role is this daemon's job and happens
   * at delivery time, because the session holding a role is replaced as ordinary operation and
   * the sender must not have to learn a new address when it is (B0/B0b).
   *
   * Typed `unknown`, and that is the point rather than laziness. This value is inside the
   * signature, so it has to reach `buzzMessagePayload` exactly as the relay sent it — a parser
   * that refused a number or an object here would be deciding something about the *address*
   * before anything had authenticated the *sender*, which is the ordering B4's review rejected.
   * A tag of the wrong shape is therefore admitted as data and refused as an address.
   */
  mention?: unknown;
  text: string;
  signature?: string | null;
  /**
   * The relay event's own signed `created_at`, in seconds.
   *
   * Inside the signature only beside `peer` (#1038), because it is the one fact that places a
   * CEO-authored event within the future-skew sanity bound. An owner's payload keeps the shape
   * every recorded digest was taken over, so there it travels beside the signature.
   *
   * The daemon's own subscriber always sets it, from an event whose Nostr signature it verified, and
   * a role-addressed admission refuses an event signed before the addressed role's binding generation
   * was created (`BUZZ_MENTION_PRECEDES_BINDING`) — on its first delivery, and on a redelivery of an
   * event id already admitted under an earlier generation. The local socket's envelope carries none,
   * and an absent value is not compared: there is then no signed time to compare.
   */
  createdAt?: number;
  /**
   * The generation proof the daemon's own subscriber bound a CEO-authored event to at receipt
   * (#1038). Absent on an owner's envelope, and absent on every envelope the local socket parses.
   */
  peer?: BuzzPeerBinding;
}

/** The receipt records the sender's CEO context and the exact receiving CTO. */
export interface BuzzPeerBinding {
  readonly ceoBindingGeneration: number;
  /** The CEO binding's live runtime at receipt; its identity may come from an earlier binding. */
  readonly ceoSessionId: string;
  readonly ctoRoleKey: string;
  readonly ctoBindingGeneration: number;
  /** The receiving CTO session. */
  readonly ctoSessionId: string;
}

/** The ACTIVE CEO binding and its live runtime, as `BuzzPeerRegistry.currentCeo` reads them. */
export interface BuzzPeerCurrentCeo {
  readonly bindingGeneration: number;
  readonly sessionId: string;
  /** Live runtime identity, or the latest non-null identity from a CEO binding's session. */
  readonly channelIdentity: string | null;
  /** `active`: bound. `runtime-lost`: revoked only because the runtime died; mail is kept queued. `decision`: refused. */
  readonly standing: "active" | "runtime-lost" | "decision";
  /** The first CEO generation of the unbroken run, ending at the newest, that is this identity (no other identity bound since). */
  readonly sameIdentitySince: number;
  readonly generationStartedAt: string;
  /** Retained for receipt compatibility; peer admission has no recovery boundary. */
  readonly recoveryBoundary: string | null;
  /** Retained for receipt compatibility; shared identities do not block peer admission. */
  readonly channelIdentityReused: boolean;
}

/**
 * The registry facts the peer rule reads. Supplied by the daemon, and reads only: nothing the peer
 * rule asks may write. The daemon journals CEO refusals outside this read-only rule.
 */
export interface BuzzPeerRegistry {
  /** The ACTIVE CEO binding and its live runtime, or null when there is no CEO binding. */
  currentCeo(): BuzzPeerCurrentCeo | null;
  /**
   * The PRIMARY_CTO binding a `p` tag names, only when it names a live session whose one
   * mentionable role is that PRIMARY_CTO — the same question the subscriber asks before it speaks.
   */
  primaryCtoFor(mention: string): {
    readonly roleKey: string;
    readonly bindingGeneration: number;
    readonly sessionId: string;
    /** That session's `buzz_address`: the project channel it answers on. Null refuses. */
    readonly channel: string | null;
  } | null;
  nowMs(): number;
}

/** Sanity bound on how far a CEO-authored event may be dated ahead of the daemon's clock. */
export const BUZZ_PEER_FUTURE_SKEW_SECONDS = 60;

/**
 * An event's signed time when it falls in or after the second a binding generation was created,
 * and null otherwise — including when the signed time is not a whole-second integer or the
 * creation time does not parse.
 *
 * In whole seconds, because `created_at` is whole seconds. Comparing it with the start's
 * milliseconds refused every event signed in the second the generation began, after the start as
 * well as before it. Truncating admits the fraction of that second before the start.
 *
 * This floor applies to the receiving role binding, independently of the CEO generation.
 */
const signedSince = (signedAt: unknown, startedAt: string): number | null => {
  const startedAtSeconds = Math.floor(Date.parse(startedAt) / 1000);
  return typeof signedAt === "number" &&
    Number.isSafeInteger(signedAt) &&
    Number.isFinite(startedAtSeconds) &&
    signedAt >= startedAtSeconds
    ? signedAt
    : null;
};

const sameChannelIdentity = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

const samePeerBinding = (presented: unknown, current: BuzzPeerBinding): boolean => {
  if (!presented || typeof presented !== "object" || Array.isArray(presented)) return false;
  const fields = presented as Record<string, unknown>;
  return (
    Object.keys(fields).length === 5 &&
    fields["ctoRoleKey"] === current.ctoRoleKey &&
    fields["ctoBindingGeneration"] === current.ctoBindingGeneration &&
    fields["ctoSessionId"] === current.ctoSessionId
  );
};

/** What a queued peer message was admitted from: its generation proof and the event's author. */
export interface AdmittedPeerSource {
  /** The `peer` field of the admitted, write-once payload. */
  readonly proof: unknown;
  /** The inbound row's `actor`: the Buzz channel identity that signed the event. */
  readonly author: string;
  /** The admitted payload's `conversation`: the room (`h` tag) the event arrived on. */
  readonly conversation: unknown;
  /**
   * The admitted payload's `mention`: the Buzz channel identity the event was addressed to. Read
   * only by `selfClaimCarriedTo`, which requires a carry record to name exactly this identity.
   */
  readonly mention?: unknown;
}

/** The CTO half of a stored peer proof, as `peerProofIsCurrent` read it. */
export interface PeerProofCto {
  readonly roleKey: string;
  readonly bindingGeneration: number;
  readonly sessionId: string;
}

const noSuccessor = (): boolean => false;

const proofCeoGeneration = (source: AdmittedPeerSource | undefined): number | null => {
  const proof = source?.proof;
  const generation = proof !== null && typeof proof === "object" && !Array.isArray(proof)
    ? (proof as Record<string, unknown>)["ceoBindingGeneration"] : undefined;
  return typeof generation === "number" && Number.isSafeInteger(generation) ? generation : null;
};

/**
 * Whether a queued peer message came from a CEO identity that is no longer the bound one: another identity is bound now, or
 * the message was admitted before another identity was bound in between (A, then B, then A again). Never deliverable.
 */
export const peerMailIsFromFormerCeo = (source: AdmittedPeerSource | undefined, ceo: BuzzPeerCurrentCeo | null): boolean => {
  if (!source || !ceo || ceo.standing !== "active" || ceo.channelIdentity === null) return false;
  if (!sameChannelIdentity(ceo.channelIdentity, source.author)) return true;
  const generation = proofCeoGeneration(source);
  return generation !== null && generation < ceo.sameIdentitySince;
};

/**
 * Recheck the CEO author's identity, the receiving CTO holder and its channel before hand-over.
 * CEO generations and runtime moves do not invalidate a message. Any holder other than the
 * proof's exact one must be proven to continue the same conversation (`successorOf`); the CTO
 * proof is never rewritten.
 */
export const peerProofIsCurrent = (
  source: AdmittedPeerSource | undefined,
  ceo: BuzzPeerCurrentCeo | null,
  holder: { roleKey: string; bindingGeneration: number; targetSessionId: string },
  /** The receiving CTO session's current `buzz_address`, or null. */
  ctoChannel: string | null,
  /**
   * Whether this holder is an authenticated continuation of the CTO session the proof names, for
   * this row: a canonical restart's carry (`selfClaimCarriedTo`), or a proven continuation of the
   * same conversation. Asked only when the proof's CTO half names another session at this
   * holder's generation or an earlier one — a surviving runtime move keeps the generation
   * (ACP-R1-02) — never for a proof from a later generation; the default answers no, so a caller
   * that supplies nothing accepts the proof's exact holder alone.
   */
  successorOf: (proofCto: PeerProofCto) => boolean = noSuccessor,
): boolean => {
  // Handed over only while the CEO is bound; while its runtime is lost the message stays queued, for the same identity's return.
  if (!source || !ceo || ceo.standing !== "active" || peerMailIsFromFormerCeo(source, ceo)) return false;
  const stored = source.proof;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  const proof = stored as Record<string, unknown>;
  const ctoGeneration = proof["ctoBindingGeneration"];
  const ctoSession = proof["ctoSessionId"];
  return (
    ceo.channelIdentity !== null &&
    sameChannelIdentity(ceo.channelIdentity, source.author) &&
    proof["ctoRoleKey"] === holder.roleKey &&
    ctoChannel !== null &&
    source.conversation === ctoChannel &&
    // The CTO the proof names is this holder — or the holder continues that CTO's conversation on
    // another session, at the same generation (a surviving runtime move) or a later one (a
    // restart), and `successorOf` proves it for this row. The proof itself is never rewritten.
    ((ctoGeneration === holder.bindingGeneration && ctoSession === holder.targetSessionId) ||
      (typeof ctoGeneration === "number" &&
        Number.isSafeInteger(ctoGeneration) &&
        holder.bindingGeneration >= ctoGeneration &&
        typeof ctoSession === "string" &&
        ctoSession !== holder.targetSessionId &&
        successorOf({ roleKey: holder.roleKey, bindingGeneration: ctoGeneration, sessionId: ctoSession })))
  );
};

/**
 * The succession lookup `peerProofIsCurrent` asks at hand-over, for one queued row and one holder
 * (ACP-PEER-SUCCESSION-01). Yes only through the CARRIED record the canonical self-claim wrote for
 * this exact row when it restarted the same conversation — a record ordinary SQL cannot write
 * (`peer_message_carries_insert_authority`) — and only when every field of it matches:
 *
 *   - this row's message id and the admitted event its pointer names (channel and nonce);
 *   - the admitted row at that key, which must still digest to the record's
 *     `source_payload_digest` (ACP-RESTART-02) — the digest the record's insert trigger verified
 *     against that row at carry time, never the outbox pointer's, which any statement can rewrite;
 *   - the proof's CTO half as the predecessor (role key, generation, session), and this holder as
 *     the successor (role key, generation, session, incarnation);
 *   - the Buzz identity the admitted event was addressed to as the record's signer;
 *   - and, re-read from the registry, the record's two assignments (the predecessor's REVOKED, the
 *     successor's ACTIVE, both the record's actor, both at the record's sessions and incarnations),
 *     the successor's Buzz identity, the actor's conversation UUID, and the recovery's
 *     `DEAD_BINDING_RECOVERED` row by its id.
 *
 * The row's `OUTBOX_RETARGETED` mark and any audit row's `actor` text are not asked: both are
 * ordinary columns. The registry facts can only withhold, never admit, because without the record
 * the answer is already no. Only reads, as `claimForHolder`'s predicate must.
 */
export const selfClaimCarriedTo = (
  db: Pick<Db, "get">,
  candidate: { messageId: string; payload: unknown },
  holder: { roleKey: string; bindingGeneration: number; targetSessionId: string; sessionIncarnation: string },
  source: AdmittedPeerSource | undefined,
) => (proofCto: PeerProofCto): boolean => {
  const pointer = ownerMessagePointerOf(candidate.payload);
  const mention = typeof source?.mention === "string" ? source.mention.trim() : "";
  if (!pointer || mention.length === 0 || proofCto.roleKey !== holder.roleKey) return false;
  const carried = db.get<{ digest: string | null; admitted: string | null }>(
    `SELECT c.source_payload_digest AS digest, i.payload_json AS admitted
       FROM peer_message_carries c
         JOIN inbound_messages i ON i.channel = c.source_channel AND i.nonce = c.source_nonce
         JOIN assignments prev ON prev.assignment_id = c.from_assignment_id
         JOIN assignments next ON next.assignment_id = c.to_assignment_id
         JOIN sessions next_s ON next_s.session_id = c.to_session_id
         JOIN actor_target_bindings tb ON tb.target_actor_id = c.actor_id
         JOIN audit_events e ON e.event_id = c.recovery_audit_event_id
        WHERE c.message_id = ? AND c.outcome = 'CARRIED'
          AND c.source_channel = ? AND c.source_nonce = ?
          AND c.role_key = ?
          AND c.from_binding_generation = ? AND c.from_session_id = ?
          AND c.to_binding_generation = ? AND c.to_session_id = ? AND c.to_session_incarnation = ?
          AND c.buzz_actor_id = ?
          AND prev.role_key = c.role_key AND prev.binding_generation = c.from_binding_generation
          AND prev.session_id = c.from_session_id AND prev.session_incarnation = c.from_session_incarnation
          AND prev.actor_id = c.actor_id AND prev.status = 'REVOKED'
          AND next.role_key = c.role_key AND next.binding_generation = c.to_binding_generation
          AND next.session_id = c.to_session_id AND next.session_incarnation = c.to_session_incarnation
          AND next.actor_id = c.actor_id AND next.status = 'ACTIVE'
          AND next_s.buzz_actor_id = c.buzz_actor_id
          AND tb.executor_kind = ? AND tb.target_locator = c.conversation_uuid
          AND e.kind = 'DEAD_BINDING_RECOVERED'
          AND e.role_key = c.role_key AND e.session_id = c.from_session_id
        LIMIT 1`,
    [
      candidate.messageId, pointer.sourceChannel, pointer.sourceNonce,
      holder.roleKey,
      proofCto.bindingGeneration, proofCto.sessionId,
      holder.bindingGeneration, holder.targetSessionId, holder.sessionIncarnation,
      mention,
      SELF_CLAIM_EXECUTOR_KIND,
    ],
  );
  // ACP-RESTART-02: the bytes at the record's key are the bytes the record was written for.
  if (!carried || typeof carried.digest !== "string" || typeof carried.admitted !== "string") return false;
  try {
    return digestOf(JSON.parse(carried.admitted) as unknown) === carried.digest;
  } catch {
    return false;
  }
};

/**
 * A queued CEO peer message ACP rejected while it was still queued, as the role's current holder is
 * told about it so it can tell the CEO in the thread: the daemon cannot sign Buzz in a canonical
 * room. Owed on every path that rejects one — a revoke, a takeover, a runtime move, or a canonical
 * restart that refused to carry it (ACP-PEER-SUCCESSION-01, ACP-RESTART-04) — and shown to whoever
 * holds the role until a holder reports it. Metadata only — never the payload.
 */
export interface PeerMessageRefusalNotice {
  readonly messageId: string;
  /** The Buzz event the CEO sent, when the notice names a Buzz nonce. */
  readonly sourceEventId: string | null;
  /** The Buzz identity that signed that event, when the notice could read it. */
  readonly sender: string | null;
  /**
   * Why it was rejected: `REVOKED`, `REPLACED` or `RUNTIME_MOVED` for the path, or the restart's
   * `PeerMessageCarryRefusal` when a canonical restart refused to carry it.
   */
  readonly reason: string;
}

/** One owed notice, as `Outbox.peerMessageRefusalNoticesFor` reads it, in the holder's shape. */
export const peerMessageRefusalNoticeOf = (row: {
  message_id: string;
  reason: string;
  sender: string | null;
  source_channel: string | null;
  source_nonce: string | null;
}): PeerMessageRefusalNotice => ({
  messageId: row.message_id,
  sourceEventId: row.source_channel === "buzz" && row.source_nonce?.startsWith(BUZZ_MESSAGE_NONCE_PREFIX)
    ? buzzMessageEventId(row.source_nonce)
    : null,
  sender: row.sender,
  reason: row.reason,
});

/** The durable replay key for one Buzz event. */
export const buzzMessageNonce = (eventId: string, recipientRoleKey?: string): string =>
  `${BUZZ_MESSAGE_NONCE_PREFIX}${eventId}${recipientRoleKey === undefined ? "" : `:${digestOf(recipientRoleKey).slice(7)}`}`;

/** Recover the native event ID from a per-recipient replay key; preserve legacy opaque IDs. */
export const buzzMessageEventId = (nonce: string): string => {
  const id = nonce.startsWith(BUZZ_MESSAGE_NONCE_PREFIX) ? nonce.slice(BUZZ_MESSAGE_NONCE_PREFIX.length) : nonce;
  return /^([a-f0-9]{64}):[a-f0-9]{64}$/.exec(id)?.[1] ?? id;
};

/**
 * The envelope the relay signs.
 *
 * The text is inside it, so a captured signature cannot be replayed over different words. The
 * guard stores only `digestOf(payload)` in the audit trail, so the message body itself never
 * becomes durable ACP evidence — it belongs in the CEO's canonical transcript, which is the
 * point of the whole path.
 */
export const buzzMessagePayload = (
  input: Pick<
    BuzzMessageIngressInput,
    "conversation" | "addressedTo" | "mention" | "text" | "peer" | "createdAt" | "replyToEventId" | "signedEvent" | "recipientRoleKey"
  >,
): Record<string, unknown> => ({
  type: "BUZZ_MESSAGE",
  conversation: input.conversation,
  addressedTo: input.addressedTo,
  // Inside the signature, always present rather than only when set, and carrying whatever the
  // relay sent rather than a normalized copy. This line is the whole of what stops a captured
  // CEO envelope from being replayed with a `p` tag bolted on to redirect it at another role:
  // remove it and that tampered envelope verifies.
  mention: input.mention ?? null,
  ...(input.signedEvent === undefined ? { text: input.text } : {
    sourceEventId: input.signedEvent.id, sourceEventDigest: digestOf(input.signedEvent), recipientRoleKey: input.recipientRoleKey,
  }),
  ...(input.replyToEventId === undefined ? {} : { replyToEventId: input.replyToEventId }),
  // #1038. Only on a peer envelope, preserving owner payloads without the optional reply field
  // and the digests already recorded over them. Adding or removing the pair changes the payload
  // either way, so neither a captured owner envelope nor a captured peer one survives the edit.
  ...(input.peer === undefined ? {} : { peer: input.peer, createdAt: input.createdAt ?? null }),
});

/**
 * The whole of what an `OWNER_MESSAGE` outbox row carries: a pointer, and nothing that is the
 * message.
 *
 * `inbound_messages.payload_json` is the only durable copy of an owner's envelope. Writing the
 * text into the outbox payload as well would make two copies that can disagree — and the one a
 * holder reads at claim time would be the copy nothing authenticated, since only the ingress row
 * is the thing the relay's signature was checked against.
 *
 * `sourcePayloadDigest` binds the **full signed payload**, not only the text. A digest over the
 * text alone would still verify after `addressedTo` or `mention` had been rewritten, which is
 * exactly the substitution `buzzMessagePayload` puts inside the signature to refuse.
 */
export interface OwnerMessagePointer {
  readonly sourceChannel: "buzz";
  readonly sourceNonce: string;
  readonly sourcePayloadDigest: string;
}

/** The pointer for one admitted envelope. Derived, never supplied by a caller. */
export const ownerMessagePointer = (
  input: Pick<
    BuzzMessageIngressInput,
    "conversation" | "addressedTo" | "mention" | "text" | "peer" | "createdAt" | "replyToEventId" | "signedEvent" | "recipientRoleKey"
  >,
  nonce: string,
): OwnerMessagePointer => ({
  sourceChannel: "buzz",
  sourceNonce: nonce,
  sourcePayloadDigest: digestOf(buzzMessagePayload(input)),
});

/**
 * Reads a stored outbox payload back as a pointer, or answers `null`.
 *
 * Structural, and deliberately strict about the extra key: a payload carrying anything beyond
 * these three is not a pointer this path wrote, and treating it as one would let a second copy of
 * the message ride along in a field nobody checks.
 */
export const ownerMessagePointerOf = (payload: unknown): OwnerMessagePointer | null => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { sourceChannel, sourceNonce, sourcePayloadDigest } = payload as Record<string, unknown>;
  if (sourceChannel !== "buzz") return null;
  if (typeof sourceNonce !== "string" || sourceNonce.length === 0) return null;
  if (typeof sourcePayloadDigest !== "string" || sourcePayloadDigest.length === 0) return null;
  if (Object.keys(payload as Record<string, unknown>).length !== 3) return null;
  return { sourceChannel, sourceNonce, sourcePayloadDigest };
};

/** The exact signed request for one Buzz message; the relay computes its HMAC over this. */
export const buzzMessageSigningRequest = (
  input: Pick<
    BuzzMessageIngressInput,
    "actor" | "conversation" | "eventId" | "addressedTo" | "mention" | "text" | "peer" | "createdAt" | "replyToEventId" | "signedEvent" | "recipientRoleKey"
  >,
): IngressRequest => ({
  channel: "buzz",
  actor: input.actor,
  conversation: input.conversation,
  nonce: buzzMessageNonce(input.eventId, input.recipientRoleKey),
  payload: buzzMessagePayload(input),
});

/**
 * Who one admitted envelope is for, once its address has been resolved.
 *
 * A role key rather than a session id, and that is the whole of B0: the session holding a role is
 * replaced routinely, and an address that named one would go stale the moment it did. The key is
 * resolved here and re-checked against the registry again at delivery, so a holder that moves
 * between the two moments loses the message rather than a former holder receiving it.
 */
export type BuzzMessageTarget =
  | { readonly kind: "CEO" }
  | { readonly kind: "ROLE"; readonly roleKey: string }
  /**
   * #1038 — the CEO's mention of the PRIMARY_CTO, as a peer. The role is fixed by the generation
   * proof rather than resolved again, and the proof travels with it to the enqueue.
   */
  | { readonly kind: "PEER"; readonly roleKey: string; readonly peer: BuzzPeerBinding };

/** How a role-addressed envelope failed to name exactly one reachable role. */
export type UnboundMentionShape =
  /** No `p` tag at all: the field was absent or null on a role-addressed envelope. */
  | "missing"
  /** A `p` tag of a shape that cannot be a channel identity — a number, an object, an array. */
  | "not-a-string"
  /** A `p` tag that is a string and empty once trimmed. */
  | "blank"
  /** A well-formed tag bound to no live session, or to one holding no role. */
  | "unknown"
  /** A well-formed tag bound to a session that currently holds more than one role. */
  | "ambiguous";

/** One `p` tag this path could not turn into an address, as the journal records it. */
export interface UnboundMentionRecord {
  actor: string;
  conversation: string;
  eventId: string;
  /** The `p` tag as presented, trimmed; empty when there was none or it was not a string. */
  mention: string;
  /** Every role the tag did resolve to — none, or more than one. */
  candidates: readonly string[];
  /**
   * Which of the five ways it failed.
   *
   * All five are one refusal to the sender, and they are five different things for whoever reads
   * the journal: "the relay stopped attaching tags" and "the CTO of two projects has no single
   * address" need different work, and a single count of unbound events tells them apart from
   * neither.
   */
  shape: UnboundMentionShape;
}

/**
 * How a `p` tag becomes a role, and what happens when it does not.
 *
 * Supplied rather than reached for, because both halves belong to the daemon's registries and
 * this module must not acquire database authority to answer a routing question. The contract is
 * deliberately "every role, unfiltered": collapsing a multi-role answer to its first element is
 * the defect `MENTION_TARGET_UNBOUND` exists to refuse, and a resolver that returned one role
 * could not tell "the CTO of one project" from "the CTO of two".
 */
export interface BuzzMentionRouter {
  /** Every canonical role the mentioned identity holds right now. Order is not significant. */
  rolesFor(mention: string): readonly string[];
  /** Records one unresolvable tag. Called once per refused envelope, before any turn exists. */
  journalUnbound(record: UnboundMentionRecord): void;
  /** Called only after the ingress HMAC/allowlist and signed-event validation. */
  retainEvent?(event: Event): Decision<void>;
}

/** An admitted Buzz message, in the shape the turn machinery needs it. */
export interface AdmittedBuzzMessage {
  text: string;
  eventId: string;
  actor: string;
  conversation: string;
  nonce: string;
  /** Fixed at admission and carried forward, so nothing downstream re-resolves the address. */
  target: BuzzMessageTarget;
}

/**
 * PRD §27.1 for the Buzz surface, message half.
 *
 * `BuzzActorIngress` is the other half and does something different: it binds a Buzz channel
 * identity to a local session, and is the only production writer of `sessions.buzz_actor_id`.
 * Nothing on that path takes an owner's *message* anywhere, which is what #627 measured — the
 * socket was open and served bindings only.
 *
 * Shaped after `TelegramIngress` deliberately: the channel string is fixed here, beside the
 * nonce, so no caller can pass the two inconsistently.
 */
export class BuzzMessageIngress {
  readonly #ownerActors: ReadonlySet<string>;
  readonly #peers: BuzzPeerRegistry | null;

  /**
   * `ownerActors` is a second allowlist, and it is the point of this class.
   *
   * The guard's `buzz` policy says which channel identities the relay may present at all — the
   * same credential the actor-binding half uses, and one every ACTIVE Buzz channel identity in
   * the deployment is on. Speaking to the owner's CEO *as the owner* is a different authority,
   * and
   * an allowlist that admits the first cannot be the one that grants the second: an otherwise
   * valid ACTIVE non-owner could sign a CEO-addressed envelope and get a turn. So the owner
   * identities are supplied separately, from `owner-identities` (#245) rather than from the
   * relay credential, and an empty set is refused here rather than defaulting to the guard's.
   *
   * `peers` is the one other sender class (#1038), and it is deliberately not a third allowlist.
   * Putting the CEO's identity into `ownerActors` would have been one line and would have handed
   * the CEO the owner's authority — owner gates, approvals, the owner's reply — which is a
   * delegation nobody granted. A peer is instead whoever the registry says the current CEO binding
   * speaks as, and only toward its bound PRIMARY_CTO. Absent, no envelope is ever a peer's.
   */
  constructor(
    private readonly guard: IngressGuard,
    ownerActors: readonly string[],
    private readonly router: BuzzMentionRouter,
    peers: BuzzPeerRegistry | null = null,
  ) {
    const owners = ownerActors.map((actor) => actor.trim()).filter((actor) => actor.length > 0);
    if (owners.length === 0) {
      throw new Error("buzz message ingress requires at least one declared buzz owner identity");
    }
    this.#ownerActors = new Set(owners);
    this.#peers = peers;
  }

  /** A snapshot of the same declared owner set admission checks. */
  get ownerActors(): readonly string[] {
    return [...this.#ownerActors];
  }

  /**
   * The generation proof this envelope would be bound to now, or the refusal it would get.
   *
   * Reads only. The sink asks it only to decide whether an envelope is a peer's at all — the proof
   * it then presents is the subscriber's receipt, never this answer (#1044) — and `admit` asks it
   * again immediately before its first write and compares the receipt's CTO holder.
   */
  observePeer(input: BuzzMessageIngressInput): Decision<BuzzPeerBinding> {
    return this.#peerBinding(input);
  }

  /**
   * The peer rule, in the order its refusals are named. Every branch is a read; nothing here may
   * write, because a refused envelope must leave the database exactly as it found it.
   *
   *   1. the author is the current CEO binding's Buzz channel identity — a NULL identity, no CEO
   *      binding, or anyone else is not a peer at all, and is refused as a non-owner;
   *   2. it addresses exactly the bound PRIMARY_CTO — never the owner's CEO conversation;
   *   3. it arrived on that CTO's project channel;
   *   4. its signed time does not exceed the future-skew sanity bound.
   *
   * Whether the envelope carries the matching CTO receipt is `#admitPeer`'s question, asked
   * after these, so a refusal names the first of these that failed rather than "no proof".
   */
  #peerBinding(input: BuzzMessageIngressInput): Decision<BuzzPeerBinding> {
    const peers = this.#peers;
    const ceo = peers?.currentCeo() ?? null;
    if (
      !peers ||
      !ceo ||
      ceo.channelIdentity === null ||
      ceo.standing === "decision" ||
      !sameChannelIdentity(ceo.channelIdentity, input.actor.trim())
    ) {
      return deny(
        ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED,
        "buzz message ingress delivers only messages from a declared buzz owner identity or, as a " +
          "peer, from the Buzz channel identity of the current CEO binding",
        { channel: "buzz", actor: input.actor },
      );
    }
    const mention = typeof input.mention === "string" ? input.mention.trim() : "";
    const cto =
      input.addressedTo !== BUZZ_MESSAGE_RECIPIENT_CEO && mention.length > 0
        ? peers.primaryCtoFor(mention)
        : null;
    if (!cto) {
      return deny(
        ReasonCode.BUZZ_PEER_TARGET_NOT_BOUND_CTO,
        "a peer envelope must address exactly one bound PRIMARY_CTO by its channel identity",
        { channel: "buzz", addressedTo: input.addressedTo },
      );
    }
    if (cto.channel === null || cto.channel !== input.conversation) {
      return deny(
        ReasonCode.BUZZ_PEER_CHANNEL_MISMATCH,
        "a peer envelope must arrive on the addressed PRIMARY_CTO's project channel",
        { channel: "buzz", roleKey: cto.roleKey },
      );
    }
    // The signed time is only a sanity check, independent of CEO rotations.
    if (
      typeof input.createdAt !== "number" ||
      !Number.isSafeInteger(input.createdAt) ||
      input.createdAt * 1000 > peers.nowMs() + BUZZ_PEER_FUTURE_SKEW_SECONDS * 1000
    ) {
      return deny(
        ReasonCode.INVALID_ARGUMENT,
        "the peer event has an invalid signed time or exceeds the future-skew bound",
        { channel: "buzz" },
      );
    }
    return allow(ReasonCode.OK, {
      ceoBindingGeneration: ceo.bindingGeneration,
      ceoSessionId: ceo.sessionId,
      ctoRoleKey: cto.roleKey,
      ctoBindingGeneration: cto.bindingGeneration,
      ctoSessionId: cto.sessionId,
    });
  }

  nonceFor(eventId: string): string {
    return buzzMessageNonce(eventId);
  }

  /**
   * Owner allowlist, HMAC, nonce dedup, then address — in that order, before anything is asked
   * of anyone. The address is last on purpose; see the comment at the `guard.admit` call. A
   * non-owner never reaches that order: it is asked the peer rule instead (`#admitPeer`, #1038).
   *
   * Signature is required rather than optional: an unsigned Buzz channel would let anything
   * that can reach this socket speak to the owner's CEO as the owner. `bindActor` makes the
   * same refusal for the same reason.
   */
  admit(input: BuzzMessageIngressInput): Decision<AdmittedBuzzMessage> {
    if (!this.guard.requiresSignature("buzz")) {
      return deny(
        ReasonCode.INGRESS_SIGNATURE_INVALID,
        "buzz message ingress requires a signed ingress policy",
      );
    }
    if (
      input.actor.trim().length === 0 ||
      input.conversation.trim().length === 0 ||
      input.eventId.trim().length === 0 ||
      input.text.length === 0
    ) {
      return deny(
        ReasonCode.INVALID_ARGUMENT,
        "buzz message ingress requires an actor, conversation, event id and text",
      );
    }
    // Sender/target authentication precedes interpretation of a relay event's body.
    if (!this.#ownerActors.has(input.actor.trim())) {
      const peer = this.#peerBinding(input);
      if (!peer.allowed) return peer as Decision<AdmittedBuzzMessage>;
    }
    if (input.signedEvent !== undefined || input.recipientRoleKey !== undefined) {
      const event = input.signedEvent;
      if (!event || !input.recipientRoleKey || !verifyEvent(JSON.parse(JSON.stringify(event)) as Event) ||
          event.id !== input.eventId || event.pubkey !== input.actor || event.content !== input.text ||
          event.created_at !== input.createdAt || event.kind !== 9 ||
          !event.tags.some((tag) => tag[0] === "h" && tag[1] === input.conversation) ||
          (event.tags.some((tag) => tag[0] === "p")
            ? !event.tags.some((tag) => tag[0] === "p" && tag[1] === input.mention)
            : !this.#ownerActors.has(input.actor.trim()))) {
        return deny(ReasonCode.INGRESS_SIGNATURE_INVALID, "the signed event does not bind this delivery");
      }
    }
    if (!this.#ownerActors.has(input.actor.trim())) {
      // Not an owner, so either the current CEO binding speaking as a peer to its bound
      // PRIMARY_CTO, or nobody. Never the owner path below: that is the owner's authority (#1038).
      return this.#admitPeer(input);
    }
    // Authentication and replay first, addressing second — the order B4's review demanded, and
    // the reason is that every step below writes something an unauthenticated caller must not be
    // able to cause. `guard.admit` is the only authority for the HMAC, the relay allowlist and
    // the `(channel, nonce)` replay slot; nothing here re-implements any of the three. Running
    // the target lookup ahead of it meant a forged signature could still journal a target, and a
    // duplicate event id with a rewritten `p` tag could journal a second one for a turn that had
    // already been answered.
    const request = buzzMessageSigningRequest(input);
    const admitted = this.guard.admit({ ...request, signature: input.signature ?? null });
    if (!admitted.allowed) return admitted as Decision<AdmittedBuzzMessage>;
    if (input.signedEvent) {
      const retained = this.router.retainEvent?.(input.signedEvent);
      if (!retained?.allowed) return deny(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "signed event could not be retained");
    }

    // Past this line the sender is authenticated and this event id is being seen for the first
    // time, so the address may be looked up and one journal row may be written. The nonce is
    // spent either way: the event was admitted, and a later copy of it is a replay whatever its
    // tag says — which is what stops a repeated unbound event from journalling repeatedly.
    const target = this.#targetFor(input);
    if (!target.allowed) return target as Decision<AdmittedBuzzMessage>;

    return allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, {
      text: input.text,
      eventId: input.eventId,
      actor: input.actor,
      conversation: input.conversation,
      nonce: request.nonce,
      target: target.value,
    });
  }

  /**
   * A non-owner's envelope: a peer turn for the bound PRIMARY_CTO, or refused with zero writes.
   *
   * The whole peer rule runs before `guard.admit`, for the reason the owner check does: the guard
   * writes — the inbound row, the replay slot, an audit row even for a refusal — and a refused
   * envelope must cause none of them. The generation proof is compared here, against the registry
   * as it is at this moment, which is immediately before the admission's first write and inside
   * the same transaction as the enqueue (`admitBuzzMessage`).
   */
  #admitPeer(input: BuzzMessageIngressInput): Decision<AdmittedBuzzMessage> {
    const current = this.#peerBinding(input);
    if (!current.allowed) {
      // Before admission, and for a second reason beyond who may speak: a non-owner on the
      // relay allowlist can produce a *valid* signature, so letting the guard admit it first
      // would consume the `(buzz, nonce)` slot for that event id. The owner's own message for
      // the same event would then be refused as a replay of a turn that never ran.
      //
      // It is also ahead of the owner path's address resolution on purpose. Resolving a `p` tag
      // there writes a journal row when it fails, and a stranger must not be able to make this
      // daemon write one — the sender's authority and the recipient's address are two separate
      // questions, and answering the second first would let the second answer the first. The peer
      // rule resolves its own address by reading alone, and journals nothing.
      return current as Decision<AdmittedBuzzMessage>;
    }
    // Keep the receipt's CTO holder fence across dispatch; CEO rotations do not change it.
    if (!samePeerBinding(input.peer, current.value) ||
        (input.recipientRoleKey !== undefined && input.recipientRoleKey !== current.value.ctoRoleKey)) {
      return deny(
        ReasonCode.BUZZ_PEER_GENERATION_STALE,
        "the envelope was bound to a CTO session that is no longer current",
        {
          channel: "buzz",
          ceoBindingGeneration: current.value.ceoBindingGeneration,
          ctoRoleKey: current.value.ctoRoleKey,
        },
      );
    }
    const request = buzzMessageSigningRequest(input);
    const admitted = this.guard.admit({ ...request, signature: input.signature ?? null });
    if (!admitted.allowed) return admitted as Decision<AdmittedBuzzMessage>;
    if (input.signedEvent) {
      const retained = this.router.retainEvent?.(input.signedEvent);
      if (!retained?.allowed) return deny(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "signed event could not be retained");
    }
    return allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, {
      text: input.text,
      eventId: input.eventId,
      actor: input.actor,
      conversation: input.conversation,
      nonce: request.nonce,
      target: { kind: "PEER", roleKey: current.value.ctoRoleKey, peer: current.value },
    });
  }

  /**
   * Who this envelope is for — resolved before admission, so an address nobody holds costs
   * nothing and consumes nothing.
   *
   * Everything the relay says about the recipient is inside the signature, so the question here
   * is never "is this envelope authentic" but "does this address name exactly one role this
   * daemon can reach". Anything else — no role, or several — is refused rather than narrowed: a
   * `find` over the candidates would answer with whichever role the registry happened to return
   * first, which is delivery by accident rather than by address.
   */
  #targetFor(input: BuzzMessageIngressInput): Decision<BuzzMessageTarget> {
    if (input.addressedTo !== BUZZ_MESSAGE_RECIPIENT_CEO) {
      // Role-addressed, so the `p` tag is the address and there is no second place to look. The
      // five ways it can fail to be one are one outcome to the sender and one journal row each:
      // an absent tag is not "therefore the CEO", because reading it that way would hand a
      // message meant for some role to the owner's own conversation.
      const presented = input.mention;
      const { mention, candidates } = this.#rolesNamedBy(presented);
      const roleKey = candidates.length === 1 ? candidates[0] : undefined;
      if (roleKey === undefined) {
        const shape: UnboundMentionShape =
          presented === undefined || presented === null
            ? "missing"
            : typeof presented !== "string"
              ? "not-a-string"
              : mention.length === 0
                ? "blank"
                : candidates.length === 0
                  ? "unknown"
                  : "ambiguous";
        // The one journal row B4 asks for, written here because this is the only place that
        // knows both the tag and what it resolved to, and after this point there is nothing left
        // to record: no turn is claimed and nothing is sent to anyone.
        this.router.journalUnbound({
          actor: input.actor,
          conversation: input.conversation,
          eventId: input.eventId,
          mention,
          candidates,
          shape,
        });
        return deny(
          ReasonCode.MENTION_TARGET_UNBOUND,
          "the mentioned buzz channel identity does not name exactly one role this daemon can address",
          { channel: "buzz", target: mention, candidates: candidates.length, shape },
        );
      }
      if (input.recipientRoleKey !== undefined && input.recipientRoleKey !== roleKey) {
        return deny(ReasonCode.MENTION_TARGET_UNBOUND, "the current recipient does not hold the intended role");
      }
      return allow(ReasonCode.OK, { kind: "ROLE", roleKey });
    }
    return allow(ReasonCode.OK, { kind: "CEO" });
  }

  /** The roles a `p` tag names, by reading the router alone. */
  #rolesNamedBy(presented: unknown): { mention: string; candidates: string[] } {
    const mention = typeof presented === "string" ? presented.trim() : "";
    const candidates = mention.length === 0 ? [] : [...new Set(this.router.rolesFor(mention))];
    return { mention, candidates };
  }

  /**
   * The role an envelope addresses, found by reading alone: the bound PRIMARY_CTO the peer rule
   * names for the CEO's mention, the one role an owner's `p` tag names, and null otherwise — the
   * owner's CEO conversation, a tag naming no single role, a non-owner the peer rule refuses.
   *
   * For an event id `admit` has already spent (`admitBuzzMessage`): its replay refusal is asked
   * about the addressed role's binding floor before it commits. Reads the router itself instead of
   * asking `#targetFor`, which journals a tag it cannot resolve — a repeated event must not journal
   * again (B4).
   */
  addressedRole(input: BuzzMessageIngressInput): string | null {
    if (!this.#ownerActors.has(input.actor.trim())) {
      const peer = this.#peerBinding(input);
      return peer.allowed ? peer.value.ctoRoleKey : null;
    }
    if (input.addressedTo === BUZZ_MESSAGE_RECIPIENT_CEO) return null;
    const { candidates } = this.#rolesNamedBy(input.mention);
    return candidates.length === 1 ? (candidates[0] ?? null) : null;
  }

  /**
   * What this message's turn is, fixed before anyone is asked. See `TelegramIngress`.
   *
   * `turnRequestId` is a parameter rather than a fresh UUID minted here, and that is the whole of
   * §2's "the outbox messageId *is* the turn request identity". A role-addressed message's turn is
   * held open by exactly one durable outbox row, and an id minted independently of that row would
   * read identically on a passing run while leaving the ingress claim unable to name what is
   * holding it open — so the claim could not be settled from the row, and pruning could not be
   * told which row was still pending. The CEO path has no such row and mints a fresh id.
   *
   * The digests say what was attempted, and `bindingDigest` is the fence against a receipt from a
   * later generation (#639) — the *addressed role's* generation, never a bystander's. A peer turn's
   * also carries the generation proof it was admitted under (#1038), so its turn identity names the
   * CEO generation and the receiving CTO session as well as the CTO's generation.
   */
  turnIdentityFor(
    input: { conversation: string; text: string },
    bindingGeneration: number | null,
    turnRequestId: string,
    peer?: BuzzPeerBinding,
  ): TurnIdentity {
    return {
      turnRequestId,
      sessionDigest: digestOf({ channel: "buzz", conversation: input.conversation }),
      promptDigest: digestOf(input.text),
      bindingDigest: digestOf(peer === undefined ? { bindingGeneration } : { bindingGeneration, peer }),
    };
  }

  /** A fresh turn identity for a turn no durable row names — the CEO's. */
  freshTurnRequestId(): string {
    return randomUUID();
  }

  /** Takes the right to run this message's handler, once. See `IngressGuard.claimTurn`. */
  claimTurn(nonce: string, identity: TurnIdentity): Decision<TurnClaim> {
    return this.guard.claimTurn("buzz", nonce, identity);
  }

  /** Records that ACP handed this message's turn a reply for the originating Buzz thread. */
  resolveTurn(nonce: string): Decision<void> {
    return this.guard.resolveTurn("buzz", nonce);
  }

  /** Marks this message's handler as running until `end`. See `IngressGuard.beginTurnHandler`. */
  beginTurnHandler(nonce: string): { end(): void } {
    return this.guard.beginTurnHandler("buzz", nonce);
  }
}

/**
 * What a delivery route reports back about one turn it tried to hand over.
 *
 * Named for the CEO because that was the only route when `#750` wrote it; the role route answers
 * in the same three values, and the field name below is load-bearing in two falsifiability rows
 * that mutate the line reading it, so it stays as it is rather than being widened by rename.
 */
export interface CeoTurnDelivery {
  /** The text to hand the relay for the originating Buzz thread. */
  answer: string;
  /** The port's own contact boundary: whether the request crossed to the addressed peer (#652). */
  reachedCeo: boolean;
  /** `OK` for an answer, or the route's refusal code for a sentence. */
  reasonCode: ReasonCode;
}

/** The exact runtime a role-addressed envelope is admitted against, as the registry holds it. */
export interface ActiveRoleTarget {
  bindingGeneration: number;
  targetSessionId: string;
  /**
   * When this binding generation was created: the assignment row's `created_at`, which a runtime
   * move within the generation keeps. The binding floor's fallback when the port records no history
   * of the role in the envelope's room (`BuzzMessageTurnPort.recipientHistorySince`).
   */
  createdAt: string;
}

/** The daemon-side capabilities this path needs, as functions rather than the ControlPlane. */
export interface BuzzMessageTurnPort {
  /** Delivers one turn with its authenticated Buzz origin to the existing CEO binding. */
  deliverToCeo(
    text: string,
    source: Pick<AdmittedBuzzMessage, "eventId" | "actor" | "conversation">,
  ): Promise<CeoTurnDelivery>;
  /** The CEO binding generation this turn is being claimed under, or null if there is none. */
  bindingGeneration(): number | null;
  /**
   * Runs `body` as **one outer write transaction**, joining nothing and opening nothing else.
   *
   * §2's atomicity lives here rather than in three well-placed calls: the inbound row, the outbox
   * row and the turn claim are three writes in three modules, and any ordering of three separate
   * commits has two windows a crash can land in. A `Decision` returned from `body` commits — that
   * is how a refused *address* keeps its spent nonce and its journal row — and a throw rolls
   * everything back, which is how a refused *enqueue* leaves nothing half-admitted behind.
   */
  atomically<T>(body: () => T): T;
  /**
   * The exact active target of `roleKey` right now, from the binding registry alone.
   *
   * Also the fence the turn claim is stamped with: the CEO's generation is the wrong fence for a
   * message addressed to the CTO, because a receipt from a superseded CTO would then pass a claim
   * stamped with whichever generation the CEO happened to be at.
   */
  activeRoleTarget(roleKey: string): ActiveRoleTarget | null;
  /**
   * ACP-R1-04 — since when the stable role has been a recipient in `conversation` (the room the
   * envelope arrived on), from the binding registry's own records and nothing about delivery: no
   * outbox status, claim or ACK is read. Null when the registry records no history of the role in
   * that room; the binding floor then falls back to the current generation's creation. A port
   * without it judges every envelope against `ActiveRoleTarget.createdAt`.
   */
  recipientHistorySince?(roleKey: string, conversation: string): string | null;
  existingRoleMessage?(input: { eventId: string; roleKey: string; actor: string; conversation: string; text: string }):
    Decision<{ messageId: string; status: string } | null>;
  queuedRoleMessage?(nonce: string): { messageId: string; roleKey: string; payload: unknown; status: string } | null;
  /**
   * The one non-retargetable outbox row this admission produces, carrying only the pointer.
   *
   * Called inside `atomically`, so a denial here is a denial of the whole admission rather than a
   * message admitted with nowhere to go.
   */
  enqueueOwnerMessage(input: {
    roleKey: string;
    bindingGeneration: number;
    targetSessionId: string;
    nonce: string;
    pointer: OwnerMessagePointer;
    /**
     * Who the row is from (#1038). `peer` is the CEO's mention, enqueued as a kind of its own so its
     * holder is never handed it as the owner's.
     */
    principal: "owner" | "peer";
  }): Decision<{ messageId: string }>;
  /**
   * A turn for a holder on the daemon's own runtime — **after commit, and only after commit**.
   *
   * A wake sent from inside the transaction would tell a holder to come and look at a row that
   * does not exist yet, and a holder fast enough to claim before the commit would be told there is
   * nothing there. Its outcome never resolves or rejects the durable row: an absent, stale,
   * unsupported or failed wake leaves the message exactly where it is, queued for whoever attaches
   * next, which is why no polling path is needed.
   */
  wakeRole(roleKey: string): Promise<Decision<void>>;
  /**
   * Records the claimed turn in `canonical_turns`, the ledger `IngressGuard` does not write.
   *
   * Optional, and its result is deliberately not branched on. The Telegram path added this bridge
   * first (`telegram-router.ts`) and the reasoning is the same one word for word: a refusal here
   * leaves exactly today's state — ingress claimed, canonical empty — so failing can only fail to
   * improve, never make the turn worse. Turning it into an answer would tell the owner about a
   * ledger they cannot act on.
   *
   * Buzz needed its own because the bridge is per-route, and #858's zero outlived the Telegram one:
   * measured on the live database 2026-09-15, `telegram` had delivered nothing and `buzz` had
   * delivered the only conversational message there was.
   */
  materializeTurn?(input: {
    channel: string;
    nonce: string;
    prompt: string;
    payload: Record<string, unknown>;
  }): Decision<void>;
}

/** What the relay gets back when a message became a turn. */
export interface BuzzMessageAnswer {
  answer: string;
  /**
   * True only when the CEO peer itself produced the text.
   *
   * Always false for a role-addressed message, and now for a stronger reason than before: nobody
   * answered one. `reasonCode === OK` remains the "the addressed peer answered" fact and is
   * reachable only on the CEO path; a queued role message reports
   * `UNTRUSTED_CONTENT_IS_DATA` instead, so a relay cannot read stored as answered.
   */
  answeredByCeo: boolean;
  turnRequestId: string;
  conversation: string;
}

/**
 * What one admitted envelope turned out to be, once its address was resolved.
 *
 * The role arm carries the outbox row's id because that id *is* the turn request identity, and the
 * caller past this point has nothing else to name the durable row with.
 */
type BuzzMessageAdmission =
  | { readonly kind: "CEO"; readonly admitted: AdmittedBuzzMessage }
  | {
      readonly kind: "ROLE";
      readonly admitted: AdmittedBuzzMessage;
      readonly roleKey: string;
      readonly messageId: string;
      readonly duplicate?: boolean;
    };

/**
 * The rollback signal, thrown to undo a half-finished role admission.
 *
 * A thrown object rather than a denied return, because the outer frame is `atomically` and a
 * *returned* denial there commits — which is exactly what the address refusals below need and
 * exactly what an enqueue refusal must not get. Deliberately not an `Error`: `Db.translate`
 * inspects an `Error`'s message for SQLite constraint text and would rewrite a message that
 * happened to contain it, so the signal is a plain object that passes through untouched.
 */
const ADMISSION_ROLLBACK = Symbol("buzz-owner-message-admission-rollback");
interface AdmissionRollback {
  readonly [ADMISSION_ROLLBACK]: Decision<never>;
}
const rollingBack = (decision: Decision<unknown>): AdmissionRollback => ({
  [ADMISSION_ROLLBACK]: decision as Decision<never>,
});
const rolledBackDecision = (err: unknown): Decision<never> | null =>
  typeof err === "object" && err !== null && ADMISSION_ROLLBACK in err
    ? (err as AdmissionRollback)[ADMISSION_ROLLBACK]
    : null;

/**
 * An event signed before this binding generation existed was not addressed to it.
 *
 * The relay keeps a channel identity's whole history and a subscriber with no window yet — a new
 * identity, a new room, the first start — asks for all of it; without this, mentions from weeks
 * before the binding are queued as new work for whoever holds the role now.
 *
 * The floor is never "now": a message signed after it while no session was attached is the
 * holder's, and is admitted whenever it arrives. It is the stable role's history in the room the
 * envelope arrived on (`recipientHistorySince`, ACP-R1-04), so mail signed in that room between two
 * generations still reaches the role, while history from a room the role joined later is refused
 * however long the role answered elsewhere. An envelope with no signed time (the local socket's)
 * has nothing to compare and is not refused here.
 */
const precedingBinding = (
  input: BuzzMessageIngressInput,
  roleKey: string,
  active: ActiveRoleTarget,
  port: Pick<BuzzMessageTurnPort, "recipientHistorySince">,
): Decision<never> | null =>
  input.createdAt !== undefined &&
  signedSince(input.createdAt, port.recipientHistorySince?.(roleKey, input.conversation) ?? active.createdAt) === null
    ? deny(
        ReasonCode.BUZZ_MENTION_PRECEDES_BINDING,
        "the mention was signed before the addressed role's binding generation was created",
        { roleKey, bindingGeneration: active.bindingGeneration },
      )
    : null;

/**
 * `IngressGuard.admit`'s answers for an event id it has already spent — a replay, or a turn whose
 * outcome was never recorded. Reached only past its allowlist and signature, and each writes one
 * audit row in the transaction it returns into.
 */
const SPENT_NONCE_CODES: readonly string[] = [
  ReasonCode.INGRESS_REPLAY_IGNORED,
  ReasonCode.INGRESS_TURN_OUTCOME_UNKNOWN,
];

/**
 * §2 — role admission produces the inbound row, the exact role target and the outbox row together,
 * or produces none of them.
 *
 * Two kinds of refusal live in one transaction here and they must not be treated alike:
 *
 *   returned      the sender or the address was refused. `admit` has already spent the
 *                 `(buzz, nonce)` slot and, for an unresolvable `p` tag, written its one journal
 *                 row — and both of those are the authenticated unbound-address semantics this
 *                 slice preserves exactly. A returned `Decision` commits, so they survive.
 *   thrown        the envelope was admitted and then something after it refused: no active
 *                 target, an event signed before the target's binding generation, a refused
 *                 enqueue, a refused claim. Committing any of that would leave a spent nonce
 *                 addressed to nobody, or a queued message no claim holds open. So it is thrown,
 *                 and the whole admission is rolled back as if the event had never arrived — the
 *                 relay may then send it again. A replay of an event id already spent is the one
 *                 refusal from `admit` that is thrown rather than returned, and only when the event
 *                 was signed before the addressed role's binding generation: its audit row goes
 *                 with it, and the spent slot and the first admission's rows stay as they were.
 */
const admitBuzzMessage = (
  ingress: BuzzMessageIngress,
  port: BuzzMessageTurnPort,
  input: BuzzMessageIngressInput,
): Decision<BuzzMessageAdmission> => {
  try {
    return port.atomically((): Decision<BuzzMessageAdmission> => {
      const admitted = ingress.admit(input);
      if (!admitted.allowed) {
        // An event id already spent never reaches the floor below, and its refusal has written an
        // audit row that a returned denial commits. Admitted under an earlier generation and handed
        // back after the role's generation moved past its signed time, it is history from before
        // this binding like any other, and is refused as such: thrown, so the guard's row goes too
        // and every reconnect that hands the event back writes nothing (R1061-01). Asked after
        // `admit` rather than ahead of it, because only these two answers come past its allowlist
        // and signature: ahead of it, a forged envelope would be refused as history instead of as
        // forged, and no audit row would record the forgery.
        if (SPENT_NONCE_CODES.includes(admitted.reasonCode)) {
          const roleKey = ingress.addressedRole(input);
          const existing = roleKey === null ? null : port.existingRoleMessage?.({ ...input, roleKey });
          if (existing && !existing.allowed) return existing as Decision<BuzzMessageAdmission>;
          const queued = existing?.allowed && existing.value
            ? { ...existing.value, roleKey, payload: ownerMessagePointer(input, buzzMessageNonce(input.eventId, input.recipientRoleKey)) }
            : port.queuedRoleMessage?.(buzzMessageNonce(input.eventId, input.recipientRoleKey));
          if (queued && roleKey !== null && roleKey === queued.roleKey && ["PENDING", "SENT"].includes(queued.status) &&
              (existing?.allowed || ownerMessagePointerOf(queued.payload)?.sourcePayloadDigest === digestOf(buzzMessagePayload(input)))) {
            return allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, { kind: "ROLE", roleKey, messageId: queued.messageId, duplicate: true,
              admitted: { text: input.text, eventId: input.eventId, actor: input.actor, conversation: input.conversation,
                nonce: buzzMessageNonce(input.eventId, input.recipientRoleKey), target: { kind: "ROLE", roleKey } } });
          }
          const active = roleKey === null ? null : port.activeRoleTarget(roleKey);
          const floor = roleKey !== null && active ? precedingBinding(input, roleKey, active, port) : null;
          if (floor) throw rollingBack(floor);
        }
        return admitted as Decision<BuzzMessageAdmission>;
      }
      const target = admitted.value.target;
      if (target.kind === "CEO") {
        return allow(admitted.reasonCode, { kind: "CEO", admitted: admitted.value });
      }

      // The registry, once, inside the transaction — and the same answer is used for the outbox
      // row's fence and for the claim's `bindingDigest`. Reading it twice would let the two
      // disagree across a failover that landed between them.
      const existing = port.existingRoleMessage?.({ ...input, roleKey: target.roleKey });
      if (existing && !existing.allowed) throw rollingBack(existing);
      if (existing?.allowed && existing.value) {
        if (["PENDING", "SENT"].includes(existing.value.status)) {
          throw rollingBack(allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, {
            kind: "ROLE", admitted: admitted.value, roleKey: target.roleKey, messageId: existing.value.messageId, duplicate: true,
          }));
        }
        throw rollingBack(deny(ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED, "this recipient already settled the event",
          { messageId: existing.value.messageId }));
      }
      const active = port.activeRoleTarget(target.roleKey);
      if (!active) {
        throw rollingBack(
          deny(
            ReasonCode.ROLE_PEER_ABSENT,
            "no session holds the addressed role, so there is nothing to address the message to",
            { roleKey: target.roleKey },
          ),
        );
      }
      // A peer message is addressed to the CTO session its proof names, and to no other: the row is
      // fenced to exactly that holder, so a target that is not it rolls the admission back.
      if (
        target.kind === "PEER" &&
        (active.bindingGeneration !== target.peer.ctoBindingGeneration ||
          active.targetSessionId !== target.peer.ctoSessionId)
      ) {
        throw rollingBack(
          deny(
            ReasonCode.BUZZ_PEER_GENERATION_STALE,
            "the receiving CTO session is no longer the one the peer envelope was bound to",
            { roleKey: target.roleKey },
          ),
        );
      }
      // The binding floor (`precedingBinding`). Thrown, so the admission rolls back and the refusal
      // writes nothing — the replay slot, the inbound row and the admission's audit row all go —
      // and a redelivery is refused the same way.
      const floor = precedingBinding(input, target.roleKey, active, port);
      if (floor) throw rollingBack(floor);
      const enqueued = port.enqueueOwnerMessage({
        roleKey: target.roleKey,
        bindingGeneration: active.bindingGeneration,
        targetSessionId: active.targetSessionId,
        nonce: admitted.value.nonce,
        pointer: ownerMessagePointer(input, admitted.value.nonce),
        principal: target.kind === "PEER" ? "peer" : "owner",
      });
      if (!enqueued.allowed) throw rollingBack(enqueued);

      // The claim last, carrying the outbox id. Its unresolved presence is what keeps `prune` off
      // the one row the pointer resolves to while the outbox row is PENDING or SENT.
      const claimed = ingress.claimTurn(
        admitted.value.nonce,
        ingress.turnIdentityFor(
          { conversation: admitted.value.conversation, text: admitted.value.text },
          active.bindingGeneration,
          enqueued.value.messageId,
          target.kind === "PEER" ? target.peer : undefined,
        ),
      );
      if (!claimed.allowed) throw rollingBack(claimed);

      return allow(admitted.reasonCode, {
        kind: "ROLE",
        admitted: admitted.value,
        roleKey: target.roleKey,
        messageId: enqueued.value.messageId,
      });
    });
  } catch (err) {
    const rolledBack = rolledBackDecision(err);
    if (rolledBack) return rolledBack;
    throw err;
  }
};

/**
 * §3 — the durable row is committed, and only now is a holder that runs on the daemon's own runtime
 * told to take a turn.
 *
 * Nothing here resolves or rejects the message whatever that says. It is not a delivery: the message
 * is durable and addressed either way, and an interactive CTO session is not written to at all — it
 * takes the message with its own claim, which is why this path needs no poller and no retry timer.
 */
const queuedForRole = async (
  port: BuzzMessageTurnPort,
  admission: Extract<BuzzMessageAdmission, { kind: "ROLE" }>,
): Promise<Decision<BuzzMessageAnswer>> => {
  // Events have one durable admission per recipient. A replay has already passed
  // the authority checks above, but cannot emit another wake, including while the first awaits IO.
  const woken = admission.duplicate ? null : await port.wakeRole(admission.roleKey);
  return allow(
    // Not `OK`. `OK` on this surface has always meant "the addressed peer answered", and nobody
    // has answered — the envelope was taken as durable data, which is precisely what `admit`
    // itself reports. Reusing the admission's own code keeps a relay from reading a queued
    // message as a delivered one.
    admission.duplicate ? ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED : ReasonCode.UNTRUSTED_CONTENT_IS_DATA,
    {
      answer: woken === null ? "This event is already stored for the role. No additional wake was sent."
        : ownerMessageQueuedSentence(woken.allowed ? null : woken.reasonCode),
      answeredByCeo: false,
      turnRequestId: admission.messageId,
      conversation: admission.admitted.conversation,
    },
    { queued: true, messageId: admission.messageId,
      ...(woken === null ? { duplicate: true, wakeSent: false } : { wake: woken.reasonCode }) },
  );
};

/**
 * What the owner is told once their message is durable.
 *
 * Three facts, and this seam observed all three: the row is stored, nobody has read it, and this is
 * what happened when the wake was attempted. Nothing else is knowable from here.
 *
 * **No sentence may say that anyone takes the message.** Not the holder now, not a holder later,
 * not a successor. Storage and transport acceptance do not prove that a holder read the message.
 * Unread and unACKed mail survives authenticated handovers with its original durable message ID.
 * A crash before ACK can redeliver that ID, and terminal IDs suppress subsequent delivery.
 * None of those delivery guarantees establishes that the holder has acted on the owner's words,
 * so this response describes only the admission and wake facts this seam actually observed.
 *
 * The first attempt at this removed one phrase, "the next holder", and put the same promise back in
 * other words — "its holder takes it over its own connection whenever it next attaches". So the
 * sentences below are held to a *closed vocabulary* in `buzz-message-ingress.test.ts` rather than to
 * a list of forbidden phrases: they may use only words enumerated there, and that enumeration is
 * itself asserted to contain no modal, no forward-looking time word, no verb of receipt and none of
 * the actor nouns a promise needs a subject from. A synonym is caught for being a new word, not for
 * having been guessed at in advance.
 *
 * `null` means nothing was refused, which is still not a read. (An interactive CTO session is not
 * written to at all; it reads the message itself.) And a wake refusal says nothing about
 * the message at all: `ROLE_PEER_ABSENT` here means no live peer was registered to nudge, not that
 * the role has no holder — a message is only ever enqueued against an active binding.
 */
export const ownerMessageQueuedSentence = (wakeRefusal: string | null): string => {
  if (wakeRefusal === null) return "Stored for the role. Nobody has read it yet.";
  if (wakeRefusal === ReasonCode.ROLE_PEER_ABSENT || wakeRefusal === ReasonCode.ROLE_PEER_STALE) {
    return "Stored for the role. No peer is attached, so no wake was sent. Nobody has read it yet.";
  }
  return "Stored for the role. The wake did not land. Nobody has read it yet.";
};

/**
 * An owner's Buzz message, admitted as one durable turn for whoever holds the addressed role.
 *
 * This is the receiving half #627 asks for, and the whole of its correctness is what it does
 * *not* do: nothing here starts a session, resumes one, or synthesises a reply.
 *
 * The two addresses are answered by two different mechanisms, and that asymmetry is deliberate.
 * The CEO's is a *conversation*: the owner waits on this connection while the CEO answers, and the
 * answer goes back down it. A role's is a *message*: it is written to the durable outbox, its
 * holder is woken, and the holder comes and takes it over its own authenticated connection — so
 * nothing is waited on here, and a role that is between holders costs the message nothing.
 *
 * The address was already resolved, once, inside `admit`. Nothing below re-derives it: an
 * envelope whose `p` tag named no role never reaches this point, so there is no state in which a
 * turn exists for a message that has nowhere to go.
 *
 * The turn is claimed before anything runs, for the reason `IngressGuard.claimTurn` gives: the
 * CEO's reply command resumes the owner's own conversation, so running one message twice appends
 * the same exchange twice to a transcript the CEO then carries forward as context.
 */
export const deliverBuzzMessage = async (
  ingress: BuzzMessageIngress,
  port: BuzzMessageTurnPort,
  input: BuzzMessageIngressInput,
): Promise<Decision<BuzzMessageAnswer>> => {
  const admission = admitBuzzMessage(ingress, port, input);
  if (!admission.allowed) return admission as Decision<BuzzMessageAnswer>;
  // Returning here is also where the canonical bridge below stops. That is a decision, it was
  // reviewed on #858 on 2026-09-16, and the reason it carried when it was first written was the
  // weaker half of the real one -- so the real one is here, because the next person to read this
  // will be someone deciding whether to bridge this route.
  //
  // The two branches differ in what they promise the sender, and their return values say it:
  //
  //     CEO    deliverToCeo, waits, the answer comes back down the same connection.
  //            `ReasonCode.OK` on this surface means "the addressed peer answered".
  //     ROLE   enqueueOwnerMessage -> wakeRole -> returns now, with
  //            `UNTRUSTED_CONTENT_IS_DATA`, `answeredByCeo: false`, and "stored for the role".
  //
  // The role route's reply is discharged at enqueue. Nobody is waiting on it, and the holder's
  // later work is not a reply to the sender. A canonical turn is a conversation the target is
  // *running*: `prompt_digest` is frozen at claim so a receipt can be matched against the exact
  // thing the target was asked, and `TurnPermit.issuance` signs over that. An outbox row has no
  // such correspondence -- it is a work item, claimed and completed by whoever holds a role then.
  //
  // And the constraint would collide rather than constrain. `canonical_turns` carries
  // `UNIQUE INDEX ... ON (target_actor_id) WHERE lifecycle_state = 'IN_DOUBT'`, and
  // `canonicalTurnTarget` resolves one actor for the whole deployment, so bridging here would
  // serialise **work items against conversation turns**: one queued CTO message would hold the
  // conversation's only slot until an operator ran CONVERSATION_RESOLVE. Two unrelated lifecycles
  // in one row, which this repository has paid for before.
  //
  // Ruled out on the way here, both worse: settling a completed hand-over through
  // `resolveInDoubt`'s abort-shaped record (a ledger that files completions as aborts is worse
  // than one with no row), and minting a new outcome kind for "handed over and completed" (honest,
  // and a contract widened on the strength of one deployment's traffic shape).
  //
  // Whoever adds the next ingress route decides again rather than inheriting this. The question to
  // ask is the one above: does the sender wait for what the target produces?
  if (admission.value.kind === "ROLE") return queuedForRole(port, admission.value);

  const admitted = admission.value.admitted;
  const identity = ingress.turnIdentityFor(
    { conversation: admitted.conversation, text: admitted.text },
    port.bindingGeneration(),
    ingress.freshTurnRequestId(),
  );
  const claimed = ingress.claimTurn(admitted.nonce, identity);
  if (!claimed.allowed) return claimed as Decision<BuzzMessageAnswer>;

  // After the claim and before the delivery, matching the Telegram bridge: the claim runs inside
  // `atomically`, and the coordinator opens its own transaction.
  //
  // `buzzMessagePayload(input)`, never a payload rebuilt here. `claim()` compares a source's
  // digest against the one `INGRESS_ADMITTED` recorded, and admission digests exactly this value
  // (`ingress.admit` -> `buzzMessagePayload(input)`), signature and `p` tag included. The Telegram
  // bridge was refused with `CONVERSATION_TURN_SOURCE_PAYLOAD_MISMATCH` on every message in every
  // deployment for passing the envelope instead of the admitted payload, and no test saw it
  // because this call's refusal is invisible to the reply path by design. One spelling, read from
  // the function admission itself calls.
  port.materializeTurn?.({
    channel: "buzz",
    nonce: admitted.nonce,
    prompt: admitted.text,
    payload: buzzMessagePayload(input),
  });

  // From here until the claim's outcome is recorded, this handler may still hand the CEO's answer
  // to the relay, and nothing durable stands between that answer and the owner. A receipt that
  // arrives meanwhile must not queue a second reply, so it waits for `end` -- which runs however
  // this finishes, including by throwing (#1041 review, R1041-02 and R1041-04).
  const handling = ingress.beginTurnHandler(admitted.nonce);
  let delivered: CeoTurnDelivery;
  try {
    delivered = await port.deliverToCeo(admitted.text, {
      eventId: admitted.eventId,
      actor: admitted.actor,
      conversation: admitted.conversation,
    });
  } catch (error) {
    handling.end();
    throw error;
  }

  // Which outcomes close the claim, and which leave it outstanding.
  //
  //   answered              the CEO replied and the relay is being handed that reply.
  //   never reached         positively established that nothing was asked: the port refused
  //                         before `createMessage`, so no turn is running anywhere and the
  //                         owner is getting the refusal sentence instead.
  //   reached, no answer    a timeout, a dropped connection, an error from the peer. The CEO
  //                         may still be writing into the canonical transcript, and saying
  //                         otherwise is the unearned claim #633/#651 removed elsewhere.
  //
  // The last case leaves `turn_claim_json` unresolved on purpose. That is the honest record of
  // an outcome nobody established, and it is what `IngressGuard.unresolvedTurns` reads.
  const answered = delivered.reasonCode === ReasonCode.OK;
  const closes = delivered.reachedCeo ? answered : !answered;
  const resolution = closes ? ingress.resolveTurn(admitted.nonce) : null;
  handling.end();

  return allow(
    delivered.reasonCode,
    {
      answer: delivered.answer,
      answeredByCeo: delivered.reachedCeo && answered,
      turnRequestId: identity.turnRequestId,
      conversation: admitted.conversation,
    },
    {
      // A bookkeeping write that raced must not cost the owner the CEO's reply, so the answer
      // is returned either way and the refusal travels as evidence instead of as an error.
      turnResolution: resolution === null ? "OUTCOME_UNKNOWN" : resolution.reasonCode,
    },
  );
};
