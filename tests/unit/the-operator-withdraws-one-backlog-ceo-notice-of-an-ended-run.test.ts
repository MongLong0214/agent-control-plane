import { afterAll, describe, expect, it, vi } from "vitest";

import { dispatch } from "../../src/cli/agentctl.ts";

import { ReasonCode } from "../../src/core/reason-codes.ts";
import { CEO_NOTIFICATION_WITHDRAWN } from "../../src/ceo/ceo-incident-notices.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A backlog CEO notice (`ceoNoticeBacklogSql`) is touched by nothing automatic, so the watchdog reports it as a stall
 * for good. `withdraw_backlog_ceo_notice` withdraws exactly the one the operator names, once its run has ended and
 * nothing of it was delivered, and refuses every other row with nothing changed.
 */

const OP = "withdraw_backlog_ceo_notice";
const UNDELIVERED =
  "the row was never delivered: no attempt, no sent_at, no acked_at, no relay destination, and no delivery attempt, failure or unknown outcome recorded for it";
const BACKLOG = "the row is backlog: withheld CANONICAL_TRANSPORT_NOT_ATTACHED, with no incidentClass, correlation or episode in its payload";

const setup = (runState: "CANCELLED" | "ACTIVE" = "CANCELLED") => {
  const harness = makeHarness();
  const ceo = harness.cp.sessions.create({ provider: "scripted", model: "ceo" });
  expect(harness.cp.sessions.transition(ceo.sessionId, SessionLifecycle.READY, "test").reasonCode).toBe(ReasonCode.OK);
  const bound = harness.cp.bindings.bind({ roleKey: roleKeyFor(Role.CEO), role: Role.CEO, sessionId: ceo.sessionId });
  if (!bound.allowed) throw new Error(`CEO binding failed: ${bound.message}`);
  const run = seedRun({ db: harness.cp.db, clock: harness.clock, repoPath: harness.repoPath, claim: false, state: runState });

  const notice = (key: string, options: { withheld?: boolean; payload?: Record<string, unknown>; runId?: string | null } = {}): string => {
    const queued = harness.cp.outbox.enqueue({
      idempotencyKey: key, roleKey: bound.value.roleKey, bindingGeneration: bound.value.bindingGeneration,
      targetSessionId: ceo.sessionId, runId: options.runId === undefined ? run.runId : options.runId,
      kind: MessageKind.CEO_NOTIFICATION,
      payload: options.payload ?? { notification: "CRITICAL_SYSTEM_FAILURE", code: "BUZZ_MENTION_SUBSCRIBER_STALE" },
    });
    if (!queued.allowed) throw new Error(`enqueue failed: ${queued.message}`);
    if (options.withheld !== false) {
      harness.cp.audit.record({
        kind: "CEO_NOTIFICATION_ROUTE_UNAVAILABLE", reasonCode: ReasonCode.CEO_CONVERSATION_UNAVAILABLE,
        evidence: { messageId: queued.value.messageId, targetSessionId: ceo.sessionId, reason: "CANONICAL_TRANSPORT_NOT_ATTACHED" },
      });
    }
    return queued.value.messageId;
  };
  const row = (messageId: string) => harness.cp.db.get<{ status: string; reason_code: string | null; payload_json: string }>(
    `SELECT status, reason_code, payload_json FROM outbox WHERE message_id = ?`, [messageId],
  );
  const withdraw = (parameters: Record<string, string>, dryRun = false) =>
    harness.cp.repair.execute({ operationId: OP, parameters, authorizedBy: "HERMES", dryRun });
  const withdrawals = () => harness.cp.db.all<{ reason_code: string; run_id: string | null; role_key: string | null; session_id: string | null; evidence_json: string }>(
    `SELECT reason_code, run_id, role_key, session_id, evidence_json FROM audit_events WHERE kind = ? ORDER BY event_id`,
    [CEO_NOTIFICATION_WITHDRAWN],
  );
  return { harness, ceo, run, notice, row, withdraw, withdrawals };
};

/** The preconditions a refusal reports unsatisfied. */
const unmet = (decision: { evidence: unknown }): string[] =>
  ((decision.evidence as { preconditions?: Array<{ precondition: string; satisfied: boolean }> }).preconditions ?? [])
    .filter((check) => !check.satisfied).map((check) => check.precondition);

describe("withdraw_backlog_ceo_notice", () => {
  it("a dry run changes nothing; executing withdraws exactly the named row, keeps its body, and records it", async () => {
    const { harness, ceo, run, notice, row, withdraw, withdrawals } = setup();
    const first = notice("backlog:1");
    const second = notice("backlog:2");
    const body = row(first)!.payload_json;

    const dry = await withdraw({ messageId: first }, true);
    expect(dry.reasonCode).toBe(ReasonCode.OK);
    expect(dry.allowed && dry.value.changes).toBe(1);
    expect(row(first)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);

    const done = await withdraw({ messageId: first });
    expect(done.reasonCode).toBe(ReasonCode.OK);
    expect(done.allowed && done.value.changes).toBe(1);
    expect(row(first)).toEqual({ status: "REJECTED", reason_code: ReasonCode.CEO_NOTICE_BACKLOG_WITHDRAWN, payload_json: body });
    expect(row(second)!.status).toBe("PENDING");
    const [recorded, ...rest] = withdrawals();
    expect(rest).toEqual([]);
    expect(recorded).toMatchObject({
      reason_code: ReasonCode.CEO_NOTICE_BACKLOG_WITHDRAWN, run_id: run.runId, role_key: roleKeyFor(Role.CEO), session_id: ceo.sessionId,
    });
    expect(JSON.parse(recorded!.evidence_json)).toEqual({
      messageId: first, status: "PENDING", runState: "CANCELLED", attempts: 0, sentAt: null,
      backlogReason: "CANONICAL_TRANSPORT_NOT_ATTACHED",
    });

    // The doctor's pending CEO notices and the watchdog's outbox stalls read PENDING only: the withdrawn row leaves both.
    expect(harness.cp.outbox.deliveryReadback().pendingCeoNotifications.map((pending) => pending.messageId)).toEqual([second]);
    harness.clock.advance(24 * 60 * 60 * 1000);
    const stalled = (await harness.cp.watchdog.tick()).stalls.filter((stall) => stall.kind === "outbox").map((stall) => stall.id);
    expect(stalled).toContain(second);
    expect(stalled).not.toContain(first);

    // Once withdrawn it is not PENDING, so a second withdrawal is refused.
    expect((await withdraw({ messageId: first })).reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
  });

  it("refuses a missing row, another kind, an extra parameter, a row that is not backlog, and one with no ended run", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    const missing = await withdraw({ messageId: "msg_missing" });
    expect(missing.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
    expect(unmet(missing)).toContain("messageId is the only parameter and names an outbox row");

    const other = notice("backlog:other-kind");
    harness.cp.db.run(`UPDATE outbox SET kind = ? WHERE message_id = ?`, [MessageKind.RUN_DISPATCH, other]);
    expect(unmet(await withdraw({ messageId: other }))).toContain("the row is a CEO_NOTIFICATION");

    const named = notice("backlog:extra-parameter");
    expect(unmet(await withdraw({ messageId: named, roleKey: roleKeyFor(Role.CEO) })))
      .toEqual(["messageId is the only parameter and names an outbox row"]);

    const notWithheld = notice("not-backlog:not-withheld", { withheld: false });
    const incident = notice("not-backlog:incident", {
      payload: {
        notification: "CRITICAL_SYSTEM_FAILURE", incidentClass: "DELIVERY_STALLED",
        correlation: "ceo-incident:DELIVERY_STALLED:PRIMARY_CTO:p", episode: "2026-11-13T00:00:00.000Z",
      },
    });
    for (const messageId of [notWithheld, incident]) {
      expect(unmet(await withdraw({ messageId }))).toEqual([BACKLOG]);
    }

    const noRun = notice("backlog:no-run", { runId: null });
    expect(unmet(await withdraw({ messageId: noRun }))).toEqual(["the row names a run in a terminal state"]);

    for (const messageId of [named, notWithheld, incident, noRun]) expect(row(messageId)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a backlog row whose run has not ended", async () => {
    const { notice, row, withdraw, withdrawals } = setup("ACTIVE");
    const messageId = notice("backlog:live-run");
    const refused = await withdraw({ messageId });
    expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
    expect(unmet(refused)).toEqual(["the row names a run in a terminal state"]);
    expect(row(messageId)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a backlog row with a delivery attempt or a sent_at, including one that changed after its dry run", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    const attempted = notice("backlog:attempted");
    const sent = notice("backlog:sent");
    for (const messageId of [attempted, sent]) {
      expect((await withdraw({ messageId }, true)).reasonCode).toBe(ReasonCode.OK);
    }
    harness.cp.db.run(`UPDATE outbox SET attempts = 1 WHERE message_id = ?`, [attempted]);
    harness.cp.db.run(`UPDATE outbox SET sent_at = ? WHERE message_id = ?`, [harness.clock.nowIso(), sent]);

    for (const messageId of [attempted, sent]) {
      const refused = await withdraw({ messageId });
      expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
      expect(unmet(refused)).toEqual([UNDELIVERED]);
      expect(row(messageId)!.status).toBe("PENDING");
    }
    expect(withdrawals()).toEqual([]);
    const refusals = harness.cp.db.all<{ evidence_json: string }>(
      `SELECT evidence_json FROM audit_events WHERE kind = 'REPAIR_REFUSED' ORDER BY event_id`,
    ).map((event) => (JSON.parse(event.evidence_json) as { operationId: string }).operationId);
    expect(refusals).toEqual([OP, OP]);
  });

  it("reads every precondition again in the transaction that writes: a send landing after the plan refuses it", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    const messageId = notice("backlog:raced");
    const db = harness.cp.db;
    const txDecision = db.txDecision.bind(db);
    db.txDecision = ((fn) => {
      db.run(`UPDATE outbox SET attempts = 1 WHERE message_id = ?`, [messageId]);
      return txDecision(fn);
    }) as typeof db.txDecision;
    const refused = await withdraw({ messageId });
    expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
    expect((refused.evidence as { unmet: string[] }).unmet).toEqual([UNDELIVERED]);
    expect(row(messageId)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a backlog row with a recorded delivery attempt, failure or unknown outcome", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    for (const kind of ["CEO_NOTIFICATION_CANONICAL_ATTEMPT", "CEO_NOTIFICATION_DELIVERY_FAILED", "CEO_NOTIFICATION_LEGACY_OUTCOME_UNKNOWN"]) {
      const messageId = notice(`backlog:history:${kind}`);
      harness.cp.audit.record({ kind, evidence: { messageId } });
      const refused = await withdraw({ messageId });
      expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
      expect(unmet(refused)).toEqual([UNDELIVERED]);
      const evidence = (refused.evidence as { preconditions: Array<{ evidence: { deliveryRecords: number } }> }).preconditions[0]!.evidence;
      expect(evidence.deliveryRecords).toBe(1);
      expect(row(messageId)!.status).toBe("PENDING");
    }
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a backlog row the relay recorded a destination for, whatever its outcome", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    for (const outcome of ["PENDING_SEND", "ACCEPTED", "UNKNOWN"]) {
      const messageId = notice(`backlog:destination:${outcome}`);
      harness.cp.db.run(
        `INSERT INTO outbox_sent_destinations (message_id, room, recipient, outcome, sent_at) VALUES (?, 'ceo-room', 'actor:ceo', ?, ?)`,
        [messageId, outcome, harness.clock.nowIso()],
      );
      const refused = await withdraw({ messageId });
      expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
      expect(unmet(refused)).toEqual([UNDELIVERED]);
      const evidence = (refused.evidence as { preconditions: Array<{ evidence: { sentDestinations: number } }> }).preconditions[0]!.evidence;
      expect(evidence.sentDestinations).toBe(1);
      expect(row(messageId)!.status).toBe("PENDING");
    }
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a same-session CEO rebind landing between the plan and the write", async () => {
    const { harness, notice, row, withdraw, withdrawals } = setup();
    const messageId = notice("backlog:rebound");
    const before = harness.cp.db.get<{ binding_generation: number; target_session_id: string }>(
      `SELECT binding_generation, target_session_id FROM outbox WHERE message_id = ?`, [messageId],
    )!;
    const db = harness.cp.db;
    const txDecision = db.txDecision.bind(db);
    db.txDecision = ((fn) => {
      db.run(`UPDATE outbox SET binding_generation = binding_generation + 1 WHERE message_id = ?`, [messageId]);
      return txDecision(fn);
    }) as typeof db.txDecision;
    const refused = await withdraw({ messageId });
    expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
    const { planned, observed, unmet: failed } = refused.evidence as {
      planned: { bindingGeneration: number; targetSessionId: string };
      observed: { bindingGeneration: number; targetSessionId: string };
      unmet: string[];
    };
    expect(failed).toEqual([]);
    expect(planned).toMatchObject({ bindingGeneration: before.binding_generation, targetSessionId: before.target_session_id });
    expect(observed).toMatchObject({ bindingGeneration: before.binding_generation + 1, targetSessionId: before.target_session_id });
    expect(row(messageId)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a withheld notice carrying any one incident field", async () => {
    const { notice, row, withdraw, withdrawals } = setup();
    for (const field of [
      { incidentClass: "DELIVERY_STALLED" },
      { correlation: "ceo-incident:DELIVERY_STALLED:PRIMARY_CTO:p" },
      { episode: "2026-11-13T00:00:00.000Z" },
      { incidentClass: 7 },
    ]) {
      const messageId = notice(`backlog:partial:${Object.keys(field)[0]}:${String(Object.values(field)[0])}`, {
        payload: { notification: "CRITICAL_SYSTEM_FAILURE", ...field },
      });
      const refused = await withdraw({ messageId });
      expect(unmet(refused)).toEqual([BACKLOG]);
      const evidence = (refused.evidence as { preconditions: Array<{ evidence: { incidentFields: string | null } }> }).preconditions[0]!.evidence;
      expect(evidence.incidentFields).toBe(Object.keys(field)[0]);
      expect(row(messageId)!.status).toBe("PENDING");
    }
    expect(withdrawals()).toEqual([]);
  });

  it("refuses a request naming a run that does not exist, dry run or not, with nothing changed", async () => {
    const { harness, notice, row, withdrawals } = setup();
    const messageId = notice("backlog:missing-run");
    for (const dryRun of [true, false]) {
      const refused = await harness.cp.repair.execute({
        operationId: OP, parameters: { messageId }, authorizedBy: "HERMES", dryRun, runId: "run_missing",
      });
      expect(refused.reasonCode).toBe(ReasonCode.REPAIR_PRECONDITION_UNMET);
      expect(refused.evidence).toEqual({ operationId: OP, runId: "run_missing" });
    }
    expect(row(messageId)!.status).toBe("PENDING");
    expect(withdrawals()).toEqual([]);
    expect(harness.cp.db.all(`SELECT 1 FROM audit_events WHERE kind = 'REPAIR_REFUSED' AND run_id = 'run_missing'`)).toHaveLength(2);
    expect(harness.cp.db.all(`SELECT 1 FROM audit_events WHERE kind IN ('REPAIR_DRY_RUN', 'REPAIR_EXECUTED')`)).toEqual([]);
  });
});

describe("agentctl repair parameters", () => {
  it("refuses a repeated parameter key before contacting the daemon", async () => {
    const request = vi.fn();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const sub of ["dry-run", "execute"]) {
        const code = await dispatch({ request }, "repair", [sub, OP, "messageId=a", "messageId=b"], false);
        expect(code).toBe(2);
      }
      expect(request).not.toHaveBeenCalled();
      expect(String(stderr.mock.calls[0]?.[0])).toContain("repeated repair parameter: messageId");
    } finally {
      stderr.mockRestore();
    }
  });
});
