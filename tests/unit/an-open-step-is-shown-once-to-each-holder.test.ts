import { afterAll, describe, expect, it } from "vitest";

import { dirname } from "node:path";

import { generateSecretKey } from "nostr-tools/pure";

import { BuzzChannelRelay, type ChannelNotification } from "../../src/buzz/buzz-channel.ts";
import { stillRedelivered, windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { digestOf, sha256 } from "../../src/core/digest.ts";
import type { Decision } from "../../src/core/errors.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MAX_BRIEF_CHARACTERS, renderStepBrief } from "../../src/flow/brief.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { StepDelivery } from "../../src/flow/step-delivery.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { Outbox } from "../../src/outbox/outbox.ts";
import { SELF_CLAIM_EXECUTOR_KIND, SELF_CLAIM_PROTOCOL } from "../../src/registry/canonical-self-claim.ts";
import { CTO, OTHER_CONVERSATION, PROJECT, canonicalCtoFixture, type CanonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * PRD §9, §13.8: delivery is derived from open steps. Each pass compares every open step with its role's holder and queues
 * one row for a holder no row of the step names; a pass interrupted and run again, or run after a restart, adds nothing. A
 * row still unsettled when the role moves is superseded, and the new holder gets a row with an id of its own.
 * Driven over a canonical CTO bound as the self-claim binds one, through the real outbox, channel read and receipt settle.
 */

const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

/** The flow engine over the same database with nothing kept in memory, as after a daemon restart. */
const restarted = (f: CanonicalCtoFixture): StepDelivery => {
  const { db, clock, audit } = f.h.cp;
  const flows = new FlowSource({ db, onProblem: () => undefined });
  const ledger = new WorkLedger({ db, clock, audit, flows });
  return new StepDelivery({ db, clock, outbox: new Outbox(db, clock, audit), ledger, flows });
};

const passes = (delivery: StepDelivery, n = 3): void => {
  for (let i = 0; i < n; i += 1) delivery.deliverOpenSteps();
};

type Row = { message_id: string; kind: string; status: string; generation: number; session: string; reason_code: string | null };
const rows = (f: CanonicalCtoFixture, step: string): Row[] =>
  f.h.cp.db.all<Row>(
    `SELECT message_id, kind, status, binding_generation AS generation, target_session_id AS session, reason_code FROM outbox
      WHERE json_extract(payload_json, '$.workStep') = ? ORDER BY rowid`,
    [step],
  );

let pid = 610_000;
const readySession = (f: CanonicalCtoFixture): string => {
  pid += 1;
  const session = f.h.cp.sessions.create({ provider: "claude", model: "claude-cli", effort: "high", osPid: pid, osStartedAt: `darwin-tv:${pid}.000001` });
  expect(f.h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY).allowed).toBe(true);
  return session.sessionId;
};

const target = (sessionId: string, conversation: string) => {
  const claimed = { executorKind: SELF_CLAIM_EXECUTOR_KIND, targetLocator: conversation, targetLocatorDigest: sha256(conversation) };
  return {
    claimed,
    protocolVersion: SELF_CLAIM_PROTOCOL,
    attestationDigest: digestOf({ fixture: "work-step", sessionId }),
    verify: () => claimed,
  };
};

/** Another conversation takes the role: a new generation on a new session. */
const takeOver = (f: CanonicalCtoFixture): string => {
  const sessionId = readySession(f);
  value(f.h.cp.bindings.switchTo({
    role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId, reason: "test: a new conversation", conversation: "REPLACED", takeover: true,
    authenticatedTarget: target(sessionId, OTHER_CONVERSATION),
  }));
  return sessionId;
};

/** A relaunch: the role is released and a new conversation claims it at the next generation, as the self-claim binds one. */
const relaunch = (f: CanonicalCtoFixture): string => {
  value(f.h.cp.bindings.revoke(CTO, "test: its session is gone"));
  const sessionId = readySession(f);
  value(f.h.cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId, authenticatedTarget: target(sessionId, OTHER_CONVERSATION) }));
  return sessionId;
};

/** The same conversation continues on a new runtime: the generation stays, the session changes. */
const moveRuntime = (f: CanonicalCtoFixture): string => {
  const sessionId = readySession(f);
  value(f.h.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId, reason: "test: the conversation moved", conversation: "SURVIVED" }));
  return sessionId;
};

const start = () => {
  const f = canonicalCtoFixture();
  const item = value(f.h.cp.work.add({ projectId: PROJECT, title: "login bug", request: "fix the login bug" }));
  return { f, item, step: item.open!.id };
};

const workRows = (f: CanonicalCtoFixture) => windowBacklog(f.h.cp.db, PROJECT).filter((row) => row.kind === MessageKind.WORK_STEP);

describe("an open step is shown once to each holder (PRD §13.8)", () => {
  it("is shown again, once, to the next generation after the session it was shown to died, across restarts and repeated passes", () => {
    const { f, step } = start();
    expect(step).toBe("w1.1");
    const first = f.h.cp.stepDelivery.deliverOpenSteps();
    expect(first.enqueued).toHaveLength(1);
    const shown = workRows(f);
    expect(shown).toHaveLength(1);
    const text = (shown[0]!.payload as { text: string }).text;
    expect(text).toContain("[work step w1.1] login bug");
    expect(text).toContain("request: fix the login bug");
    expect(text).toContain("agentctl work done w1.1 one");
    // The channel showed it and wrote its receipt; the daemon settles it.
    expect(value(f.h.cp.outbox.settleShownInBand(shown[0]!.messageId))).toBe(true);
    passes(f.h.cp.stepDelivery);
    expect(rows(f, step).map((row) => row.status)).toEqual(["ACKED"]);

    expect(f.h.cp.sessions.transition(f.sessionId, SessionLifecycle.ERROR, "test: the session died").allowed).toBe(true);
    const next = relaunch(f);
    passes(restarted(f));
    passes(restarted(f));
    const after = rows(f, step);
    expect(after.map((row) => [row.status, row.generation])).toEqual([["ACKED", 1], ["PENDING", 2]]);
    expect(after.filter((row) => row.session === next)).toHaveLength(1);
    expect(workRows(f).map((row) => row.messageId)).toEqual([after[1]!.message_id]);
  });

  it("is shown once to a surviving conversation's new runtime, and only once however often the pass runs", () => {
    const { f, step } = start();
    f.h.cp.stepDelivery.deliverOpenSteps();
    value(f.h.cp.outbox.settleShownInBand(rows(f, step)[0]!.message_id));
    const runtime = moveRuntime(f);
    passes(restarted(f));
    passes(f.h.cp.stepDelivery);
    const after = rows(f, step);
    expect(after.map((row) => [row.status, row.generation])).toEqual([["ACKED", 1], ["PENDING", 1]]);
    expect(after.filter((row) => row.session === runtime)).toHaveLength(1);
  });

  it("gives the new holder a row of its own when one was still pending: a takeover, a runtime move, a stop and a new binding", () => {
    for (const move of ["takeover", "runtime", "stop"] as const) {
      const { f, step } = start();
      f.h.cp.stepDelivery.deliverOpenSteps();
      const [queued] = rows(f, step);
      let holder: string;
      if (move === "takeover") holder = takeOver(f);
      else if (move === "runtime") holder = moveRuntime(f);
      else {
        expect(f.h.cp.sessions.transition(f.sessionId, SessionLifecycle.STOPPED, "test: stopped").allowed).toBe(true);
        // While nobody holds the role the step is left alone and its row kept for the next holder.
        expect(f.h.cp.bindings.active(CTO)?.sessionId).toBe(f.sessionId);
        passes(restarted(f));
        expect(rows(f, step).map((row) => row.status), move).toEqual(["PENDING"]);
        holder = relaunch(f);
      }
      passes(restarted(f));
      passes(f.h.cp.stepDelivery);
      const after = rows(f, step);
      expect(after.map((row) => [row.status, row.session === holder]), move).toEqual([["REJECTED", false], ["PENDING", true]]);
      expect(after[1]!.message_id).not.toBe(queued!.message_id);
    }
  });

  it("is not lost when the old session's channel showed it and the daemon reads that receipt only after the role moved", () => {
    const { f, step } = start();
    f.h.cp.stepDelivery.deliverOpenSteps();
    const old = rows(f, step)[0]!.message_id;
    // The old channel wrote its `emitted` receipt; before the daemon took it, the session died and another took the role.
    expect(f.h.cp.sessions.transition(f.sessionId, SessionLifecycle.ERROR, "test: the session died").allowed).toBe(true);
    const holder = relaunch(f);
    f.h.cp.stepDelivery.deliverOpenSteps();
    expect(f.h.cp.outbox.settleShownInBand(old)).toMatchObject({ allowed: true, value: false });
    const [mine] = workRows(f);
    // The new session's channel skips ids that receipts name, so the step has to come under another one.
    expect(mine!.messageId).not.toBe(old);
    expect(rows(f, step).filter((row) => row.session === holder).map((row) => row.status)).toEqual(["PENDING"]);
  });

  it("withdraws the row of a step that closed before it was shown, and the channel never lists it", () => {
    const { f, step } = start();
    f.h.cp.stepDelivery.deliverOpenSteps();
    const [queued] = rows(f, step);
    // Closed by the ledger alone, before any delivery pass ran.
    value(f.h.cp.work.done(step, "one"));
    expect(workRows(f).map((row) => row.messageId)).not.toContain(queued!.message_id);
    expect(stillRedelivered(f.h.cp.db, queued!.message_id)).toBe(false);
    const pass = f.h.cp.stepDelivery.deliverOpenSteps();
    expect(pass.withdrawn).toEqual([queued!.message_id]);
    expect(rows(f, step).map((row) => row.status)).toEqual(["REJECTED"]);
    expect(f.h.cp.audit.byKind("OUTBOX_INSTRUCTION_SUPERSEDED").map((event) => event.evidence)).toEqual([
      expect.objectContaining({ messageId: queued!.message_id, kind: MessageKind.WORK_STEP, reason: "WORK_STEP_CLOSED", path: "STEP_CLOSED" }),
    ]);
    // The next step is the one shown.
    expect(workRows(f).map((row) => (row.payload as { workStep: string }).workStep)).toEqual(["w1.2"]);
  });

  it("keeps a run-less WORK_STEP while nobody holds the role and reissues it to the next holder", () => {
    const { f, step } = start();
    f.h.cp.stepDelivery.deliverOpenSteps();
    const [mine] = rows(f, step);
    value(f.h.cp.bindings.revoke(CTO, "test: its session is gone"));
    expect(rows(f, step).map((row) => row.status)).toEqual(["PENDING"]);
    const sessionId = readySession(f);
    value(f.h.cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId, authenticatedTarget: target(sessionId, OTHER_CONVERSATION) }));
    f.h.cp.stepDelivery.deliverOpenSteps();
    expect(rows(f, step).map((row) => [row.status, row.generation])).toEqual([["REJECTED", 1], ["PENDING", 2]]);
    const why = f.h.cp.audit.byKind("OUTBOX_INSTRUCTION_SUPERSEDED").map((event) => (event.evidence as { messageId: string; reason: string }));
    expect(why).toEqual([expect.objectContaining({ messageId: mine!.message_id, reason: "WORK_STEP_REISSUED" })]);
  });

  it("delivers again on its own when the role's holder changes, once the daemon's work socket is up", async () => {
    const { f, step } = start();
    const socket = await startWorkSocket(f.h.cp, dirname(f.h.cp.config.databasePath), { lock: { held: () => true } });
    try {
      f.h.cp.stepDelivery.deliverOpenSteps();
      value(f.h.cp.outbox.settleShownInBand(rows(f, step)[0]!.message_id));
      expect(f.h.cp.sessions.transition(f.sessionId, SessionLifecycle.ERROR, "test: the session died").allowed).toBe(true);
      const next = relaunch(f);
      await new Promise((resolve) => setImmediate(resolve));
      expect(rows(f, step).map((row) => [row.status, row.session])).toEqual([["ACKED", f.sessionId], ["PENDING", next]]);
    } finally {
      await socket.close();
    }
  });

  it("does not tell the holder again of a step its own edit renewed, and tells it of an edit by anyone else", () => {
    const { f, step } = start();
    const ceo = bindCeo(f.h);
    const decide = value(f.h.cp.work.add({ projectId: PROJECT, title: "a decision", request: "decide a", flow: "decide" }));
    f.h.cp.stepDelivery.deliverOpenSteps();
    const edit = (item: string, request: string, by: string | null): void =>
      void value(f.h.cp.workService.handle("work.edit", { item, request }, (sessionId) => sessionId === by));
    const open = (item: number): string => f.h.cp.work.get(item)!.open!.id;
    for (const [item, holder, kind] of [[1, f.sessionId, MessageKind.WORK_STEP], [decide.id, ceo, MessageKind.CEO_NOTIFICATION]] as const) {
      edit(`w${item}`, `asked again of w${item}`, holder);
      const renewed = rows(f, open(item));
      expect(renewed.map((row) => [row.kind, row.status, row.session])).toEqual([[kind, "ACKED", holder]]);
      expect(JSON.stringify(value(f.h.cp.workService.handle("work.show", { item: `w${item}` })))).toContain(`asked again of w${item}`);
      edit(`w${item}`, `asked a third time of w${item}`, null);
      expect(rows(f, open(item)).map((row) => [row.kind, row.status, row.session])).toEqual([[kind, "PENDING", holder]]);
    }
    expect(open(1)).not.toBe(step);
  });

  it("gives two passes over two handles one row", () => {
    const { f, step } = start();
    const other = restarted(f);
    f.h.cp.stepDelivery.deliverOpenSteps();
    other.deliverOpenSteps();
    expect(rows(f, step)).toHaveLength(1);
  });
});

describe("the CTO's channel", () => {
  it("shows a step as the text written for its holder, and not a step that closed after the backlog was read", async () => {
    const { f } = start();
    value(f.h.cp.work.add({ projectId: PROJECT, title: "second", request: "the second" }));
    f.h.cp.stepDelivery.deliverOpenSteps();
    // Read before w2.1 closes, as a drain reads its backlog once and then shows the rows one by one.
    const backlog = windowBacklog(f.h.cp.db, PROJECT);
    expect(backlog.map((row) => (row.payload as { workStep: string }).workStep)).toEqual(["w1.1", "w2.1"]);
    value(f.h.cp.work.done("w2.1", "one"));
    const shown: ChannelNotification[] = [];
    const channel = new BuzzChannelRelay({
      relayUrl: "wss://relay.example.invalid", projectId: PROJECT, secretKey: generateSecretKey(), rooms: ["work-step-room"],
      backlog: () => backlog,
      redeliverable: (messageId) => stillRedelivered(f.h.cp.db, messageId),
      onNotification: async (notification) => { shown.push(notification); },
    });
    await channel.drain();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.content.startsWith("[work step w1.1] login bug")).toBe(true);
    expect(shown[0]!.meta).toMatchObject({ principal: "acp", kind: MessageKind.WORK_STEP, step: "w1.1" });
  });
});

describe("what a step the item cannot go on from shows", () => {
  it("shows the CTO a step whose node is gone or whose flow is unavailable, with the move line and the problem", () => {
    const { f, step } = start();
    f.h.cp.db.run("UPDATE work_steps SET node = 'gone' WHERE id = ?", [step]);
    f.h.cp.stepDelivery.deliverOpenSteps();
    const text = (workRows(f)[0]!.payload as { text: string }).text;
    expect(text).toContain("node gone is no longer in flow code");
    expect(text).toContain(`agentctl work move ${step} <node>`);
    expect(text).toContain("triage, plan");

    const other = start();
    other.f.h.cp.db.run("UPDATE work_items SET flow = 'nosuch' WHERE id = 1");
    other.f.h.cp.stepDelivery.deliverOpenSteps();
    expect((workRows(other.f)[0]!.payload as { text: string }).text).toContain("flow nosuch is unavailable");
  });

  it("shows the CEO such a step of a project that never had a CTO", () => {
    const { f } = start();
    value(f.h.cp.projects.register({ projectId: "no-cto-project", name: "lonely" }));
    const ceo = bindCeo(f.h);
    const item = value(f.h.cp.work.add({ projectId: "no-cto-project", title: "x", request: "y" }));
    f.h.cp.db.run("UPDATE work_steps SET node = 'gone' WHERE id = ?", [item.open!.id]);
    passes(f.h.cp.stepDelivery);
    expect(rows(f, item.open!.id).map((row) => [row.kind, row.session])).toEqual([[MessageKind.CEO_NOTIFICATION, ceo]]);
  });

  it("puts the holder's model and effort in the step's harness", () => {
    const { f, step } = start();
    const harness = f.h.cp.work.get(1)!.open!.harness;
    expect(step).toBe("w1.1");
    moveRuntime(f);
    value(f.h.cp.work.done(step, "one"));
    // The same flow and a brief of the same kind, but another session: its model and effort are in the digest.
    expect(f.h.cp.work.get(1)!.open!.harness).not.toBe(harness);
    const unheld = new WorkLedger({ db: f.h.cp.db, clock: f.h.cp.clock, audit: f.h.cp.audit, flows: new FlowSource({ db: f.h.cp.db }) });
    expect(roleKeyFor(Role.PRIMARY_CTO, { projectId: PROJECT })).toBe(CTO);
    const added = value(unheld.add({ projectId: PROJECT, title: "t", request: "r" }));
    const withHolder = value(f.h.cp.work.add({ projectId: PROJECT, title: "t", request: "r" }));
    expect(added.open!.harness).not.toBe(withHolder.open!.harness);
  });
});

describe("what the review of #1639 asked for", () => {
  const breakFlow = (f: CanonicalCtoFixture): void => void f.h.cp.db.run("UPDATE work_items SET flow = 'nosuch' WHERE id = 1");
  const repairFlow = (f: CanonicalCtoFixture): void => void f.h.cp.db.run("UPDATE work_items SET flow = 'code' WHERE id = 1");
  const texts = (f: CanonicalCtoFixture): string[] => workRows(f).map((row) => (row.payload as { text: string }).text);

  it("D1, D2: a holder told of a broken flow is shown the step once it is repaired, and one shown the step is told when it breaks, each once", () => {
    for (const first of ["broken", "whole"] as const) {
      const { f, step } = start();
      if (first === "broken") breakFlow(f);
      passes(f.h.cp.stepDelivery);
      expect(rows(f, step), first).toHaveLength(1);
      if (first === "broken") repairFlow(f); else breakFlow(f);
      passes(f.h.cp.stepDelivery);
      passes(restarted(f));
      expect(rows(f, step), first).toHaveLength(2);
      expect(texts(f).filter((text) => text.includes("This step cannot go on as it is")), first).toHaveLength(1);
      expect(texts(f).filter((text) => text.includes("agentctl work done w1.1 one")), first).toHaveLength(1);
      // Broken and repaired again, nobody is told twice.
      breakFlow(f);
      passes(f.h.cp.stepDelivery);
      repairFlow(f);
      passes(f.h.cp.stepDelivery);
      expect(rows(f, step), first).toHaveLength(2);
    }
  });

  it("D3: shows a request whole while anything else can give way, and the end of a CI log", () => {
    const f = canonicalCtoFixture();
    const request = `${"a requirement. ".repeat(200)}LAST-REQUIREMENT`;
    const item = value(f.h.cp.work.add({ projectId: PROJECT, title: "t", request }));
    f.h.cp.stepDelivery.deliverOpenSteps();
    expect(texts(f)[0]).toContain(request);
    value(f.h.cp.work.done(item.open!.id, "one"));
    value(f.h.cp.work.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pending" }));
    value(f.h.cp.work.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "fail", log: `${"ok some test line\n".repeat(400)}FAIL src/x.test.ts: expected 1 to be 2` }));
    f.h.cp.stepDelivery.deliverOpenSteps();
    const build = texts(f).at(-1)!;
    expect(build).toContain(request);
    expect(build).toContain("FAIL src/x.test.ts: expected 1 to be 2");
    expect(build.length).toBeLessThanOrEqual(MAX_BRIEF_CHARACTERS);
  });

  it("D4: one step that cannot be read is reported once and holds back no other step", () => {
    const { f, step } = start();
    const second = value(f.h.cp.work.add({ projectId: PROJECT, title: "second", request: "r2" }));
    f.h.cp.db.run("UPDATE work_items SET vars_json = 'not json' WHERE id = 1");
    const problems: string[] = [];
    const { db, clock, audit, outbox } = f.h.cp;
    const flows = new FlowSource({ db, onProblem: () => undefined });
    const delivery = new StepDelivery({ db, clock, outbox, flows, ledger: new WorkLedger({ db, clock, audit, flows }), onProblem: (problem) => problems.push(problem) });
    passes(delivery);
    expect(rows(f, step)).toEqual([]);
    expect(rows(f, second.open!.id)).toHaveLength(1);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("step w1.1 could not be delivered");
    f.h.cp.db.run("UPDATE work_items SET vars_json = '{}' WHERE id = 1");
    passes(delivery);
    expect(rows(f, step)).toHaveLength(1);
  });
});

describe("the brief a holder reads", () => {
  it("says, when a parent plans again, which parts merged with which PR and which were dropped and why, besides earlier builds", () => {
    const { f } = start();
    const w = f.h.cp.work;
    value(w.done("w1.1", "many"));
    value(w.done("w1.2", "many", { set: { parts: [{ title: "a", request: "do a", paths: ["a"] }, { title: "b", request: "do b", paths: ["b"] }] } }));
    value(w.observePr(2, { pr: 21, head: "h21", draft: false, verdict: "merged" }));
    value(w.drop(3, "too big, split it"));
    expect(w.get(1)!.open!.node).toBe("plan");
    f.h.cp.stepDelivery.deliverOpenSteps();
    const plan = workRows(f).find((row) => (row.payload as { workStep: string }).workStep === w.get(1)!.open!.id)!;
    const text = (plan.payload as { text: string }).text;
    expect(text).toContain('part "a" (w2): merged PR 21');
    expect(text).toContain('part "b" (w3): dropped (too big, split it)');
  });

  it("says in one line when only a result closes the step, and when the commits already there do not count", () => {
    const base = {
      step: { id: "w4.6", node: "build" }, item: { id: 4, title: "t", projectId: "p", flow: "code", vars: { request: "r" }, pr: 9, createdAt: "2026-12-30T00:00:00.000Z" },
      projectName: "p", declared: { in: ["request"], maybe: ["ci_log"] }, outcomes: ["ok", "rethink"], brief: null, tried: [], leadsToCi: "ok",
      edited: false, unseen: false, problem: null, now: "2026-12-30T02:05:00.000Z",
    };
    expect(renderStepBrief({ ...base, edited: true })).toContain("The request was edited before this step opened, so a new commit does not close it");
    expect(renderStepBrief({ ...base, unseen: true })).toContain("The PR already had commits when this step opened");
    const plain = renderStepBrief(base);
    expect(plain).not.toContain("The PR already had commits");
    expect(plain).toContain("time spent on w4 so far: 2h 5m");
  });

  it("cuts long values with the command that shows the rest and stays within its bound", () => {
    const text = renderStepBrief({
      step: { id: "w4.6", node: "plan" }, item: { id: 4, title: "t", projectId: "p", flow: "code", vars: { request: "r".repeat(20_000), ci_log: "x".repeat(20_000) }, pr: null, createdAt: "2026-12-30T00:00:00.000Z" },
      projectName: "p", declared: { in: ["request"], maybe: ["tried", "ci_log", "secret"] }, outcomes: ["one", "many"], brief: null,
      tried: Array.from({ length: 200 }, (_, n) => `w4.${n} build: rethink (${"n".repeat(200)})`), leadsToCi: null,
      edited: false, unseen: false, problem: null, now: "2026-12-30T00:00:00.000Z",
    });
    expect(text.length).toBeLessThanOrEqual(MAX_BRIEF_CHARACTERS);
    expect(text).toContain("agentctl work show w4 --full");
    expect(text).toContain("agentctl work done w4.6 one");
  });
});
