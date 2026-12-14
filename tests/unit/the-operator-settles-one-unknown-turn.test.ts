import { afterAll, describe, expect, it } from "vitest";

import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1605: a Buzz turn its CTO never answered nor acknowledged reads TURN_OUTCOME_UNKNOWN for good. `settle_unknown_turn`
 * settles the one turn the operator names, with the operator's classification of it and the evidence for that, and
 * refuses every other row with nothing changed. A settled turn is still a spent nonce: a re-delivery never runs it again.
 */

const OP = "settle_unknown_turn";
const OWNER = "npub-owner";
const DAY = 24 * 60 * 60 * 1000;
const NAMED = "nonce, classification and note are the only parameters, and nonce names a claimed Buzz turn";
const CLASSIFIED = "classification is INFORMATIONAL or SUPERSEDED, and note is not blank and at most 200 characters";
const UNRESOLVED = "the turn has no repliedAt, noReplyAt or settledAt";
const OLD = "the turn was claimed more than 24 hours ago";
const DELIVERED = "the turn's message (outbox message_id = its turnRequestId), when there is one, was delivered or is terminal: SENT, ACKED, EXPIRED or REJECTED, never PENDING or IN_FLIGHT; a turn with no such row (a direct-to-CEO request) has nothing left to deliver";

const setup = () => {
  const harness = makeHarness();
  const guard = new IngressGuard(harness.cp.db, harness.clock, harness.cp.audit, { buzz: { allowedActors: [OWNER] } });
  const request = (nonce: string) => ({ channel: "buzz" as const, actor: OWNER, conversation: "room", nonce, payload: { type: "BUZZ_MESSAGE", text: nonce } });
  /** One admitted Buzz message whose turn was claimed and never resolved: its peer message is in `status`, or there is none. */
  const turn = (nonce: string, status: "SENT" | "PENDING" | "EXPIRED" | null = "SENT"): string => {
    const messageId = status === null ? `msg_${nonce}` : peerMessage(`peer:${nonce}`);
    if (status !== null && status !== "PENDING") {
      harness.cp.db.run("UPDATE outbox SET status = ?, sent_at = ? WHERE message_id = ?", [status, harness.clock.nowIso(), messageId]);
    }
    expect(guard.admit(request(nonce)).allowed).toBe(true);
    const claimed = guard.claimTurn("buzz", nonce, { turnRequestId: messageId, sessionDigest: "s", promptDigest: "p", bindingDigest: "b" });
    expect(claimed.allowed).toBe(true);
    return nonce;
  };
  const row = (nonce: string) => harness.cp.db.get<{ payload_json: string; turn_claim_json: string }>(
    "SELECT payload_json, turn_claim_json FROM inbound_messages WHERE channel = 'buzz' AND nonce = ?", [nonce]);
  const claim = (nonce: string) => JSON.parse(row(nonce)!.turn_claim_json) as Record<string, unknown>;
  const settle = (parameters: Record<string, string>, dryRun = false) =>
    harness.cp.repair.execute({ operationId: OP, parameters, authorizedBy: "HERMES", dryRun });
  const records = () => harness.cp.db.all<{ reason_code: string; evidence_json: string }>(
    "SELECT reason_code, evidence_json FROM audit_events WHERE kind = 'INGRESS_TURN_SETTLED' ORDER BY event_id");
  const unknownTurns = async () =>
    (await harness.cp.doctor.run("system")).findings.find((finding) => finding.code === "TURN_OUTCOME_UNKNOWN")?.observedEvidence["outstanding"] ?? 0;
  /** A peer message for a turn, queued to a bound session: its id is what the turn's claim names. */
  let target: { roleKey: string; bindingGeneration: number; targetSessionId: string } | null = null;
  const peerMessage = (key: string): string => {
    if (target === null) {
      const holder = harness.cp.sessions.create({ provider: "scripted", model: "holder" });
      expect(harness.cp.sessions.transition(holder.sessionId, SessionLifecycle.READY, "test").reasonCode).toBe(ReasonCode.OK);
      const bound = harness.cp.bindings.bind({ roleKey: roleKeyFor(Role.CEO), role: Role.CEO, sessionId: holder.sessionId });
      if (!bound.allowed) throw new Error(`binding failed: ${bound.message}`);
      target = { roleKey: bound.value.roleKey, bindingGeneration: bound.value.bindingGeneration, targetSessionId: holder.sessionId };
    }
    const queued = harness.cp.outbox.enqueue({
      idempotencyKey: key, ...target, runId: null, kind: MessageKind.PEER_MESSAGE, payload: { text: key },
    });
    if (!queued.allowed) throw new Error(`enqueue failed: ${queued.message}`);
    return queued.value.messageId;
  };
  const message = (messageId: string) => harness.cp.db.get<{ status: string; acked_at: string | null; payload_json: string }>(
    "SELECT status, acked_at, payload_json FROM outbox WHERE message_id = ?", [messageId]);
  return { harness, guard, request, turn, row, claim, settle, records, unknownTurns, peerMessage, message };
};

/** The preconditions a refusal reports unsatisfied. */
const unmet = (decision: { evidence: unknown }): string[] =>
  ((decision.evidence as { preconditions?: Array<{ precondition: string; satisfied: boolean }> }).preconditions ?? [])
    .filter((check) => !check.satisfied).map((check) => check.precondition);

describe("settle_unknown_turn", () => {
  it("a dry run changes nothing; executing settles exactly the named turn with its classification and note, keeps its payload, and records it", async () => {
    const s = setup();
    const first = s.turn("buzz-nonce-1");
    const second = s.turn("buzz-nonce-2");
    s.harness.clock.advance(DAY + 60_000);
    const payload = s.row(first)!.payload_json;
    const note = `covered by the later event ${"ab".repeat(32)}`;
    expect(await s.unknownTurns()).toBe(2);

    const dry = await s.settle({ nonce: first, classification: "SUPERSEDED", note }, true);
    expect(dry.reasonCode).toBe(ReasonCode.OK);
    expect(dry.allowed && dry.value.changes).toBe(2);
    expect(s.claim(first)["settledAt"]).toBeUndefined();
    expect(s.records()).toEqual([]);

    const done = await s.settle({ nonce: first, classification: "SUPERSEDED", note });
    expect(done.reasonCode).toBe(ReasonCode.OK);
    expect(done.allowed && done.value.changes).toBe(2);
    expect(s.claim(first)).toMatchObject({
      turnRequestId: expect.stringMatching(/^msg_/u),
      settledAt: expect.any(String),
      settlement: { kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "SUPERSEDED", note },
    });
    expect(s.claim(first)["repliedAt"]).toBeUndefined();
    expect(s.claim(first)["noReplyAt"]).toBeUndefined();
    expect(s.row(first)!.payload_json).toBe(payload);
    expect(s.claim(second)["settledAt"]).toBeUndefined();
    const [recorded, ...rest] = s.records();
    expect(rest).toEqual([]);
    expect(recorded!.reason_code).toBe(ReasonCode.INGRESS_TURN_SETTLED);
    expect(JSON.parse(recorded!.evidence_json)).toMatchObject({
      channel: "buzz", nonce: first, kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "SUPERSEDED", rationale: expect.any(String),
    });
    expect(await s.unknownTurns()).toBe(1);

    // Settled, it is not unresolved: a second settlement is refused.
    expect(unmet(await s.settle({ nonce: first, classification: "INFORMATIONAL", note: "again" }))).toEqual([UNRESOLVED]);
  });

  it("refuses a missing turn, a missing or unknown classification, a blank note, an extra parameter, a resolved turn, and one claimed within a day", async () => {
    const s = setup();
    const young = s.turn("buzz-young");
    expect(unmet(await s.settle({ nonce: young, classification: "INFORMATIONAL", note: "an FYI" }))).toEqual([OLD]);
    s.harness.clock.advance(DAY + 60_000);
    const old = s.turn("buzz-old");
    s.harness.clock.advance(DAY + 60_000);

    expect(unmet(await s.settle({ nonce: "buzz-missing", classification: "INFORMATIONAL", note: "x" }))).toEqual([NAMED, UNRESOLVED, OLD]);
    expect(unmet(await s.settle({ nonce: old, note: "x" }))).toEqual([NAMED, CLASSIFIED]);
    expect(unmet(await s.settle({ nonce: old, classification: "ANSWERED", note: "x" }))).toEqual([CLASSIFIED]);
    expect(unmet(await s.settle({ nonce: old, classification: "INFORMATIONAL", note: "   " }))).toEqual([CLASSIFIED]);
    expect(unmet(await s.settle({ nonce: old, classification: "INFORMATIONAL", note: "x".repeat(201) }))).toEqual([CLASSIFIED]);
    expect(unmet(await s.settle({ nonce: old, classification: "INFORMATIONAL", note: "x", roleKey: "PRIMARY_CTO:p" }))).toEqual([NAMED]);

    // A turn its handler already closed keeps that fact: the operator's settlement is refused, and so is the guard's.
    const answered = s.turn("buzz-answered");
    expect(s.guard.completeNoReplyAndResolveTurn("buzz", answered).allowed).toBe(true);
    s.harness.clock.advance(DAY + 60_000);
    const before = s.row(answered)!.turn_claim_json;
    expect(unmet(await s.settle({ nonce: answered, classification: "INFORMATIONAL", note: "x" }))).toEqual([UNRESOLVED]);
    expect(s.guard.settleTurn("buzz", answered, { kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "INFORMATIONAL", note: "x" }).reasonCode)
      .toBe(ReasonCode.RESOURCE_COLLISION);
    expect(s.row(answered)!.turn_claim_json).toBe(before);
    expect(s.records()).toEqual([]);
  });

  it("a turn whose message is still SENT closes whole: the message becomes ACKED in the same settlement", async () => {
    const s = setup();
    const nonce = s.turn("buzz-sent", "SENT");
    const messageId = s.claim(nonce)["turnRequestId"] as string;
    s.harness.clock.advance(DAY + 60_000);
    const body = s.message(messageId)!.payload_json;

    const dry = await s.settle({ nonce, classification: "SUPERSEDED", note: "answered in a later thread" }, true);
    expect(dry.allowed && dry.value.changes).toBe(2);
    expect(s.message(messageId)!.status).toBe("SENT");

    // The message's status is part of what the plan read, so the in-transaction re-read compares it too.
    expect(dry.allowed && dry.value.preconditionsChecked[0]!.evidence).toMatchObject({ messageKind: MessageKind.PEER_MESSAGE, messageStatus: "SENT" });

    const done = await s.settle({ nonce, classification: "SUPERSEDED", note: "answered in a later thread" });
    expect(done.reasonCode).toBe(ReasonCode.OK);
    expect(done.allowed && done.value.changes).toBe(2);
    expect(s.message(messageId)).toEqual({ status: "ACKED", acked_at: expect.any(String), payload_json: body });
    expect(s.claim(nonce)).toMatchObject({
      settledAt: expect.any(String), settlement: { kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "SUPERSEDED" },
    });
    expect(s.records()).toHaveLength(1);
  });

  it("a turn whose message already EXPIRED is settled and the message is left as it is", async () => {
    const s = setup();
    const nonce = s.turn("buzz-expired", "EXPIRED");
    const messageId = s.claim(nonce)["turnRequestId"] as string;
    s.harness.clock.advance(DAY + 60_000);

    const done = await s.settle({ nonce, classification: "INFORMATIONAL", note: "an FYI" });
    expect(done.reasonCode).toBe(ReasonCode.OK);
    expect(done.allowed && done.value.changes).toBe(1);
    expect(s.message(messageId)).toMatchObject({ status: "EXPIRED", acked_at: null });
    expect(s.claim(nonce)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "INFORMATIONAL" } });
  });

  it("refuses a turn whose message is still PENDING: the CTO may yet be shown it; settles one with no message row, which has nothing left to deliver", async () => {
    const s = setup();
    const pending = s.turn("buzz-pending", "PENDING");
    const messageId = s.claim(pending)["turnRequestId"] as string;
    const missing = s.turn("buzz-no-message", null);
    s.harness.clock.advance(DAY + 60_000);
    const before = s.row(pending)!.turn_claim_json;

    expect(unmet(await s.settle({ nonce: pending, classification: "INFORMATIONAL", note: "an FYI" }))).toEqual([DELIVERED]);
    expect(s.message(messageId)!.status).toBe("PENDING");
    expect(s.row(pending)!.turn_claim_json).toBe(before);
    expect(s.records()).toEqual([]);
    expect((await s.settle({ nonce: missing, classification: "INFORMATIONAL", note: "an FYI" })).reasonCode).toBe(ReasonCode.OK);
    expect(s.claim(missing)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "OPERATOR_SETTLED_UNKNOWN_TURN" } });
  });

  it("a re-delivery of an operator-settled nonce is a replay, and its turn cannot be claimed again", async () => {
    const s = setup();
    const nonce = s.turn("buzz-settled");
    s.harness.clock.advance(DAY + 60_000);
    expect((await s.settle({ nonce, classification: "INFORMATIONAL", note: "an FYI the CTO read" })).reasonCode).toBe(ReasonCode.OK);
    const settled = s.row(nonce)!.turn_claim_json;

    expect(s.guard.admit(s.request(nonce)).reasonCode).toBe(ReasonCode.INGRESS_REPLAY_IGNORED);
    const again = s.guard.claimTurn("buzz", nonce, { turnRequestId: "msg_again", sessionDigest: "s", promptDigest: "p", bindingDigest: "b" });
    expect(again.allowed).toBe(false);
    expect(s.row(nonce)!.turn_claim_json).toBe(settled);
  });
});
