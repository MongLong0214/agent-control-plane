import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { withdrawResolvedNotices } from "../../src/ceo/ceo-incident-notices.ts";
import { CONTINUITY_RUNTIME_LOST_REVOCATION_REASON } from "../../src/continuity/continuity-kernel.ts";
import { digestOf } from "../../src/core/digest.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { HermesTargetBindResponse } from "../../src/runtime/hermes-target-bind.ts";
import { ceoNotificationBuzzDestination, readCeoRecord } from "../../src/session/ceo-buzz-identity.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness, type Harness } from "../helpers/harness.ts";

/**
 * Owner ruling 2026-12-01 (a one-person local deployment): a CEO whose runtime recorded no Buzz key is named by the newest
 * key a runtime of the same conversational actor recorded, with no further proof. A key only another actor recorded is
 * not used, a newer key always wins, and a decision revoke leaves no CEO.
 */

const CEO = roleKeyFor(Role.CEO);
const ROOM = "c37e88d0-0000-4000-8000-000000000001";
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const ROOM_B = "c37e88d0-0000-4000-8000-00000000000b";
const SAME = { locator: "20261201_000000_ceo", digest: `sha256:${"1".repeat(64)}` };
const OTHER = { locator: "20261201_000000_other", digest: `sha256:${"2".repeat(64)}` };

const harnesses: Harness[] = [];
afterEach(() => { for (const h of harnesses.splice(0)) h.cp.close(); });
afterAll(cleanupTempDirs);

let pid = 500_000;
/** A Hermes runtime bound as the CEO the way adoption binds one: an authenticated target and its receipt. */
const adopt = (h: Harness, target = SAME, key: string | null = null) => {
  const s = h.cp.sessions.create({ provider: "hermes", model: "hermes-runtime", osPid: pid++, osStartedAt: "Tue Dec  1 00:00:00 2026" });
  expect(h.cp.sessions.transition(s.sessionId, SessionLifecycle.READY, "adopted").allowed).toBe(true);
  if (key !== null) {
    expect(h.cp.sessions.bindBuzzActor({ sessionId: s.sessionId, sessionSecret: s.sessionSecret!, buzzActorId: key },
      { isAllowedActor: () => true }).allowed).toBe(true);
    h.cp.sessions.setBuzzAddress(s.sessionId, ROOM);
  }
  let receipt: HermesTargetBindResponse | null = null;
  const claimed = { executorKind: "hermes", targetLocator: target.locator, targetLocatorDigest: target.digest };
  const bound = h.cp.bindings.bind({
    role: Role.CEO,
    sessionId: s.sessionId,
    authenticatedTarget: {
      claimed,
      protocolVersion: "hermes.target-bind/v1",
      expectedExecutorRuntimeIdentity: "fixture-runtime",
      get targetBindReceipt() { return receipt; },
      get attestationDigest() { return receipt?.receipt_digest ?? ""; },
      verify: (tuple) => {
        const fields = { domain: "hermes.target-bind" as const, version: 1 as const, actor_id: tuple.actorId,
          binding_generation: tuple.generation, executor_runtime_identity: "fixture-runtime",
          requested_session_id: target.locator, lineage_root_digest: target.digest };
        receipt = { ...fields, receipt_digest: digestOf(fields) };
        return claimed;
      },
    },
  });
  if (!bound.allowed) throw new Error(bound.message);
  return s.sessionId;
};
/** The runtime died and continuity revoked the binding for that reason alone. */
const lose = (h: Harness, sessionId: string) => {
  expect(h.cp.bindings.revoke(CEO, CONTINUITY_RUNTIME_LOST_REVOCATION_REASON).allowed).toBe(true);
  expect(h.cp.sessions.transition(sessionId, SessionLifecycle.ERROR, "runtime lost").allowed).toBe(true);
};
const scene = () => { const h = makeHarness(); harnesses.push(h); return h; };

describe("a CEO without a key of its own is named by its actor's newest key", () => {
  it("names the same actor's recorded key as active, with the room it was bound in", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    const second = adopt(h);
    lose(h, second);
    const third = adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({
      generation: 3, sessionId: third, identity: KEY_A, identityRecorded: false, standing: "active",
      inheritedFrom: { generation: 1, sessionId: first, room: ROOM }, sameIdentitySince: 1,
    });
  });

  it("leaves no CEO after an explicit decision revoke", () => {
    const h = scene();
    adopt(h, SAME, KEY_A);
    expect(h.cp.bindings.revoke(CEO, "operator stopped the CEO").allowed).toBe(true);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 1, identity: KEY_A, standing: "decision" });
    expect(h.cp.bindings.active(CEO)).toBeNull();
  });

  it("does not use a key only a different actor recorded", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    const other = adopt(h, OTHER);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_A, standing: "runtime-lost", inheritedFrom: null });
    expect(ceoNotificationBuzzDestination(h.cp.db, other)).toBeNull();
  });

  it("names a key the current runtime records after a surviving runtime move, and that newer key outlives the runtime", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ identity: KEY_A, standing: "active" });
    const moved = h.cp.sessions.create({ provider: "hermes", model: "hermes-runtime", osPid: pid++, osStartedAt: "Tue Dec  1 00:00:00 2026" });
    expect(h.cp.sessions.transition(moved.sessionId, SessionLifecycle.READY, "moved").allowed).toBe(true);
    expect(h.cp.bindings.switchTo({ role: Role.CEO, sessionId: moved.sessionId, reason: "runtime moved", conversation: "SURVIVED" }).allowed).toBe(true);
    expect(h.cp.sessions.bindBuzzActor({ sessionId: moved.sessionId, sessionSecret: moved.sessionSecret!, buzzActorId: KEY_B },
      { isAllowedActor: () => true }).allowed).toBe(true);
    h.cp.sessions.setBuzzAddress(moved.sessionId, ROOM_B);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_B, identityRecorded: true, standing: "active", inheritedFrom: null });
    expect(readCeoRecord(h.cp.db)?.runtimeSessionId).toBe(moved.sessionId);
    expect(ceoNotificationBuzzDestination(h.cp.db, moved.sessionId)).toEqual({ room: ROOM_B, recipient: KEY_B });

    // That runtime dies and the same CEO is re-adopted with no key: B, recorded on the moved runtime, is inherited and
    // A, superseded by it, does not come back.
    lose(h, moved.sessionId);
    const third = adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 3, runtimeSessionId: third, identity: KEY_B, standing: "active",
      inheritedFrom: { generation: 2, sessionId: moved.sessionId, room: ROOM_B } });
    expect(ceoNotificationBuzzDestination(h.cp.db, third)).toEqual({ room: ROOM_B, recipient: KEY_B });
  });

  it("sends to the newest registered key, not the key of the runtime it moved back to, once that runtime is lost", async () => {
    const h = scene();
    const s = adopt(h, SAME, KEY_A);
    const t = h.cp.sessions.create({ provider: "hermes", model: "hermes-runtime", osPid: pid++, osStartedAt: "Tue Dec  1 00:00:00 2026" });
    expect(h.cp.sessions.transition(t.sessionId, SessionLifecycle.READY, "moved").allowed).toBe(true);
    expect(h.cp.bindings.switchTo({ role: Role.CEO, sessionId: t.sessionId, reason: "runtime moved", conversation: "SURVIVED" }).allowed).toBe(true);
    expect(h.cp.sessions.bindBuzzActor({ sessionId: t.sessionId, sessionSecret: t.sessionSecret!, buzzActorId: KEY_B },
      { isAllowedActor: () => true }).allowed).toBe(true);
    h.cp.sessions.setBuzzAddress(t.sessionId, ROOM_B);
    expect(h.cp.bindings.switchTo({ role: Role.CEO, sessionId: s, reason: "runtime moved back", conversation: "SURVIVED" }).allowed).toBe(true);
    // Back on S its own key A is the CEO's, as any current runtime's own key is.
    expect(readCeoRecord(h.cp.db)).toMatchObject({ identity: KEY_A, identityRecorded: true, runtimeSessionId: s });
    lose(h, s);
    const u = adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_B, standing: "active",
      inheritedFrom: { generation: 1, sessionId: t.sessionId, room: ROOM_B } });
    const queued = h.cp.outbox.enqueue({ idempotencyKey: "after-move-back", roleKey: CEO, bindingGeneration: 2, targetSessionId: u,
      kind: MessageKind.CEO_NOTIFICATION, payload: { question: "decision needed" } });
    if (!queued.allowed) throw new Error(queued.message);
    await h.cp.outbox.deliverCeoNotifications();
    expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([queued.value.messageId]);
    expect(h.buzz.sent).toEqual([{ channel: ROOM_B, content: expect.stringContaining(queued.value.messageId), recipients: [KEY_B] }]);
  });

  it("names only the newest key after a new key registration, never the older one", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    const second = adopt(h, SAME, KEY_B);
    lose(h, second);
    adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 3, identity: KEY_B, standing: "active",
      inheritedFrom: { generation: 2, sessionId: second } });
  });
});

describe("CEO notifications on an inherited key", () => {
  const notify = (h: Harness, sessionId: string, key: string) => {
    const generation = h.cp.bindings.active(CEO)!.bindingGeneration;
    const queued = h.cp.outbox.enqueue({ idempotencyKey: key, roleKey: CEO, bindingGeneration: generation,
      targetSessionId: sessionId, kind: MessageKind.CEO_NOTIFICATION, payload: { question: "decision needed", key } });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };

  it("delivers a new notice to the inherited key in its room, and never replays one queued while the CEO was unroutable", async () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    const current = adopt(h);
    const backlog = notify(h, current, "queued-while-unroutable");
    // As the daemon before this change recorded it for the CEO's queued notices.
    h.cp.audit.record({ kind: "CEO_NOTIFICATION_ROUTE_UNAVAILABLE", roleKey: CEO, sessionId: current,
      evidence: { messageId: backlog, targetSessionId: current, reason: "CANONICAL_TRANSPORT_NOT_ATTACHED" } });
    const fresh = notify(h, current, "fresh");
    await h.cp.outbox.deliverCeoNotifications();
    expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([fresh]);
    expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([]);
    expect(h.buzz.sent).toEqual([{ channel: ROOM, content: expect.stringContaining(fresh), recipients: [KEY_A] }]);
    expect(h.cp.outbox.get(backlog)).toMatchObject({ status: "PENDING", attempts: 0, payload: { key: "queued-while-unroutable" } });
  });

  it("withholds a notice for a CEO whose actor recorded no key, as before", async () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    const other = adopt(h, OTHER);
    const id = notify(h, other, "other-ceo");
    await h.cp.outbox.deliverCeoNotifications();
    expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([]);
    expect(h.buzz.sent).toEqual([]);
    expect(h.cp.outbox.get(id)?.status).toBe("PENDING");
    expect(h.cp.audit.byKind("CEO_NOTIFICATION_ROUTE_UNAVAILABLE")).toMatchObject([{ evidence: { messageId: id } }]);
  });
});

describe("the canonical transport and the automatic paths", () => {
  const notify = (h: Harness, key: string, payload: Record<string, unknown> = {}, runId: string | null = null) => {
    const active = h.cp.bindings.active(CEO)!;
    const queued = h.cp.outbox.enqueue({ idempotencyKey: key, roleKey: CEO, bindingGeneration: active.bindingGeneration,
      targetSessionId: active.sessionId, runId, kind: MessageKind.CEO_NOTIFICATION, payload: { question: "decision needed", key, ...payload } });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const canonical = () => vi.fn(async () => allow(ReasonCode.OK, undefined));
  /** A Hermes CEO with no Buzz route and the canonical transport detached; its daemon opened the attempt journal at start. */
  const unroutable = () => {
    const h = scene();
    adopt(h);
    h.cp.outbox.startCeoNotificationAttemptJournal();
    return h;
  };
  const backlogged = (h: Harness, id: string) =>
    expect(h.cp.audit.byKind("CEO_NOTIFICATION_ROUTE_UNAVAILABLE")).toContainEqual(
      expect.objectContaining({ evidence: expect.objectContaining({ messageId: id, reason: "CANONICAL_TRANSPORT_NOT_ATTACHED" }) }));

  it("grants an inherited Buzz route to a fresh notice while the canonical transport is attached", async () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    adopt(h);
    const send = canonical();
    h.cp.outbox.attachCeoNotificationDelivery(send);
    const id = notify(h, "fresh");
    await h.cp.outbox.deliverCeoNotifications();
    expect(send).not.toHaveBeenCalled();
    expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([id]);
    expect(h.buzz.sent).toEqual([{ channel: ROOM, content: expect.stringContaining(id), recipients: [KEY_A] }]);
  });

  it("never hands a backlog notice to the canonical transport when it attaches", async () => {
    const h = unroutable();
    const id = notify(h, "queued-while-unroutable");
    backlogged(h, id);
    const send = canonical();
    h.cp.outbox.attachCeoNotificationDelivery(send);
    await h.cp.outbox.deliverCeoNotifications();
    expect(send).not.toHaveBeenCalled();
    expect(h.cp.outbox.get(id)).toMatchObject({ status: "PENDING", attempts: 0 });
  });

  it("never withdraws a backlog notice whose incident resolved", () => {
    const h = unroutable();
    const id = notify(h, "stall", { notification: "CRITICAL_SYSTEM_FAILURE", incidentClass: "RUN_STALLED",
      correlation: "ceo-incident:RUN_STALLED:run_gone", episode: "e1" }, "run_gone");
    backlogged(h, id);
    const generation = h.cp.bindings.active(CEO)!.bindingGeneration;
    expect(withdrawResolvedNotices(h.cp.db, h.cp.audit, { generation: generation + 1, sessionId: "ses_next" })).toEqual([]);
    expect(h.cp.outbox.get(id)).toMatchObject({ status: "PENDING" });
  });

  it("never settles a backlog notice whose request concluded", () => {
    const h = unroutable();
    const acked = notify(h, "acked");
    h.cp.db.run("UPDATE outbox SET status = 'ACKED', acked_at = ? WHERE message_id = ?", [h.cp.clock.nowIso(), acked]);
    const id = notify(h, "delivery-stall", { notification: "CRITICAL_SYSTEM_FAILURE", incidentClass: "DELIVERY_STALLED",
      correlation: "ceo-incident:DELIVERY_STALLED:outbox", episode: "e1", stall: "outbox", resource: acked, since: h.cp.clock.nowIso() });
    backlogged(h, id);
    expect(h.cp.outbox.settleConcludedCeoNotices()).toEqual([]);
    expect(h.cp.outbox.get(id)).toMatchObject({ status: "PENDING" });
  });
});
