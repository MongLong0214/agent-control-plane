import { afterAll, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import { windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * What a CTO's channel reads from the daemon's own database, read the way the daemon reads it (#1441): the rows the daemon
 * routed to the window, each framed by the principal its kind gives. A live fact shaped these rows (Logic Pro MCP,
 * 2026-11-18): 53 Buzz messages sat PENDING in the queue with nothing to deliver them.
 */

const ROOM = "6dcb2a67-b130-4c3c-8280-c32756a1c26a";
const ceo = generateSecretKey();
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);

describe("the queue's pending Buzz messages for the role, read for the channel", () => {
  const T0 = Date.parse("2026-01-01T00:00:00.000Z") / 1000;
  const signed = (content: string, at: number, room = ROOM) =>
    finalizeEvent({ kind: 9, created_at: at, tags: [["h", room], ["p", ctoPub]], content }, ceo);

  /** One admitted Buzz message in the queue, the way admission leaves it: a pointer on the row and the signed event beside it. */
  const queue = (core: ReturnType<typeof makeCore>, seeded: ReturnType<typeof seedRun>, event: ReturnType<typeof signed>, generation = seeded.generation) => {
    const nonce = `buzz-message:${event.id}:${"cd".repeat(32)}`;
    core.db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [event.id, JSON.stringify(event)]);
    const enqueued = core.outbox.enqueue({
      idempotencyKey: `m:${event.id}`,
      roleKey: seeded.roleKey,
      bindingGeneration: generation,
      targetSessionId: seeded.sessionId,
      runId: seeded.runId,
      kind: MessageKind.PEER_MESSAGE,
      payload: { sourceChannel: "buzz", sourceNonce: nonce, sourcePayloadDigest: "sha256:digest" },
    });
    if (!enqueued.allowed) throw new Error(enqueued.message);
    core.clock.advance?.(1_000);
    return enqueued.value.messageId;
  };

  const seed = () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    return { core, seeded, projectId: seeded.roleKey.slice("PRIMARY_CTO:".length) };
  };

  it("lists the pending messages for the role at its current binding, oldest first, each with its signed event", () => {
    const { core, seeded, projectId } = seed();
    const events = [signed("first", T0 + 100), signed("second", T0 + 200), signed("third", T0 + 300)];
    for (const event of events) queue(core, seeded, event);
    const backlog = windowBacklog(core.db, projectId);
    expect(backlog.map((m) => m.event?.id)).toEqual(events.map((e) => e.id));
    expect(backlog.map((m) => m.event?.content)).toEqual(["first", "second", "third"]);
    expect(backlog[0]!.event?.sig).toBe(events[0]!.sig);
    // A CEO's message is framed as the CEO's by its kind, never by who signed it.
    expect(backlog.map((m) => [m.kind, m.principal])).toEqual(events.map(() => [MessageKind.PEER_MESSAGE, "ceo"]));
  });

  it("leaves out what is not owed to this binding: another role's, an earlier generation's, a message already handed over, and one with no retained event", () => {
    const { core, seeded, projectId } = seed();
    const mine = signed("mine", T0 + 100);
    queue(core, seeded, mine);
    const earlier = signed("older generation", T0 + 150);
    const earlierId = queue(core, seeded, earlier);
    core.db.run("UPDATE outbox SET binding_generation = ? WHERE message_id = ?", [seeded.generation + 5, earlierId]);
    const handed = signed("handed over", T0 + 160);
    const handedId = queue(core, seeded, handed);
    core.db.run("UPDATE outbox SET status = 'SENT', sent_at = ? WHERE message_id = ?", [core.clock.nowIso(), handedId]);
    core.outbox.enqueue({ idempotencyKey: "no-event", roleKey: seeded.roleKey, bindingGeneration: seeded.generation, targetSessionId: seeded.sessionId, runId: seeded.runId, kind: MessageKind.PEER_MESSAGE,
      payload: { sourceChannel: "buzz", sourceNonce: `buzz-message:${"ee".repeat(32)}:${"cd".repeat(32)}`, sourcePayloadDigest: "sha256:digest" } });
    expect(windowBacklog(core.db, projectId).map((m) => m.event?.content)).toEqual(["mine"]);
    expect(windowBacklog(core.db, "prj_someone_else")).toEqual([]);
  });

  it("skips a message whose event was signed before the role's known history in that room, the rule the daemon refuses it by", () => {
    const { core, seeded, projectId } = seed();
    core.db.run("INSERT INTO role_room_memberships (role_key, conversation, joined_at, session_id) VALUES (?, ?, ?, ?)",
      [seeded.roleKey, ROOM, "2026-01-01T00:05:00.500Z", seeded.sessionId]);
    queue(core, seeded, signed("before the floor", T0 + 299));
    queue(core, seeded, signed("just before it, in the same second", T0 + 300));
    queue(core, seeded, signed("at the floor", T0 + 301));
    queue(core, seeded, signed("after", T0 + 400));
    // Buzz signs whole seconds, so the floor rounds up to the next whole second: T0 + 301.
    expect(windowBacklog(core.db, projectId).map((m) => m.event?.content)).toEqual(["at the floor", "after"]);
  });

  it("reads through the outbox_role index, so another project's pending messages do not slow the channel's drain", () => {
    const { core, seeded, projectId } = seed();
    queue(core, seeded, signed("mine", T0 + 100));
    let asked: { sql: string; params: unknown[] } | null = null;
    const backlog = windowBacklog({
      get: (sql, params) => core.db.get(sql, params),
      all: (sql, params) => {
        asked = { sql, params: params ?? [] };
        return core.db.all(sql, params);
      },
    }, projectId);
    expect(backlog.map((m) => m.event?.content)).toEqual(["mine"]);
    expect(asked).not.toBeNull();
    const plan = core.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${asked!.sql}`, asked!.params).map((step) => step.detail).join("\n");
    expect(plan).toMatch(/USING (COVERING )?INDEX outbox_role/u);
    expect(plan).not.toMatch(/outbox_pending/u);
  });
});
