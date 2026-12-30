/**
 * What a CTO conversation the role moved away from is told, and how its channel knows (docs/prd/FLOW_ENGINE_PRD.md §9.2).
 * From the moment the role moves, the old conversation's channel shows it nothing but this one notice: Claude Code wakes
 * the old model whenever one of its background jobs or subagents ends, so it is told once how to behave until it is gone.
 */

export interface RoleReads {
  get<T>(sql: string, params?: unknown[]): T | undefined;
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
export const movedAwayId = (conversation: string, next: string): string => `handover-moved:${conversation}:${next}`;

/**
 * Where a channel serving `conversation` stands: `holder` while the role's binding targets it (or targets no conversation),
 * `waiting` for a conversation that has not held the role yet (a new one before its claim), else the conversation the
 * role moved to.
 */
export const channelStanding = (db: RoleReads, roleKey: string, conversation: string): "holder" | "waiting" | { movedTo: string } => {
  const holder = roleConversation(db, roleKey);
  if (holder === null || holder.toLowerCase() === conversation.toLowerCase()) return "holder";
  const heldBefore = db.get(
    `SELECT 1 AS held FROM assignments a JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
      WHERE a.role_key = ? AND lower(tb.target_locator) = lower(?) LIMIT 1`,
    [roleKey, conversation],
  ) !== undefined;
  return heldBefore ? { movedTo: holder } : "waiting";
};
