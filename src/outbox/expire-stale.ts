import { ReasonCode } from "../core/reason-codes.ts";
import { incidentOfNotice, resolutionOf } from "../ceo/ceo-incident-notices.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { Outbox } from "./outbox.ts";

/**
 * #1441, #1442, #1445 — the one-off settlement of the outbox rows the old routes left behind, classified row by row:
 *
 * - QUEUED_OWNER_MAIL: a `PEER_MESSAGE` still PENDING that was queued before 2026-12-01. Expired as a set (CEO 2026-12-08).
 * - DELIVERED_OWNER_MAIL: an owner or peer message its CTO's channel delivered (`SENT`: the delivery receipt was applied)
 *   and nobody settled, because the CTO answered outside the message's thread or not at all. Settled `ACKED` with its
 *   ingress turn, never resent. A message never delivered (`PENDING`) has no receipt and is not in this batch.
 * - CEO_NOTICE: a `CEO_NOTIFICATION` still PENDING that was written before 2026-12-02. Expired only when its incident is
 *   resolved (`resolutionOf`) or a later notice with the same content was delivered over the Buzz route; the rest stay.
 *
 * Nothing is resent or deleted: an expired row keeps its body and history with `reason_code` `OUTBOX_EXPIRED`, a settled
 * one reads `ACKED`, and one audit record per batch names every row it moved and why.
 */

export const QUEUED_OWNER_MAIL_BEFORE = "2026-12-01T00:00:00.000Z";
export const CEO_NOTICE_BEFORE = "2026-12-02T00:00:00.000Z";
export const STALE_ROWS_EXPIRED = "OUTBOX_STALE_ROWS_EXPIRED";

export type StaleBatch = "QUEUED_OWNER_MAIL" | "DELIVERED_OWNER_MAIL" | "CEO_NOTICE";

export interface StaleRow {
  messageId: string;
  batch: StaleBatch;
  status: "PENDING" | "SENT";
  roleKey: string;
  bindingGeneration: number;
  createdAt: string;
  verdict: "EXPIRE" | "ACK" | "KEEP";
  reason: string;
  /** What the verdict rests on: a resolving audit event, the delivered notice, when the message was delivered. */
  proof: Record<string, string | number | null> | null;
}

type Reads = Pick<Db, "get" | "all">;

interface OutboxRead {
  message_id: string;
  kind: string;
  status: "PENDING" | "SENT";
  role_key: string;
  binding_generation: number;
  target_session_id: string;
  run_id: string | null;
  payload_json: string;
  created_at: string;
  sent_at: string | null;
}

const COLUMNS = "message_id, kind, status, role_key, binding_generation, target_session_id, run_id, payload_json, created_at, sent_at";

const parse = (json: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

const row = (read: OutboxRead, batch: StaleBatch, verdict: StaleRow["verdict"], reason: string, proof: StaleRow["proof"] = null): StaleRow => ({
  messageId: read.message_id, batch, status: read.status, roleKey: read.role_key,
  bindingGeneration: read.binding_generation, createdAt: read.created_at, verdict, reason, proof,
});

const queuedOwnerMail = (db: Reads): OutboxRead[] => db.all<OutboxRead>(
  `SELECT ${COLUMNS} FROM outbox
    WHERE kind = 'PEER_MESSAGE' AND status = 'PENDING' AND created_at < ?
    ORDER BY created_at, message_id`,
  [QUEUED_OWNER_MAIL_BEFORE],
);

const deliveredOwnerMail = (db: Reads): OutboxRead[] => db.all<OutboxRead>(
  `SELECT ${COLUMNS} FROM outbox
    WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND status = 'SENT'
    ORDER BY created_at, message_id`,
);

/** What a notice is about, without its timings and counters: two notices with one key told the CEO the same thing. */
const contentKey = (payloadJson: string, runId: string | null): string | null => {
  const payload = parse(payloadJson);
  if (payload === null) return null;
  const pick = (name: string): unknown => payload[name] ?? null;
  return JSON.stringify([pick("notification"), pick("code"), pick("roleKey"), runId, pick("failureReasonCode"), pick("correlation")]);
};

const ceoNoticeRows = (db: Reads): StaleRow[] => {
  const pending = db.all<OutboxRead>(
    `SELECT ${COLUMNS} FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND status = 'PENDING' AND created_at < ?
      ORDER BY created_at, message_id`,
    [CEO_NOTICE_BEFORE],
  );
  if (pending.length === 0) return [];
  // Delivered over Buzz: ACKED, and never handed to the removed canonical route, which delivered none.
  const canonical = new Set(db.all<{ message_id: string | null }>(
    `SELECT json_extract(evidence_json, '$.messageId') AS message_id FROM audit_events
      WHERE kind = 'CEO_NOTIFICATION_CANONICAL_ATTEMPT'`,
  ).map((entry) => entry.message_id));
  const delivered = db.all<{ message_id: string; run_id: string | null; payload_json: string; created_at: string }>(
    `SELECT message_id, run_id, payload_json, created_at FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND status = 'ACKED'
      ORDER BY created_at, message_id`,
  ).filter((notice) => !canonical.has(notice.message_id));
  return pending.map((read) => {
    const incident = incidentOfNotice(read.run_id, read.payload_json);
    const resolution = incident === null ? null : resolutionOf(db, incident);
    if (resolution !== null) {
      return row(read, "CEO_NOTICE", "EXPIRE", "INCIDENT_RESOLVED", { resolvedBy: resolution.kind, resolvingEventId: resolution.eventId });
    }
    const key = contentKey(read.payload_json, read.run_id);
    const same = key === null ? undefined
      : delivered.find((notice) => notice.created_at > read.created_at && contentKey(notice.payload_json, notice.run_id) === key);
    if (same) return row(read, "CEO_NOTICE", "EXPIRE", "SAME_CONTENT_DELIVERED", { deliveredAs: same.message_id });
    return row(read, "CEO_NOTICE", "KEEP", incident === null ? "UNDELIVERED" : "UNDELIVERED_OPEN_INCIDENT");
  });
};

/** Every candidate row with its verdict and reason, oldest first within its batch. Reads only. */
export const classifyStaleRows = (db: Reads): StaleRow[] => [
  ...queuedOwnerMail(db).map((read) => row(read, "QUEUED_OWNER_MAIL", "EXPIRE", "QUEUED_BEFORE_2026_12_01_NEVER_HANDED_OVER")),
  ...deliveredOwnerMail(db).map((read) => row(read, "DELIVERED_OWNER_MAIL", "ACK", "DELIVERED_BY_CHANNEL_NEVER_SETTLED",
    { sentAt: read.sent_at })),
  ...ceoNoticeRows(db),
];

/** How many rows the removed routes left behind, whatever their verdict: what a daemon start reports and leaves alone. */
export const staleRowCount = (db: Reads): number => {
  const notices = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND status = 'PENDING' AND created_at < ?`,
    [CEO_NOTICE_BEFORE],
  )?.n ?? 0;
  return queuedOwnerMail(db).length + notices;
};

/**
 * Moves the rows `classifyStaleRows` marks EXPIRE or ACK, in the caller's transaction, each from the status it was
 * classified in, so a row that moved since is left alone, and writes one audit record per batch. EXPIRE goes through the
 * outbox lifecycle; ACK through `Outbox.acknowledgeDelivered`, which settles the message's ingress turn with it.
 */
export const expireStaleRows = (db: Db, audit: AuditLog, outbox: Pick<Outbox, "acknowledgeDelivered">, rows: readonly StaleRow[]): StaleRow[] => {
  const moved: StaleRow[] = [];
  for (const batch of ["QUEUED_OWNER_MAIL", "DELIVERED_OWNER_MAIL", "CEO_NOTICE"] as const) {
    const done: StaleRow[] = [];
    for (const stale of rows) {
      if (stale.batch !== batch || stale.verdict === "KEEP") continue;
      const changed = stale.verdict === "ACK"
        ? stale.status === "SENT" && outbox.acknowledgeDelivered(stale.messageId, "SENT")
        : transition(db, OUTBOX_LIFECYCLE, {
          from: [stale.status], to: "EXPIRED",
          set: "reason_code = ?, claim_token = NULL, claimed_at = NULL, retry_eligible = 0, next_attempt_at = NULL",
          setParams: [ReasonCode.OUTBOX_EXPIRED],
          where: "message_id = ?", params: [stale.messageId],
        }) === 1;
      if (changed) done.push(stale);
    }
    if (done.length === 0) continue;
    const recorded = audit.record({
      kind: STALE_ROWS_EXPIRED,
      reasonCode: ReasonCode.OUTBOX_EXPIRED,
      evidence: {
        batch,
        ruling: batch === "DELIVERED_OWNER_MAIL" ? "#1441 delivered messages settled" : "CEO 2026-12-08",
        kept: rows.filter((stale) => stale.batch === batch && stale.verdict === "KEEP").length,
        moved: done.map((stale) => ({ messageId: stale.messageId, fromStatus: stale.status, to: stale.verdict, reason: stale.reason, ...stale.proof })),
      },
    });
    if (!recorded.allowed) throw new Error(`the ${batch} settlement was not recorded: ${recorded.message}`);
    moved.push(...done);
  }
  return moved;
};
