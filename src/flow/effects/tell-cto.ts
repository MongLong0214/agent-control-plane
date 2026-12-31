import type { Db } from "../../db/database.ts";
import type { Outbox } from "../../outbox/outbox.ts";
import { OFF_BOOK_NOTICE } from "../board-canvas.ts";
import { queueCtoNotice } from "../cto-notice.ts";
import type { EngineEffect } from "../ledger.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";

/**
 * `tell_cto`: the opinions of a passed review, to the project's CTO once, as a `CTO_NOTICE` that asks for nothing. Its key names
 * the review step and the holder, so a second try for the same holder queues nothing more; with nobody holding the role it waits.
 * `tell_pr`: a pull request that names an item it cannot be linked to, its one line to each CTO it names (`projects`), as a
 * notice of work off the book, so the board does not tell of that pull request again.
 */
export const tellCtoHandler = ({ db, outbox }: { db: Pick<Db, "get">; outbox: Pick<Outbox, "enqueue"> }): EffectHandler => ({
  async run(effect: EngineEffect): Promise<EffectOutcome> {
    if (effect.kind === "tell_pr") {
      const pulls = [{ repository: String(effect.input["repository"]), number: Number(effect.input["pr"]) }];
      const projects = (effect.input["projects"] as string[] | undefined) ?? [effect.projectId];
      const queued = projects.map((project) => queueCtoNotice(db, outbox, project, (holder) =>
        `${OFF_BOOK_NOTICE}named:${effect.id}:${project}:${holder.generation}:${holder.sessionId}`, { text: String(effect.input["text"] ?? ""), pulls }));
      if (queued.includes(false)) return { fail: `the notice of ${pulls[0]!.repository}#${pulls[0]!.number} could not be queued for a CTO` };
      return queued.includes(null) ? { wait: {} } : { settle: { kept: { told: true } } };
    }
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
