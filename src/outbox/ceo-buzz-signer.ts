import { decode } from "nostr-tools/nip19";
import { getPublicKey } from "nostr-tools/pure";
import type { Db } from "../db/database.ts";
import { ceoNotificationBuzzDestination } from "../session/ceo-buzz-identity.ts";

/** Decode only the daemon credential formats supported by Buzz; never change the sending bytes. */
export const daemonBuzzSigner = (credential: string | undefined): string | null => {
  if (!credential) return null;
  try {
    const text = credential.trim();
    if (/^[a-f0-9]{64}$/i.test(text)) return getPublicKey(Buffer.from(text, "hex"));
    const decoded = decode(text);
    return decoded.type === "nsec" ? getPublicKey(decoded.data) : null;
  } catch { return null; }
};

/** The relay refused the send because the daemon's signer is not a member of the room. */
export const isBuzzSignerRefusal = (message: string): boolean => {
  const prefix = "buzz send failed: ";
  if (!message.startsWith(prefix)) return false;
  try {
    const body = JSON.parse(message.slice(prefix.length));
    return body?.error === "mention_policy" && body?.message === "signer not registered for channel";
  } catch { return false; }
};

/** Only this explicit recipient refusal is limited to the receiving destination. */
export const isBuzzRecipientRefusal = (message: string): boolean => {
  const prefix = "buzz send failed: ";
  if (!message.startsWith(prefix)) return false;
  try {
    const body = JSON.parse(message.slice(prefix.length));
    return body?.error === "mention_policy" && body?.message === "recipient not registered for channel";
  } catch { return false; }
};

/** Read-only authority for the one systemic membership target. No notification/caller room input. */
export interface CanonicalCeoBuzzRoute {
  assignmentId: string; bindingGeneration: number; actorId: string; sessionId: string;
  incarnation: string; targetBindingId: string; roomId: string; recipient: string;
}
export const currentCanonicalCeoBuzzRoute = (db: Pick<Db, "all">): CanonicalCeoBuzzRoute | null => {
  // The room and key are the CEO notification route's (`ceoNotificationBuzzDestination`): the session's own, or the key
  // the CEO's actor recorded last. Callers hand only `all` (the host provisioner reads the daemon's database that way).
  const reads = { get: <T>(sql: string, params?: unknown[]): T | undefined => db.all<T>(sql, params)[0] };
  const rows = db.all<CanonicalCeoBuzzRoute>(`SELECT DISTINCT a.assignment_id AS assignmentId,
    a.binding_generation AS bindingGeneration, c.actor_id AS actorId, c.current_session_id AS sessionId,
    c.current_session_incarnation AS incarnation, b.target_binding_id AS targetBindingId,
    s.buzz_address AS roomId, s.buzz_actor_id AS recipient
    FROM assignments a JOIN conversational_actors c ON c.actor_id = a.actor_id
    JOIN sessions s ON s.session_id = c.current_session_id AND s.incarnation = c.current_session_incarnation
    JOIN actor_target_bindings b ON b.target_actor_id = c.actor_id AND b.executor_kind = 'hermes'
    JOIN actor_target_attestations t ON t.target_binding_id = b.target_binding_id
      AND t.assignment_id = a.assignment_id AND t.binding_generation = a.binding_generation
      AND t.executor_session_id = c.current_session_id AND t.executor_session_incarnation = c.current_session_incarnation
    WHERE a.role_key = 'CEO' AND a.role = 'CEO' AND a.status = 'ACTIVE' AND s.lifecycle IN ('READY','DRAINING')
      AND t.target_bind_receipt_json IS NOT NULL AND t.target_bind_executor_runtime_identity IS NOT NULL`)
    .flatMap((row) => {
      const destination = ceoNotificationBuzzDestination(reads, row.sessionId);
      return destination ? [{ ...row, roomId: destination.room, recipient: destination.recipient }] : [];
    });
  return rows.length === 1 ? rows[0]! : null;
};
