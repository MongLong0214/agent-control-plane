/**
 * Backlog: a CEO notification recorded withheld with reason CANONICAL_TRANSPORT_NOT_ATTACHED (CEO_NOTIFICATION_ROUTE_UNAVAILABLE,
 * any target). The removed canonical notice route wrote that reason for a Hermes CEO with no Buzz route; nothing writes it
 * now. Nothing automatic touches such a row again: not the Buzz sweep, not a withdrawal or a settlement. It stays PENDING
 * with its body and history until the operator's repair `withdraw_backlog_ceo_notice` settles it, one message at a time
 * and only once its run has ended; that is the only thing that settles the backlog. A notice withheld as NO_BUZZ_ROUTE
 * still resumes when its route returns (ACP-R1-03, ACP-R2-01).
 *
 * A backlog notice that names an incident (class, `ceo-incident:` correlation and episode) is not backlog (CEO ruling,
 * #1442): its incident decides it, as for any other notice. It is withdrawn if the incident was resolved, and delivered
 * over the Buzz route if it is still open. A backlog notice that names no incident stays as it is.
 */
export const ceoNoticeBacklogSql = (alias: string): string =>
  `(EXISTS (SELECT 1 FROM audit_events ceo_backlog WHERE ceo_backlog.kind = 'CEO_NOTIFICATION_ROUTE_UNAVAILABLE'
              AND json_extract(ceo_backlog.evidence_json, '$.messageId') = ${alias}.message_id
              AND json_extract(ceo_backlog.evidence_json, '$.reason') = 'CANONICAL_TRANSPORT_NOT_ATTACHED')
    AND NOT (json_type(${alias}.payload_json, '$.incidentClass') = 'text'
             AND json_extract(${alias}.payload_json, '$.correlation') LIKE 'ceo-incident:%'
             AND json_type(${alias}.payload_json, '$.episode') = 'text'))`;
