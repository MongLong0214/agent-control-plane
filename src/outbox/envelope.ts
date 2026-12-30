import { digestOf } from "../core/digest.ts";
import type { OutboxStatus } from "../domain/lifecycles.ts";
import type { FailureClass } from "../domain/types.ts";

/** PRD §15.7 — every message envelope carries these fields, without exception. */
export interface FencedEnvelope {
  roleKey: string;
  bindingGeneration: number;
  targetSessionId: string;
  runId: string | null;
  messageId: string;
  payloadDigest: string;
  expiresAt: string;
}

export const MessageKind = {
  RUN_DISPATCH: "RUN_DISPATCH",
  REVISION_REQUEST: "REVISION_REQUEST",
  HANDOFF_PACKAGE: "HANDOFF_PACKAGE",
  DRAIN_REQUEST: "DRAIN_REQUEST",
  ESCALATION_REPLY: "ESCALATION_REPLY",
  /** CEO instruction to resubmit the current attached bootstrap PLAN for blind review; no approval. */
  RESUME_REVIEW: "RESUME_REVIEW",
  CEO_NOTIFICATION: "CEO_NOTIFICATION",
  /**
   * An owner's message addressed to whoever holds a role, consumed by that holder itself.
   *
   * Unlike every kind above it, nothing in the daemon delivers this one *outward*. The holder
   * comes and takes it over its own authenticated connection, which is why it is excluded from
   * `claimDeliverable` below and why it is not retargetable: the message is addressed to a
   * conversation, and a conversation does not survive its runtime being replaced.
   */
  OWNER_MESSAGE: "OWNER_MESSAGE",
  /**
   * The CEO's Buzz mention of the PRIMARY_CTO, admitted as a peer turn (#1038).
   *
   * Consumed exactly as an `OWNER_MESSAGE` is — by its holder, over its own connection — and a kind
   * of its own so that nothing reads it as the owner's. The kind is what the hand-over reports as
   * the message's principal, so the principal is the daemon's fact about the row and never a field
   * a payload could carry.
   *
   * Its authority is the generation proof it was admitted under — the CEO binding generation and the
   * exact receiving CTO session — and that proof is checked again at hand-over, before the
   * hand-over's first write (#1044). A row whose proof is no longer current is withheld: not handed
   * over, not moved, and not written to. It is also never carried or retargeted to another runtime;
   * see `IDENTITY_BOUND_KINDS`.
   */
  PEER_MESSAGE: "PEER_MESSAGE",
  /**
   * An open flow step shown to its role's holder (docs/prd/FLOW_ENGINE_PRD.md §9). It names no run: its payload names the
   * step (`workStep`), and it is live while that step is open. The flow engine queues one per holder (`StepDelivery`), so it
   * is never carried from one to the next; a CTO's channel shows it and the daemon settles it like every other in-band row.
   */
  WORK_STEP: "WORK_STEP",
  /**
   * Something a CTO is told and has only to read (docs/prd/FLOW_ENGINE_PRD.md §9.2): a job of the conversation it took
   * over from has ended. It names no run; its payload is `{ notice, text }`. Its channel shows it once.
   */
  CTO_NOTICE: "CTO_NOTICE",
} as const;
export type MessageKind = (typeof MessageKind)[keyof typeof MessageKind];

/**
 * Which pending messages survive a binding switch.
 *
 * Retargetable messages describe *role-level* intent — the new incarnation of the role
 * can act on them unchanged. Everything else is addressed to a specific incarnation
 * (an in-flight handoff, a reply to a question that session asked) and is stale the
 * moment the binding moves, so it is rejected rather than silently redelivered.
 *
 * `ESCALATION_REPLY` is deliberately not here, and is the one narrow exception to that rule.
 * The CEO's resolution of an escalation concerns the run the role owns, not the session that
 * asked, so the run's new owner can act on it; but it is not role-level intent any holder may
 * inherit either, since it answers one escalation of one run. So an unACKed reply follows every
 * authenticated handover of its owner role — a takeover, a surviving runtime move, a revoke and the
 * rebinding after it (the one handover policy, `Outbox` ACP-R1-01), or a hold at continuity's
 * revocation carried by `Outbox.carryHeldEscalationReplies` at the same owner's renewal — with its
 * message id, and with no once-only budget, while its run is live and still the role's, in the same
 * project, and the escalation it answers is still the run's latest. When any of that stops holding
 * it is superseded, explicitly and with its reason recorded, never silently dropped.
 */
export const RETARGETABLE_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  MessageKind.RUN_DISPATCH,
  MessageKind.CEO_NOTIFICATION,
]);

/**
 * Kinds that only their addressed holder may consume, over its own authenticated connection.
 *
 * The generic delivery sweep (`Outbox.claimDeliverable`) must not be able to pick one of these up,
 * and that is a security boundary rather than a routing preference: `BuzzAdapter.deliverPending`
 * drains whatever that sweep returns and transmits it to the target session's Buzz address, so a
 * kind that leaked into the sweep would have its payload sent out over a channel that never
 * authenticated the holder. Excluding by *set membership* rather than by a literal in the query
 * means adding a second such kind cannot forget the exclusion.
 *
 * Deliberately disjoint from `RETARGETABLE_KINDS`: a message only its exact holder may read is by
 * construction not one a successor may inherit, and a kind appearing in both sets would be saying
 * both at once.
 */
export const HOLDER_CLAIMED_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  MessageKind.OWNER_MESSAGE,
  MessageKind.PEER_MESSAGE,
]);

/**
 * Holder-claimed kinds whose authority belongs to the exact runtime they were admitted for (#1044).
 *
 * An owner's message is addressed to a role, so a queued one may follow the role once to a
 * successor, and to the runtime a surviving conversation moved to. A peer message may not: its
 * admission bound it to one CEO generation and one receiving CTO session, and carrying it would
 * hand the CEO's instruction to a session it was never admitted for. So a takeover or a runtime
 * move rejects it.
 *
 * A subset of `HOLDER_CLAIMED_KINDS`, and disjoint from `RETARGETABLE_KINDS` for the same reason.
 */
export const IDENTITY_BOUND_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>([
  MessageKind.PEER_MESSAGE,
]);

export const payloadDigestOf = (payload: unknown): string => digestOf(payload);

/** A readback, never a new durable state. unknown_observed suppresses automatic resend;
 * it proves neither delivery nor completion. Only an authenticated ACK confirms completion.
 * delivered=false alone also covers queued/refused rows; OUTCOME_UNKNOWN and automaticResendHeld
 * distinguish uncertainty. None of those unknown-state fields proves that nothing was posted. */
export const outboxDeliveryReadback = (message: { status: OutboxStatus; failureClass: FailureClass | null }) => {
  const held = (message.status === "SENT" || message.status === "PENDING") && message.failureClass === "unknown_observed";
  return {
    status: held ? "OUTCOME_UNKNOWN" as const : message.status,
    delivery: held ? "outcome unknown / delivery unconfirmed / automatic resend held" : message.status,
    automaticResendHeld: held,
    delivered: !held && (message.status === "SENT" || message.status === "ACKED"),
    completed: message.status === "ACKED",
  };
};
