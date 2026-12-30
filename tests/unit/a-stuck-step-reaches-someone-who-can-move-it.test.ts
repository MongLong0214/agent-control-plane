import { afterAll, describe, expect, it } from "vitest";

import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { OwnerNotices } from "../../src/flow/owner-notices.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { HOUR, MINUTE, flowWorld, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The tail of a quiet step (review of #1648): a problem is an answer and reaches the CEO at once; a CEO told who does
 * nothing, a role nobody holds and a missing CEO all end with the owner told once; a holder whose process is proven gone
 * is not waited for. A clock that ticks every ten minutes, what is sent shown at once unless said otherwise.
 */

const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
const CEO = roleKeyFor(Role.CEO);

const run = (w: FlowWorld, hours: number, on: { show?: (role: "cto" | "ceo") => boolean; tick?: (h: number) => void; restart?: boolean } = {}): string[] => {
  const log: string[] = [];
  for (let m = 10; m <= hours * 60; m += 10) {
    w.clock.advance(10 * MINUTE);
    on.tick?.(m / 60);
    // A restart before every tick: what was asked and told is read back, nothing is kept in memory.
    const pass = (on.restart === true ? w.make().stall : w.stall).pass();
    const at = (m / 60).toFixed(1);
    if (pass.asked.length > 0) log.push(`${at}h CTO asked`);
    if (pass.ceo.length > 0) log.push(`${at}h CEO told`);
    if (pass.owner.length > 0) log.push(`${at}h owner told`);
    for (const row of [...w.rows("work-ask"), ...w.rows("work-problem")]) {
      if (row.status === "PENDING" && (on.show?.(row.kind === "CEO_NOTIFICATION" ? "ceo" : "cto") ?? true)) w.show(row.message_id);
    }
  }
  return log;
};

const effects = (w: FlowWorld) => w.db.all<{ kind: string; input_json: string }>("SELECT kind, input_json FROM work_effects ORDER BY id")
  .map((row) => ({ kind: row.kind, input: JSON.parse(row.input_json) as Record<string, unknown> }));

describe("a problem is an answer", () => {
  it("tells the CEO its words at once, one message per problem, and counts as news for the question", async () => {
    const w = await flowWorld();
    const item = w.add();
    const step = `w${item.id}.1`;
    const problems: Record<string, string> = { "1.3": "no access to the server", "2.0": "the server answers 403" };
    const log = run(w, 5, { tick: (h) => {
      const text = problems[h.toFixed(1)];
      if (text !== undefined) value(w.service.handle("work.problem", { step, text }));
    } });
    expect(log).toEqual(["1.0h CTO asked", "1.3h CEO told", "2.0h CEO told", "3.0h CTO asked", "4.0h CEO told"]);
    const told = w.rows("work-problem:");
    expect(told).toHaveLength(2);
    expect(told[0]).toMatchObject({ kind: "CEO_NOTIFICATION" });
    expect(told[0]!.payload.text).toContain(`[work problem] ${step} "login bug" (project p1, node triage), held by ${CTO}, says what does not work:\nno access to the server`);
    expect(told[0]!.payload.text).toContain(`agentctl work move ${step} <node>`);
    expect(told[0]!.payload.text).toContain("nodes: triage, plan, parts, build, ci, sync, risk, review, merge, end, joined, answered, ceo");
    expect(told[1]!.payload.text).toContain("the server answers 403");
    // A restart tells no problem again.
    expect(w.make().stall.tellProblems()).toEqual({ ceo: [], owner: [] });
  });

  it("tells the owner the problem of a step the CEO holds, each problem once, across a send and a restart", async () => {
    const w = await flowWorld();
    const item = w.add();
    value(w.ledger.move(`w${item.id}.1`, "ceo", "test"));
    const step = w.item(item.id).open!.id;
    value(w.service.handle("work.problem", { step, text: "the budget is not approved" }));
    expect(w.stall.tellProblems()).toEqual({ ceo: [], owner: [step] });
    expect(w.stall.tellProblems()).toEqual({ ceo: [], owner: [] });
    expect(w.rows("work-problem:")).toEqual([]);
    const sent: string[] = [];
    const notices = new OwnerNotices({ db: w.db, clock: w.clock, ledger: w.ledger, program: () => "/fake/hermes", send: async (_p, text) => { sent.push(text); return null; } });
    await notices.run();
    value(w.service.handle("work.problem", { step, text: "and the vendor is away" }));
    w.make().stall.tellProblems();
    await notices.run();
    expect(sent).toEqual([
      `w${item.id} login bug — 막혔다고 적었습니다.\n문제: the budget is not approved\n맡은 쪽: CEO\n${step}`,
      `w${item.id} login bug — 막혔다고 적었습니다.\n문제: and the vendor is away\n맡은 쪽: CEO\n${step}`,
    ]);
    await notices.run();
    expect(sent).toHaveLength(2);
  });
});

describe("the owner hears of a step nobody moves", () => {
  it("once the CEO was told and nothing happened for the step's cap, saying who was told and when; across restarts", async () => {
    const w = await flowWorld();
    w.add();
    expect(run(w, 72, { restart: true })).toEqual(["1.0h CTO asked", "2.0h CEO told", "5.0h owner told"]);
    const [stuck] = effects(w);
    expect(stuck).toMatchObject({ kind: "tell_stuck", input: { why: "ceo", holder: CTO, toldAt: "2026-12-30T02:00:00.000Z" } });
    const notices = new OwnerNotices({ db: w.db, clock: w.clock, ledger: w.ledger, program: () => "/fake/hermes", send: async () => null });
    expect(notices.text(w.ledger.pendingEffects()[0]!, w.item(1))).toMatch(/^w1 login bug — \d+시간 \d+분째 소식이 없습니다\.\nCEO에게 \d\d-\d\d \d\d:\d\d에 알렸지만 그 뒤로도 소식이 없습니다\. 맡은 쪽: PRIMARY_CTO:p1\nw1\.1$/u);
  });

  it("tells the CEO after the quiet time that nobody holds the role, with the steps, then the owner", async () => {
    const w = await flowWorld();
    w.add("one");
    w.add("two");
    value(w.core.bindings.revoke(CTO, "test: gone"));
    expect(run(w, 72)).toEqual(["1.0h CEO told", "4.0h owner told"]);
    const [told] = w.rows("work-ask-ceo:");
    expect(told!.payload.steps).toEqual(["w1.1", "w2.1"]);
    expect(told!.payload.text).toContain(`- w1.1 "one" (project p1, node triage): no news for 1h 0m; nobody holds ${CTO}, so nobody works on it.`);
    expect(told!.payload.text).toContain(`- w2.1 "two"`);
    expect(effects(w).map((one) => [one.kind, one.input["step"], one.input["why"]])).toEqual([["tell_stuck", "w1.1", "ceo"], ["tell_stuck", "w2.1", "ceo"]]);
  });

  it("says nothing of a role between two holders, or a CEO that is away for a moment: every switch has such a gap", async () => {
    const w = await flowWorld();
    w.add();
    w.clock.advance(3 * HOUR);
    value(w.core.bindings.revoke(CTO, "test: replaced"));
    value(w.core.bindings.revoke(CEO, "test: replaced"));
    value(w.service.handle("work.problem", { step: "w1.1", text: "no keys" }));
    w.clock.advance(5 * 60_000);
    expect(w.stall.pass()).toEqual({ asked: [], ceo: [], owner: [] });
    w.clock.advance(6 * 60_000);
    expect(w.stall.pass().owner).toEqual(["w1.1"]);
    expect(effects(w).map((one) => one.kind)).toEqual(["tell_problem"]);
  });

  it("tells the owner instead when no CEO is bound, once, and a problem too", async () => {
    const w = await flowWorld();
    const item = w.add();
    value(w.core.bindings.revoke(CEO, "test: gone"));
    expect(run(w, 72)).toEqual(["1.0h CTO asked", "2.0h owner told"]);
    expect(effects(w)).toMatchObject([{ kind: "tell_stuck", input: { why: "quiet", noCeo: true } }]);
    const second = w.add("second");
    value(w.service.handle("work.problem", { step: `w${second.id}.1`, text: "no keys" }));
    expect(w.stall.tellProblems().owner).toEqual([`w${second.id}.1`]);
    expect(effects(w).map((one) => one.kind)).toEqual(["tell_stuck", "tell_problem"]);
    expect(effects(w)[1]!.input).toMatchObject({ holder: CTO, noCeo: true, problems: [{ text: "no keys" }] });
    void item;
  });

  it("does not wait for the cap when the holder's process is proven gone: the CEO is told at the next tick", async () => {
    const w = await flowWorld();
    w.add();
    expect(run(w, 12, { show: (role) => role !== "cto" })).toEqual(["1.0h CTO asked", "4.0h CEO told", "7.0h owner told"]);
    const dead = await flowWorld();
    dead.add();
    dead.gone.add(CTO);
    expect(run(dead, 12, { show: (role) => role !== "cto" })).toEqual(["1.0h CTO asked", "1.2h CEO told", "4.2h owner told"]);
    expect(dead.rows("work-ask-ceo:")[0]!.payload.text).toContain("the process of the session that holds it is gone");
  });

  it("leaves a CTO that keeps answering with work wait alone", async () => {
    const w = await flowWorld();
    const item = w.add();
    const log = run(w, 48, { tick: () => {
      const open = w.item(item.id).open!;
      if (!open.againAt || Date.parse(open.againAt) <= w.clock.now().getTime()) value(w.ledger.wait(open.id, new Date(w.clock.now().getTime() + 6 * HOUR).toISOString()));
    } });
    expect(log).toEqual([]);
    expect(effects(w)).toEqual([]);
  });
});
