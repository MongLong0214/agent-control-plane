/**
 * What a CTO conversation the role moved away from is told, and how its channel knows (docs/prd/FLOW_ENGINE_PRD.md §9.2).
 * From the moment the role moves, the old conversation's channel shows it nothing but this one notice: Claude Code wakes
 * the old model whenever one of its background jobs or subagents ends, so it is told once how to behave until it is gone.
 */

export interface RoleReads {
  get<T>(sql: string, params?: unknown[]): T | undefined;
  all<T>(sql: string, params?: unknown[]): T[];
}

/** The conversation the role's ACTIVE binding targets now, or null when the binding names none (a runtime that is not a conversation). */
export const roleConversation = (db: RoleReads, roleKey: string): string | null =>
  db.get<{ locator: string | null }>(
    `SELECT tb.target_locator AS locator FROM assignments a JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
      WHERE a.role_key = ? AND a.status = 'ACTIVE' LIMIT 1`,
    [roleKey],
  )?.locator ?? null;

/** The one message the old conversation is shown after the role moved to `next`. */
export const movedAwayText = (projectId: string, next: string): string =>
  `ACP handover: the ${projectId} CTO role has moved to a new conversation (${next}). This conversation no longer holds it: ` +
  "it is shown no more messages, steps or runs, and its acp-cto calls are refused. It stays open only so that the subagents " +
  "and background jobs it started can finish; ACP reads their results from this transcript and tells the new CTO. " +
  "From now on: when something of yours ends, end the turn without doing anything about it; start nothing new; answer only " +
  "questions of the new CTO, which reaches you with SendMessage. When the new CTO sends what it understood (goal, open work, " +
  "running jobs, promises to the owner), answer once with only what is missing or wrong.";

/** The notice's own id: one per old conversation and the conversation the role moved to. */
/** Whether a switch of the project has not finished: some conversation of it is still recorded as finishing. */
export const switchUnfinished = (db: RoleReads, projectId: string): boolean => {
  // A table this database does not have (older than v63) holds no switch.
  try { return db.all("SELECT 1 AS one FROM cto_handovers WHERE project_id = ? AND finished_at IS NULL LIMIT 1", [projectId]).length > 0; } catch { return false; }
};

/** One per conversation, whatever holds the role after it: a second switch in a row does not tell it again. */
export const movedAwayId = (conversation: string): string => `handover-moved:${conversation}`;

/**
 * Where a channel serving `conversation` stands, so that a message is never shown by two conversations and never lost:
 *
 * - No switch of the project under way (no unfinished `cto_handovers` row that has not moved, and none naming this
 *   conversation): an ordinary channel shows its messages as it always did, also when the holder's conversation cannot be
 *   read; only a conversation known to have held the role while another holds it now is told it moved (`movedTo`).
 * - During a switch: exactly one side shows. The old conversation until the role has moved, the new one from its claim on;
 *   when it cannot be told which (the holder is neither, or cannot be read), neither shows (`waiting`) and the message stays
 *   queued for whoever holds the role once it can be told again.
 */
export const channelStanding = (db: RoleReads, roleKey: string, projectId: string, conversation: string): "holder" | "waiting" | { movedTo: string } => {
  const me = conversation.toLowerCase();
  // A table this database does not have (older than v63) holds no switch.
  const all = <T>(sql: string, params: unknown[]): T[] | null => { try { return db.all<T>(sql, params); } catch { return null; } };
  const switches = (all<{ conversation: string; next_conversation: string; moved_at: string | null }>(
    "SELECT conversation, next_conversation, moved_at FROM cto_handovers WHERE project_id = ? AND finished_at IS NULL", [projectId]) ?? [])
    .filter((row) => row.moved_at === null || row.conversation.toLowerCase() === me || row.next_conversation.toLowerCase() === me);
  let holder: string | null;
  try { holder = roleConversation(db, roleKey)?.toLowerCase() ?? null; } catch { holder = null; }
  if (switches.length === 0) {
    if (holder === null || holder === me) return "holder";
    let heldBefore = false;
    try {
      heldBefore = db.get(`SELECT 1 AS held FROM actor_target_bindings tb JOIN assignments a ON a.actor_id = tb.target_actor_id
          WHERE a.role_key = ? AND lower(tb.target_locator) = lower(?) LIMIT 1`, [roleKey, conversation]) !== undefined;
    } catch { heldBefore = false; }
    return heldBefore ? { movedTo: holder } : "holder";
  }
  // A switch involves this project: only the conversation that holds the role now shows, and only when that is known.
  if (holder === me) return "holder";
  const wasOld = switches.some((row) => row.conversation.toLowerCase() === me);
  return holder !== null && wasOld ? { movedTo: holder } : "waiting";
};
