import { isRuntimeLossRevocationReason } from "../continuity/continuity-kernel.ts";
import { deadBindingRecoveredSql } from "../daemon/dead-binding-recovery.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";

/** The live CEO identity, falling back to the latest identified CEO binding's session. */
export const resolveCeoBuzzIdentity = (db: Pick<Db, "get">, sessionId: string): string | null => {
  const live = db.get<{ buzz_actor_id: string | null }>(
    `SELECT buzz_actor_id FROM sessions WHERE session_id = ? AND lifecycle IN ('READY','DRAINING')`,
    [sessionId],
  );
  return live?.buzz_actor_id ?? db.get<{ buzz_actor_id: string }>(
    `SELECT s.buzz_actor_id FROM assignments a JOIN sessions s ON s.session_id = a.session_id
      WHERE a.role_key = ? AND s.buzz_actor_id IS NOT NULL
      ORDER BY a.binding_generation DESC LIMIT 1`,
    [roleKeyFor(Role.CEO)],
  )?.buzz_actor_id ?? null;
};

/** May the CEO identity be delivered to now: bound, revoked only because its runtime was lost, or ended by a decision. */
export type CeoStanding = "active" | "runtime-lost" | "decision";

/**
 * The one record that says who the CEO is and whether it may be delivered to: the newest CEO assignment, whatever its
 * status, with the Buzz identity of its own session (else the latest identified CEO assignment's, `resolveCeoBuzzIdentity`'s
 * rule) and its standing. One statement, so a rotation cannot commit between the identity and the standing. The daemon's
 * ingress and every CTO channel read this and nothing else, so they cannot name different keys.
 */
export interface CeoRecord {
  readonly generation: number;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly identity: string | null;
  readonly standing: CeoStanding;
  /** The first generation of the unbroken run, ending at the newest assignment, in which no other identity was bound. */
  readonly sameIdentitySince: number;
}

export const readCeoRecord = (db: Pick<Db, "get">): CeoRecord | null => {
  const row = db.get<{ binding_generation: number; session_id: string; created_at: string; status: string;
    revoked_reason: string | null; recovered: number; identity: string | null; last_other: number }>(
    `SELECT t.*, (SELECT COALESCE(MAX(a3.binding_generation), 0) FROM assignments a3
                    JOIN sessions s3 ON s3.session_id = a3.session_id
                   WHERE a3.role_key = t.role_key AND s3.buzz_actor_id IS NOT NULL
                     AND (t.identity IS NULL OR s3.buzz_actor_id <> t.identity)) AS last_other
       FROM (SELECT a.role_key, a.binding_generation, a.session_id, a.created_at, a.status, a.revoked_reason,
                    ${deadBindingRecoveredSql("a")} AS recovered,
                    COALESCE(
                      (SELECT s.buzz_actor_id FROM sessions s WHERE s.session_id = a.session_id AND s.lifecycle IN ('READY','DRAINING')),
                      (SELECT s2.buzz_actor_id FROM assignments a2 JOIN sessions s2 ON s2.session_id = a2.session_id
                        WHERE a2.role_key = a.role_key AND s2.buzz_actor_id IS NOT NULL
                        ORDER BY a2.binding_generation DESC LIMIT 1)) AS identity
               FROM assignments a WHERE a.role_key = ? ORDER BY a.binding_generation DESC LIMIT 1) t`,
    [roleKeyFor(Role.CEO)],
  );
  if (row === undefined) return null;
  const standing: CeoStanding = row.status === "ACTIVE" ? "active"
    : row.status === "REVOKED" && isRuntimeLossRevocationReason(row.revoked_reason, row.recovered === 1) ? "runtime-lost"
    : "decision";
  return { generation: row.binding_generation, sessionId: row.session_id, createdAt: row.created_at, identity: row.identity,
    standing, sameIdentitySince: row.last_other + 1 };
};
