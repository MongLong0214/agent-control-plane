import { afterAll, afterEach, describe, expect, it } from "vitest";

import { CONTINUITY_RUNTIME_LOST_REVOCATION_REASON } from "../../src/continuity/continuity-kernel.ts";
import { digestOf } from "../../src/core/digest.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { HermesTargetBindResponse } from "../../src/runtime/hermes-target-bind.ts";
import { readCeoRecord } from "../../src/session/ceo-buzz-identity.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness, type Harness } from "../helpers/harness.ts";

/**
 * Owner ruling 2026-12-01: a re-adoption of the same CEO (the same conversational actor, attested as a runtime of the
 * same Hermes target, after only runtime losses) is the CEO the latest recorded Buzz key belongs to, with no signed
 * challenge again. A decision revoke, another CEO, or a newer key keeps the old key blocked.
 */

const CEO = roleKeyFor(Role.CEO);
const ROOM = "c37e88d0-0000-4000-8000-000000000001";
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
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

describe("a re-adoption of the same CEO inherits its latest Buzz key", () => {
  it("names the recorded key as active, with the room it was bound in, after runtime losses and no signed challenge", () => {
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

  it("keeps the old key blocked after a decision revoke", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    expect(h.cp.bindings.revoke(CEO, "operator stopped the CEO").allowed).toBe(true);
    expect(h.cp.sessions.transition(first, SessionLifecycle.ERROR, "stopped").allowed).toBe(true);
    adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_A, standing: "runtime-lost", inheritedFrom: null });
  });

  it("keeps the old key blocked after a switch to a different CEO", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    lose(h, first);
    adopt(h, OTHER);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_A, standing: "runtime-lost", inheritedFrom: null });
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

  it("withholds a notice for a CEO that is not the same one, as before", async () => {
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
