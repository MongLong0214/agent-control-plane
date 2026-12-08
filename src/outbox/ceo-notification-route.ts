/**
 * The CEO notification history the Buzz route still reads. The canonical notice route (acp-daemon-notice/v1) that wrote
 * most of it is removed: it never delivered a notice (every attempt was refused UNSUPPORTED), so nothing new is written
 * here, and the records it left keep the rows they name off the Buzz route unless granted.
 */

/** A route grant names the exact current holder; it is never inferred from a configuration flag. */
export const ceoBuzzGrantSql = (alias: "o" | "outbox"): string => `EXISTS (
  SELECT 1 FROM audit_events ceo_route WHERE ceo_route.kind = 'CEO_NOTIFICATION_BUZZ_ROUTE'
    AND json_extract(ceo_route.evidence_json, '$.messageId') = ${alias}.message_id
    AND json_extract(ceo_route.evidence_json, '$.targetSessionId') = ${alias}.target_session_id
    AND json_extract(ceo_route.evidence_json, '$.bindingGeneration') = ${alias}.binding_generation
)`;

/**
 * Backlog: a CEO notification recorded withheld because the CEO was a Hermes runtime with its canonical transport detached
 * and no Buzz route (CEO_NOTIFICATION_ROUTE_UNAVAILABLE, reason CANONICAL_TRANSPORT_NOT_ATTACHED, any target) was queued
 * while the CEO was unreachable. Nothing automatic touches it again: not the Buzz sweep, not the canonical transport, not
 * a withdrawal or a settlement. It stays PENDING with its body and history for the CEO's triage. A notice withheld for
 * another reason (a non-Hermes CEO with no Buzz route, a canonical refusal handed to Buzz) still resumes when its route
 * returns, as ACP-R1-03 and ACP-R2-01 have it.
 */
export const ceoNoticeBacklogSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM audit_events ceo_backlog WHERE ceo_backlog.kind = 'CEO_NOTIFICATION_ROUTE_UNAVAILABLE'
             AND json_extract(ceo_backlog.evidence_json, '$.messageId') = ${alias}.message_id
             AND json_extract(ceo_backlog.evidence_json, '$.reason') = 'CANONICAL_TRANSPORT_NOT_ATTACHED')`;
