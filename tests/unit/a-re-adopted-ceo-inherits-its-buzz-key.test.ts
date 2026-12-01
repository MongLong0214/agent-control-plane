import { join } from "node:path";

import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { withdrawResolvedNotices } from "../../src/ceo/ceo-incident-notices.ts";
import {
  CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON,
  CONTINUITY_RUNTIME_LOST_REVOCATION_REASON,
} from "../../src/continuity/continuity-kernel.ts";
import { digestOf } from "../../src/core/digest.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { HermesTargetBindResponse } from "../../src/runtime/hermes-target-bind.ts";
import { ceoNotificationBuzzDestination, readCeoRecord } from "../../src/session/ceo-buzz-identity.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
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

  it("does not inherit across a capacity-only revoke: only a revoke that establishes runtime loss carries the key", () => {
    const h = scene();
    const first = adopt(h, SAME, KEY_A);
    expect(h.cp.bindings.revoke(CEO, CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON).allowed).toBe(true);
    expect(h.cp.sessions.transition(first, SessionLifecycle.ERROR, "capacity").allowed).toBe(true);
    adopt(h);
    expect(readCeoRecord(h.cp.db)).toMatchObject({ generation: 2, identity: KEY_A, standing: "runtime-lost", inheritedFrom: null });
  });

  it("does not inherit across a missing generation; the complete chain does", () => {
    const db = new Database(join(tempDir("acp-ceo-gap-"), "state.sqlite"));
    db.exec(`CREATE TABLE assignments (assignment_id TEXT, role_key TEXT, binding_generation INTEGER, session_id TEXT, created_at TEXT,
               status TEXT, revoked_reason TEXT, actor_id TEXT);
      CREATE TABLE sessions (session_id TEXT, buzz_actor_id TEXT, buzz_address TEXT, lifecycle TEXT);
      CREATE TABLE conversational_actors (actor_id TEXT, current_session_id TEXT);
      CREATE TABLE actor_target_bindings (target_binding_id TEXT, target_actor_id TEXT);
      CREATE TABLE actor_target_attestations (target_binding_id TEXT, assignment_id TEXT, binding_generation INTEGER, target_bind_receipt_json TEXT);
      CREATE TABLE audit_events (kind TEXT, evidence_json TEXT);`);
    db.prepare("INSERT INTO sessions VALUES ('s1', ?, ?, 'ERROR'), ('s2', NULL, NULL, 'ERROR'), ('s3', NULL, NULL, 'READY')").run(KEY_A, ROOM);
    db.prepare("INSERT INTO conversational_actors VALUES ('actor:ceo', 's3')").run();
    db.prepare("INSERT INTO actor_target_bindings VALUES ('tb', 'actor:ceo')").run();
    const generation = (n: number, status: string, reason: string | null) => {
      db.prepare("INSERT INTO assignments VALUES (?, 'CEO', ?, ?, 't', ?, ?, 'actor:ceo')").run(`as${n}`, n, `s${n}`, status, reason);
      db.prepare("INSERT INTO actor_target_attestations VALUES ('tb', ?, ?, '{}')").run(`as${n}`, n);
    };
    generation(1, "REVOKED", CONTINUITY_RUNTIME_LOST_REVOCATION_REASON);
    generation(3, "ACTIVE", null);
    const record = () => readCeoRecord({ get: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) as T });
    expect(record()).toMatchObject({ generation: 3, identity: KEY_A, standing: "runtime-lost", inheritedFrom: null });
    generation(2, "REVOKED", CONTINUITY_RUNTIME_LOST_REVOCATION_REASON);
    expect(record()).toMatchObject({ generation: 3, identity: KEY_A, standing: "active", inheritedFrom: { generation: 1, room: ROOM } });
    db.close();
  });

  it("names a key the current runtime records after a surviving runtime move, never the inherited one", () => {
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
