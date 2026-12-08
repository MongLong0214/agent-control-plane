import { afterAll, describe, expect, it } from "vitest";

import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeCore } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * #1442 (CEO ruling) — a CEO notice the removed canonical route left as backlog (CANONICAL_TRANSPORT_NOT_ATTACHED) is
 * delivered over the Buzz route when it names an open incident, and only then: a backlog notice that names no incident
 * stays PENDING and is not sent.
 */
describe("a backlog CEO notice that names an open incident is delivered", () => {
  it("the Buzz sweep claims the incident notice and leaves the other backlog notice PENDING", () => {
    const core = makeCore();
    const ceo = core.sessions.create({ provider: "scripted", model: "ceo" });
    expect(core.sessions.transition(ceo.sessionId, SessionLifecycle.READY, "test").reasonCode).toBe(ReasonCode.OK);
    const bound = core.bindings.bind({ roleKey: roleKeyFor(Role.CEO), role: Role.CEO, sessionId: ceo.sessionId });
    if (!bound.allowed) throw new Error(`CEO binding failed: ${bound.message}`);
    core.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = 'actor:ceo' WHERE session_id = ?`, [ceo.sessionId]);

    const notice = (key: string, payload: Record<string, unknown>): string => {
      const queued = core.outbox.enqueue({
        idempotencyKey: key, roleKey: bound.value.roleKey, bindingGeneration: bound.value.bindingGeneration,
        targetSessionId: ceo.sessionId, runId: null, kind: MessageKind.CEO_NOTIFICATION, payload,
      });
      if (!queued.allowed) throw new Error(`enqueue failed: ${queued.message}`);
      core.audit.record({
        kind: "CEO_NOTIFICATION_ROUTE_UNAVAILABLE", reasonCode: ReasonCode.CEO_CONVERSATION_UNAVAILABLE,
        evidence: { messageId: queued.value.messageId, targetSessionId: ceo.sessionId, reason: "CANONICAL_TRANSPORT_NOT_ATTACHED" },
      });
      return queued.value.messageId;
    };
    const incident = notice("ceo-incident:DELIVERY_STALLED:PRIMARY_CTO:p|2026-11-13T00:00:00.000Z|g1", {
      notification: "CRITICAL_SYSTEM_FAILURE", incidentClass: "DELIVERY_STALLED",
      correlation: "ceo-incident:DELIVERY_STALLED:PRIMARY_CTO:p", episode: "2026-11-13T00:00:00.000Z",
    });
    const plain = notice("subscriber-stale:1", { notification: "CRITICAL_SYSTEM_FAILURE", code: "BUZZ_MENTION_SUBSCRIBER_STALE" });

    expect(core.outbox.claimDeliverable().map((message) => message.messageId)).toEqual([incident]);
    expect(core.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [plain])?.status).toBe("PENDING");
  });
});
