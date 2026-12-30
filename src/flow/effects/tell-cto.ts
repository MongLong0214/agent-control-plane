import type { Db } from "../../db/database.ts";
import type { Outbox } from "../../outbox/outbox.ts";
import { queueCtoNotice } from "../cto-notice.ts";
import type { EngineEffect } from "../ledger.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";

/**
 * `tell_cto`: the opinions of a passed review, to the project's CTO once, as a `CTO_NOTICE` that asks for nothing. Its key names
 * the review step and the holder, so a second try for the same holder queues nothing more; with nobody holding the role it waits.
 */
export const tellCtoHandler = ({ db, outbox }: { db: Pick<Db, "get">; outbox: Pick<Outbox, "enqueue"> }): EffectHandler => ({
  async run(effect: EngineEffect): Promise<EffectOutcome> {
    const project = String(effect.input["project"] ?? effect.projectId);
    const text = [
      `[review ${effect.stepId}] w${effect.itemId}'s review passed. Its opinions, for you to weigh; nothing waits on them:`,
      String(effect.input["text"] ?? ""),
    ].join("\n");
    const queued = queueCtoNotice(db, outbox, project, (holder) => `work-opinions:${effect.stepId}:${holder.generation}:${holder.sessionId}`, { text });
    if (queued === null) return { wait: {} };
    return queued ? { settle: { kept: { told: true } } } : { fail: `the opinions of ${effect.stepId} could not be queued for the CTO` };
  },
});
