import { isRuntimeLossRevocationReason } from "../continuity/revocation-reasons.ts";
import { deadBindingRecoveredSql } from "../daemon/dead-binding-recovery.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";

/** May the CEO identity be delivered to now: bound, revoked only because its runtime was lost, or ended by a decision. */
export type CeoStanding = "active" | "runtime-lost" | "decision";

/**
 * The one record that says who the CEO is and whether it may be delivered to: the newest CEO assignment, whatever its
 * status, with its Buzz key and its standing. One statement, so a rotation cannot commit between the identity and the
 * standing. The daemon's ingress, its CEO notification route and every CTO channel read this and nothing else, so they
 * cannot name different keys.
 *
 * The key is the one the CEO's current runtime recorded (the assignment's actor's current session: a surviving move
 * changes it, not the assignment). When that runtime recorded none, it is the newest key recorded on any runtime the same
 * conversational actor ran a CEO generation on: an assignment's session, or one a surviving move put it on
 * (BINDING_RUNTIME_MOVED). So a key recorded later always wins and is never shadowed by an older one, and no further proof
 * is asked of it (owner ruling 2026-12-01, a one-person local deployment). A key only another actor recorded is named
 * only so mail from it can be held (`runtime-lost`), as before. An ACTIVE binding is otherwise `active`; a binding revoked
 * by a decision is `decision` (no CEO), and one revoked only because its runtime was lost is `runtime-lost`.
 */
export interface CeoRecord {
  readonly generation: number;
  readonly sessionId: string;
  /** The session the newest assignment's actor runs in now: the assignment's own unless its runtime moved. */
  readonly runtimeSessionId: string;
  readonly createdAt: string;
  /**
   * The key to name this CEO by: the current runtime's recorded key, else the newest one a runtime of the same actor
   * recorded, else the newest one any CEO runtime recorded, named only to hold mail from it (`runtime-lost`).
   */
  readonly identity: string | null;
  /** Whether the current runtime recorded a Buzz key of its own. */
  readonly identityRecorded: boolean;
  /** Where a same-actor identity the current runtime did not record was recorded, and its room; null otherwise. */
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
  bound: number | null;
  runtime: string;
  runtimeKey: string | null;
}

/**
 * A runtime a CEO generation ran on: the assignment's own session, then each one a surviving move put it on, with the
 * SESSION_BUZZ_ACTOR_BOUND event that first recorded its key (`bound`; null for a key recorded without one).
 */
interface CeoRuntime {
  generation: number;
  order: number;
  sessionId: string;
  key: string | null;
  room: string | null;
  bound: number | null;
}

/** The first SESSION_BUZZ_ACTOR_BOUND event of a session: when its key was recorded. Re-presenting it is not a new one. */
const keyBoundSql = (sessionExpr: string): string =>
  `(SELECT MIN(kb.event_id) FROM audit_events kb WHERE kb.kind = 'SESSION_BUZZ_ACTOR_BOUND' AND kb.session_id = ${sessionExpr})`;

/** Registration order: when the key was recorded, then the generation and move order for a key recorded without a record. */
const byRegistration = (x: CeoRuntime, y: CeoRuntime): number =>
  (x.bound ?? 0) - (y.bound ?? 0) || x.generation - y.generation || x.order - y.order;

const present = (value: string | null): value is string => value !== null && value.length > 0;

export const readCeoRecord = (db: Pick<Db, "get">): CeoRecord | null => {
  const role = roleKeyFor(Role.CEO);
  const read = db.get<{ rows: string; moves: string }>(
    `SELECT (SELECT json_group_array(json_object(
              'generation', a.binding_generation, 'sessionId', a.session_id, 'createdAt', a.created_at,
              'status', a.status, 'reason', a.revoked_reason, 'recovered', ${deadBindingRecoveredSql("a")},
              'actorId', a.actor_id, 'key', s.buzz_actor_id, 'room', s.buzz_address, 'bound', ${keyBoundSql("a.session_id")},
              'runtime', COALESCE(c.current_session_id, a.session_id), 'runtimeKey', rs.buzz_actor_id))
       FROM assignments a LEFT JOIN sessions s ON s.session_id = a.session_id
       LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
       LEFT JOIN sessions rs ON rs.session_id = COALESCE(c.current_session_id, a.session_id)
      WHERE a.role_key = ?) AS rows,
            (SELECT json_group_array(json_object(
              'generation', json_extract(e.evidence_json, '$.generation'), 'order', e.event_id,
              'sessionId', e.session_id, 'key', ms.buzz_actor_id, 'room', ms.buzz_address, 'bound', ${keyBoundSql("e.session_id")}))
       FROM audit_events e LEFT JOIN sessions ms ON ms.session_id = e.session_id
      WHERE e.kind = 'BINDING_RUNTIME_MOVED' AND e.role_key = ?) AS moves`,
    [role, role],
  );
  const rows = (JSON.parse(read?.rows ?? "[]") as CeoGenerationRow[]).sort((x, y) => x.generation - y.generation);
  const newest = rows.at(-1);
  if (newest === undefined) return null;
  // Ordered by when each key was recorded, so the newest registration wins wherever the runtime sits in the history.
  const runtimes: CeoRuntime[] = [
    ...rows.map((row) => ({ generation: row.generation, order: 0, sessionId: row.sessionId, key: row.key, room: row.room, bound: row.bound })),
    ...(JSON.parse(read?.moves ?? "[]") as CeoRuntime[]),
  ].sort(byRegistration);
  // Only the newest assignment's runtime is current; an older one's actor pointer has moved on since.
  const recorded = present(newest.runtimeKey);
  const actorOf = new Map(rows.map((row) => [row.generation, row.actorId]));
  const newestKey = (sameActor: boolean): CeoRuntime | null => [...runtimes].reverse().find((runtime) =>
    present(runtime.key) && (!sameActor || actorOf.get(runtime.generation) === newest.actorId)) ?? null;
  const keyed = recorded ? null : newestKey(true);
  const held = recorded || keyed !== null ? null : newestKey(false);
  const identity = recorded ? newest.runtimeKey : (keyed ?? held)?.key ?? null;
  const standing: CeoStanding = newest.status === "ACTIVE" ? (held === null ? "active" : "runtime-lost")
    : newest.status === "REVOKED" && isRuntimeLossRevocationReason(newest.reason, newest.recovered === 1) ? "runtime-lost"
    : "decision";
  // A generation's key is the newest one its runtimes recorded; one that recorded none after the identity was recorded
  // named it too. Another identity, or a generation with none before it, ends the run of the same identity.
  const since = recorded ? newest.generation : keyed?.generation ?? Number.POSITIVE_INFINITY;
  const keyOf = (row: CeoGenerationRow): string | null => row === newest && recorded ? newest.runtimeKey
    : [...runtimes].reverse().find((runtime) => runtime.generation === row.generation && present(runtime.key))?.key ?? null;
  const other = (row: CeoGenerationRow): boolean => {
    const key = keyOf(row);
    return present(key) ? key !== identity : row.generation < since;
  };
  const lastOther = rows.filter(other).at(-1)?.generation ?? 0;
  const room = keyed === null ? null : present(keyed.room) ? keyed.room
    : [...runtimes].reverse().find((runtime) => runtime.key === identity && present(runtime.room))?.room ?? null;
  return {
    generation: newest.generation, sessionId: newest.sessionId, runtimeSessionId: newest.runtime, createdAt: newest.createdAt,
    identity, identityRecorded: recorded,
    inheritedFrom: keyed === null ? null : { generation: keyed.generation, sessionId: keyed.sessionId, room },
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
