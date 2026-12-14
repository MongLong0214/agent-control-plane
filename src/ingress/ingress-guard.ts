import { createHmac, timingSafeEqual } from "node:crypto";

import type { Clock } from "../core/clock.ts";
import { digestOf } from "../core/digest.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { OwnerApprovalReceipt } from "../ceo/owner-authority.ts";
import { SessionLifecycle } from "../domain/types.ts";
import { isAdmittedRuntime, type AdmittedRuntime } from "../session/runtime-lineage.ts";
import type { SessionRecord, SessionRegistry } from "../session/session-registry.ts";

// Only the validated claim paths below mint this token. A Db holder receives no issuer.
class IngressClaimAuthorityToken {
  constructor(
    readonly db: Db,
    readonly channel: string,
    readonly nonce: string,
    readonly claimJson: string,
  ) {}
  readonly #minted = true;
  static matches(value: unknown, db: Db, channel: string, nonce: string, claimJson: string): boolean {
    return typeof value === "object" && value !== null && #minted in value
      && value.db === db && value.channel === channel && value.nonce === nonce
      && value.claimJson === claimJson;
  }
}
export type IngressClaimAuthority = IngressClaimAuthorityToken;
export const isIngressClaimAuthority = IngressClaimAuthorityToken.matches;

// Only this module may authorize removal of durable ingress replay evidence. The token is scoped
// to one channel; callers never receive it or the callback executed under it.
class IngressDeleteAuthorityToken {
  constructor(readonly db: Db, readonly channel: string) {}
  readonly #minted = true;
  static matches(value: unknown, db: Db, channel: string): boolean {
    return typeof value === "object" && value !== null && #minted in value
      && value.db === db && value.channel === channel;
  }
}
export type IngressDeleteAuthority = IngressDeleteAuthorityToken;
export const isIngressDeleteAuthority = IngressDeleteAuthorityToken.matches;

/** Only trusted pre-effect validation paths may certify that no effect was attempted.
 * An ordinary throw (including a rejected external operation) proves no such thing.
 */
export class McpMutationNotExecuted extends Error {}

/** Running handlers are sealed until their response is stored. Persisted reservations
 * are never taken over: neither time nor process-local absence proves non-execution.
 */
const mcpReservationsInFlight = new WeakMap<Db, Map<string, { actor: string; pendingResultJson: string | null }>>();

/**
 * #246 B2-b — whether the MCP mutation reserved under `nonce` is running its handler in this process
 * now. A CONTRACT_CHANGE activation grant is issued, or its consumer re-bound, only inside such a call:
 * the set is this module's own, so a caller outside an admitted MCP mutation cannot make it true.
 */
export const isMcpReservationInFlight = (db: Db, nonce: string, actor?: string): boolean => {
  const reservation = mcpReservationsInFlight.get(db)?.get(nonce);
  if (!reservation) return false;
  if (actor === undefined) return true;
  // The same unfinished bytes this invocation reserved, not a guessed JSON shape.
  return actor === reservation.actor && db.get(
    `SELECT nonce FROM inbound_messages WHERE channel = 'mcp' AND nonce = ? AND actor = ? AND result_json IS ?`,
    [nonce, actor, reservation.pendingResultJson],
  ) !== undefined;
};

/**
 * Run only the mutation that acquired this reservation; no delete capability leaves this module.
 *
 * Only an explicitly certified pre-effect failure releases the row this call inserted.
 */
export const runMcpReservedMutation = async <T>(
  db: Db,
  actor: string,
  nonce: string,
  receivedAt: string,
  execute: () => Promise<T> | T,
  // Opaque reservation bytes owned by the caller. Replay interpretation stays in MCP.
  pendingResultJson: string | null = null,
  storeResult?: (result: T) => void,
): Promise<{ kind: "existing"; actor: string; resultJson: string | null; inFlight: boolean } | { kind: "executed"; result: T }> => {
  const reservation = db.tx(() => {
    const existing = db.get<{ actor: string; received_at: string; result_json: string | null }>(
      `SELECT actor, received_at, result_json FROM inbound_messages WHERE channel = 'mcp' AND nonce = ?`,
      [nonce],
    );
    if (existing) {
      return { kind: "existing" as const, actor: existing.actor, resultJson: existing.result_json,
        inFlight: mcpReservationsInFlight.get(db)?.has(nonce) ?? false };
    }
    db.run(
      `INSERT INTO inbound_messages (channel, nonce, actor, received_at, result_json) VALUES ('mcp', ?, ?, ?, ?)`,
      [nonce, actor, receivedAt, pendingResultJson],
    );
    let used = false;
    const release = (): void => {
      if (used) return;
      used = true;
      const authority = new IngressDeleteAuthorityToken(db, "mcp");
      db.withIngressDelete(authority, "mcp", () => db.run(
        `DELETE FROM inbound_messages
          WHERE channel = 'mcp' AND nonce = ? AND actor = ? AND received_at = ?
            AND result_json IS ? AND turn_claim_json IS NULL`,
        [nonce, actor, receivedAt, pendingResultJson],
      ));
    };
    return { kind: "acquired" as const, release };
  });
  if (reservation.kind === "existing") return reservation;
  const inFlight = mcpReservationsInFlight.get(db) ?? new Map<string, { actor: string; pendingResultJson: string | null }>();
  mcpReservationsInFlight.set(db, inFlight);
  inFlight.set(nonce, { actor, pendingResultJson });
  let handlerFinished = false;
  try {
    const result = await execute();
    handlerFinished = true;
    // Keep the in-process seal until the response is durable. A store failure after
    // an effect leaves an abandoned reservation, just as the old NULL store did.
    storeResult?.(result);
    return { kind: "executed", result };
  } catch (error) {
    if (!handlerFinished && error instanceof McpMutationNotExecuted) reservation.release();
    throw error;
  } finally {
    inFlight.delete(nonce);
  }
};

export interface IngressRequest {
  channel: "telegram" | "buzz" | "mcp" | "cli";
  /** Channel identity: telegram user id, buzz channel pubkey, mcp peer. Not a role. */
  actor: string;
  /** Telegram chat id, buzz channel, or null. */
  conversation?: string | null;
  /** Idempotency key / nonce; a replay of the same nonce is ignored. */
  nonce: string;
  payload: unknown;
  /**
   * Hex HMAC-SHA256 over `ingressSigningInput(request)` — the whole envelope, not a
   * caller-chosen string. A signature over a body nobody compares to the request proves
   * nothing about the request (§27.1).
   */
  signature?: string | null;
}

export interface IngressPolicy {
  allowedActors: readonly string[];
  allowedConversations?: readonly string[];
  /** Shared secret for signature verification, when the channel supports it. */
  secret?: string | null;
}
export interface OwnerApprovalIngress {
  runId: string | null;
  /** Candidate current when this owner approval was minted; null only for non-run operations. */
  candidateSnapshotDigest: string | null;
  operation: string;
  parameters: unknown;
  idempotencyKey: string;
  approved: boolean;
}

/**
 * The same request from a runtime that holds no session secret (#1037): its lineage admission is
 * the possession proof, and it names the session the signed envelope is bound to.
 */
export interface AdmittedBuzzActorBindingIngress {
  actor: string;
  admitted: AdmittedRuntime;
  nonce: string;
  signature?: string | null;
}

/** A Buzz relay asks to associate its authenticated actor with one local session. */
export interface BuzzActorBindingIngress {
  actor: string;
  sessionId: string;
  /** Possession proof for the local runtime; it is never included in the signed payload. */
  sessionSecret: string;
  nonce: string;
  signature?: string | null;
}

/** The complete envelope an owner signs or submits through an admitted ingress path. */
export const ownerApprovalPayload = (input: OwnerApprovalIngress): Record<string, unknown> => ({
  type: "OWNER_APPROVAL",
  runId: input.runId,
  candidateSnapshotDigest: input.candidateSnapshotDigest,
  operation: input.operation,
  parameterDigest: digestOf(input.parameters),
  idempotencyKey: input.idempotencyKey,
  approved: input.approved,
});

/**
 * The relay's signature binds its actor to this exact local session. The session secret
 * travels on the protected local hop but is deliberately outside this durable ingress
 * envelope: it proves possession to SessionRegistry and must never enter audit evidence.
 */
export const buzzActorBindingPayload = (
  input: Pick<BuzzActorBindingIngress, "sessionId">,
): Record<string, unknown> => ({
  type: "BUZZ_ACTOR_BIND",
  sessionId: input.sessionId,
});

/** The exact signed Buzz envelope for an actor-to-session binding request. */
export const buzzActorBindingSigningRequest = (
  input: Pick<BuzzActorBindingIngress, "actor" | "sessionId" | "nonce">,
): IngressRequest => ({
  channel: "buzz",
  actor: input.actor,
  nonce: input.nonce,
  payload: buzzActorBindingPayload(input),
});

const DEFAULT_NONCE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * PRD §27.
 *
 * One place decides whether an inbound message may act. Allowlist, authenticity and
 * replay are checked before any payload is interpreted, and §27.4 is enforced by
 * construction: the payload is returned as *data* with a marker, never as instructions
 * that could alter role, scope, credential or human-gate policy.
 */
/**
 * The exact bytes an ingress signature covers. Exported so a signer and this verifier
 * cannot drift apart.
 */
export const ingressSigningInput = (request: {
  channel: string;
  actor: string;
  conversation?: string | null;
  nonce: string;
  payload: unknown;
}): string =>
  JSON.stringify({
    channel: request.channel,
    actor: request.actor,
    conversation: request.conversation ?? null,
    nonce: request.nonce,
    payload: digestOf(request.payload),
  });

/** The guard's one comparison of a presented signature against the bytes it derives itself. */
const signatureMatches = (secret: string, request: IngressRequest, provided: string): boolean => {
  const expected = ingressSignature(secret, request);
  return expected.length === provided.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
};

export const ingressSignature = (
  secret: string,
  request: Parameters<typeof ingressSigningInput>[0],
): string => createHmac("sha256", secret).update(ingressSigningInput(request)).digest("hex");

export class IngressGuard {
  readonly #processIncarnation: string;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly policies: Readonly<Record<string, IngressPolicy>>,
    options: {
      /**
       * This process's incarnation, injectable so a test can hold a claim written by a *different*
       * process — the case that must read as "claimer is gone" and cannot be produced by forking a
       * second daemon inside a unit test.
       */
      claimProcessIncarnation?: string;
    } = {},
  ) {
    this.#processIncarnation = options.claimProcessIncarnation ?? processIncarnationForClaims();
    for (const [channel, policy] of Object.entries(policies)) {
      if (policy.allowedActors.length === 0) {
        throw new Error(`ingress policy for '${channel}' has no allowed actors`);
      }
    }
  }

  /**
   * Whether a channel identity is allowlisted. The owner authority checks (§21) reuse
   * this so "the owner said so" means an identity the deployment configured, not a
   * caller-supplied claim.
   */
  isAllowedActor(channel: string, actor: string): boolean {
    return this.policies[channel]?.allowedActors.includes(actor) ?? false;
  }

  /** Actor-to-session binding is never allowed on an unsigned ingress channel. */
  requiresSignature(channel: string): boolean {
    return (this.policies[channel]?.secret?.trim().length ?? 0) > 0;
  }

  /**
   * `admit`'s refusals that need no write, answered without one (#1037): the channel policy, the
   * actor and conversation allowlists, the signature, and whether the nonce was already spent.
   *
   * Not a second authority — `admit` still decides, and still records the nonce. This is for a
   * caller whose refusals must leave the database exactly as it was, so it can ask first and only
   * reach `admit` with an envelope `admit` will take. The answers are `admit`'s reason codes.
   */
  check(request: IngressRequest): Decision<void> {
    const policy = this.policies[request.channel];
    if (!policy) return deny(ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED, "channel has no policy", {});
    if (!policy.allowedActors.includes(request.actor)) {
      return deny(ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED, "channel identity is not on the allowlist", {});
    }
    if (policy.allowedConversations && policy.allowedConversations.length > 0) {
      if (!request.conversation || !policy.allowedConversations.includes(request.conversation)) {
        return deny(ReasonCode.INGRESS_CHAT_NOT_ALLOWLISTED, "conversation is not on the allowlist", {});
      }
    }
    if (policy.secret) {
      if (!request.signature) return deny(ReasonCode.INGRESS_SIGNATURE_INVALID, "missing signature", {});
      if (!signatureMatches(policy.secret, request, request.signature)) {
        return deny(ReasonCode.INGRESS_SIGNATURE_INVALID, "signature mismatch", {});
      }
    }
    const seen = this.db.get<{ received_at: string }>(
      "SELECT received_at FROM inbound_messages WHERE channel = ? AND nonce = ?",
      [request.channel, request.nonce],
    );
    if (seen) {
      return deny(ReasonCode.INGRESS_REPLAY_IGNORED, "message already processed", {
        channel: request.channel,
        nonce: request.nonce,
      });
    }
    return allow(ReasonCode.OK, undefined);
  }

  admit(request: IngressRequest): Decision<{ payload: unknown; untrusted: true }> {
    const policy = this.policies[request.channel];
    if (!policy) {
      return this.refuse(request, ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED, "channel has no policy");
    }

    if (!policy.allowedActors.includes(request.actor)) {
      return this.refuse(
        request,
        ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED,
        "channel identity is not on the allowlist",
      );
    }

    if (policy.allowedConversations && policy.allowedConversations.length > 0) {
      if (!request.conversation || !policy.allowedConversations.includes(request.conversation)) {
        return this.refuse(
          request,
          ReasonCode.INGRESS_CHAT_NOT_ALLOWLISTED,
          "conversation is not on the allowlist",
        );
      }
    }

    if (policy.secret) {
      if (!request.signature) {
        return this.refuse(request, ReasonCode.INGRESS_SIGNATURE_INVALID, "missing signature");
      }
      // The guard derives the signed bytes itself, so actor, conversation, nonce and
      // payload are all covered: a captured signature cannot be reused for a new payload
      // or a fresh nonce.
      if (!signatureMatches(policy.secret, request, request.signature)) {
        return this.refuse(request, ReasonCode.INGRESS_SIGNATURE_INVALID, "signature mismatch");
      }
    }

    const seen = this.db.get<{ received_at: string; turn_claim_json: string | null }>(
      `SELECT received_at, turn_claim_json FROM inbound_messages
        WHERE channel = ? AND nonce = ?`,
      [request.channel, request.nonce],
    );
    if (seen) {
      // A claimed turn whose outcome was never recorded is not an ordinary replay. Both are
      // "this message came back", but a replay means the work was done and this copy is
      // redundant, while this means nobody knows whether it was. Reporting them with one code
      // files every occurrence of the second inside the first, where no one looks for it.
      if (seen.turn_claim_json !== null && unresolvedClaim(seen.turn_claim_json)) {
        this.audit.record({
          kind: "INGRESS_TURN_OUTCOME_UNKNOWN",
          actor: request.actor,
          reasonCode: ReasonCode.INGRESS_TURN_OUTCOME_UNKNOWN,
          evidence: { channel: request.channel, nonce: request.nonce, firstSeen: seen.received_at },
        });
        return deny(
          ReasonCode.INGRESS_TURN_OUTCOME_UNKNOWN,
          "this message's turn was claimed and its outcome was never recorded",
          { channel: request.channel, nonce: request.nonce, firstSeen: seen.received_at },
        );
      }
      // §27.1 / CP-S49 — a replay is idempotently ignored, not re-executed.
      this.audit.record({
        kind: "INGRESS_REPLAY",
        actor: request.actor,
        reasonCode: ReasonCode.INGRESS_REPLAY_IGNORED,
        evidence: { channel: request.channel, nonce: request.nonce, firstSeen: seen.received_at },
      });
      return deny(ReasonCode.INGRESS_REPLAY_IGNORED, "message already processed", {
        channel: request.channel,
        nonce: request.nonce,
        firstSeen: seen.received_at,
      });
    }

    // The payload goes down with the row, in the same statement (#631). Not a second write after
    // it: an INSERT followed by an UPDATE has a window, and the window is exactly the one this
    // column exists to close — a process that dies between them has admitted a message and kept
    // no copy of it, which is the state that made an interrupted turn indistinguishable from a
    // message the sender never wrote.
    this.db.run(
      `INSERT INTO inbound_messages (channel, nonce, actor, received_at, payload_json)
        VALUES (?, ?, ?, ?, ?)`,
      [
        request.channel,
        request.nonce,
        request.actor,
        this.clock.nowIso(),
        JSON.stringify(request.payload ?? null),
      ],
    );
    this.prune(request.channel, DEFAULT_NONCE_TTL_MS);

    this.audit.record({
      kind: "INGRESS_ADMITTED",
      actor: request.actor,
      evidence: {
        channel: request.channel,
        conversation: request.conversation ?? null,
        nonce: request.nonce,
        payloadDigest: digestOf(request.payload),
      },
    });

    // §27.4 — the payload crosses the boundary as untrusted data.
    return allow(ReasonCode.UNTRUSTED_CONTENT_IS_DATA, { payload: request.payload, untrusted: true });
  }

  /**
   * Mints the only receipt accepted by owner-only operations. The signed/admitted payload
   * is compared to the complete requested operation before the durable receipt is made.
   */
  admitOwnerApproval(
    request: IngressRequest,
    input: OwnerApprovalIngress,
  ): Decision<OwnerApprovalReceipt> {
    const payload = ownerApprovalPayload(input);
    if (digestOf(request.payload) !== digestOf(payload)) {
      return deny(
        ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
        "owner ingress payload does not bind the requested operation",
        { channel: request.channel, actor: request.actor, operation: input.operation },
      );
    }
    // Keep the receipt's candidate claim sourced from the admitted envelope shape. If the
    // payload constructor ever drops this field, input-only data must not become evidence.
    const payloadCandidate =
      request.payload && typeof request.payload === "object" && !Array.isArray(request.payload)
        ? (request.payload as Record<string, unknown>)["candidateSnapshotDigest"]
        : undefined;
    if (payloadCandidate !== input.candidateSnapshotDigest) {
      return deny(
        ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
        "owner ingress payload does not bind the candidate approved by the owner",
        {
          channel: request.channel,
          actor: request.actor,
          operation: input.operation,
          candidateSnapshotDigest: input.candidateSnapshotDigest,
        },
      );
    }
    const admitted = this.admit(request);
    if (!admitted.allowed) return admitted as Decision<OwnerApprovalReceipt>;

    const receipt: OwnerApprovalReceipt = {
      channel: request.channel,
      actor: request.actor,
      inboundNonce: request.nonce,
      runId: input.runId,
      candidateSnapshotDigest: input.candidateSnapshotDigest,
      operation: input.operation,
      parameterDigest: digestOf(input.parameters),
      idempotencyKey: input.idempotencyKey,
      approved: input.approved,
    };
    this.audit.record({
      kind: "OWNER_APPROVAL_INGRESS",
      actor: `${receipt.channel}:${receipt.actor}`,
      runId: receipt.runId,
      evidence: { receiptDigest: digestOf(receipt) },
    });
    return allow(ReasonCode.OK, receipt, admitted.evidence);
  }

  recordResult(channel: string, nonce: string, result: unknown): void {
    this.db.run(`UPDATE inbound_messages SET result_json = ? WHERE channel = ? AND nonce = ?`, [
      JSON.stringify(result),
      channel,
      nonce,
    ]);
  }

  /**
   * Takes the right to run this message's handler, once.
   *
   * The recovery path above re-admits an update whose result was never recorded, on the
   * assumption that nothing irreversible happened before the crash. That assumption held while
   * a handler only produced a reply. It stopped holding when the Telegram DIRECT handler became
   * a CEO turn: `hermes chat --resume <canonical session>` writes into the owner's own
   * conversation, so a re-run appends the same exchange twice to a transcript the CEO then
   * carries forward as context. It cannot be unwound, and the CEO cannot tell it happened.
   *
   * So the handler is claimed before it runs, and a claimed message is not recoverable. A crash
   * after the claim leaves the outcome genuinely unknown — the turn may or may not have reached
   * the session — and the honest response to that is to stop, not to guess.
   *
   * This comment used to end "the owner can ask again", offered as the reason stopping was
   * cheap. It is not: a resend is a new update with a new nonce and a new turn id, so nothing
   * here treats it as the same turn and the transcript gets the exchange twice — the case this
   * whole mechanism exists to prevent. The escape from an unresolved turn has to be an explicit
   * choice that is recorded as one (#641), not the owner repeating themselves into a second
   * claim nobody marked as deliberate.
   *
   * The compare-and-set is the point. An unconditional write would let two pollers claim the
   * same message and both proceed, which is the concurrency this exists to refuse — the same
   * reason `recordResultIf` is a transaction rather than a read followed by a write.
   */
  claimTurn(channel: string, nonce: string, identity: TurnIdentity): Decision<TurnClaim> {
    return this.db.tx(() => {
      const current = this.db.get<{ result_json: string | null; turn_claim_json: string | null }>(
        `SELECT result_json, turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
        [channel, nonce],
      );
      // Both conditions, and they say different things. `turn_claim_json IS NULL` is "nobody has
      // taken this turn"; `isClaimable` is "this message is in a state recovery would re-run", and
      // claiming exactly what recovery would otherwise re-run is the mechanism that stops a handler
      // executing twice. Dropping the second when the claim moved to its own column would have
      // permitted a claim on a message whose reply was already applied — unreachable today because
      // `admit` refuses that replay first, which is precisely the kind of reachability argument
      // this file has had to withdraw twice.
      if (current && current.turn_claim_json === null && isClaimable(current.result_json)) {
        // The identity is written in the same statement as the claim, inside the same
        // transaction. Recording them separately leaves a window where a crash produces a row
        // that is claimed but says nothing about what it claimed — a fourth state, and one
        // nothing can resolve, added to the three this file already distinguishes.
        //
        // Into its own column, not into `result_json`. That field is this Telegram message's
        // reply-delivery lifecycle, and the reservation writes it whole — so a claim stored there
        // was erased by the first reply produced, which is every ordinary timeout (#646).
        const claim: TurnClaim = {
          deliveryStatus: TURN_CLAIMED,
          ...identity,
          // In this same statement for the reason the identity is: a row that is claimed but says
          // nothing about who claimed it is a state nothing can interpret afterwards.
          claimedByProcess: this.#processIncarnation,
        };
        const claimJson = JSON.stringify(claim);
        const authority = new IngressClaimAuthorityToken(this.db, channel, nonce, claimJson);
        const updated = this.db.withIngressClaim(authority, channel, nonce, claimJson, () => this.db.run(
          `UPDATE inbound_messages SET turn_claim_json = ?
            WHERE channel = ? AND nonce = ? AND turn_claim_json IS NULL`,
          [claimJson, channel, nonce],
        ));
        // What serialises two claimers is the transaction, not this WHERE clause. `db.tx` runs
        // the read and the write as one unit and SQLite serialises write transactions, so a
        // second claimer cannot observe the pre-claim value and act on it.
        //
        // The clause is kept because it makes the read the write depends on explicit rather than
        // implied by the enclosing transaction — but it is honest to say it is unreachable
        // today: replacing it with an unconditional update kills no test, and no test here can
        // kill it, because the interleaving it would catch cannot be produced while `tx` holds.
        // It is a second statement of the same fact, not a second guard.
        if (updated.changes === 1) return allow(ReasonCode.OK, claim);
      }
      if (!current) {
        return deny(ReasonCode.NOT_FOUND, "cannot claim a turn for a message that was never admitted", {
          channel,
          nonce,
        });
      }
      // Named apart from an ordinary replay. A message whose turn was claimed and never
      // completed is not a duplicate the owner sent twice — it is one the daemon may already
      // have acted on, and folding the two together hides the case that needs a person.
      return deny(
        ReasonCode.INGRESS_TURN_OUTCOME_UNKNOWN,
        "this message's turn was already claimed and its outcome was never recorded",
        { channel, nonce, deliveryStatus: TURN_CLAIMED },
      );
    });
  }

  private refuse(
    request: IngressRequest,
    reasonCode: ReasonCode,
    message: string,
  ): Decision<{ payload: unknown; untrusted: true }> {
    this.audit.record({
      kind: "INGRESS_REFUSED",
      actor: request.actor,
      reasonCode,
      evidence: {
        channel: request.channel,
        conversation: request.conversation ?? null,
        nonce: request.nonce,
      },
    });
    return deny(reasonCode, message, { channel: request.channel, actor: request.actor });
  }

  /**
   * Records that this message's turn produced a reply the transport accepted.
   *
   * The middle transition of `AVAILABLE → TURN_CLAIMED → (turn outcome) → REPLY_PENDING →
   * REPLY_APPLIED`, which the claim's own docstring said did not exist. It could not, while the
   * claim shared a field with the reply lifecycle: the reservation overwrote it, and a completed
   * turn looked like a message nobody had claimed. Separating them (#646) made the claim survive —
   * and then nothing cleared it, so an ordinary replay of a *finished* turn started reporting an
   * unknown outcome, which is #651's warning arriving on schedule.
   *
   * What it records is what ACP observed: the transport accepted the reply. That is not the CEO
   * proving a durable commit, and it does not pretend to be — the canonical ledger draws exactly
   * this distinction between `HERMES_TARGET` and `ACP_OBSERVED_HERMES_REPLY`, and this is the
   * ingress side of the same fact. The identity stays in the row for a receipt to be matched
   * against when one exists (#638).
   */
  resolveTurn(channel: string, nonce: string): Decision<void> {
    return this.db.tx(() => this.#resolveTurnHere(channel, nonce));
  }

  /**
   * The no-reply counterpart of `completeReplyAndResolveTurn` (#672) — and, since a blind review
   * of that fix found the collapse, its own terminal fact rather than `repliedAt` (#682).
   *
   * `repliedAt` is not "this turn is resolved, generically" — it is specifically evidence that
   * the transport accepted a reply (see `resolveTurn`'s docstring; #638's later receipt match
   * depends on that staying a narrow, true claim). A handler that decided not to reply produced
   * no such evidence, so writing `repliedAt` for it would tell a later reader — a person, or a
   * future receipt comparison — that Telegram has a message it never received. `turn_claim_json`
   * was split apart from `result_json` for exactly this shape of mistake (#671: two different
   * facts sharing one field, so advancing one silently erased the other); reusing `repliedAt` as
   * a generic "closed" marker collapses two facts back into one field from the other direction.
   * So this writes `noReplyAt` instead — its own fact, checked apart from `repliedAt` everywhere
   * a claim's resolution matters: `unresolvedClaim`, `unresolvedTurns`, and `prune`.
   *
   * `resolveTurn` alone is not enough either way: it never reserves or completes anything, so
   * `result_json` stays exactly what it was the moment the turn was claimed — usually null, which
   * reads as "never ran". So this writes a finished result marker in the same transaction as the
   * resolution, for the reason `completeReplyAndResolveTurn`'s docstring already gives: any
   * ordering of two separate commits has a window where a crash lands between them.
   *
   * Refuses to move a claim that already carries either terminal fact — most importantly, this
   * must never write `noReplyAt` over a claim that already has a real `repliedAt`.
   *
   * Also refuses — found by a fourth review of #682 — unless `result_json` is still exactly the
   * fresh `ADMITTED` marker `admit` wrote, the same shape `isClaimable` calls "nothing has
   * happened yet". The `turn_claim_json` checks above are not enough on their own: they see
   * whether *this* turn resolved, not whether a reply was reserved or sent for it. `outcome.
   * replayed` at the call site is a snapshot taken when `route()` returned,
   * and cannot see a reservation another poller commits after that snapshot and before this
   * transaction starts — `reserveResponse` writes `result_json` but never touches
   * `turn_claim_json`, so the checks above would still see a claim with neither terminal fact and
   * proceed to destroy that reservation.
   *
   * Enforced by the write's own WHERE clause below, not by a separate read-then-branch. A first
   * draft also carried a standalone `if (!isClaimable(current.result_json)) return deny(...)`
   * ahead of the write — the same predicate, expressed twice: once as a JS branch and once as the
   * WHERE clause's `json_extract` conditions. Removing the JS branch and keeping only the WHERE
   * clause changed no observable behaviour (the mutation test for the JS branch still passed,
   * because the WHERE clause's own row-count check below already denies the identical case) — a
   * measured instance of a redundant check reporting coverage it did not independently have. One
   * enforcement site, the one that actually participates in the write, is what stays.
   */
  completeNoReplyAndResolveTurn(
    channel: string,
    nonce: string,
    /**
     * For a queue fence only (ACP-RESTART-03): the outbox took the holder-claimed row this turn
     * was waiting on out of the queue with no successor. A fence does not decide the turn, it only
     * stops waiting on it, so a member whose turn a receipt already settled (`settledAt`, e.g.
     * `REPLY_OUTBOX`) keeps that settlement untouched — the no-reply fact would contradict an
     * outcome already recorded — as `repliedAt` and `noReplyAt` already do. A holder's own
     * completion or rejection passes nothing, and still refuses a settled turn.
     */
    options: { keepSettled?: boolean } = {},
  ): Decision<void> {
    // `txDecision`, not plain `tx` (#664 tx-denial discipline): the `updated.changes !== 1` guard below
    // writes `result_json` and can then deny in the same body, and a plain `tx()` treats that
    // `Decision` as an ordinary return value rather than something to roll back on. The write
    // itself is a no-op whenever that branch denies (`changes !== 1` means the WHERE clause
    // matched zero rows), but nothing about that is visible to the census's static check, and
    // relying on "this particular write happens to be harmless when denied" is exactly the
    // reasoning #664 exists to stop trusting by hand.
    return this.db.txDecision(() => {
      for (const memberNonce of this.#batchNonces(channel, nonce)) {
        if (options.keepSettled === true && this.#settledHere(channel, memberNonce)) continue;
        const completed = this.#completeNoReplyHere(channel, memberNonce);
        if (!completed.allowed) return completed;
      }
      return allow(ReasonCode.OK, undefined);
    });
  }

  /**
   * Closes one claimed turn that no reply of its own closed, naming why (#1605, `TurnSettlement`), with an audit record
   * in the same transaction. Per turn and explicit: the caller names this nonce and the cause.
   *
   * Writes `settledAt` and the settlement, never `repliedAt` (no transport accepted a reply to this message; see
   * `resolveTurn`) and never `noReplyAt` (that is a handler's own decision about its own turn). A claim that already holds
   * any terminal fact is refused untouched. A settled turn is a resolved one like any other: a re-delivery of its nonce
   * is a replay (`admit`), never a new turn.
   */
  settleTurn(channel: string, nonce: string, settlement: TurnSettlement): Decision<void> {
    return this.db.txDecision(() => {
      const current = this.db.get<{ turn_claim_json: string | null }>(
        `SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
        [channel, nonce],
      );
      if (!current?.turn_claim_json) {
        return deny(ReasonCode.NOT_FOUND, "no claimed turn to settle", { channel, nonce });
      }
      if (!unresolvedClaim(current.turn_claim_json)) {
        return deny(ReasonCode.RESOURCE_COLLISION, "the turn already holds a terminal fact", { channel, nonce });
      }
      const updated = this.db.run(
        `UPDATE inbound_messages
            SET turn_claim_json = json_set(turn_claim_json, '$.settledAt', ?, '$.settlement', json(?))
          WHERE channel = ? AND nonce = ? AND json_valid(turn_claim_json) = 1
            AND json_extract(turn_claim_json, '$.repliedAt') IS NULL
            AND json_extract(turn_claim_json, '$.noReplyAt') IS NULL
            AND json_extract(turn_claim_json, '$.settledAt') IS NULL`,
        [this.clock.nowIso(), JSON.stringify(settlement), channel, nonce],
      );
      if (updated.changes !== 1) {
        return deny(ReasonCode.RESOURCE_COLLISION, "the turn could not be settled", { channel, nonce });
      }
      // The note is free text: under `rationale`, which the audit log scrubs rather than refuses.
      const { note, ...named } = settlement as TurnSettlement & { note?: string };
      const recorded = this.audit.record({
        kind: "INGRESS_TURN_SETTLED",
        reasonCode: ReasonCode.INGRESS_TURN_SETTLED,
        evidence: { channel, nonce, ...named, ...(note === undefined ? {} : { rationale: note }) },
      });
      return recorded.allowed ? allow(ReasonCode.INGRESS_TURN_SETTLED, undefined) : (recorded as unknown as Decision<void>);
    });
  }

  /** Whether this row's turn claim already carries a receipt's settlement. Only reads. */
  #settledHere(channel: string, nonce: string): boolean {
    const current = this.db.get<{ turn_claim_json: string | null }>(
      `SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
      [channel, nonce],
    );
    if (!current?.turn_claim_json) return false;
    const claim = JSON.parse(current.turn_claim_json) as { settledAt?: unknown };
    return claim.settledAt !== undefined;
  }

  #batchNonces(channel: string, nonce: string): readonly string[] {
    const row = this.db.get<{ turn_claim_json: string | null }>(
      `SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
      [channel, nonce],
    );
    if (!row?.turn_claim_json) return [nonce];
    const claim = JSON.parse(row.turn_claim_json) as { batchConsumedNonces?: unknown };
    if (!Array.isArray(claim.batchConsumedNonces)
      || !claim.batchConsumedNonces.every((value): value is string => typeof value === "string")
      || !claim.batchConsumedNonces.includes(nonce)) {
      return [nonce];
    }
    return [...new Set(claim.batchConsumedNonces)];
  }

  #completeNoReplyHere(channel: string, nonce: string): Decision<void> {
    const current = this.db.get<{ turn_claim_json: string | null }>(
      `SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
      [channel, nonce],
    );
    if (!current?.turn_claim_json) return allow(ReasonCode.OK, undefined);
    const claim = JSON.parse(current.turn_claim_json) as {
      repliedAt?: unknown;
      noReplyAt?: unknown;
      settledAt?: unknown;
    };
    if (claim.repliedAt !== undefined || claim.noReplyAt !== undefined) {
      return allow(ReasonCode.OK, undefined);
    }
    if (claim.settledAt !== undefined) {
      return deny(
        ReasonCode.RESOURCE_COLLISION,
        "cannot record no-reply for a turn already settled by a delivery failure",
        { channel, nonce },
      );
    }
    const updated = this.db.run(
      `UPDATE inbound_messages SET result_json = ? WHERE channel = ? AND nonce = ? AND (
         result_json IS NULL OR (
           json_extract(result_json, '$.kind') = 'TELEGRAM_WORKFLOW' AND
           json_extract(result_json, '$.phase') = 'ADMITTED'
         )
       )`,
      [JSON.stringify({ kind: "TELEGRAM_NO_REPLY" }), channel, nonce],
    );
    if (updated.changes !== 1) {
      return deny(
        ReasonCode.RESOURCE_COLLISION,
        "ingress result changed underneath the no-reply resolution",
        { channel, nonce },
      );
    }
    this.db.run(
      `UPDATE inbound_messages
          SET turn_claim_json = json_set(turn_claim_json, '$.noReplyAt', ?)
        WHERE channel = ? AND nonce = ?`,
      [this.clock.nowIso(), channel, nonce],
    );
    return allow(ReasonCode.OK, undefined);
  }

  #resolveTurnHere(channel: string, nonce: string): Decision<void> {
    {
      const current = this.db.get<{ turn_claim_json: string | null }>(
        `SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?`,
        [channel, nonce],
      );
      if (!current?.turn_claim_json) {
        // Not an error. A message whose handler produced a reply without ever claiming a turn is
        // the ordinary non-CEO path, and there is nothing to resolve.
        return allow(ReasonCode.OK, undefined);
      }
      // `noReplyAt`, not only `repliedAt` (#682, second review): the two terminal facts have two
      // writers now, and a guard on only one of them is not a guard on the field. Checked here,
      // explicitly, rather than left to the UPDATE's WHERE clause alone (third review) — a WHERE
      // clause that matches nothing is silent, and the write below used to be followed by an
      // unconditional `allow(OK)` regardless of whether it changed a row. `#recordResultHere`
      // now refuses the reservation that would let a caller reach this state through the reply
      // lifecycle, but `resolveTurn` is also called directly, bypassing that gate entirely — so
      // this function has to refuse the conflict on its own rather than rely on an earlier guard.
      const claim = JSON.parse(current.turn_claim_json) as {
        repliedAt?: unknown;
        noReplyAt?: unknown;
        settledAt?: unknown;
      };
      if (claim.repliedAt !== undefined) {
        // Already resolved by an earlier reply. Idempotent, not a conflict: an ordinary redelivery
        // of a completed turn reaches this on the reply path, and refusing it here would make
        // every replay of a finished turn fail where it used to quietly do nothing.
        return allow(ReasonCode.OK, undefined);
      }
      if (claim.noReplyAt !== undefined) {
        // A *different* terminal fact already closed this claim. Writing `repliedAt` now would
        // assert both "no reply was produced" and "the transport accepted a reply" on one row —
        // refuse rather than silently do nothing and report success.
        return deny(
          ReasonCode.RESOURCE_COLLISION,
          "cannot record a reply for a turn already resolved as no-reply",
          { channel, nonce },
        );
      }
      if (claim.settledAt !== undefined) {
        return deny(
          ReasonCode.RESOURCE_COLLISION,
          "cannot record an accepted reply for a turn already settled by a delivery failure",
          { channel, nonce },
        );
      }
      const updated = this.db.run(
        `UPDATE inbound_messages
            SET turn_claim_json = json_set(turn_claim_json, '$.repliedAt', ?)
          WHERE channel = ? AND nonce = ?
            AND json_extract(turn_claim_json, '$.repliedAt') IS NULL
            AND json_extract(turn_claim_json, '$.noReplyAt') IS NULL
            AND json_extract(turn_claim_json, '$.settledAt') IS NULL`,
        [this.clock.nowIso(), channel, nonce],
      );
      // The row count is checked (#682, third review) rather than returning `allow(OK)`
      // unconditionally: an UPDATE that changes nothing is not evidence the write happened, and
      // this function used to return success regardless — exactly the counterexample that found
      // the `noReplyAt` branch above missing. The two checks above should make this WHERE clause
      // unreachable in a false state now, the same claim `claimTurn`'s own WHERE-clause comment
      // makes about itself: `tx` serialises the read this depends on, so no test here can produce
      // the interleaving this would catch. It is a second statement of the same fact, kept as a
      // last line rather than trusted to be one, not a second guard with its own falsifiability
      // row — there is nothing left for a test to construct that reaches it in a false state.
      return updated.changes === 1
        ? allow(ReasonCode.OK, undefined)
        : deny(ReasonCode.RESOURCE_COLLISION, "turn resolution raced another writer", { channel, nonce });
    }
  }

  private prune(channel: string, ttlMs: number): void {
    // A claimed turn whose outcome was never recorded and a Telegram reply whose delivery is
    // ambiguous or terminally failed are exempt.
    //
    // The nonce window exists so a replay of old traffic is refused cheaply, and for an ordinary
    // row expiry is right: after the TTL, the message is not coming back. A claimed row is not
    // that. It is the only record that a handler may already have run, and deleting it frees the
    // nonce — so the fail-closed state this guard establishes would quietly become fail-open
    // after `nonceTtlMs`, and a replay would execute the turn a second time.
    //
    // It also carries the turn identity, which is what a receipt would have to be matched
    // against. Pruning it leaves nothing to match even if the receipt exists.
    //
    // Read from `turn_claim_json`. While the claim lived in `result_json` this exemption was lost
    // the moment a reply was reserved — so the row a timeout produced was pruned like any other,
    // and the nonce it held was freed (#646).
    //
    // The reply lifecycle is independently durable even when its handler claimed no turn (for
    // example, a managed-command acknowledgement). Deleting an UNANSWERABLE or UNRESOLVED row
    // would silence its doctor finding; deleting an ambiguous reservation would also discard the
    // only evidence that an accepted send must not be attempted again.
    //
    // Terminal reply failures need a person, not a timer. `agentctl doctor system` reads these
    // exact rows and reports the unanswerable or unknown delivery state.

    const authority = new IngressDeleteAuthorityToken(this.db, channel);
    this.db.withIngressDelete(authority, channel, () => this.db.run(
      `DELETE FROM inbound_messages
        WHERE channel = ? AND received_at < ?
          AND (
            turn_claim_json IS NULL
            OR json_extract(turn_claim_json, '$.repliedAt') IS NOT NULL
            OR json_extract(turn_claim_json, '$.noReplyAt') IS NOT NULL
            OR json_extract(turn_claim_json, '$.settledAt') IS NOT NULL
          )
          AND NOT COALESCE((
            turn_claim_json IS NULL
            AND json_valid(result_json) = 1
            AND json_extract(result_json, '$.kind') = 'TELEGRAM_WORKFLOW'
            AND json_extract(result_json, '$.phase') = 'ADMITTED'
            AND json_type(result_json, '$.parked') = 'object'
            AND json_type(result_json, '$.parked.sessionDigest') = 'text'
          ), 0)
          AND NOT COALESCE((
            json_valid(result_json) = 1
            AND json_type(result_json, '$.reply') = 'object'
            AND (
              json_extract(result_json, '$.deliveryStatus') IN (
                'PENDING',
                'UNKNOWN_RETRYABLE',
                'UNANSWERABLE',
                'UNRESOLVED'
              )
              OR (
                json_type(result_json, '$.deliveryStatus') IS NULL
                AND json_extract(result_json, '$.sent') IS NOT 1
              )
            )
          ), 0)`,
      [channel, new Date(new Date(this.clock.nowIso()).getTime() - ttlMs).toISOString()],
    ));
  }
}

/**
 * The delivery status written when a handler's right to run is taken.
 *
 * It is deliberately not called STARTED. The value is written *before* the handler is invoked,
 * so it cannot testify that anything started — only that this daemon took the right to try. The
 * distinction matters at exactly the moment it is read: after a crash, "claimed" says the
 * outcome is unknown, whereas "started" would invite the reader to assume it did.
 *
 * First state of the sequence the eventual protocol needs:
 *
 *     AVAILABLE → TURN_CLAIMED → (turn outcome) → REPLY_PENDING → REPLY_APPLIED
 *
 * The middle transition does not exist yet — resolving a claim against a completion receipt is
 * still to be built. Until it is, a claim that is never superseded stays unknown rather than
 * being read as either outcome.
 */
export const TURN_CLAIMED = "TURN_CLAIMED";

/**
 * What the turn was, fixed at the moment the right to run it is taken.
 *
 * A receipt has to be matched against something, and an id alone is not enough. A turn claimed
 * under one CEO generation and reconciled under the next is a different CEO's work, and
 * `bindingGeneration` is the fence the rest of this repository already uses for exactly that.
 *
 * Nothing reads these yet — the reply command has no argument that would carry the id to Hermes,
 * and no receipt comes back to compare them with (#638). What can be established now is that the
 * values survive a restart unchanged, which is the floor the later comparison stands on: a
 * comparison against an id that drifts fails always, and its failure cannot be told apart from
 * a missing receipt.
 */
export interface TurnIdentity {
  /** Opaque and stable. Its content carries no meaning; its persistence is the whole point. */
  turnRequestId: string;
  /** Which conversation the turn was aimed at. */
  sessionDigest: string;
  /**
   * The pre-S2 Telegram chat-only digest, retained only as a read alias for unresolved-turn
   * visibility. It never selects a parked message or a batch member; `sessionDigest` remains the
   * canonical project/chat/thread/reply-root scope.
   */
  legacySessionDigest?: string;
  /** What was asked. */
  promptDigest: string;
  /** Which CEO generation asked it. */
  bindingDigest: string;
  /**
   * Every unresolved turn's nonce this one was deliberately claimed alongside (#641, #695).
   *
   * Undefined for the ordinary case: no unresolved turn existed for this conversation when this
   * one was claimed. Set only when the owner explicitly chose to run another turn while one or
   * more earlier ones from the same conversation had no recorded outcome — `unresolvedTurns` is
   * what finds them, and this is where the choice is recorded, so a later reader (a person
   * resolving the #672 lockout question, or a receipt match from #638) can tell a deliberate
   * extra turn apart from a message that simply never saw the others.
   *
   * A plural array, not the single nonce #680 originally recorded here. `unresolvedTurns` can
   * return more than one row — a second unresolved turn accumulates whenever an overriding claim
   * itself goes unresolved (#695's reproduction: A crashes, `/again` claims B and B also
   * crashes) — and a field that can only ever name the oldest silently drops every row after
   * it, both from what the owner is shown and from what the claim records. The array is written
   * whole, in the order `unresolvedTurns` returns it (oldest first), so it names all of them, not
   * just how many there were.
   *
   * Rows written before this change carry the singular `overriddenUnresolvedNonce` instead, and
   * `prune` deliberately never removes an unresolved claim, so those rows do not age out — they
   * sit on disk in the old shape until whatever they were claimed alongside is resolved, which
   * for an unresolved-by-definition row may be never. `unresolvedTurns` normalizes the singular
   * field into this one on read (see `normalizeStoredTurnClaim`); nothing else in this repository
   * parses `turn_claim_json` into a `TurnClaim`, so that is the one place a future reader (the
   * #672 lockout question, or a #638 receipt match) needs to trust, not a migration of rows this
   * field's own contract says are never pruned.
   */
  overriddenUnresolvedNonces?: readonly string[];
}

/**
 * Which process took a claim, as a value that cannot survive that process.
 *
 * `unresolvedTurns` answers "no outcome was ever recorded", and that is two facts wearing one
 * word: a turn running right now has no outcome yet, and so does a turn whose process died
 * mid-flight. The Telegram park reply then tells the owner ACP "does not know whether any of
 * those reached the CEO" about a turn this very process is still awaiting, and offers `/again` —
 * which starts a second turn alongside the live one.
 *
 * The pid alone cannot separate them: pids are reused, so a claim from a dead daemon can carry
 * the pid of the live one. Pairing it with this process's own start instant makes the value
 * unique to one run of one process — the same shape `session_incarnation` uses for the same
 * reason.
 *
 * Read, never trusted as liveness on its own: a claim carrying *another* incarnation says only
 * that whoever took it is not this process, which in a deployment holding one `agentcpd.lock` at
 * a time means that process is gone. A claim carrying *this* one says this process took it and
 * has recorded no outcome. Neither promises an answer is coming.
 *
 * A row written before this field existed has no incarnation at all, and it reads as **unknown**,
 * not as gone — `claimerProcessIsGone` requires a recorded value, so an absent one is false. An
 * earlier draft of this sentence said the opposite ("reads as the former"), which is the direction
 * that would report a possibly-answered message as unanswerable; a reviewer caught the comment
 * contradicting the code it describes, and a later cleanup trusting the comment would have
 * introduced the defect the code does not have.
 */
const PROCESS_INCARNATION = `${process.pid}#${
  new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString()
}`;

/**
 * Measured, because the first version of this was a function and two calls in one process
 * disagreed.
 *
 * `Date.now() - process.uptime() * 1000` reconstructs the start instant from two clocks that
 * drift against each other by fractions of a millisecond, so consecutive calls land on either
 * side of a millisecond boundary: 2,000 calls in one process produced **two** distinct values.
 * Two `IngressGuard` instances in one daemon — the Telegram listener's and the Buzz ingress's —
 * then hold different incarnations, and each reads the other's claims as taken by a process that
 * is gone. That is the fail-open direction this field exists to refuse: a live turn reported as
 * one whose claimer can never answer.
 *
 * Computed once at module load, so every guard in a process shares one value and it changes only
 * when the process does.
 */
/**
 * This process's incarnation, as every claim it writes records it.
 *
 * Exported so a test can measure the property the docstring above claims — that reading it
 * repeatedly yields one value. The function it replaced satisfied a same-millisecond check and
 * failed across a whole test file, so the witness has to probe the boundary rather than take two
 * readings and hope.
 */
export const processIncarnationForClaims = (): string => PROCESS_INCARNATION;

export interface TurnClaim extends TurnIdentity {
  deliveryStatus: typeof TURN_CLAIMED;
  /**
   * The incarnation of the process that took this claim — see `PROCESS_INCARNATION`.
   *
   * Written by the same UPDATE that writes the claim, so there is no window where a row is
   * claimed and says nothing about who claimed it, and never updated afterwards: this is a fact
   * about the moment of claiming, not a lifecycle. Optional because rows claimed before the field
   * existed do not have it, and those read as unknown rather than as abandoned.
   *
   * **Never-updated is a property of the writers here, not yet of the schema, and a reviewer of
   * #962 was right to name the difference.** `inbound_messages_turn_claim_identity_immutable`
   * freezes `turnRequestId`, `sessionDigest`, `promptDigest`, `bindingDigest` and
   * `receiptIdentity`, and does not mention this key — so an UPDATE could create or change it,
   * which is the shape `payload_json`'s own comment warns about ("a third lifecycle reachable by
   * UPDATE would be the same defect a third time").
   *
   * Measured today, and the reason it is a limit rather than a fix: the trigger's body is
   * reproduced by a migration step pinned at schema version 36 inside `src/db/migrations.ts`,
   * which is a frozen blob whose digest comes from an authority produced outside this repository.
   * Extending the trigger for a live database needs a migration, and that pin is not mine to
   * re-mint. What holds today is that no writer touches it: the three terminal `json_set` paths
   * write only `noReplyAt`, `repliedAt` and `settledAt`/`settlement`, and nothing else updates
   * `turn_claim_json` at all.
   */
  claimedByProcess?: string;
  /** Every admitted nonce atomically claimed for this one transport batch, in arrival order. */
  batchConsumedNonces?: readonly string[];
  /** Parked nonces observed but left for another conversation when the batch was claimed. */
  batchUnconsumedNonces?: readonly string[];
  repliedAt?: string;
  noReplyAt?: string;
  settledAt?: string;
  /** `REPLY_OUTBOX`: a target receipt proved the turn completed and its reply is queued (#1036). */
  settlement?: "UNANSWERABLE" | "UNRESOLVED" | "REPLY_OUTBOX" | TurnSettlement;
}

/**
 * Why one claimed turn was closed without a reply of its own (#1605), always named for that one turn by whoever closed
 * it. Nothing infers it: a later reply in the same conversation says nothing about an earlier message it does not name.
 *   - `ANSWERED_BY_REPLY`: the CTO's reply `replyEventId` named this message in its `also_answers`.
 *   - `ACKNOWLEDGED`: the CTO marked this message as needing no answer (`acknowledge`); `ackEventId` is its signed proof.
 *   - `OPERATOR_SETTLED_UNKNOWN_TURN`: the operator's `settle_unknown_turn` repair, with its classification and evidence.
 */
export type TurnSettlement =
  | { readonly kind: "ANSWERED_BY_REPLY"; readonly replyEventId: string }
  | { readonly kind: "ACKNOWLEDGED"; readonly ackEventId: string }
  | {
      readonly kind: "OPERATOR_SETTLED_UNKNOWN_TURN";
      readonly classification: "INFORMATIONAL" | "SUPERSEDED";
      readonly note: string;
    };

/**
 * The states a turn may be claimed from: nothing recorded, or admitted and not yet run. The
 * `TELEGRAM_WORKFLOW`/`ADMITTED` marker is what the retired Telegram admission wrote (#1444); rows
 * it admitted keep it.
 */
const isClaimable = (resultJson: string | null): boolean => {
  if (!resultJson) return true;
  try {
    const value = JSON.parse(resultJson) as { kind?: unknown; phase?: unknown };
    return value.kind === "TELEGRAM_WORKFLOW" && value.phase === "ADMITTED";
  } catch {
    return false;
  }
};

const unresolvedClaim = (turnClaimJson: string | null): boolean => {
  if (!turnClaimJson) return false;
  try {
    const claim = JSON.parse(turnClaimJson) as {
      repliedAt?: unknown;
      noReplyAt?: unknown;
      settledAt?: unknown;
    };
    return claim.repliedAt === undefined
      && claim.noReplyAt === undefined
      && claim.settledAt === undefined;
  } catch {
    // Unparseable is treated as outstanding. A claim nobody can read is not a claim that resolved.
    return true;
  }
};

/**
 * The production write path for §27.2 Buzz identity binding.
 *
 * A current allowlist entry is not enough: `SessionRegistry.bindBuzzActor` can only run
 * after `IngressGuard.admit` has verified the relay HMAC and consumed the nonce. The
 * signed payload includes the target session id, while the session secret independently
 * proves that the local caller is that session. Neither a captured Buzz envelope nor a
 * stolen session id can therefore bind an actor on its own.
 */
export class BuzzActorIngress {
  constructor(
    private readonly guard: IngressGuard,
    private readonly sessions: SessionRegistry,
  ) {}

  bindActor(input: BuzzActorBindingIngress | AdmittedBuzzActorBindingIngress): Decision<SessionRecord> {
    if (!this.guard.requiresSignature("buzz")) {
      return deny(
        ReasonCode.INGRESS_SIGNATURE_INVALID,
        "buzz channel identity binding requires a signed ingress policy",
      );
    }
    if ("admitted" in input) return this.#bindAdmittedActor(input);
    if (
      input.actor.trim().length === 0 ||
      input.sessionId.trim().length === 0 ||
      input.sessionSecret.length === 0 ||
      input.nonce.trim().length === 0
    ) {
      return deny(
        ReasonCode.INVALID_ARGUMENT,
        "buzz channel identity binding requires an actor, session proof, and nonce",
      );
    }

    const request = buzzActorBindingSigningRequest(input);
    const admitted = this.guard.admit({ ...request, signature: input.signature ?? null });
    if (!admitted.allowed) return admitted as Decision<SessionRecord>;

    return this.sessions.bindBuzzActor(
      {
        sessionId: input.sessionId,
        sessionSecret: input.sessionSecret,
        buzzActorId: input.actor,
      },
      this.guard,
    );
  }

  /**
   * The admitted form (#1037). The envelope is the same signed envelope — the relay's signature over
   * this actor, this session and this nonce — so the identity bound is exactly the one the envelope
   * was signed for: an envelope signed for one actor presented with another fails the signature.
   *
   * Every refusal this path can know before it writes, it gives before it writes: the guard's own
   * gates and the replay (`IngressGuard.check`), an identity another session row already carries,
   * and a session already speaking as a different one. Only an envelope that will bind reaches
   * `admit`, which records its nonce, and then the one writer. Re-presenting the identity the
   * session already holds is answered as bound without spending anything.
   */
  #bindAdmittedActor(input: AdmittedBuzzActorBindingIngress): Decision<SessionRecord> {
    // The writer refuses a proof no admission minted; asking first is what keeps that refusal from
    // spending the nonce on the way there.
    if (!isAdmittedRuntime(input.admitted)) {
      return deny(ReasonCode.CONFLICT, "the session proof was not issued by a lineage admission");
    }
    const sessionId = input.admitted.sessionId;
    if (input.actor.trim().length === 0) {
      return deny(ReasonCode.INVALID_ARGUMENT, "buzz channel identity binding requires an actor and nonce");
    }
    if (input.nonce.trim().length === 0) {
      return deny(ReasonCode.INVALID_ARGUMENT, "buzz channel identity binding requires an actor and nonce");
    }
    const request = {
      ...buzzActorBindingSigningRequest({ actor: input.actor, sessionId, nonce: input.nonce }),
      signature: input.signature ?? null,
    };
    const checked = this.guard.check(request);
    if (!checked.allowed) return checked as Decision<SessionRecord>;
    const session = this.sessions.get(sessionId);
    if (session === null) return deny(ReasonCode.NOT_FOUND, "unknown session", { sessionId });
    if (session.lifecycle === SessionLifecycle.STOPPED) {
      return deny(ReasonCode.SESSION_NOT_READY, "a terminal session cannot acquire an actor identity", { sessionId });
    }
    if (session.lifecycle === SessionLifecycle.ERROR) {
      return deny(ReasonCode.SESSION_NOT_READY, "a terminal session cannot acquire an actor identity", { sessionId });
    }
    if (session.buzzActorId === input.actor) return allow(ReasonCode.OK, session);
    if (session.buzzActorId !== null) {
      return deny(ReasonCode.SESSION_BUZZ_ACTOR_IMMUTABLE, "session already speaks as a different buzz channel identity", {
        sessionId,
      });
    }
    // Any other row, not only a live one: #1038 reads a key another session row carries — a stopped
    // one keeps the column — as ambiguous, so binding it here would bind nothing a peer turn admits.
    // Checking only live holders was rejected rather than kept for that reason.
    const holder = this.sessions.otherSessionCarrying(input.actor, sessionId);
    if (holder !== null) {
      return deny(ReasonCode.SESSION_BUZZ_ACTOR_ALREADY_BOUND, "another session row already carries this identity", {
        sessionId,
      });
    }
    const admitted = this.guard.admit(request);
    if (!admitted.allowed) return admitted as Decision<SessionRecord>;
    return this.sessions.bindBuzzActor({ admitted: input.admitted, buzzActorId: input.actor }, this.guard);
  }
}
