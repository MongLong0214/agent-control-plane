import { describe, expect, it } from "vitest";

import { AuditLog } from "../../src/db/audit.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness, TEST_OWNER } from "../helpers/harness.ts";
import { afterAll } from "vitest";

afterAll(cleanupTempDirs);

const OWNER_ID = "owner-pubkey";
const ROOM = "owner-room";
const PROMPT = "배포 멈춰. 지금 올라간 커밋 되돌려.";

const guardOver = (harness: ReturnType<typeof makeHarness>) =>
  new IngressGuard(harness.cp.db, harness.cp.clock, new AuditLog(harness.cp.db, harness.cp.clock), {
    buzz: { allowedActors: [OWNER_ID], allowedConversations: [ROOM] },
  });

/** The words an owner message is admitted with, including where an answer to it goes (#1041). */
const ADMITTED = { text: PROMPT, messageId: "evt-7", room: ROOM };

const admit = (guard: IngressGuard, nonce: string) =>
  guard.admit({ channel: "buzz", actor: OWNER_ID, conversation: ROOM, nonce, payload: ADMITTED });

const payloadOf = (harness: ReturnType<typeof makeHarness>, nonce: string): string | null =>
  harness.cp.db.get<{ payload_json: string | null }>(
    `SELECT payload_json FROM inbound_messages WHERE channel = 'buzz' AND nonce = ?`,
    [nonce],
  )?.payload_json ?? null;

/**
 * #631 stores the sender's own words on the ingress row. #646 is the reason this test exists: the
 * turn claim used to share `result_json` with the reply lifecycle, the reservation wrote that
 * column whole, and a completed turn came back looking like a message nobody had claimed. Two
 * lifecycles in one field.
 *
 * A payload column that any UPDATE can reach is that defect with a third lifecycle waiting to be
 * given to it — and the writers being careful today is not the property, because #646's writers
 * were careful too and the reservation still did it. The trigger is the property: the words are
 * not reachable by an UPDATE at all, so no future lifecycle can be handed them by accident.
 */
describe("the admitted payload is write-once", () => {
  it("survives the whole reply lifecycle running over the same row", () => {
    const harness = makeHarness({ ownerIdentities: [TEST_OWNER] });
    const guard = guardOver(harness);
    expect(admit(guard, "evt-4242").allowed).toBe(true);
    const stored = payloadOf(harness, "evt-4242");
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!)).toEqual(ADMITTED);

    // Every writer that touches this row in the ordinary course of one message: the reply
    // reservation and its completion. Each writes `result_json` whole, which is exactly the move
    // that erased the turn claim before #646.
    guard.recordResult("buzz", "evt-4242", {
      reply: { room: ROOM, text: "…", correlationId: "c" },
      sent: false,
      deliveryStatus: "PENDING",
    });
    guard.recordResult("buzz", "evt-4242", {
      reply: { room: ROOM, text: "…", correlationId: "c" },
      sent: true,
      deliveryStatus: "APPLIED",
    });

    expect(payloadOf(harness, "evt-4242")).toBe(stored);
  });

  it("refuses an UPDATE that would change it, so no lifecycle can be given this column", () => {
    const harness = makeHarness({ ownerIdentities: [TEST_OWNER] });
    expect(admit(guardOver(harness), "evt-4243").allowed).toBe(true);

    expect(() =>
      harness.cp.db.run(
        `UPDATE inbound_messages SET payload_json = ? WHERE channel = 'buzz' AND nonce = ?`,
        [JSON.stringify({ text: "something else", messageId: "evt-7" }), "evt-4243"],
      ),
    ).toThrow(/INBOUND_PAYLOAD_IMMUTABLE/);

    // Erasure is the same defect as replacement, and a NULL is what an UPDATE that "clears" a
    // column writes. `IS NOT` in the trigger's WHEN is what makes this case reach the RAISE at
    // all — `<>` is NULL for a NULL operand, and a NULL condition does not fire a trigger.
    expect(() =>
      harness.cp.db.run(
        `UPDATE inbound_messages SET payload_json = NULL WHERE channel = 'buzz' AND nonce = ?`,
        ["evt-4243"],
      ),
    ).toThrow(/INBOUND_PAYLOAD_IMMUTABLE/);

    expect(JSON.parse(payloadOf(harness, "evt-4243")!)).toEqual(ADMITTED);
  });

  it("refuses an INSERT OR REPLACE, which rewrites the row without running an UPDATE trigger", () => {
    const harness = makeHarness({ ownerIdentities: [TEST_OWNER] });
    expect(admit(guardOver(harness), "evt-4244").allowed).toBe(true);

    // The other half of write-once, and the half an UPDATE trigger cannot see: REPLACE deletes the
    // row and inserts a new one. Without this the payload rule would read as enforced and be
    // reachable — and so would the replay defence this whole table exists for, because a replaced
    // row is a nonce that has never been seen. `pnpm schema:census` refuses a table guarded on one
    // verb and open on the other, and named this one.
    expect(() =>
      harness.cp.db.run(
        `INSERT OR REPLACE INTO inbound_messages (channel, nonce, actor, received_at, payload_json)
         VALUES ('buzz', 'evt-4244', ?, ?, ?)`,
        [OWNER_ID, "2026-08-12T00:00:00.000Z", JSON.stringify({ text: "something else", messageId: "evt-7" })],
      ),
    ).toThrow(/INBOUND_MESSAGE_NO_REPLACE/);

    expect(JSON.parse(payloadOf(harness, "evt-4244")!)).toEqual(ADMITTED);
  });
});
