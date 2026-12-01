import { establishesRuntimeLoss, isRuntimeLossRevocationReason } from "../continuity/revocation-reasons.ts";
import { deadBindingRecoveredSql } from "../daemon/dead-binding-recovery.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";

/** May the CEO identity be delivered to now: bound, revoked only because its runtime was lost, or ended by a decision. */
export type CeoStanding = "active" | "runtime-lost" | "decision";

/**
 * The one record that says who the CEO is and whether it may be delivered to: the newest CEO assignment, whatever its
 * status, with the Buzz key its current runtime recorded and its standing. One statement, so a rotation cannot commit
 * between the identity and the standing. The daemon's ingress, its CEO notification route and every CTO channel read this
 * and nothing else, so they cannot name different keys.
 *
 * The current runtime is the assignment's actor's current session (a surviving runtime move changes it, not the
 * assignment), so a key that runtime records is the CEO's key at once. When it has none, the same CEO inherits the latest
 * recorded key without a new signed challenge (`inheritedFrom`): the key was recorded by this assignment's own runtime
 * before it moved, or every generation from the one that recorded it to the newest is present without a gap, held by the
 * same conversational actor, both ends attested as runtimes of the same Hermes target binding, and every generation in
 * between revoked for a runtime loss (`establishesRuntimeLoss`). A decision or capacity revoke, another actor, a missing
 * generation or a newer key ends the inheritance.
 */
export interface CeoRecord {
  readonly generation: number;
  readonly sessionId: string;
  /** The session the newest assignment's actor runs in now: the assignment's own unless its runtime moved. */
  readonly runtimeSessionId: string;
  readonly createdAt: string;
  /**
   * The key to name this CEO by: the current runtime's recorded key, else the latest key a CEO assignment's session did
   * record. An inherited key is delivered to (`standing` is `active`); any other borrowed key is named only so mail from it
   * can be held (`standing` is then `runtime-lost`) and is never delivered on that key's say-so.
   */
  readonly identity: string | null;
  /** Whether the current runtime recorded a Buzz key of its own. */
  readonly identityRecorded: boolean;
  /** The generation whose session recorded the inherited key, and the room it was bound in; null unless inherited. */
  readonly inheritedFrom: { readonly generation: number; readonly sessionId: string; readonly room: string | null } | null;
  readonly standing: CeoStanding;
  /** The first generation of the unbroken run, ending at the newest assignment, in which no other identity was bound. */
  readonly sameIdentitySince: number;
}

interface CeoGenerationRow {
  generation: number;
  sessionId: string;
  createdAt: string;
  status: string;
  reason: string | null;
  recovered: number;
  actorId: string;
  key: string | null;
  room: string | null;
  target: string | null;
  runtime: string;
  runtimeKey: string | null;
}

const present = (value: string | null): value is string => value !== null && value.length > 0;

/** Every generation from the keyed one to the newest, same actor, same attested target, only runtime losses between. */
const sameCeoReadoption = (rows: readonly CeoGenerationRow[], keyed: CeoGenerationRow, newest: CeoGenerationRow): boolean => {
  if (keyed === newest) return true;
  if (keyed.target === null || keyed.target !== newest.target) return false;
  const chain = rows.filter((row) => row.generation >= keyed.generation && row.generation <= newest.generation);
  return chain.length === newest.generation - keyed.generation + 1 &&
    chain.every((row, i) => row.generation === keyed.generation + i && row.actorId === newest.actorId) &&
    chain.slice(0, -1).every((row) => row.status === "REVOKED" && establishesRuntimeLoss(row.reason, row.recovered === 1));
};

export const readCeoRecord = (db: Pick<Db, "get">): CeoRecord | null => {
  const read = db.get<{ rows: string }>(
    `SELECT json_group_array(json_object(
              'generation', a.binding_generation, 'sessionId', a.session_id, 'createdAt', a.created_at,
              'status', a.status, 'reason', a.revoked_reason, 'recovered', ${deadBindingRecoveredSql("a")},
              'actorId', a.actor_id, 'key', s.buzz_actor_id, 'room', s.buzz_address,
              'runtime', COALESCE(c.current_session_id, a.session_id), 'runtimeKey', rs.buzz_actor_id,
              'target', (SELECT t.target_binding_id FROM actor_target_attestations t
                           JOIN actor_target_bindings b ON b.target_binding_id = t.target_binding_id
                          WHERE b.target_actor_id = a.actor_id AND t.assignment_id = a.assignment_id
                            AND t.binding_generation = a.binding_generation AND t.target_bind_receipt_json IS NOT NULL
                          LIMIT 1))) AS rows
       FROM assignments a LEFT JOIN sessions s ON s.session_id = a.session_id
       LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
       LEFT JOIN sessions rs ON rs.session_id = COALESCE(c.current_session_id, a.session_id)
      WHERE a.role_key = ?`,
    [roleKeyFor(Role.CEO)],
  );
  const rows = (JSON.parse(read?.rows ?? "[]") as CeoGenerationRow[]).sort((x, y) => x.generation - y.generation);
  const newest = rows.at(-1);
  if (newest === undefined) return null;
  // Only the newest assignment's runtime is current; an older one's actor pointer has moved on since.
  const recorded = present(newest.runtimeKey);
  const keyed = recorded ? null : [...rows].reverse().find((row) => present(row.key)) ?? null;
  const identity = recorded ? newest.runtimeKey : keyed?.key ?? null;
  const inherited = keyed !== null && newest.status === "ACTIVE" && sameCeoReadoption(rows, keyed, newest);
  const standing: CeoStanding = newest.status === "ACTIVE" ? (recorded || keyed === null || inherited ? "active" : "runtime-lost")
    : newest.status === "REVOKED" && isRuntimeLossRevocationReason(newest.reason, newest.recovered === 1) ? "runtime-lost"
    : "decision";
  // Another identity bound, or a generation that recorded none (unless it inherited from `keyed` on).
  const keyOf = (row: CeoGenerationRow): string | null => (row === newest && recorded ? newest.runtimeKey : row.key);
  const other = (row: CeoGenerationRow): boolean => {
    const key = keyOf(row);
    return present(key) ? key !== identity || !(recorded || inherited) : !(inherited && row.generation >= keyed!.generation);
  };
  const lastOther = rows.filter(other).at(-1)?.generation ?? 0;
  const room = inherited ? [...rows].reverse().find((row) => row.key === identity && present(row.room))?.room ?? null : null;
  return {
    generation: newest.generation, sessionId: newest.sessionId, runtimeSessionId: newest.runtime, createdAt: newest.createdAt,
    identity, identityRecorded: recorded,
    inheritedFrom: inherited ? { generation: keyed!.generation, sessionId: keyed!.sessionId, room } : null,
    standing, sameIdentitySince: lastOther + 1,
  };
};

/**
 * Where a CEO notification addressed to `sessionId` goes on Buzz: that session's own recorded room and key, or, for the
 * current runtime of the newest CEO assignment with none of its own, the inherited key in the room it was bound in.
 */
export const ceoNotificationBuzzDestination = (
  db: Pick<Db, "get">,
  sessionId: string,
): { readonly room: string; readonly recipient: string } | null => {
  const own = db.get<{ buzz_address: string | null; buzz_actor_id: string | null }>(
    "SELECT buzz_address, buzz_actor_id FROM sessions WHERE session_id = ?", [sessionId]);
  if (own === undefined) return null;
  if (present(own.buzz_actor_id)) return present(own.buzz_address) ? { room: own.buzz_address, recipient: own.buzz_actor_id } : null;
  const inherited = inheritedCeoBuzzHolder(db);
  return inherited?.sessionId === sessionId ? { room: inherited.room, recipient: inherited.recipient } : null;
};

/** The current CEO runtime when it inherits a key and has none of its own, with that key and its room. */
export const inheritedCeoBuzzHolder = (
  db: Pick<Db, "get">,
): { readonly sessionId: string; readonly room: string; readonly recipient: string } | null => {
  const record = readCeoRecord(db);
  const room = record?.inheritedFrom?.room ?? null;
  if (record?.standing !== "active" || room === null || record.identity === null) return null;
  return { sessionId: record.runtimeSessionId, room, recipient: record.identity };
};
