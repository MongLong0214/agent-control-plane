import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";

/** What a withdrawn row carries as its reason; the row's body and history stay. */
export const OLD_RUN_ROW_WITHDRAWN = "OLD_RUN_ROW_WITHDRAWN";

/**
 * The old run system queued its work in the outbox under a run (`run_id`); the flow engine never does. No run moves any
 * more, so a row of it still waiting (PENDING, IN_FLIGHT, or SENT and never answered) would only ever reach a CTO or the
 * CEO as stale work. Each is withdrawn once, at the daemon's start: REJECTED with this reason, in one transaction with
 * its audit record. Idempotent: a second start finds none.
 */
export const withdrawOldRunRows = (db: Db, audit: Pick<AuditLog, "record">): string[] =>
  db.tx(() => {
    const ids = db.all<{ message_id: string }>(
      `SELECT message_id FROM outbox WHERE run_id IS NOT NULL AND status IN ('PENDING', 'IN_FLIGHT', 'SENT') ORDER BY created_at, message_id`,
    ).map((row) => row.message_id);
    if (ids.length === 0) return ids;
    transition(db, OUTBOX_LIFECYCLE, {
      from: ["PENDING", "IN_FLIGHT", "SENT"], to: "REJECTED",
      set: "reason_code = ?", setParams: [OLD_RUN_ROW_WITHDRAWN],
      where: "run_id IS NOT NULL", params: [],
    });
    audit.record({ kind: OLD_RUN_ROW_WITHDRAWN, evidence: { count: ids.length, messageIds: ids.slice(0, 200) } });
    return ids;
  });
