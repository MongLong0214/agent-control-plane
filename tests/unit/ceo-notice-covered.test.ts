import { afterAll, describe, expect, it, vi } from "vitest";

import { AgentOwnedWaits, type AgentWaitDeadlines, DEFAULT_AGENT_WAIT_DEADLINES } from "../../src/ceo/agent-owned-waits.ts";
import { CEO_NOTIFICATION_COVERED, NotificationKind } from "../../src/ceo/ceo-incident-notices.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ExecutionMode, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { OutboxMessage } from "../../src/outbox/outbox.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { type Harness, bindCeo, driveToReviewedCandidate, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A CEO notification never expires on its TTL (r-6b2239c63486). One whose exact request an official record
 * concluded is settled COVERED by the watchdog's sweep: out of the redelivery and watchdog-overdue sets, with its
 * attempts, outcome-unknown history and body kept, and the concluding record bound. Valid ones stay PENDING.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const waitsOf = (harness: Harness, deadlines: Partial<AgentWaitDeadlines> = {}): AgentOwnedWaits =>
  new AgentOwnedWaits({
    db: harness.cp.db,
    clock: harness.cp.clock,
    audit: harness.cp.audit,
    runs: harness.cp.runs,
    bindings: harness.cp.bindings,
    outbox: harness.cp.outbox,
    artifacts: harness.cp.artifacts,
    gate: harness.cp.ceo,
  }, { ...DEFAULT_AGENT_WAIT_DEADLINES, ...deadlines });

const ceoSession = (harness: Harness): string => harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId;

const ceoNotices = (harness: Harness): OutboxMessage[] =>
  harness.cp.db.all<{ message_id: string }>(`SELECT message_id FROM outbox WHERE kind = 'CEO_NOTIFICATION' ORDER BY created_at, rowid`)
    .map((row) => harness.cp.outbox.get(row.message_id)!);

const payloadOf = (message: OutboxMessage): Record<string, unknown> => message.payload as Record<string, unknown>;

const rowOf = (harness: Harness, messageId: string) =>
  harness.cp.db.get<Record<string, unknown>>(`SELECT * FROM outbox WHERE message_id = ?`, [messageId])!;

/** The settlement records: CEO_NOTIFICATION_COVERED rows that name a concluding record. */
const settlements = (harness: Harness) =>
  harness.cp.audit.byKind(CEO_NOTIFICATION_COVERED).filter((entry) => entry.evidence["concludedBy"] !== undefined);

const historyOf = (harness: Harness, messageId: string) =>
  harness.cp.db.all(`SELECT * FROM audit_events WHERE json_extract(evidence_json, '$.messageId') = ? AND kind <> ?
    ORDER BY event_id`, [messageId, CEO_NOTIFICATION_COVERED]);

const outboxOverdue = (tick: { overdue: Array<{ kind: string; id: string }> }): string[] =>
  tick.overdue.filter((entry) => entry.kind === "outbox").map((entry) => entry.id);

/** An ACTIVE run of a registered project, with a CEO bound. */
const activeRun = async (harness: Harness) => {
  const { projectId, repositoryId } = await registerFixtureProject(harness);
  bindCeo(harness);
  const created = harness.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: {
      goal: "make app() return 2",
      why: "downstream callers expect 2",
      scope: ["src/app.js"],
      nonGoals: [],
      acceptance: ["verify.js exits 0"],
      priority: "NORMAL",
      humanGate: [],
      references: [],
    },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const dispatched = await harness.cp.runs.dispatch(created.value.runId);
  if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
  return dispatched.value;
};

/** A real reviewed candidate with its production-ready packet: the run at READY_FOR_CEO_REVIEW. */
const atReview = async (harness: Harness, goal?: string) => {
  const driven = await driveToReviewedCandidate(harness);
  // The packet names its run's goal; a goal past the audit's string limit is cut in the audit, never in the notice.
  if (goal !== undefined) harness.cp.db.run(`UPDATE runs SET goal = ? WHERE run_id = ?`, [goal, driven.runId]);
  await harness.cp.continuity.evaluate("test");
  const packet = harness.cp.ceo.buildPacket({
    runId: driven.runId,
    candidateSnapshotDigest: driven.candidateSnapshotDigest,
    approval: {
      runId: driven.runId, candidateSnapshotDigest: driven.candidateSnapshotDigest, resultSummary: "done", recommendation: "ship",
      residualRisk: [], approvedBySessionId: driven.ownerSessionId, approvedByGeneration: driven.ownerBindingGeneration,
      approvedAt: harness.clock.nowIso(),
    },
  });
  if (!packet.allowed) throw new Error(`${packet.reasonCode}: ${packet.message}`);
  return driven;
};

describe("a CEO notice whose exact request an official record concluded is settled COVERED", () => {
  it("an escalation a CEO_DECISION resolved: COVERED and bound to that decision, history kept; another request on the run stays PENDING", async () => {
    const harness = makeHarness();
    const run = await activeRun(harness);
    const open = (question: string, blocksCriticalPath: boolean): number => {
      const opened = harness.cp.ceo.openEscalation({
        runId: run.runId, question, options: ["a", "b"], ctoRecommendation: "a", whyItMatters: "the importer depends on it",
        blocksCriticalPath, openedBySessionId: run.ownerSessionId!, openedAt: harness.clock.nowIso(),
      });
      if (!opened.allowed || opened.value.escalationId === null) throw new Error(`escalation refused: ${opened.reasonCode}`);
      harness.clock.advance(1000);
      return opened.value.escalationId;
    };
    const noticeOf = (escalationId: number): OutboxMessage =>
      ceoNotices(harness).find((message) => payloadOf(message)["escalationId"] === escalationId)!;

    const resolved = open("which schema version does the importer target?", true);
    // Opened before the decision on `resolved`, and never decided itself: that decision concludes nothing here.
    const asideId = open("which log format does the importer write?", false);
    const resolvedNotice = noticeOf(resolved);
    // An outcome-unknown history: attempts made, the last one's outcome never confirmed, its journal kept.
    harness.cp.db.run(`UPDATE outbox SET attempts = 3, failure_class = 'unknown_observed',
      last_error = 'delivery unconfirmed, automatic resend held; awaiting its ACK' WHERE message_id = ?`, [resolvedNotice.messageId]);
    harness.cp.audit.record({ kind: "CEO_NOTIFICATION_CANONICAL_ATTEMPT", runId: run.runId,
      evidence: { messageId: resolvedNotice.messageId, attemptId: "attempt-1", receiver: "receiver-1" } });
    const before = rowOf(harness, resolvedNotice.messageId);
    const history = historyOf(harness, resolvedNotice.messageId);

    expect(harness.cp.ceo.resolveEscalation(run.runId, "v2", ceoSession(harness), { escalationId: resolved }))
      .toMatchObject({ allowed: true });
    const decision = harness.cp.audit.forRun(run.runId)
      .find((entry) => entry.kind === "CEO_DECISION" && entry.evidence["escalationId"] === resolved)!;
    harness.clock.advance(1000);
    const later = open("which encoding does the importer read?", true);
    harness.clock.advance(11 * MINUTE);

    const tick = await harness.cp.watchdog.tick();

    expect(rowOf(harness, resolvedNotice.messageId)).toEqual({ ...before, status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(historyOf(harness, resolvedNotice.messageId)).toEqual(history);
    expect(settlements(harness)).toHaveLength(1);
    expect(settlements(harness)[0]).toMatchObject({
      runId: run.runId,
      roleKey: "CEO",
      sessionId: resolvedNotice.targetSessionId,
      evidence: {
        messageId: resolvedNotice.messageId,
        status: "OUTCOME_UNKNOWN",
        automaticResendHeld: true,
        delivered: false,
        completed: false,
        attempts: 3,
        failureClass: "unknown_observed",
        request: { notification: "TRUE_ESCALATION", runId: run.runId, escalationId: resolved, incidentClass: "CTO_ESCALATION" },
        concludedBy: { kind: "CEO_DECISION", eventId: decision.eventId },
      },
    });
    for (const valid of [noticeOf(asideId), noticeOf(later)]) expect(rowOf(harness, valid.messageId)["status"]).toBe("PENDING");

    // Settled rows leave the watchdog-overdue set; valid ones stay in it.
    expect(outboxOverdue(tick)).not.toContain(resolvedNotice.messageId);
    expect(outboxOverdue(tick)).toEqual(expect.arrayContaining([noticeOf(asideId).messageId, noticeOf(later).messageId]));

    // Idempotent: a repeated sweep writes no second COVERED row and changes nothing.
    const settledRow = rowOf(harness, resolvedNotice.messageId);
    await harness.cp.watchdog.tick();
    expect(settlements(harness)).toHaveLength(1);
    expect(rowOf(harness, resolvedNotice.messageId)).toEqual(settledRow);

    // And the redelivery set: a recovered CEO is handed the valid notice, never the settled one.
    expect(harness.cp.bindings.revoke(roleKeyFor(Role.CEO), "CEO runtime lost").allowed).toBe(true);
    const recovered = bindCeo(harness);
    harness.cp.outbox.claimDeliverable();
    expect(rowOf(harness, noticeOf(later).messageId)).toMatchObject({ status: "PENDING", target_session_id: recovered });
    expect(rowOf(harness, resolvedNotice.messageId)).toEqual(settledRow);
  });

  it("a stall notice whose run is now CANCELLED, in the same instant as the notice: COVERED and bound to the cancel transition", async () => {
    const harness = makeHarness();
    const run = await activeRun(harness);
    harness.clock.advance(2 * HOUR + 1);
    waitsOf(harness).routeWatchdogStalls((await harness.cp.watchdog.tick()).stalls);
    const stall = ceoNotices(harness).find((message) => payloadOf(message)["incidentClass"] === "RUN_STALLED")!;
    expect(rowOf(harness, stall.messageId)["status"]).toBe("PENDING");
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, stall.messageId)["status"]).toBe("PENDING");
    expect(settlements(harness)).toEqual([]);

    // No clock advance: the cancel is recorded in the notice's own millisecond, and only event order says it is later.
    expect(harness.cp.runs.transition(run.runId, RunState.CANCELLED, "cancelled by the CEO").allowed).toBe(true);
    const cancel = harness.cp.audit.forRun(run.runId)
      .filter((entry) => entry.kind === "RUN_TRANSITION" && entry.evidence["to"] === RunState.CANCELLED).at(-1)!;
    expect(cancel.at).toBe(stall.createdAt);
    // A notice that names no request, written as the run ends, reports that end: the end does not conclude it.
    expect(harness.cp.ceo.notify(NotificationKind.CRITICAL_SYSTEM_FAILURE, run.runId, { blocker: "cancelled with its branch kept" }).allowed)
      .toBe(true);
    const report = ceoNotices(harness).find((message) => payloadOf(message)["blocker"] === "cancelled with its branch kept")!;
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, report.messageId)["status"]).toBe("PENDING");

    expect(rowOf(harness, stall.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({
        messageId: stall.messageId,
        request: expect.objectContaining({ incidentClass: "RUN_STALLED", stall: "run", resource: run.runId }),
        concludedBy: { kind: "RUN_ENDED", eventId: cancel.eventId, runState: RunState.CANCELLED },
      }),
    })]);
  });

  it("a claim stall notice: COVERED by its claim's expiry once its episode is closed, PENDING while it is open", async () => {
    const harness = makeHarness();
    bindCeo(harness);
    const seeded = seedRun({ db: harness.cp.db, clock: harness.clock, repoPath: harness.repoPath });
    harness.clock.advance(HOUR + 1);
    waitsOf(harness).routeWatchdogStalls((await harness.cp.watchdog.tick()).stalls);
    const stall = ceoNotices(harness).find((message) => payloadOf(message)["stall"] === "claim")!;
    const claimId = payloadOf(stall)["resource"] as string;
    expect(harness.cp.claims.expireOverdue()).toBe(1);

    // The claim expired, but nothing has moved the run: the episode's notice still stands for it.
    harness.clock.advance(1000);
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, stall.messageId)["status"]).toBe("PENDING");

    expect(harness.cp.runs.transition(seeded.runId, RunState.BLOCKED, "waiting on the claim's owner").allowed).toBe(true);
    harness.clock.advance(1000);
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, stall.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({ messageId: stall.messageId, concludedBy: { kind: "CLAIM_EXPIRED", eventId: null, claimId } }),
    })]);
  });

  it("a delivery stall notice: COVERED once its oldest stalled message is ACKed and none queued with it still waits", async () => {
    const harness = makeHarness();
    bindCeo(harness);
    const seeded = seedRun({ db: harness.cp.db, clock: harness.clock, repoPath: harness.repoPath, claim: false });
    const queue = (key: string): string => {
      const queued = harness.cp.outbox.enqueue({ idempotencyKey: key, roleKey: seeded.roleKey, bindingGeneration: 1,
        targetSessionId: seeded.sessionId, runId: seeded.runId, kind: MessageKind.RUN_DISPATCH, payload: { taskId: key } });
      if (!queued.allowed) throw new Error(queued.message);
      return queued.value.messageId;
    };
    const queuedTogether = [queue("first"), queue("second")];
    harness.clock.advance(11 * MINUTE);
    waitsOf(harness).routeWatchdogStalls((await harness.cp.watchdog.tick()).stalls);
    const stall = ceoNotices(harness).find((message) => payloadOf(message)["incidentClass"] === "DELIVERY_STALLED")!;
    const oldest = payloadOf(stall)["resource"] as string;
    expect(queuedTogether).toContain(oldest);
    const ack = (messageId: string) => expect(harness.cp.outbox.acknowledge(messageId, seeded.sessionId, 1, "inc-1").allowed).toBe(true);

    ack(oldest);
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, stall.messageId)["status"]).toBe("PENDING");

    ack(queuedTogether.find((messageId) => messageId !== oldest)!);
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, stall.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({
        messageId: stall.messageId,
        concludedBy: { kind: "MESSAGE_ACKED", eventId: null, ackedMessageId: oldest, ackedAt: rowOf(harness, oldest)["acked_at"] },
      }),
    })]);
  });

  it("a review notice: COVERED by the CEO's CONFIRM of that candidate", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const review = ceoNotices(harness).find((message) => payloadOf(message)["notification"] === "READY_FOR_CEO_REVIEW")!;
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, review.messageId)["status"]).toBe("PENDING");

    // Decided in the notice's own millisecond: event order, not the clock, puts the decision after the review.
    const confirmed = harness.cp.ceo.submitCeoDecision({
      runId: driven.runId, decision: "CONFIRM", candidateSnapshotDigest: driven.candidateSnapshotDigest,
      ceoSessionId: ceoSession(harness), rationale: "ship it",
    });
    if (!confirmed.allowed) throw new Error(`${confirmed.reasonCode}: ${confirmed.message}`);
    const decision = harness.cp.audit.forRun(driven.runId).filter((entry) => entry.kind === "CEO_DECISION").at(-1)!;
    expect(decision.at).toBe(review.createdAt);
    await harness.cp.watchdog.tick();

    expect(rowOf(harness, review.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({
        messageId: review.messageId,
        request: expect.objectContaining({ candidateSnapshotDigest: driven.candidateSnapshotDigest }),
        concludedBy: { kind: "CEO_DECISION", eventId: decision.eventId },
      }),
    })]);
  });

  it("a review reminder is bound to the review it was written for: FINAL_REVISE settles it after the candidate is up again, and the new reminder stays", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const waits = waitsOf(harness, { ceoReviewMs: HOUR });
    const reminders = () => ceoNotices(harness).filter((message) => payloadOf(message)["step"] === "RENOTIFY");
    const packetNotice = ceoNotices(harness).find((message) => payloadOf(message)["notification"] === "READY_FOR_CEO_REVIEW")!;

    harness.clock.advance(HOUR);
    expect((await waits.sweep(vi.fn())).taken).toEqual([expect.objectContaining({ kind: "CEO_REVIEW", step: "RENOTIFY" })]);
    const old = reminders()[0]!;

    // The FINAL_REVISE hands the run back to its owner at once.
    expect(harness.cp.ceo.submitCeoDecision({
      runId: driven.runId, decision: "FINAL_REVISE", candidateSnapshotDigest: driven.candidateSnapshotDigest,
      ceoSessionId: ceoSession(harness), rationale: "add a regression test",
    })).toMatchObject({ allowed: true, value: { state: RunState.ACTIVE } });
    const revised = harness.cp.audit.forRun(driven.runId).filter((entry) => entry.kind === "CEO_DECISION").at(-1)!;
    // The same candidate is up for review again before any sweep, and its wait is reminded in turn.
    expect(harness.cp.runs.transition(driven.runId, RunState.READY_FOR_CEO_REVIEW, "the same candidate is up for review again",
      { candidateSnapshotDigest: driven.candidateSnapshotDigest }).allowed).toBe(true);
    harness.clock.advance(HOUR);
    expect((await waits.sweep(vi.fn())).taken).toEqual([expect.objectContaining({ kind: "CEO_REVIEW", step: "RENOTIFY" })]);
    const fresh = reminders().find((message) => message.messageId !== old.messageId)!;

    await harness.cp.watchdog.tick();

    for (const settled of [old, packetNotice]) {
      expect(rowOf(harness, settled.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    }
    expect(settlements(harness).map((entry) => [entry.evidence["messageId"], entry.evidence["concludedBy"]])).toEqual(expect.arrayContaining([
      [old.messageId, { kind: "CEO_DECISION", eventId: revised.eventId }],
      [packetNotice.messageId, { kind: "CEO_DECISION", eventId: revised.eventId }],
    ]));
    expect(settlements(harness)).toHaveLength(2);
    expect(rowOf(harness, fresh.messageId)["status"]).toBe("PENDING");
  });

  /** Prose of exactly `length` characters, which no credential shape matches. */
  const goalOf = (length: number): string => "make app() return 2 for every downstream caller. ".repeat(Math.ceil(length / 49)).slice(0, length);
  /** The packet's audit record, which the audit cuts at its string limit. */
  const packetRecords = (harness: Harness, runId: string) => harness.cp.audit.forRun(runId)
    .filter((entry) => entry.kind === "CEO_NOTIFICATION" && entry.evidence["notification"] === "READY_FOR_CEO_REVIEW");
  const cancelled = (harness: Harness, runId: string) => {
    expect(harness.cp.runs.transition(runId, RunState.CANCELLED, "cancelled by the CEO").allowed).toBe(true);
    return harness.cp.audit.forRun(runId).filter((entry) => entry.kind === "RUN_TRANSITION" && entry.evidence["to"] === RunState.CANCELLED).at(-1)!;
  };

  it.each([100, 2_100])("a review packet notice with a %i-character goal is bound by its id: COVERED once its run is cancelled", async (length) => {
    const harness = makeHarness();
    const goal = goalOf(length);
    const driven = await atReview(harness, goal);
    const review = ceoNotices(harness).find((message) => payloadOf(message)["notification"] === "READY_FOR_CEO_REVIEW")!;
    expect(payloadOf(review)["goal"]).toBe(goal);
    const [record] = packetRecords(harness, driven.runId);
    expect(record?.evidence["messageId"]).toBe(review.messageId);
    expect(record?.evidence["goal"] === goal).toBe(length < 2_000);

    const cancel = cancelled(harness, driven.runId);
    await harness.cp.watchdog.tick();
    expect(rowOf(harness, review.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({
        messageId: review.messageId,
        concludedBy: { kind: "RUN_ENDED", eventId: cancel.eventId, runState: RunState.CANCELLED },
      }),
    })]);
  });

  it.each([
    [100, "REJECTED"],
    [2_100, "PENDING"],
  ])("a packet notice whose record names no message is matched by its key's digest: a %i-character goal leaves it %s", async (length, status) => {
    const harness = makeHarness();
    const run = await activeRun(harness);
    const candidateSnapshotDigest = `sha256:${"c".repeat(64)}`;
    const goal = goalOf(length);
    const humanGate: string[] = [];
    // The shape `ProductionGate.buildPacket` wrote before its record named the notice: the review entry, the notice, the record.
    expect(harness.cp.runs.transition(run.runId, RunState.READY_FOR_CEO_REVIEW, "production-ready packet assembled",
      { candidateSnapshotDigest }).allowed).toBe(true);
    const ceo = harness.cp.bindings.active(roleKeyFor(Role.CEO))!;
    const queued = harness.cp.outbox.enqueue({
      idempotencyKey: `notify:READY_FOR_CEO_REVIEW:${run.runId}:${digestOf({ goal, candidateSnapshotDigest, humanGate })}`,
      roleKey: ceo.roleKey, bindingGeneration: ceo.bindingGeneration, targetSessionId: ceo.sessionId, runId: run.runId,
      kind: MessageKind.CEO_NOTIFICATION,
      payload: { notification: "READY_FOR_CEO_REVIEW", runId: run.runId, goal, candidateSnapshotDigest, humanGate },
    });
    if (!queued.allowed) throw new Error(queued.message);
    expect(harness.cp.audit.record({ kind: "CEO_NOTIFICATION", runId: run.runId, roleKey: ceo.roleKey,
      evidence: { notification: "READY_FOR_CEO_REVIEW", goal, candidateSnapshotDigest, humanGate } }).allowed).toBe(true);

    cancelled(harness, run.runId);
    await harness.cp.watchdog.tick();
    // A goal the audit cut gives another digest, so the record never stands for the notice.
    expect(rowOf(harness, queued.value.messageId)["status"]).toBe(status);
    expect(settlements(harness)).toHaveLength(status === "REJECTED" ? 1 : 0);
  });
});

describe("a retargeted CEO notice keeps its link to the request it was written for", () => {
  /**
   * The shape `ProductionGate.openEscalation` wrote before its notice named its escalation: the CTO_ESCALATION record,
   * then the notice (`ProductionGate.notify`, keyed by its payload's digest) whose CEO_NOTIFICATION record names neither
   * the notice nor the escalation, then BLOCKED for a critical-path one. Without its record, the notice alone.
   */
  const legacyEscalation = (harness: Harness, runId: string, question: string, blocksCriticalPath: boolean, withRecord = true) => {
    const fields = { question, options: ["a", "b"], recommendation: "a", blocksCriticalPath };
    const opened = harness.cp.audit.record({ kind: "CTO_ESCALATION", runId, evidence: fields });
    if (!opened.allowed) throw new Error(opened.message);
    const payload = { ...fields, whyItMatters: "the importer depends on it" };
    if (withRecord) {
      expect(harness.cp.ceo.notify(NotificationKind.TRUE_ESCALATION, runId, payload).allowed).toBe(true);
    } else {
      const ceo = harness.cp.bindings.active(roleKeyFor(Role.CEO))!;
      const queued = harness.cp.outbox.enqueue({
        idempotencyKey: `notify:TRUE_ESCALATION:${runId}:${digestOf(payload)}`,
        roleKey: ceo.roleKey, bindingGeneration: ceo.bindingGeneration, targetSessionId: ceo.sessionId, runId,
        kind: MessageKind.CEO_NOTIFICATION,
        payload: { notification: "TRUE_ESCALATION", runId, ...payload },
      });
      if (!queued.allowed) throw new Error(queued.message);
    }
    if (blocksCriticalPath) {
      expect(harness.cp.runs.transition(runId, RunState.BLOCKED, "CEO_DECISION_REQUIRED", { question }).allowed).toBe(true);
    }
    harness.clock.advance(1000);
    const notice = ceoNotices(harness).find((message) => payloadOf(message)["question"] === question)!;
    expect(payloadOf(notice)["escalationId"]).toBeUndefined();
    const record = harness.cp.audit.forRun(runId)
      .find((entry) => entry.kind === "CEO_NOTIFICATION" && entry.evidence["question"] === question);
    expect(record?.evidence["messageId"]).toBeUndefined();
    return { escalationId: opened.value, notice, recordEventId: record?.eventId ?? null };
  };

  /** The CEO is replaced: every unsettled notice is retargeted in place to the new holder. */
  const replaceCeo = (harness: Harness, notices: OutboxMessage[]): { sessionId: string; generation: number } => {
    expect(harness.cp.bindings.revoke(roleKeyFor(Role.CEO), "CEO runtime lost").allowed).toBe(true);
    const sessionId = bindCeo(harness);
    const generation = harness.cp.bindings.active(roleKeyFor(Role.CEO))!.bindingGeneration;
    for (const notice of notices) {
      expect(notice.bindingGeneration).not.toBe(generation);
      expect(rowOf(harness, notice.messageId)).toMatchObject({
        message_id: notice.messageId, idempotency_key: notice.idempotencyKey, status: "PENDING", reason_code: "OUTBOX_RETARGETED",
        binding_generation: generation, target_session_id: sessionId,
      });
    }
    return { sessionId, generation };
  };

  it("an escalation notice that named no escalation, retargeted: COVERED by the CEO_DECISION on that escalation, bound to its chain", async () => {
    const harness = makeHarness();
    const run = await activeRun(harness);
    const resolved = legacyEscalation(harness, run.runId, "which schema version does the importer target?", true);
    // Opened before the decision on `resolved`, and never decided itself: that decision concludes nothing here.
    const aside = legacyEscalation(harness, run.runId, "which log format does the importer write?", false);
    const ceo = replaceCeo(harness, [resolved.notice, aside.notice]);

    expect(harness.cp.ceo.resolveEscalation(run.runId, "v2", ceo.sessionId, { escalationId: resolved.escalationId }))
      .toMatchObject({ allowed: true });
    const decision = harness.cp.audit.forRun(run.runId)
      .find((entry) => entry.kind === "CEO_DECISION" && entry.evidence["escalationId"] === resolved.escalationId)!;
    const later = legacyEscalation(harness, run.runId, "which encoding does the importer read?", true);
    await harness.cp.watchdog.tick();

    expect(rowOf(harness, resolved.notice.messageId)).toMatchObject({ status: "REJECTED", reason_code: "CEO_NOTIFICATION_COVERED" });
    expect(settlements(harness)).toEqual([expect.objectContaining({
      runId: run.runId,
      evidence: expect.objectContaining({
        messageId: resolved.notice.messageId,
        priorReasonCode: "OUTBOX_RETARGETED",
        generation: ceo.generation,
        targetSessionId: ceo.sessionId,
        request: {
          notification: "TRUE_ESCALATION", runId: run.runId, escalationId: resolved.escalationId, writtenWith: resolved.recordEventId,
        },
        concludedBy: { kind: "CEO_DECISION", eventId: decision.eventId },
      }),
    })]);
    for (const open of [aside, later]) expect(rowOf(harness, open.notice.messageId)["status"]).toBe("PENDING");
  });

  it("a retargeted escalation notice whose record is missing stays PENDING, its escalation decided and its run ended", async () => {
    const harness = makeHarness();
    const run = await activeRun(harness);
    const broken = legacyEscalation(harness, run.runId, "which schema version does the importer target?", true, false);
    expect(broken.recordEventId).toBeNull();
    const ceo = replaceCeo(harness, [broken.notice]);
    expect(harness.cp.ceo.resolveEscalation(run.runId, "v2", ceo.sessionId, { escalationId: broken.escalationId }))
      .toMatchObject({ allowed: true });
    expect(harness.cp.runs.transition(run.runId, RunState.CANCELLED, "cancelled by the CEO").allowed).toBe(true);
    await harness.cp.watchdog.tick();

    expect(rowOf(harness, broken.notice.messageId)).toMatchObject({ status: "PENDING", reason_code: "OUTBOX_RETARGETED" });
    expect(settlements(harness)).toEqual([]);
  });

  it("a retargeted escalation notice whose escalation is still open stays PENDING, even with its run COMPLETED", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    expect(harness.cp.ceo.submitCeoDecision({
      runId: driven.runId, decision: "CONFIRM", candidateSnapshotDigest: driven.candidateSnapshotDigest,
      ceoSessionId: ceoSession(harness), rationale: "ship it",
    }).allowed).toBe(true);
    for (const state of [RunState.MERGING, RunState.POST_MERGE_VERIFYING]) {
      expect(harness.cp.runs.transition(driven.runId, state, "merged").allowed).toBe(true);
    }
    expect(harness.cp.runs.transition(driven.runId, RunState.COMPLETED, "verified after merge", {},
      harness.cp.daemonFinalizationAuthorities().completion).allowed).toBe(true);
    expect(harness.cp.runs.get(driven.runId)?.state).toBe(RunState.COMPLETED);
    // The chain is whole: only a record that concluded this escalation is missing, and the CONFIRM is another request's.
    const open = legacyEscalation(harness, driven.runId, "which log format does the importer write?", false);
    expect(open.recordEventId).not.toBeNull();
    replaceCeo(harness, [open.notice]);
    await harness.cp.watchdog.tick();

    expect(rowOf(harness, open.notice.messageId)).toMatchObject({ status: "PENDING", reason_code: "OUTBOX_RETARGETED" });
    expect(settlements(harness).map((entry) => entry.evidence["messageId"])).not.toContain(open.notice.messageId);
  });
});
