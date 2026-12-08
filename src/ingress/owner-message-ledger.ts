import { inFlightFromPreviousHolder } from "../outbox/outbox.ts";
import type { ControlPlane } from "../app/control-plane.ts";
import { channelQueueMessages, type ChannelQueueDeps } from "../buzz/buzz-channel-queue.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { BUZZ_MESSAGE_NONCE_PREFIX, ownerMessagePointerOf, peerMessageRefusalNoticeOf, peerMailIsFromFormerCeo, peerProofIsCurrent, selfClaimCarriedTo, type AdmittedPeerSource, type PeerProofCto } from "./buzz-message.ts";
import type { OwnerMessageHandover, OwnerMessageLedger, OwnerMessageProvenance } from "../mcp/role-conversation.ts";
import { digestOf } from "../core/digest.ts";
import { HOLDER_CLAIMED_KINDS, MessageKind } from "../outbox/envelope.ts";
import type { HolderIdentity } from "../outbox/outbox.ts";
import { buzzPeerRegistry, runningMentionSubscribers } from "../buzz/buzz-daemon.ts";

/** #1449 — the owner-message ledger: how an owner message is claimed, completed and attributed, over the composition root. */

/**
 * The durable queue's side of a CTO's Buzz channel (`src/buzz/buzz-channel-queue.ts`): the exact
 * holder's own claim and completion, driven by what the channel reports instead of by the model
 * calling them. Nothing here is a second authority — `claim` is the claim a holder makes, asked for
 * one message, and `complete` is the completion it makes.
 */
export const channelQueueDepsFor = (cp: ControlPlane): ChannelQueueDeps => {
  const ledger = ownerMessageLedger(cp);
  return {
    messages: channelQueueMessages(cp.db, (sessionId) => cp.sessions.get(sessionId)?.incarnation ?? null),
    boundActor: (holder) => cp.sessions.get(holder.targetSessionId)?.buzzActorId ?? null,
    deliver: (message) => ledger.claim(message.holder, message.messageId),
    complete: (message) => ledger.complete(message.messageId, message.holder),
  };
};

/**
 * The durable owner-message ledger the connection-bound tools act through (`#760` Q2 §5/§6).
 *
 * Built here, from the control plane, because this is the only place that holds the outbox, the
 * database and an ingress guard at once — and because the alternative, letting `RoleConversationPort`
 * reach for them itself, would give a transport port database authority it has no business having.
 *
 * The ingress settlement is **not** here. `Outbox.completeForHolder` and `Outbox.rejectForHolder`
 * close the source claim inside their own transactions, and they are the single enforcement site
 * because they are the only one every caller passes through — the ledger below is one of five, next
 * to a fence sweep, a takeover, a revoke and the claim-path refusal. A copy here would be a second
 * site that reports coverage it does not independently have: it would settle the two transitions
 * the outbox already settles, and none of the three it does not.
 */
/**
 * A claimed message's provenance, from its own stored source row: the digest-checked payload's
 * room and the row's nonce, with the row's `actor` beside them labelled unverified because no digest
 * covers it. Buzz fields are read on the Buzz channel only, and anything absent or unreadable is
 * `null` rather than inferred.
 */
export const ownerMessageProvenanceOf = (
  channel: string,
  nonce: string,
  actor: string,
  payload: unknown,
): OwnerMessageProvenance => {
  const buzz = channel === "buzz";
  const source =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
  const conversation = source?.["conversation"];
  const replyToEventId = source?.["replyToEventId"];
  const eventId = typeof source?.["sourceEventId"] === "string" ? source["sourceEventId"]
    : nonce.startsWith(BUZZ_MESSAGE_NONCE_PREFIX) ? nonce.slice(BUZZ_MESSAGE_NONCE_PREFIX.length) : "";
  return {
    channel,
    room: buzz && typeof conversation === "string" && conversation.length > 0 ? conversation : null,
    // The digest-covered payload carries no signer, so there is no verified sender to report.
    senderKey: null,
    storedActorUnverified: actor.length > 0 ? actor : null,
    eventId: buzz && eventId.length > 0 ? eventId : null,
    replyToEventId: buzz && typeof replyToEventId === "string" && replyToEventId.length > 0 ? replyToEventId : null,
  };
};

/**
 * Whether an owner message may be handed to `holder` now, as far as the Buzz mention it came from
 * is concerned. The mention is read from the message's own verified stored provenance: the source
 * row's payload, checked against the digest the message was enqueued for, whose `mention` is the
 * channel identity the event was addressed to and whose `conversation` is the room it arrived in.
 * When a configured subscriber identity has that key, the holder's current session must carry it,
 * for this role, and the subscriber must judge it admitted in that same room. Anything else (no
 * mention, another channel, no configured identity of that key, no subscriber running, a source
 * the claim itself will refuse) is not this gate's to withhold. The row's unverified `actor`
 * column is never read.
 */
const buzzMentionClaimHolds = (cp: ControlPlane, holder: HolderIdentity, pointerPayload: unknown): boolean => {
  const pointer = ownerMessagePointerOf(pointerPayload);
  if (!pointer || pointer.sourceChannel !== "buzz") return true;
  const source = cp.db.get<{ payload_json: string | null }>(
    `SELECT payload_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
    [pointer.sourceChannel, pointer.sourceNonce],
  );
  let payload: unknown;
  try {
    payload = source?.payload_json ? (JSON.parse(source.payload_json) as unknown) : null;
  } catch {
    return true;
  }
  if (payload === null || digestOf(payload) !== pointer.sourcePayloadDigest) return true;
  const { mention, conversation } = payload as { mention?: unknown; conversation?: unknown };
  if (typeof mention !== "string" || mention.length === 0 || typeof conversation !== "string") return true;
  const running = runningMentionSubscribers.get(cp) ?? null;
  const eligibility = running?.deliveryEligibility({ actorId: mention, roleKey: holder.roleKey }) ?? null;
  if (eligibility === null) return true;
  const actorId = cp.db.get<{ buzz_actor_id: string | null }>(`SELECT buzz_actor_id FROM sessions WHERE session_id = ?`, [
    holder.targetSessionId,
  ])?.buzz_actor_id ?? null;
  return actorId === mention && eligibility.eligible && eligibility.room === conversation;
};

/**
 * ACP-R1-02 — whether `holder` is an authenticated continuation of the CTO the peer proof names,
 * for one queued peer message (the second half of `peerProofIsCurrent`'s successor question).
 *
 * Every arm needs the same three facts about the message: the Buzz identity it was addressed to is
 * now the holder's own channel identity, the room it arrived on is the holder's room, and no carry
 * record names this message with a different admitted payload. Then, by generation:
 *
 *   - same generation (a surviving runtime move, which keeps the generation by design): the role's
 *     ACTIVE assignment at that generation is the one the proof was admitted against — a generation
 *     has one assignment, so the proof's session was a runtime of this assignment's actor — and its
 *     conversation target was authenticated for exactly that assignment and generation. A move of an
 *     unauthenticated binding proves nothing and is withheld;
 *   - a later generation: the predecessor assignment at the proof's generation and session, and the
 *     current ACTIVE assignment, are bound to the same conversation target.
 *
 * The caller has already authenticated `holder` as the exact current holder (`claimForHolder`), so a
 * stale runtime of the same generation is never asked. Only reads.
 */
const peerContinuationProven = (
  cp: ControlPlane,
  candidate: { messageId: string; payload: unknown },
  holder: HolderIdentity,
  source: AdmittedPeerSource | undefined,
  ctoChannel: string | null,
) => (previous: PeerProofCto): boolean => {
  const mention = source?.mention;
  if (typeof mention !== "string" || mention.length === 0 ||
      mention !== cp.sessions.get(holder.targetSessionId)?.buzzActorId ||
      previous.roleKey !== holder.roleKey || ctoChannel === null || source?.conversation !== ctoChannel) return false;
  const digest = ownerMessagePointerOf(candidate.payload)?.sourcePayloadDigest ?? null;
  const noConflictingCarry = `NOT EXISTS (SELECT 1 FROM peer_message_carries carried WHERE carried.message_id = ?
    AND carried.outcome = 'CARRIED' AND carried.source_payload_digest IS NOT ?)`;
  if (previous.bindingGeneration === holder.bindingGeneration) {
    return cp.db.get(`SELECT 1 FROM assignments current
      JOIN actor_target_bindings target ON target.target_actor_id = current.actor_id
      JOIN actor_target_attestations attested ON attested.target_binding_id = target.target_binding_id
       AND attested.assignment_id = current.assignment_id AND attested.binding_generation = current.binding_generation
      WHERE current.role_key = ? AND current.binding_generation = ? AND current.status = 'ACTIVE'
        AND ${noConflictingCarry}`,
      [holder.roleKey, holder.bindingGeneration, candidate.messageId, digest]) !== undefined;
  }
  return cp.db.get(`SELECT 1 FROM assignments old
    JOIN actor_target_bindings old_target ON old_target.target_actor_id = old.actor_id
    JOIN assignments current ON current.role_key = old.role_key AND current.binding_generation = ? AND current.status = 'ACTIVE'
    JOIN actor_target_bindings current_target ON current_target.target_actor_id = current.actor_id
    WHERE old.role_key = ? AND old.binding_generation = ? AND old.session_id = ?
      AND old_target.executor_kind = current_target.executor_kind
      AND old_target.target_locator = current_target.target_locator
      AND old_target.target_locator_digest = current_target.target_locator_digest
      AND ${noConflictingCarry}`,
    [holder.bindingGeneration, previous.roleKey, previous.bindingGeneration, previous.sessionId,
      candidate.messageId, digest]) !== undefined;
};

/** The holder's ledger; `claim` may be asked for one message, which a channel emission names. */
export type ChannelAwareOwnerMessageLedger = OwnerMessageLedger & {
  claim(holder: HolderIdentity, only?: string): Decision<OwnerMessageHandover>;
};

export const ownerMessageLedger = (cp: ControlPlane): ChannelAwareOwnerMessageLedger => {
  /** The pointer on one owner-message row, or a denial naming what is wrong with it. */
  const pointerOn = (messageId: string) => {
    const row = cp.outbox.get(messageId);
    if (!row || !HOLDER_CLAIMED_KINDS.has(row.kind)) {
      return { pointer: null, refusal: deny(ReasonCode.NOT_FOUND, "no owner message has that id", { messageId }) };
    }
    const pointer = ownerMessagePointerOf(row.payload);
    if (!pointer) {
      return {
        pointer: null,
        refusal: deny(
          ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH,
          "this owner message does not carry a readable source pointer",
          { messageId },
        ),
      };
    }
    return { pointer, refusal: null };
  };

  return {
    /**
     * §5 — Q1 moves at most one row, and only then is its source re-verified.
     *
     * The order is load-bearing in both directions. The transition happens first because a read
     * that decided whether to move the row would leave a window where a crash loses the message
     * with no record it was ever handed over. The verification happens second, inside the same
     * transaction, because a payload handed over on the strength of a pointer nobody re-checked is
     * a payload from wherever that pointer now points.
     *
     * A missing, malformed or mismatched source returns **no text** and terminally rejects the row
     * this call just claimed — and that rejection is why the outer frame is `tx` rather than
     * `txDecision`: the denial must commit, or the row would silently return to `PENDING` and be
     * served again with the same broken source forever.
     */
    claim: (holder: HolderIdentity, only?: string): Decision<OwnerMessageHandover> => {
      try {
      return cp.db.tx((): Decision<OwnerMessageHandover> => {
        // #1044. A peer message's proof is checked here, before the hand-over's first write and in
        // its transaction, against the registry as it stands now: the CEO generation and the CEO
        // runtime it was admitted under, that runtime's channel identity — still the one that
        // signed, still not reused — and exactly this holder as the receiving CTO, on the project
        // channel the event arrived on. A row that fails is withheld rather than burned — not
        // handed over and not written to — and reported by id so the holder can reject it.
        const ceo = buzzPeerRegistry(cp).currentCeo();
        const ctoChannel = cp.sessions.get(holder.targetSessionId)?.buzzAddress ?? null;
        // The owner messages withheld because the mention they came from no longer stands behind
        // this holder, so the handover can name the reason.
        const mentionGated = new Set<string>();
        const formerCeoMail = new Set<string>();
        const taken = cp.outbox.claimForHolder(
          holder,
          (candidate) => {
            if (candidate.kind === MessageKind.OWNER_MESSAGE) {
              if (buzzMentionClaimHolds(cp, holder, candidate.payload)) return true;
              mentionGated.add(candidate.messageId);
              return false;
            }
            if (candidate.kind !== MessageKind.PEER_MESSAGE) return true;
            const source = admittedPeerSource(cp, candidate.payload);
            // Mail from a CEO identity that is no longer the bound one will never be deliverable, even if that
            // identity comes back later (A, then B, then A): it is settled now, not left PENDING.
            if (peerMailIsFromFormerCeo(source, ceo)) {
              formerCeoMail.add(candidate.messageId);
              return false;
            }
            return peerProofIsCurrent(
              source,
              ceo,
              holder,
              ctoChannel,
              // The holders besides the proof's own: its conversation restarted, the row carried to
              // it by the canonical self-claim's recovery (ACP-PEER-SUCCESSION-01), or any other
              // authenticated continuation of the same conversation, including a same-generation
              // runtime move (ACP-R1-02).
              (previous) => selfClaimCarriedTo(cp.db, candidate, holder, source)(previous) ||
                peerContinuationProven(cp, candidate, holder, source, ctoChannel)(previous),
            );
          },
          only,
        );
        // What a past conversation switch carried in flight (handed to the outgoing holder, never completed) is never
        // handed over as new work: it is listed unresolved, marked previousHolderInFlight with the evidence of that
        // hand-over, and its text, when handed, carries the same mark, until this holder settles it.
        const previous = inFlightFromPreviousHolder(cp.db, holder);
        const previousOf = new Map(previous.map((row) => [row.messageId, row]));
        const unresolved = [...taken.unresolved.filter((row) => !previousOf.has(row.messageId)), ...previous];
        for (const messageId of formerCeoMail) {
          const discarded = cp.outbox.rejectForHolder(messageId, holder);
          if (!discarded.allowed) throw rollingBackClaim(discarded);
          cp.audit.record({
            kind: "BUZZ_PEER_REFUSED",
            reasonCode: ReasonCode.OUTBOX_DELIVERY_REJECTED,
            roleKey: holder.roleKey,
            evidence: { messageId, reason: "the CEO identity that sent it is no longer the bound CEO; discarded" },
          });
        }
        const withheld = taken.withheld.filter((row) => !formerCeoMail.has(row.messageId));
        // ACP-PEER-SUCCESSION-01, ACP-RESTART-04: the CEO peer messages ACP rejected while they
        // were queued for this role — on a revoke, a takeover, a runtime move or a restart that
        // refused to carry them — that no holder has reported yet, by id, event, signer and reason
        // and never their text, so the CTO can tell the CEO in the thread and then report it.
        // Shown to the role's exact current holder only, whether or not it is the carry successor.
        // Present only when there is one, so a handover without any keeps its shape.
        const refusals = cp.outbox.peerMessageRefusalNoticesFor(holder).map(peerMessageRefusalNoticeOf);
        const gatedMentions = withheld
          .filter((row) => mentionGated.has(row.messageId))
          .map((row) => ({ messageId: row.messageId, reason: "MENTION_NOT_ELIGIBLE" as const }));
        const notices = {
          ...(refusals.length > 0 ? { refusedAtRestart: refusals } : {}),
          ...(gatedMentions.length > 0 ? { mentionWithheld: gatedMentions } : {}),
        };
        const message = taken.claimed[0];
        // Nothing new was handed over: either the queue is empty, or an unresolved hand-over is
        // blocking it. Both are reported with metadata only — `UnresolvedOwnerMessage` has no
        // payload field, so "never the payload twice" holds by the shape of what is returned.
        if (!message) {
          return allow(ReasonCode.OK, { claimed: null, unresolved, withheld, hasMore: taken.hasMore, ...notices });
        }
        const refuseClaimed = (reasonCode: ReasonCode, why: string): Decision<OwnerMessageHandover> => {
          const burned = cp.outbox.rejectForHolder(message.messageId, holder);
          // The reject and the settlement of the ingress claim it closes are one transition inside
          // `rejectForHolder`, and its `Decision` is the only report that both halves landed.
          // Discarding it was the fifth loss: the row went terminal, the claim stayed unresolved,
          // and the caller was handed this branch's refusal as if the burn had been clean.
          //
          // A refusal there cannot be *returned* from here, because the outer frame is `tx` and a
          // returned denial commits — which is exactly what the burn needs and exactly what half a
          // burn must not get. So it is thrown, the whole claim rolls back, and the row stays
          // `PENDING` with its claim untouched: a state a person can still act on, unlike a
          // terminal row holding a nonce forever.
          if (!burned.allowed) throw rollingBackClaim(burned);
          return deny(reasonCode, why, { messageId: message.messageId });
        };
        const pointer = ownerMessagePointerOf(message.payload);
        if (!pointer) {
          return refuseClaimed(
            ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH,
            "this owner message does not carry a readable source pointer",
          );
        }
        const source = cp.db.get<{ payload_json: string | null; actor: string }>(
          `SELECT payload_json, actor FROM inbound_messages WHERE channel = ? AND nonce = ?`,
          [pointer.sourceChannel, pointer.sourceNonce],
        );
        if (!source?.payload_json) {
          return refuseClaimed(
            ReasonCode.NOT_FOUND,
            "the single durable copy of this message is gone, so there is nothing to hand over",
          );
        }
        let payload: unknown;
        try {
          payload = JSON.parse(source.payload_json) as unknown;
        } catch {
          return refuseClaimed(ReasonCode.INVALID_ARGUMENT, "the stored source envelope is not readable");
        }
        // The **full** payload, not the text: a digest over the text alone still matches after the
        // recipient fields inside the signature have been rewritten.
        if (digestOf(payload) !== pointer.sourcePayloadDigest) {
          return refuseClaimed(
            ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH,
            "the stored source envelope is not the one this message was enqueued for",
          );
        }
        // Parsed as data, never as instructions (§27.4). A `text` of the wrong type is a source
        // this route cannot read, not something to coerce into a string.
        const stored = payload as { text?: unknown; sourceEventId?: unknown; sourceEventDigest?: unknown };
        let text = stored.text;
        if (typeof stored.sourceEventId === "string") {
          const shared = cp.db.get<{ payload_json: string }>("SELECT payload_json FROM buzz_events WHERE event_id = ?", [stored.sourceEventId]);
          const event = shared ? JSON.parse(shared.payload_json) as { content?: unknown } : null;
          if (event === null || digestOf(event) !== stored.sourceEventDigest) {
            return refuseClaimed(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "the retained signed event differs from this delivery");
          }
          text = event.content;
        }
        if (typeof text !== "string") {
          return refuseClaimed(
            ReasonCode.INVALID_ARGUMENT,
            "the stored source envelope carries no readable text",
          );
        }
        return allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, {
          claimed: {
            messageId: message.messageId,
            text,
            sourceNonce: pointer.sourceNonce,
            createdAt: message.createdAt,
            // #1038. From the row's kind — the daemon's own fact — and never from the payload.
            principal: message.kind === MessageKind.PEER_MESSAGE ? "peer" : "owner",
            // From this message's own source row, read in the same transaction as its text.
            provenance: ownerMessageProvenanceOf(pointer.sourceChannel, pointer.sourceNonce, source.actor, payload),
            ...(previousOf.has(message.messageId) ? {
              previousHolderInFlight: true as const, transferId: previousOf.get(message.messageId)!.transferId,
              previousHolder: previousOf.get(message.messageId)!.previousHolder,
            } : {}),
          },
          unresolved,
          withheld,
          hasMore: taken.hasMore,
          ...notices,
        });
      });
      } catch (err) {
        const rolledBack = rolledBackClaim(err);
        if (rolledBack) return rolledBack;
        throw err;
      }
    },

    /**
     * §6 — the outbox row and the ingress claim close together, or neither closes.
     *
     * `txDecision`, so a refusal in the second half rolls the first half back: an outbox row moved
     * to `ACKED` beside an ingress claim still reading unresolved is exactly the split state that
     * makes `prune` and `unresolvedTurns` disagree about whether a turn finished.
     *
     * Both halves happen inside `Outbox.completeForHolder`, which is the single site every caller
     * of that transition passes through. What this frame adds is the *shape* check the outbox does
     * not do: that the id names an owner-message carrying a readable pointer at all, so a caller
     * naming some other row's id is refused before anything moves.
     */
    complete: (messageId: string, holder: HolderIdentity): Decision<void> =>
      cp.db.txDecision((): Decision<void> => {
        const { refusal } = pointerOn(messageId);
        if (refusal) return refusal;
        return cp.outbox.completeForHolder(messageId, holder);
      }),

    /** The same two ledgers, the same transaction, for a holder that refuses the message. */
    reject: (messageId: string, holder: HolderIdentity): Decision<void> =>
      cp.db.txDecision((): Decision<void> => {
        const { refusal } = pointerOn(messageId);
        if (refusal) return refusal;
        return cp.outbox.rejectForHolder(messageId, holder);
      }),

    /**
     * ACP-RESTART-04 — the role's current holder says it told the CEO about one rejected peer
     * message listed under `refusedAtRestart`, which retires that notice for every later holder.
     */
    reportRefusal: (messageId: string, holder: HolderIdentity): Decision<void> =>
      cp.outbox.reportPeerMessageRefusal(messageId, holder),
  };
};

/**
 * What a queued peer message was admitted from, read back through its pointer (#1044): the
 * generation proof and the room in the admitted payload, and the inbound row's author — or
 * `undefined` when the pointer, the stored envelope or its digest does not check out.
 *
 * Reads only, and the digest is checked here as well as after the claim: the proof a hand-over is
 * decided on must be the one admission digested, not merely whatever the pointer's row now says.
 */
const admittedPeerSource = (cp: ControlPlane, outboxPayload: unknown): AdmittedPeerSource | undefined => {
  const pointer = ownerMessagePointerOf(outboxPayload);
  if (!pointer) return undefined;
  const source = cp.db.get<{ actor: string; payload_json: string | null }>(
    `SELECT actor, payload_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
    [pointer.sourceChannel, pointer.sourceNonce],
  );
  if (!source?.payload_json) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(source.payload_json) as unknown;
  } catch {
    return undefined;
  }
  if (digestOf(payload) !== pointer.sourcePayloadDigest) return undefined;
  const admitted = payload as { peer?: unknown; conversation?: unknown; mention?: unknown };
  return {
    proof: admitted.peer,
    author: source.actor,
    conversation: admitted.conversation,
    mention: admitted.mention,
  };
};

/**
 * The claim path's rollback signal, thrown to undo a hand-over whose burn could not complete.
 *
 * A thrown object rather than a denied return, because `ownerMessageLedger.claim`'s frame is
 * `db.tx` and a *returned* denial there commits — which is what the ordinary source refusals need
 * (the row must stay burned) and what half a burn must not get. Deliberately not an `Error`:
 * `Db.translate` inspects an `Error`'s message for SQLite constraint text and would rewrite one
 * that happened to contain it, so the signal is a plain object that passes through untouched. The
 * same shape, and the same reasoning, as `admitBuzzMessage`'s.
 */
const CLAIM_ROLLBACK = Symbol("owner-message-claim-rollback");

interface ClaimRollback {
  readonly [CLAIM_ROLLBACK]: Decision<never>;
}

const rollingBackClaim = (decision: Decision<unknown>): ClaimRollback => ({
  [CLAIM_ROLLBACK]: decision as Decision<never>,
});

const rolledBackClaim = (err: unknown): Decision<never> | null =>
  typeof err === "object" && err !== null && CLAIM_ROLLBACK in err
    ? (err as ClaimRollback)[CLAIM_ROLLBACK]
    : null;
