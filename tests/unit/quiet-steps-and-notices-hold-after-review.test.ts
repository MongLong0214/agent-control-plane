import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { Role } from "../../src/domain/types.ts";
import { OwnerNotices } from "../../src/flow/owner-notices.ts";
import { WorkRuns, workRunsDir } from "../../src/flow/work-runs.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GREEN, HOUR, MINUTE, NOW, flowWorld, job, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * What the reviewer of #1648 found in quiet steps, notices and `work run` (packet L), and four points of the final review
 * (packet M 5, 6, 7, 11): each case as it was reproduced, over the real ledger, outbox and delivery with a fake clock.
 */

const at = (w: FlowWorld, ms: number): void => {
  w.clock.advance(ms - (w.clock.now().getTime() - Date.parse(NOW)));
};

/** Ticks every `every` minutes for `hours`; what goes to the CTO or the CEO is shown at once unless `show` says no. */
const run = (w: FlowWorld, hours: number, on: { show?: (role: "cto" | "ceo") => boolean; tick?: (h: number) => void; every?: number } = {}): string[] => {
  const log: string[] = [];
  const every = on.every ?? 10;
  for (let m = every; m <= hours * 60; m += every) {
    w.clock.advance(every * MINUTE);
    on.tick?.(m / 60);
    w.delivery.deliverOpenSteps();
    const pass = w.stall.pass();
    const h = (m / 60).toFixed(1);
    if (pass.asked.length > 0) log.push(`${h}h CTO asked`);
    if (pass.ceo.length > 0) log.push(`${h}h CEO told`);
    if (pass.owner.length > 0) log.push(`${h}h owner told`);
    for (const row of w.rows("work-")) {
      if (row.status === "PENDING" && (on.show?.(row.kind === "CEO_NOTIFICATION" ? "ceo" : "cto") ?? true)) w.show(row.message_id);
    }
  }
  return log;
};

const sendAll = async (w: FlowWorld, send: (text: string) => string | null = () => null) => {
  const sent: string[] = [];
  const runner = new OwnerNotices({ db: w.db, clock: w.clock, ledger: w.ledger, program: () => "/fake/hermes", send: async (_p, text) => (sent.push(text), send(text)) });
  await runner.run();
  return { sent, runner };
};

describe("L1: a pull request taken over", () => {
  it("drops an adopted item nobody touched, and keeps one somebody worked on, telling its CTO, its followers still waiting", async () => {
    const w = await flowWorld();
    // Untouched: dropped without a word, as before.
    const first = w.atBuild("first");
    w.pull(9, { headRefName: "plain-9", title: "Fix nine" });
    await w.pass();
    const untouched = w.ledger.list().find((one) => one.origin === "pr:acme/widget#9")!;
    value(w.service.handle("work.done", { step: w.item(first.id).open!.id, outcome: "ok", set: { pr: 9 } }));
    expect(w.item(untouched.id)).toMatchObject({ state: "dropped", pr: null });

    // Touched: its request was edited and another item comes after it.
    const second = w.atBuild("second");
    w.pull(10, { headRefName: "plain-10", title: "Fix ten" });
    await w.pass();
    const worked = w.ledger.list().find((one) => one.origin === "pr:acme/widget#10")!;
    value(w.ledger.edit(worked.id, "Fix ten, and the log line too"));
    const follower = value(w.ledger.plan({ projectId: "p1", title: "after ten", request: "then this", after: [worked.id] }));
    value(w.service.handle("work.done", { step: w.item(second.id).open!.id, outcome: "ok", set: { pr: 10 } }));
    expect(w.item(second.id).pr).toBe(10);
    expect(w.item(worked.id)).toMatchObject({ state: "open", pr: null, request: "Fix ten, and the log line too" });
    expect(w.item(follower.id).state).toBe("planned");
    expect(w.ledger.pendingEffects().filter((one) => one.kind === "tell_dropped")).toEqual([]);

    w.stall.tellProblems();
    const notice = w.db.all<{ kind: string; payload_json: string }>("SELECT kind, payload_json FROM outbox WHERE idempotency_key LIKE 'work-pr-taken:%'");
    expect(notice).toHaveLength(1);
    expect(notice[0]!.kind).toBe("CTO_NOTICE");
    expect((JSON.parse(notice[0]!.payload_json) as { text: string }).text).toContain(`w${worked.id} "Fix ten" lost its PR #10: w${second.id} took it over`);
    w.make().stall.tellProblems();
    expect(w.db.all("SELECT 1 FROM outbox WHERE idempotency_key LIKE 'work-pr-taken:%'")).toHaveLength(1);
  });
});

describe("L2: a replacement merged while the first pull request closes", () => {
  it("is read again by number once the item has no pull request, and ends the item", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}` });
    await w.pass();
    w.pull(8, { headRefName: `feat/w${item.id}-again` });
    await w.pass();
    expect(w.item(item.id).pr).toBe(7);
    // Before the next read the first closes and the replacement merges.
    w.clock.advance(MINUTE);
    w.pull(7, { state: "CLOSED" });
    w.pull(8, { state: "MERGED", checks: GREEN, mergedAt: w.clock.nowIso() });
    await w.pass();
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", pr: 8, evidence: "pr:8" });
  });
});

describe("L3: the end of a work run", () => {
  it("is told again when its message was withdrawn before it was shown, and not once it was shown", async () => {
    const w = await flowWorld();
    const item = w.add();
    const stateDir = tempDir("acp-runs-");
    const dir = workRunsDir(stateDir);
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "r1.log");
    writeFileSync(log, "all 12 tests passed\n");
    writeFileSync(join(dir, "r1.json"), JSON.stringify({
      id: "r1", step: `w${item.id}.1`, argv: ["pnpm", "test"], cwd: stateDir, pid: 999_999, pidStartedAt: null,
      startedAt: w.clock.nowIso(), log, exitCode: 0, signal: null, endedAt: w.clock.nowIso(),
    }));
    const runs = new WorkRuns({ stateDir, db: w.db, clock: w.clock, outbox: w.core.outbox, ledger: w.ledger, onProblem: () => undefined });
    runs.scan();
    expect(w.rows("work-run:r1:")).toHaveLength(1);
    runs.scan();
    expect(w.rows("work-run:r1:")).toHaveLength(1);
    // The CTO is replaced before it was shown: the outbox withdraws the row; the new holder is told.
    w.replace(Role.PRIMARY_CTO, "p1");
    w.db.run("UPDATE outbox SET status = 'REJECTED' WHERE idempotency_key LIKE 'work-run:r1:%' AND status = 'PENDING'");
    runs.scan();
    const rows = w.rows("work-run:r1:");
    expect(rows.map((row) => row.status)).toEqual(["REJECTED", "PENDING"]);
    expect(rows[1]!.payload.text).toContain("ended with exit code 0");
    w.show(rows[1]!.message_id);
    runs.scan();
    expect(w.rows("work-run:r1:")).toHaveLength(2);
  });
});

describe("L4, L5: late and stuck notices", () => {
  it("reports late an item that waits for others with no step of its own, once, and sends nothing once it ended", async () => {
    const w = await flowWorld();
    const first = w.add("first");
    const next = value(w.ledger.plan({ projectId: "p1", title: "ship", request: "ship it", after: [first.id], dueAt: "2026-12-30T00:30:00Z" }));
    expect(value(w.ledger.start(next.id))).toMatchObject({ state: "open", open: null, waitsFor: [first.id] });
    at(w, HOUR);
    expect(w.ledger.recordLate()).toEqual([next.id]);
    expect(w.ledger.recordLate()).toEqual([]);
    // The item it waits for moves on: the notice stays.
    value(w.ledger.move(w.item(first.id).open!.id, "plan", "test"));
    const { sent } = await sendAll(w);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(new RegExp(`^w${next.id} ship — 약속한 시각\\(\\d\\d-\\d\\d \\d\\d:\\d\\d\\)을 넘겼습니다\\. 지금 앞선 일\\(w${first.id}\\)이 끝나기를 기다립니다\\.\\nw${next.id}$`, "u"));
    expect(w.ledger.recordLate()).toEqual([]);
  });

  it("does not send again a late or stuck notice whose first send failed once its item or step ended", async () => {
    const w = await flowWorld();
    const late = value(w.ledger.add({ projectId: "p1", title: "late", request: "x", dueAt: "2026-12-30T00:30:00Z" }));
    at(w, HOUR);
    w.ledger.recordLate();
    const failing = await sendAll(w, () => "hermes send exited 1: down");
    expect(failing.sent).toHaveLength(1);
    expect(w.db.all("SELECT state FROM work_effects WHERE kind = 'tell_late'")).toEqual([{ state: "started" }]);
    value(w.ledger.done(w.item(late.id).open!.id, "answered", { set: { answer: "done after all" } }));
    w.clock.advance(HOUR);
    const later = await sendAll(w);
    expect(later.sent.filter((text) => text.includes("약속한 시각"))).toEqual([]);
    expect(w.db.all("SELECT state FROM work_effects WHERE kind = 'tell_late'")).toEqual([{ state: "cancelled" }]);
  });
});

describe("L6: a question about a step that no longer needs an answer", () => {
  it("is withdrawn before it is shown when its step waits or closes; the other steps' questions stay", async () => {
    const w = await flowWorld();
    const items = [w.add("waits"), w.add("closes"), w.add("stays")];
    at(w, HOUR);
    w.stall.pass();
    expect(w.rows("work-ask:").map((row) => row.payload.steps)).toEqual(items.map((item) => [`w${item.id}.1`]));
    value(w.ledger.wait(`w${items[0]!.id}.1`, new Date(w.clock.now().getTime() + 2 * HOUR).toISOString()));
    value(w.ledger.done(`w${items[1]!.id}.1`, "answered", { set: { answer: "yes" } }));
    w.delivery.deliverOpenSteps();
    expect(w.rows("work-ask:").map((row) => row.status)).toEqual(["REJECTED", "REJECTED", "PENDING"]);
    expect(w.db.all<{ reason: string }>(
      "SELECT json_extract(evidence_json, '$.reason') AS reason FROM audit_events WHERE kind = 'OUTBOX_INSTRUCTION_SUPERSEDED' ORDER BY event_id",
    ).map((row) => row.reason).sort()).toEqual(["WORK_STEP_CLOSED", "WORK_STEP_WAITING"]);
  });
});

describe("L7, M7: the owner hears of a stuck step once for each news", () => {
  it("is told again after a work wait and new silence, for a CTO's step too", async () => {
    const w = await flowWorld();
    const item = w.add();
    let waited = false;
    const log = run(w, 30, { tick: (h) => {
      if (h >= 12 && !waited) {
        waited = true;
        value(w.ledger.wait(w.item(item.id).open!.id, new Date(w.clock.now().getTime() + HOUR).toISOString()));
      }
    } });
    expect(log.filter((line) => line.includes("owner"))).toEqual(["5.0h owner told", "18.0h owner told"]);
    const stuck = w.db.all<{ input_json: string }>("SELECT input_json FROM work_effects WHERE kind = 'tell_stuck'");
    expect(stuck).toHaveLength(1);
    expect(JSON.parse(stuck[0]!.input_json)).toMatchObject({ news: "2026-12-30T13:00:00.000Z", why: "ceo" });
  });
});

describe("L9: more than a hundred checks on the default branch", () => {
  it("reads every page, and a failure on the second gives the CTO its item", async () => {
    const w = await flowWorld();
    w.gh.runs["5"] = { attempt: 1, status: "completed", headSha: "m1", log: "FAIL late.test.ts" };
    const checks = Array.from({ length: 150 }, (_, n) => job(`check-${n}`, n === 120 ? "FAILURE" : "SUCCESS", { run: n === 120 ? 5 : 1 }));
    w.tips["acme/widget"] = { branch: "main", sha: "m1", checks };
    const before = w.calls.filter((call) => call.some((arg) => arg.includes("defaultBranchRef"))).length;
    await w.pass();
    expect(w.calls.filter((call) => call.some((arg) => arg.includes("defaultBranchRef"))).length - before).toBe(2);
    expect(w.ledger.list().find((one) => one.origin === "red:acme/widget:m1")).toMatchObject({ state: "open" });
  });
});

describe("M5: a work run that never ends", () => {
  it("hides its step while its log grows within the cap, and the question goes out once it has been silent that long", async () => {
    const w = await flowWorld();
    const item = w.add();
    const step = `w${item.id}.1`;
    w.runs.runningSteps.add(step);
    w.runs.outputs.set(step, w.clock.nowIso());
    // It writes for two hours, then stops writing, and never ends.
    const log = run(w, 8, { tick: (h) => { if (h <= 2) w.runs.outputs.set(step, w.clock.nowIso()); } });
    expect(log[0]).toBe("5.0h CTO asked");
    expect(w.runs.runningSteps.has(step)).toBe(true);
  });
});

describe("M6, M11: a role that changes hands", () => {
  it("tells the CEO three hours after the first question for this news when none is shown, whoever held the role", async () => {
    const w = await flowWorld();
    w.add();
    let n = 0;
    const log = run(w, 24, { every: 2, show: (role) => role !== "cto", tick: () => { if (++n % 4 === 0) w.replace(Role.PRIMARY_CTO, "p1"); } });
    expect(log.filter((line) => !line.includes("CTO asked"))).toEqual(["4.0h CEO told", "7.0h owner told"]);
  });

  it("asks a new holder before telling the CEO that it did not answer", async () => {
    const w = await flowWorld();
    w.add();
    const log = run(w, 5, { tick: (h) => { if (Math.abs(h - 110 / 60) < 0.01) w.replace(Role.PRIMARY_CTO, "p1"); } });
    // The old holder was asked at 1h and shown it; the new one, bound at 1h50, is asked then, and the CEO hears an hour later.
    expect(log).toEqual(["1.0h CTO asked", "1.8h CTO asked", "2.8h CEO told"]);
  });
});
