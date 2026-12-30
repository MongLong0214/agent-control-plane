import { afterAll, describe, expect, it } from "vitest";

import { renderStepBrief } from "../../src/flow/brief.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * What a builder is told about earlier rounds (packet T, "Build"): each round with how it ended, the failed checks by name, the
 * same checks failing twice in a row said, and which round this is, at `build` and at `sync`; nothing for a first round.
 */

const tried = (w: FlowWorld, id: number): readonly string[] => {
  const step = w.ledger.openSteps().find((one) => one.itemId === id)!;
  return w.delivery.briefOf(step)!.input.tried;
};

/** An item at build, its first round open. */
const firstRound = async (w: FlowWorld) => w.atBuild();

/** The open build or sync round handed to ci, and ci failing with `failed` (as the reader names them), or passing. */
const round = (w: FlowWorld, id: number, ci: { failed?: string[]; pass?: true }, set: Record<string, unknown> = {}): void => {
  const open = w.item(id).open!;
  value(w.ledger.done(open.id, "ok", { set: { ...(w.item(id).pr === null ? { pr: 7 } : {}), ...set } }));
  value(w.ledger.observePr(id, ci.pass
    ? { pr: 7, head: `h${open.id}`, draft: false, verdict: "pass" }
    : { pr: 7, head: `h${open.id}`, draft: false, verdict: "fail", log: "log", ...(ci.failed === undefined ? {} : { failed: ci.failed }) }));
};

describe("tried, at build", () => {
  it("is nothing on the first round, so its brief is as short as before", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    expect(tried(w, item.id)).toEqual([]);
  });

  it("says each round ended with the checks that failed, names the round, and says when the same checks failed twice", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    round(w, item.id, { failed: ["vitest"] });
    expect(tried(w, item.id)).toEqual(["w1.2 build: ok → ci failed: vitest", "round 2 of 3; after it the item goes to plan"]);
    round(w, item.id, { failed: ["vitest"] });
    expect(tried(w, item.id)).toEqual([
      "w1.2 build: ok → ci failed: vitest",
      "w1.4 build: ok → ci failed: vitest; the same checks failed as in the round before",
      "round 3 of 3; after it the item goes to plan",
    ]);
    const step = w.ledger.openSteps().find((one) => one.itemId === item.id)!;
    expect(renderStepBrief(w.delivery.briefOf(step)!.input)).toContain(
      "tried\n- w1.2 build: ok → ci failed: vitest\n- w1.4 build: ok → ci failed: vitest; the same checks failed as in the round before\n- round 3 of 3; after it the item goes to plan",
    );
  });

  it("does not say the same when different checks failed", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    round(w, item.id, { failed: ["vitest"] });
    round(w, item.id, { failed: ["lint", "typecheck"] });
    expect(tried(w, item.id)).toEqual(["w1.2 build: ok → ci failed: vitest", "w1.4 build: ok → ci failed: lint, typecheck", "round 3 of 3; after it the item goes to plan"]);
  });

  it("says a review that sent the round back, and what it found", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    round(w, item.id, { pass: true }, { risk: "high" });
    const review = w.item(item.id).open!;
    expect(review.node).toBe("review");
    value(w.ledger.startEffect(w.db.get<{ id: number }>("SELECT id FROM work_effects WHERE kind = 'review'")!.id));
    value(w.ledger.settleEffect(w.db.get<{ id: number }>("SELECT id FROM work_effects WHERE kind = 'review'")!.id, {
      result: { outcome: "fail", note: "2 failed, 1 opinions", head: `hw1.2`, set: { findings: "1. it breaks" } },
    }));
    expect(tried(w, item.id)).toEqual(["w1.2 build: ok → ci passed → review: 2 failed, 1 opinions", "round 2 of 3; after it the item goes to plan"]);
  });

  it("says a round from before the names were kept failed, and claims no sameness with it", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    round(w, item.id, {});
    round(w, item.id, { failed: ["vitest"] });
    expect(tried(w, item.id)).toEqual(["w1.2 build: ok → ci failed", "w1.4 build: ok → ci failed: vitest", "round 3 of 3; after it the item goes to plan"]);
  });

  it("keeps the names the pull request reader read off GitHub", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 7 } }));
    w.pull(7, { body: `w${item.id}`, checks: [job("vitest", "FAILURE"), job("lint", "SUCCESS")] });
    await w.pass();
    expect(w.item(item.id).open?.node).toBe("build");
    expect(tried(w, item.id)[0]).toBe("w1.2 build: ok → ci failed: vitest");
  });
});

describe("tried, at sync", () => {
  it("is given to sync too, with the conflict that sent it there", async () => {
    const w = await flowWorld();
    const item = await firstRound(w);
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 7 } }));
    value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "conflict" }));
    expect(w.item(item.id).open?.node).toBe("sync");
    const step = w.ledger.openSteps().find((one) => one.itemId === item.id)!;
    expect(w.delivery.briefOf(step)!.input.declared.maybe).toContain("tried");
    expect(tried(w, item.id)).toEqual(["w1.2 build: ok → conflict", "round 1 of 3; after it the item goes to ceo"]);
  });
});
