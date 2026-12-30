import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { currentHolder, type RoleHolder } from "./step-delivery.ts";

/**
 * A `CTO_NOTICE` for the project's CTO's current session: information that asks for nothing and names no step. `key` is made
 * with the holder, so the same notice for the same holder is one row. Null when nobody holds the role: the next holder is told.
 * The outbox withdraws one about pull requests (`pulls`) once each has an item.
 */
export const queueCtoNotice = (
  db: Pick<Db, "get">,
  outbox: Pick<Outbox, "enqueue">,
  projectId: string,
  key: (holder: RoleHolder) => string,
  payload: { text: string; pulls?: { repository: string; number: number }[]; [more: string]: unknown },
): boolean | null => {
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const holder = currentHolder(db, roleKey);
  if (holder === null) return null;
  const notice = key(holder);
  return outbox.enqueue({
    idempotencyKey: notice,
    roleKey,
    bindingGeneration: holder.generation,
    targetSessionId: holder.sessionId,
    runId: null,
    kind: MessageKind.CTO_NOTICE,
    payload: { ...payload, notice, project: projectId, pulls: payload.pulls ?? [] },
  }).allowed;
};
