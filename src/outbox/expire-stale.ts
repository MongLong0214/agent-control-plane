import { getEventHash, verifyEvent } from "nostr-tools/pure";

import { ReasonCode } from "../core/reason-codes.ts";
import { answeredEventOf } from "../buzz/buzz-channel.ts";
import { incidentOfNotice, resolutionOf } from "../ceo/ceo-incident-notices.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";
import { TERMINAL_RUN_STATES } from "../domain/run-state.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";

/**
 * #1441, #1442, #1445 — the one-off expiry of the outbox rows the old routes left behind, classified row by row as the
 * CEO ruled on 2026-12-08:
 *
 * - QUEUED_OWNER_MAIL: a `PEER_MESSAGE` still PENDING that was queued before 2026-12-01. Approved for expiry as a set.
 * - SENT_OWNER_MAIL: an owner or peer message SENT to its CTO and never settled. Expired only with proof it was received,
 *   row by row (CEO 2026-12-08: SENT alone is not proof): a Buzz event signed by the CTO the row was addressed to, in the
 *   message's room, replying to that exact event (`answeredEventOf`, the rule the live receipt path settles by), or a
 *   later event the operator names as superseding it (`superseded`). Every other row stays as it is.
 * - CEO_NOTICE: a `CEO_NOTIFICATION` still PENDING that was written before 2026-12-02. Expired only when its incident is
 *   resolved (`resolutionOf`) or a later notice with the same content was delivered over the Buzz route; the rest stay.
 *
 * Nothing is acknowledged, resent or deleted: an expired row keeps its body and history, `reason_code` says
 * `OUTBOX_EXPIRED`, and one audit record per batch names every row it expired and why.
 */

export const QUEUED_OWNER_MAIL_BEFORE = "2026-12-01T00:00:00.000Z";
export const CEO_NOTICE_BEFORE = "2026-12-02T00:00:00.000Z";
export const STALE_ROWS_EXPIRED = "OUTBOX_STALE_ROWS_EXPIRED";

export type StaleBatch = "QUEUED_OWNER_MAIL" | "SENT_OWNER_MAIL" | "CEO_NOTICE";

export interface StaleRow {
  messageId: string;
  batch: StaleBatch;
  status: "PENDING" | "SENT";
  roleKey: string;
  bindingGeneration: number;
  createdAt: string;
  verdict: "EXPIRE" | "KEEP";
  reason: string;
  /** What the verdict rests on: an event id, a resolving audit event, the delivered notice. */
  proof: Record<string, string | number | null> | null;
}

/**
 * A relay event as `buzz messages get` prints it: without its signature. The file is the operator's own read of the relay;
 * its id is checked against its fields, and a signature is verified when one is present.
 */
export interface BuzzEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

export interface StaleEvidence {
  /** Relay events read from the rooms the messages came from. */
  events: readonly BuzzEvent[];
  /** Message id -> id of the later event that superseded it, named by the operator. */
  superseded: ReadonlyMap<string, string>;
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
}

const COLUMNS = "message_id, kind, status, role_key, binding_generation, target_session_id, run_id, payload_json, created_at";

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

const EVENT_ID = /^[0-9a-f]{64}$/u;

/** The Buzz event an owner-mail row was admitted from: `buzz-message:<event id>:...` on its payload. */
const sourceEventId = (payloadJson: string): string | null => {
  const nonce = parse(payloadJson)?.["sourceNonce"];
  if (typeof nonce !== "string") return null;
  const id = nonce.split(":")[1] ?? "";
  return EVENT_ID.test(id) ? id : null;
};

const roomOf = (event: Pick<BuzzEvent, "tags">): string | null => {
  const rooms = event.tags.filter((tag) => tag[0] === "h").map((tag) => tag[1]);
  return rooms.length === 1 ? rooms[0] ?? null : null;
};

const verified = (event: BuzzEvent): boolean => {
  try {
    const fields = { pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags.map((tag) => [...tag]), content: event.content };
    if (getEventHash(fields) !== event.id) return false;
    return event.sig === undefined || verifyEvent({ ...fields, id: event.id, sig: event.sig });
  } catch {
    return false;
  }
};

const ownerMailRows = (db: Reads): { queued: OutboxRead[]; sent: OutboxRead[] } => {
  const queued = db.all<OutboxRead>(
    `SELECT ${COLUMNS} FROM outbox
      WHERE kind = 'PEER_MESSAGE' AND status = 'PENDING' AND created_at < ?
      ORDER BY created_at, message_id`,
    [QUEUED_OWNER_MAIL_BEFORE],
  );
  const sent = db.all<OutboxRead>(
    `SELECT ${COLUMNS} FROM outbox
      WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND status = 'SENT'
      ORDER BY created_at, message_id`,
  );
  return { queued, sent };
};

const classifySent = (db: Reads, read: OutboxRead, evidence: StaleEvidence, events: readonly BuzzEvent[]): StaleRow => {
  const sourceId = sourceEventId(read.payload_json);
  const stored = sourceId === null ? undefined : db.get<{ payload_json: string }>(
    `SELECT payload_json FROM buzz_events WHERE event_id = ?`, [sourceId]);
  const source = stored ? parse(stored.payload_json) as BuzzEvent | null : null;
  if (sourceId === null || source === null || !Array.isArray(source.tags) || typeof source.created_at !== "number") {
    return row(read, "SENT_OWNER_MAIL", "KEEP", "SOURCE_EVENT_NOT_RETAINED");
  }
  const room = roomOf(source);
  const named = evidence.superseded.get(read.message_id);
  if (named !== undefined) {
    const by = events.find((event) => event.id === named);
    if (by && roomOf(by) === room && by.created_at >= source.created_at && by.id !== sourceId) {
      return row(read, "SENT_OWNER_MAIL", "EXPIRE", "SUPERSEDED", { sourceEventId: sourceId, supersededBy: by.id });
    }
  }
  const cto = db.get<{ buzz_actor_id: string | null }>(
    `SELECT buzz_actor_id FROM sessions WHERE session_id = ?`, [read.target_session_id])?.buzz_actor_id ?? null;
  if (cto === null || !EVENT_ID.test(cto)) return row(read, "SENT_OWNER_MAIL", "KEEP", "NO_BOUND_CTO_IDENTITY");
  const answers = events.filter((event) => event.pubkey === cto && event.kind === 9 && roomOf(event) === room &&
    event.created_at >= source.created_at && event.id !== sourceId);
  const direct = answers.find((event) => answeredEventOf(event) === sourceId);
  if (direct) return row(read, "SENT_OWNER_MAIL", "EXPIRE", "ANSWERED_BY_REPLY", { sourceEventId: sourceId, answeredBy: direct.id });
  return row(read, "SENT_OWNER_MAIL", "KEEP", "NO_PROOF_OF_RECEIPT", { sourceEventId: sourceId });
};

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
    // A notice about a run that has ended, or about a CTO whose project is retired, asks the CEO to act on something
    // that can no longer be acted on. Kept, it stayed overdue for weeks and every watchdog tick ran a full doctor
    // pass for it (2026-12-12: 9 such notices from 2026-11-14..16).
    if (read.run_id !== null) {
      const run = db.get<{ state: string }>(`SELECT state FROM runs WHERE run_id = ?`, [read.run_id]);
      if (run && (TERMINAL_RUN_STATES as readonly string[]).includes(run.state)) {
        return row(read, "CEO_NOTICE", "EXPIRE", "RUN_ENDED", { runState: run.state });
      }
    }
    const roleKey = parse(read.payload_json)?.roleKey;
    const projectId = typeof roleKey === "string" && roleKey.startsWith("PRIMARY_CTO:") ? roleKey.slice("PRIMARY_CTO:".length) : null;
    if (projectId !== null) {
      const project = db.get<{ retired_at: string | null }>(`SELECT retired_at FROM projects WHERE project_id = ?`, [projectId]);
      if (project?.retired_at) return row(read, "CEO_NOTICE", "EXPIRE", "TARGET_PROJECT_RETIRED", { retiredAt: project.retired_at });
    }
    return row(read, "CEO_NOTICE", "KEEP", incident === null ? "UNDELIVERED" : "UNDELIVERED_OPEN_INCIDENT");
  });
};

/** Every candidate row with its verdict and reason, oldest first within its batch. Reads only. */
export const classifyStaleRows = (db: Reads, evidence: StaleEvidence): StaleRow[] => {
  const events = evidence.events.filter((event) => EVENT_ID.test(event.id) && verified(event));
  const { queued, sent } = ownerMailRows(db);
  return [
    ...queued.map((read) => row(read, "QUEUED_OWNER_MAIL", "EXPIRE", "QUEUED_BEFORE_2026_12_01_NEVER_HANDED_OVER")),
    ...sent.map((read) => classifySent(db, read, evidence, events)),
    ...ceoNoticeRows(db),
  ];
};

/**
 * How many leftover rows remain, whatever their verdict: what a daemon start reports and leaves alone. A SENT message
 * awaiting its CTO's reply is the ordinary state of a delivered one, so it is not counted.
 */
export const staleRowCount = (db: Reads): number => {
  const { queued } = ownerMailRows(db);
  const notices = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND status = 'PENDING' AND created_at < ?`,
    [CEO_NOTICE_BEFORE],
  )?.n ?? 0;
  return queued.length + notices;
};

/**
 * Expires the rows `classifyStaleRows` marks EXPIRE, in the caller's transaction: each through the outbox lifecycle
 * from the status it was classified in, so a row that moved since is left alone, and one audit record per batch.
 */
export const expireStaleRows = (db: Db, audit: AuditLog, rows: readonly StaleRow[]): StaleRow[] => {
  const expired: StaleRow[] = [];
  for (const batch of ["QUEUED_OWNER_MAIL", "SENT_OWNER_MAIL", "CEO_NOTICE"] as const) {
    const done: StaleRow[] = [];
    for (const stale of rows) {
      if (stale.batch !== batch || stale.verdict !== "EXPIRE") continue;
      const moved = transition(db, OUTBOX_LIFECYCLE, {
        from: [stale.status], to: "EXPIRED",
        set: "reason_code = ?, claim_token = NULL, claimed_at = NULL, retry_eligible = 0, next_attempt_at = NULL",
        setParams: [ReasonCode.OUTBOX_EXPIRED],
        where: "message_id = ?", params: [stale.messageId],
      });
      if (moved === 1) done.push(stale);
    }
    if (done.length === 0) continue;
    const recorded = audit.record({
      kind: STALE_ROWS_EXPIRED,
      reasonCode: ReasonCode.OUTBOX_EXPIRED,
      evidence: {
        batch,
        ruling: "CEO 2026-12-08",
        kept: rows.filter((stale) => stale.batch === batch && stale.verdict === "KEEP").length,
        expired: done.map((stale) => ({ messageId: stale.messageId, fromStatus: stale.status, reason: stale.reason, ...stale.proof })),
      },
    });
    if (!recorded.allowed) throw new Error(`the ${batch} expiry was not recorded: ${recorded.message}`);
    expired.push(...done);
  }
  return expired;
};

/**
 * Relay events from a file: one JSON array, or one event or array per line (pages of `buzz messages get`, appended).
 */
export const parseBuzzEvents = (text: string): BuzzEvent[] => {
  const values: unknown[] = [];
  const trimmed = text.trim();
  if (trimmed === "") return [];
  try {
    values.push(JSON.parse(trimmed));
  } catch {
    for (const line of trimmed.split("\n")) if (line.trim() !== "") values.push(JSON.parse(line));
  }
  const isEvent = (value: unknown): value is BuzzEvent => {
    const event = value as Partial<BuzzEvent> | null;
    return typeof event === "object" && event !== null && typeof event.id === "string" && typeof event.pubkey === "string" &&
      typeof event.created_at === "number" && typeof event.kind === "number" && Array.isArray(event.tags) &&
      typeof event.content === "string" && (event.sig === undefined || typeof event.sig === "string");
  };
  return values.flatMap((value) => (Array.isArray(value) ? value : [value])).filter(isEvent);
};
