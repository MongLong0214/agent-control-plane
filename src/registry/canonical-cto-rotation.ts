import { randomUUID } from "node:crypto";

import { digestOf, sha256 } from "../core/digest.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { type FailureClass, Role, roleKeyFor } from "../domain/types.ts";
import type { MessageKind } from "../outbox/envelope.ts";
import { HOLDER_CLAIMED_KIND_SQL, type HolderIdentity, type UnresolvedOwnerMessage, outboxDeliveryReadback } from "../outbox/outbox.ts";
import { LIVE_RUN_STATES } from "../session/binding-registry.ts";
import { SELF_CLAIM_EXECUTOR_KIND } from "./canonical-self-claim.ts";
import { type CanonicalEntitlementTransfer } from "./canonical-session-registry.ts";

/**
 * What the outgoing holder left: owner and peer messages queued and never handed over, and handed over and never ACKed,
 * with when it was last handed each of the latter and how many times (the row's own `sent_at` and `attempts` move on
 * with every later hand-over, so the record keeps the outgoing holder's).
 */
export interface CanonicalCtoCarried {
  pendingMessageIds: string[];
  inFlightMessageIds: string[];
  inFlightHandedOver: Record<string, { sentAt: string | null; attempts: number }>;
}

export interface CanonicalCtoRotation {
  transferId: string;
  actorId: string;
  targetBindingId: string;
  fromSessionId: string;
  fromGeneration: number;
  toGeneration: number;
  packageJson: string;
  handoffId: string | null;
  carried: CanonicalCtoCarried | null;
}

interface RotationRow {
  transfer_id: string; actor_id: string; target_binding_id: string; from_session_id: string; from_generation: number;
  to_generation: number; package_json: string; handoff_id: string | null; carried_json: string | null;
}
const rotationOf = (row: RotationRow): CanonicalCtoRotation => ({
  transferId: row.transfer_id, actorId: row.actor_id, targetBindingId: row.target_binding_id, fromSessionId: row.from_session_id,
  fromGeneration: row.from_generation, toGeneration: row.to_generation, packageJson: row.package_json, handoffId: row.handoff_id,
  carried: row.carried_json === null ? null : JSON.parse(row.carried_json) as CanonicalCtoCarried,
});

const roleKeyOf = (projectId: string) => roleKeyFor(Role.PRIMARY_CTO, { projectId });
/** The switchover riding transfer `transferId`, or null when that transfer is not one. */
export const rotationOfTransfer = (db: Pick<Db, "get">, transferId: string): CanonicalCtoRotation | null => {
  const row = db.get<RotationRow>(`SELECT * FROM canonical_cto_rotations WHERE transfer_id = ?`, [transferId]);
  return row === undefined ? null : rotationOf(row);
};

/**
 * The message half of the drain: whether `holder` is the generation an unacknowledged switchover was prepared from.
 * While it is, the hand-over gives that holder no message it was not already handed; what it holds it may finish.
 * (The run half is the outgoing session's DRAINING lifecycle: its project's runs queue.)
 */
export const drainingRotationFor = (
  db: Pick<Db, "get">,
  holder: { roleKey: string; bindingGeneration: number },
): { transferId: string; toGeneration: number } | null => {
  const row = db.get<{ transfer_id: string; to_generation: number }>(
    `SELECT r.transfer_id, r.to_generation FROM canonical_cto_rotations r
       JOIN canonical_entitlement_transfers t ON t.transfer_id = r.transfer_id
      WHERE 'PRIMARY_CTO:' || t.project_id = ? AND r.from_generation = ?
        AND t.claimed_at IS NULL AND t.revoked_at IS NULL`,
    [holder.roleKey, holder.bindingGeneration],
  );
  return row === undefined ? null : { transferId: row.transfer_id, toGeneration: row.to_generation };
};

/** The live runs `sessionId` owns, by id: the switchover barrier, the same states `RunEngine.activeRunsOwnedBy` reads. */
export const liveRunIdsOwnedBySession = (db: Pick<Db, "all">, sessionId: string): string[] =>
  db.all<{ run_id: string }>(
    `SELECT run_id FROM runs WHERE owner_session_id = ? AND state IN (${LIVE_RUN_STATES.map(() => "?").join(",")}) ORDER BY run_id`,
    [sessionId, ...LIVE_RUN_STATES],
  ).map((row) => row.run_id);

/**
 * What the role's holders leave behind: owner and peer messages of the role still queued and never handed to anyone,
 * apart from those handed over (or whose hand-over is unknown) and never ACKed, read through the shared readback.
 * Both are carried to the new holder under their ids. An in-flight one is never handed to it as ordinary work: the
 * hand-over marks it `previousHolderInFlight` and lists it unresolved with what the old holder was handed
 * (`inFlightCarriedTo`), so the new holder judges it before anything repeats it.
 */
export const carriedMessagesOf = (db: Pick<Db, "all">, roleKey: string): CanonicalCtoCarried => {
  const messages = db.all<{ message_id: string; status: "PENDING" | "SENT"; failure_class: FailureClass | null; sent_at: string | null; attempts: number }>(
    `SELECT message_id, status, failure_class, sent_at, attempts FROM outbox WHERE role_key = ? AND kind IN (${HOLDER_CLAIMED_KIND_SQL})
       AND status IN ('PENDING','SENT') ORDER BY created_at, message_id`,
    [roleKey],
  );
  const queued = (row: (typeof messages)[number]) => outboxDeliveryReadback({ status: row.status, failureClass: row.failure_class }).status === "PENDING";
  const inFlight = messages.filter((row) => !queued(row));
  return {
    pendingMessageIds: messages.filter(queued).map((row) => row.message_id),
    inFlightMessageIds: inFlight.map((row) => row.message_id),
    inFlightHandedOver: Object.fromEntries(inFlight.map((row) => [row.message_id, { sentAt: row.sent_at, attempts: row.attempts }])),
  };
};

/**
 * Whether a switchover was ever prepared from `sessionUuid`, the project's conversation: from then on it is fenced
 * for good. While its switchover is pending it keeps its binding (draining) but claims nothing, so it is never
 * re-activated by a relaunch; once acknowledged it is a tombstone. No path restores it.
 */
export const switchoverPreparedFrom = (db: Pick<Db, "get">, projectId: string, sessionUuid: string): string | null =>
  db.get<{ transfer_id: string }>(
    `SELECT t.transfer_id FROM canonical_entitlement_transfers t JOIN canonical_cto_rotations r ON r.transfer_id = t.transfer_id
      WHERE t.project_id = ? AND t.from_session_uuid = ? ORDER BY t.created_at, t.transfer_id LIMIT 1`,
    [projectId, sessionUuid],
  )?.transfer_id ?? null;

/** What an acknowledged switchover recorded of one message the outgoing holder was handed and never completed. */
export interface CarriedInFlight {
  transferId: string;
  /** The holder it was handed to, when it was last handed it and how many times. */
  previousHolder: { sessionId: string; bindingGeneration: number; sentAt: string | null; attempts: number | null };
}

/**
 * The messages of `roleKey` that an acknowledged switchover carried in flight (handed to the outgoing holder and never
 * ACKed), by id, with the switchover and the holder they were handed to. Read-only; a message stays listed here for
 * as long as it exists, and the hand-over shows it only while it is still unsettled.
 */
export const inFlightCarriedTo = (db: Pick<Db, "all">, roleKey: string): Map<string, CarriedInFlight> =>
  new Map(db.all<{ message_id: string; transfer_id: string; from_session_id: string; from_generation: number; sent_at: string | null; attempts: number | null }>(
    `SELECT j.value AS message_id, r.transfer_id, r.from_session_id, r.from_generation,
            json_extract(r.carried_json, '$.inFlightHandedOver."' || j.value || '".sentAt') AS sent_at,
            json_extract(r.carried_json, '$.inFlightHandedOver."' || j.value || '".attempts') AS attempts
       FROM canonical_cto_rotations r JOIN canonical_entitlement_transfers t ON t.transfer_id = r.transfer_id,
            json_each(r.carried_json, '$.inFlightMessageIds') j
      WHERE 'PRIMARY_CTO:' || t.project_id = ? AND t.claimed_at IS NOT NULL AND r.carried_json IS NOT NULL
      ORDER BY t.claimed_at, t.transfer_id, j.key`,
    [roleKey],
  ).map((row) => [row.message_id, {
    transferId: row.transfer_id,
    previousHolder: { sessionId: row.from_session_id, bindingGeneration: row.from_generation, sentAt: row.sent_at, attempts: row.attempts },
  }]));

/** A message `inFlightFromPreviousHolder` reports: unsettled, and never to be taken as new work. */
export interface InFlightFromPreviousHolder extends UnresolvedOwnerMessage, CarriedInFlight {
  previousHolderInFlight: true;
  unresolved: true;
}

/**
 * The carried in-flight messages `holder` is now addressed by and has not settled (still SENT), oldest first, with
 * the evidence of the earlier hand-over: the switchover, the holder it was handed to, when (`sentAt`) and how often
 * (`attempts`), and the payload digest. Metadata only. The holder settles one by completing it (done before),
 * rejecting it (must not run) or acting on the text it is handed with the mark and then completing it.
 */
export const inFlightFromPreviousHolder = (db: Pick<Db, "all">, holder: HolderIdentity): InFlightFromPreviousHolder[] => {
  const carried = inFlightCarriedTo(db, holder.roleKey);
  if (carried.size === 0) return [];
  const ids = [...carried.keys()];
  return db.all<{ message_id: string; role_key: string; binding_generation: number; target_session_id: string; kind: string;
    payload_digest: string; sent_at: string | null; attempts: number; created_at: string }>(
    `SELECT message_id, role_key, binding_generation, target_session_id, kind, payload_digest, sent_at, attempts, created_at FROM outbox
      WHERE role_key = ? AND binding_generation = ? AND target_session_id = ? AND status = 'SENT'
        AND message_id IN (${ids.map(() => "?").join(",")})
      ORDER BY created_at, message_id`,
    [holder.roleKey, holder.bindingGeneration, holder.targetSessionId, ...ids],
  ).map((row) => ({
    messageId: row.message_id, roleKey: row.role_key, bindingGeneration: row.binding_generation, targetSessionId: row.target_session_id,
    kind: row.kind as MessageKind, payloadDigest: row.payload_digest, sentAt: row.sent_at, attempts: row.attempts, createdAt: row.created_at,
    ...carried.get(row.message_id)!, previousHolderInFlight: true as const, unresolved: true as const,
  }));
};

/**
 * The claim's half, inside `CanonicalSelfClaim`'s transaction: the switchover's actor still targets the transfer's
 * old conversation, and that target moves to the claimed one. The guard on `actor_target_bindings` admits this rewrite
 * only for exactly this unacknowledged switchover, so a refusal there is a refusal here.
 */
export const retargetRotatedActor = (
  db: Db,
  rotation: CanonicalCtoRotation,
  transfer: CanonicalEntitlementTransfer,
  claimedSessionUuid: string,
): Decision<void> => {
  if (!db.inTransaction) return deny(ReasonCode.CONFLICT, "a switchover's retarget requires the claim's transaction", {});
  if (claimedSessionUuid !== transfer.toSessionUuid) {
    return deny(ReasonCode.CONFLICT, "the claimed conversation is not the one the switchover names", {});
  }
  try {
    const moved = db.run(
      `UPDATE actor_target_bindings SET target_locator = ?, target_locator_digest = ?
        WHERE target_binding_id = ? AND target_actor_id = ? AND executor_kind = ? AND target_locator = ?`,
      [claimedSessionUuid, sha256(claimedSessionUuid), rotation.targetBindingId, rotation.actorId, SELF_CLAIM_EXECUTOR_KIND,
        transfer.fromSessionUuid],
    ).changes;
    if (moved !== 1) return deny(ReasonCode.CONFLICT, "the switchover's actor no longer targets the old conversation", {});
  } catch (error) {
    return deny(ReasonCode.CONFLICT, "the switchover's retarget was refused", { error: error instanceof Error ? error.message : String(error) });
  }
  return allow(ReasonCode.OK, undefined);
};

/**
 * The acknowledgement's record, once, in the claim's transaction after the same actor is bound at `toGeneration`: the
 * ACKED `handoffs` row from the outgoing session and generation to the claimed session with the package the owner
 * submitted, its `HANDOFF_ACK` row, and what was carried, on the switchover.
 */
export const recordRotationAcknowledged = (
  db: Db,
  audit: AuditLog,
  rotation: CanonicalCtoRotation,
  transfer: CanonicalEntitlementTransfer,
  incoming: { sessionId: string; generation: number },
  carried: CanonicalCtoCarried,
  at: string,
): Decision<string> => {
  const handoffId = `hof_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const handoff = JSON.parse(rotation.packageJson) as unknown;
  try {
    db.run(
      `INSERT INTO handoffs (handoff_id, project_id, kind, from_session_id, from_generation, to_session_id, package_json, digest,
                             status, created_at, acked_at, ack_by_session_id)
       VALUES (?, ?, 'HANDOFF', ?, ?, ?, ?, ?, 'ACKED', ?, ?, ?)`,
      [handoffId, transfer.projectId, rotation.fromSessionId, rotation.fromGeneration, incoming.sessionId, rotation.packageJson,
        digestOf(handoff), transfer.createdAt, at, incoming.sessionId],
    );
    db.run(
      `UPDATE canonical_cto_rotations SET handoff_id = ?, carried_json = ?, revision = revision + 1
        WHERE transfer_id = ? AND handoff_id IS NULL`,
      [handoffId, JSON.stringify(carried), rotation.transferId],
    );
  } catch (error) {
    return deny(ReasonCode.CONFLICT, "the switchover's acknowledgement could not be recorded", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  let recorded: Decision<number>;
  try {
    recorded = audit.record({
      kind: "HANDOFF_ACK", reasonCode: ReasonCode.OK, projectId: transfer.projectId, roleKey: roleKeyOf(transfer.projectId),
      sessionId: incoming.sessionId, actor: transfer.requestedBy,
      evidence: { handoffId, fromGeneration: rotation.fromGeneration, toGeneration: incoming.generation, transferId: transfer.transferId,
        actorId: rotation.actorId, fromSessionUuid: transfer.fromSessionUuid, toSessionUuid: transfer.toSessionUuid, ...carried },
    });
  } catch (error) {
    recorded = deny(ReasonCode.AUDIT_WRITE_FAILED, error instanceof Error ? error.message : String(error), {});
  }
  return recorded.allowed ? allow(ReasonCode.OK, handoffId) : recorded as Decision<never>;
};

