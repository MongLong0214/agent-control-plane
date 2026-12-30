import { afterAll, describe, expect, it } from "vitest";

import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { MAX_BRIEF_CHARACTERS } from "../../src/flow/brief.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { HOUR, MINUTE, flowWorld, job, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * Quiet steps (PRD §9, §13.9; packet A5 §1, §6) with a fake clock over the real ledger, outbox and delivery: the holder is
 * asked after the hour, the CEO an hour after the question was shown or when it was never shown, nothing twice for the
 * same news, and a holder in the middle of a turn only at the step's cap.
 */

const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
const asks = (w: FlowWorld) => w.rows("work-ask:");
const ceoTold = (w: FlowWorld) => w.rows("work-ask-ceo:");
const at = (w: FlowWorld, ms: number): void => {
  w.clock.advance(ms - (w.clock.now().getTime() - Date.parse("2026-12-30T00:00:00.000Z")));
};

describe("asking the holder", () => {
  it("asks after the hour, once, with the step's text and the three answers; a restart asks nothing again", async () => {
    const w = await flowWorld();
    const item = w.add();
    at(w, 59 * MINUTE);
    expect(w.stall.pass().asked).toEqual([]);
    at(w, 60 * MINUTE);
    const pass = w.stall.pass();
    expect(pass.asked).toHaveLength(1);
    const [ask] = asks(w);
    expect(ask).toMatchObject({ kind: "WORK_STEP", status: "PENDING" });
    expect(ask!.payload).toMatchObject({ workStep: `w${item.id}.1`, steps: [`w${item.id}.1`] });
    expect(ask!.payload.text).toContain(`[work step w${item.id}.1] login bug`);
    expect(ask!.payload.text).toContain("request: fix login bug");
    for (const line of ["agentctl work done <step>", "agentctl work wait <step> --until", "agentctl work problem <step>", `agentctl work done w${item.id}.1 one`]) {
      expect(ask!.payload.text).toContain(line);
    }
    at(w, 61 * MINUTE);
    expect(w.stall.pass().asked).toEqual([]);
    expect(w.make().stall.pass()).toEqual({ asked: [], ceo: [], owner: [] });
    expect(asks(w)).toHaveLength(1);
  });

  it("asks about each quiet step of a holder in a row of its own, with its whole text within 6,000 characters", async () => {
    const w = await flowWorld();
    const short = [w.add("one"), w.add("two"), w.add("three")];
    at(w, HOUR);
    expect(w.stall.pass().asked).toHaveLength(3);
    expect(asks(w).map((row) => row.payload.steps)).toEqual(short.map((item) => [`w${item.id}.1`]));
    asks(w).forEach((row, at) => {
      expect(row.payload.workStep).toBe(`w${short[at]!.id}.1`);
      expect(row.payload.text).toContain(`[work step w${short[at]!.id}.1] ${short[at]!.title}`);
    });

    const big = await flowWorld();
    const long = ["alpha", "beta", "gamma"].map((title) => value(big.ledger.add({ projectId: "p1", title, request: `${title} `.repeat(1_400) })));
    at(big, HOUR);
    big.stall.pass();
    expect(asks(big)).toHaveLength(3);
    asks(big).forEach((row, at) => {
      const item = long[at]!;
      expect(row.payload.text.length).toBeLessThanOrEqual(MAX_BRIEF_CHARACTERS);
      expect(row.payload.text).toContain(`[work step w${item.id}.1] ${item.title}`);
      expect(row.payload.text).toContain(`request: ${item.title} ${item.title}`);
      expect(row.payload.text).toContain(`agentctl work done w${item.id}.1 one`);
    });
  });

  it("does not ask while a work wait covers now or a work run runs, and counts from their end", async () => {
    const w = await flowWorld();
    const waiting = w.add("waits");
    const running = w.add("runs");
    value(w.ledger.wait(`w${waiting.id}.1`, new Date(Date.parse(w.clock.nowIso()) + 3 * HOUR).toISOString(), "for the vendor"));
    w.runs.runningSteps.add(`w${running.id}.1`);
    at(w, 2 * HOUR);
    w.stall.pass();
    expect(asks(w)).toEqual([]);
    // The run ends at 2h; the wait at 3h.
    w.runs.runningSteps.clear();
    w.runs.ends.set(`w${running.id}.1`, w.clock.nowIso());
    at(w, 3 * HOUR - MINUTE);
    w.stall.pass();
    expect(asks(w)).toEqual([]);
    at(w, 3 * HOUR);
    w.stall.pass();
    expect(asks(w)).toHaveLength(1);
    expect(asks(w)[0]!.payload.steps).toEqual([`w${running.id}.1`]);
    at(w, 4 * HOUR - MINUTE);
    w.stall.pass();
    expect(asks(w)).toHaveLength(1);
    at(w, 4 * HOUR);
    w.stall.pass();
    expect(asks(w).map((row) => row.payload.steps)).toEqual([[`w${running.id}.1`], [`w${waiting.id}.1`]]);
  });

  it("takes a new head of the item's open pull request as news, and a wait's question goes to the project's CTO", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}` });
    await w.pass();
    expect(w.item(item.id).node).toBe("ci");
    at(w, 50 * MINUTE);
    w.pull(7, { headRefOid: "h7-second" });
    await w.pass();
    at(w, 100 * MINUTE);
    w.stall.pass();
    expect(asks(w)).toEqual([]);
    at(w, 110 * MINUTE);
    w.stall.pass();
    expect(asks(w)).toHaveLength(1);
    expect(asks(w)[0]!.payload.steps).toEqual([w.item(item.id).open!.id]);
    expect(w.db.get<{ role_key: string }>("SELECT role_key FROM outbox WHERE message_id = ?", [asks(w)[0]!.message_id])!.role_key).toBe(CTO);
  });

  it("asks a holder in the middle of a turn only at the cap, which counts per step from that step's news", async () => {
    const w = await flowWorld();
    w.activity.set(CTO, "running");
    const first = w.add("first");
    at(w, 100 * MINUTE);
    const second = w.add("second");
    at(w, 179 * MINUTE);
    w.stall.pass();
    expect(asks(w)).toEqual([]);
    at(w, 180 * MINUTE);
    w.stall.pass();
    expect(asks(w).map((row) => row.payload.steps)).toEqual([[`w${first.id}.1`]]);
    at(w, 279 * MINUTE);
    w.stall.pass();
    expect(asks(w)).toHaveLength(1);
    at(w, 280 * MINUTE);
    w.stall.pass();
    expect(asks(w).map((row) => row.payload.steps)).toEqual([[`w${first.id}.1`], [`w${second.id}.1`]]);
  });

  it("learns a node's cap from ten finished steps: the time nine of ten took, never less than the quiet time", async () => {
    const w = await flowWorld();
    expect(w.stall.capMinutes("p1", "triage")).toBe(180);
    for (let n = 1; n <= 10; n += 1) {
      const item = w.add(`done ${n}`);
      w.clock.advance(n * 30 * MINUTE);
      value(w.ledger.done(item.open!.id, "answered", { set: { answer: "yes" } }));
    }
    // 30, 60, … 300 minutes: nine of ten took at most 270.
    expect(w.stall.capMinutes("p1", "triage")).toBeCloseTo(270, 5);
    expect(w.stall.capMinutes("p2", "triage")).toBe(180);
    w.settings.quietMinutes = 400;
    expect(w.stall.capMinutes("p1", "triage")).toBe(400);
  });
});

describe("then the CEO", () => {
  it("tells the CEO an hour after the question was shown, once, and news starts it all over", async () => {
    const w = await flowWorld();
    const item = w.add();
    at(w, HOUR);
    w.stall.pass();
    at(w, 70 * MINUTE);
    w.show(asks(w)[0]!.message_id);
    at(w, 129 * MINUTE);
    w.stall.pass();
    expect(ceoTold(w)).toEqual([]);
    at(w, 130 * MINUTE);
    w.stall.pass();
    expect(ceoTold(w)).toHaveLength(1);
    const told = ceoTold(w)[0]!;
    expect(told).toMatchObject({ kind: "CEO_NOTIFICATION" });
    expect(told.payload.steps).toEqual([`w${item.id}.1`]);
    expect(told.payload.text).toContain(`w${item.id}.1 "login bug"`);
    expect(told.payload.text).toContain(`held by ${CTO}`);
    expect(told.payload.text).toContain("no news for 2h 10m");
    at(w, 200 * MINUTE);
    w.stall.pass();
    w.make().stall.pass();
    expect(ceoTold(w)).toHaveLength(1);

    // News: the holder answers with a wait that has passed; it is asked again for the new news, and only that.
    value(w.ledger.wait(`w${item.id}.1`, new Date(w.clock.now().getTime() + MINUTE).toISOString()));
    at(w, 201 * MINUTE + HOUR);
    w.stall.pass();
    expect(asks(w)).toHaveLength(2);
    expect(ceoTold(w)).toHaveLength(1);
  });

  it("tells the CEO that the session or its channel is probably dead when the question is not shown for the cap", async () => {
    const w = await flowWorld();
    w.add();
    at(w, HOUR);
    w.stall.pass();
    at(w, HOUR + 179 * MINUTE);
    w.stall.pass();
    expect(ceoTold(w)).toEqual([]);
    at(w, HOUR + 180 * MINUTE);
    w.stall.pass();
    expect(ceoTold(w)).toHaveLength(1);
    expect(ceoTold(w)[0]!.payload.text).toContain("the session or its channel is probably dead");
  });

  it("asks a new holder when the question was withdrawn with the old one, before it was shown", async () => {
    const w = await flowWorld();
    w.add();
    at(w, HOUR);
    w.stall.pass();
    const before = asks(w)[0]!;
    w.replace(Role.PRIMARY_CTO, "p1");
    // The outbox withdrew the unsettled row of the replaced holder, or will: a row that never reached anyone is no question.
    w.db.run("UPDATE outbox SET status = 'REJECTED' WHERE message_id = ? AND status = 'PENDING'", [before.message_id]);
    at(w, HOUR + MINUTE);
    w.stall.pass();
    expect(asks(w)).toHaveLength(2);
    expect(asks(w)[1]!.target_session_id).not.toBe(before.target_session_id);
  });

  it("tells the owner, not the CEO, of a step the CEO holds", async () => {
    const w = await flowWorld();
    const item = w.add();
    value(w.ledger.move(`w${item.id}.1`, "ceo", "test: the CEO decides"));
    const step = w.item(item.id).open!.id;
    at(w, HOUR);
    w.stall.pass();
    expect(asks(w)).toHaveLength(1);
    expect(asks(w)[0]).toMatchObject({ kind: "CEO_NOTIFICATION" });
    w.show(asks(w)[0]!.message_id);
    at(w, 2 * HOUR);
    const pass = w.stall.pass();
    expect(pass.owner).toEqual([step]);
    expect(ceoTold(w)).toEqual([]);
    expect(w.ledger.pendingEffects()).toMatchObject([{ kind: "tell_stuck", stepId: step, input: { holder: "CEO", minutes: 120, why: "quiet" } }]);
    at(w, 3 * HOUR);
    expect(w.stall.pass().owner).toEqual([]);
  });

  it("§13.7: a CI failure is the CTO's step and makes nothing for the CEO", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: [job("test", "FAILURE")] });
    w.gh.runs["1"] = { attempt: 1, status: "completed", headSha: "h7", log: "FAIL" };
    await w.pass();
    expect(w.item(item.id).node).toBe("build");
    w.stall.pass();
    expect(w.db.all("SELECT kind, role_key FROM outbox WHERE role_key = 'CEO'")).toEqual([]);
  });
});
