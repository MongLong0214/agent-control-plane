import { afterAll, describe, expect, it, vi } from "vitest";

import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  CTO, forwardFixture, hermesForwardClient, holderClaim, ownerMessageRows, ownerTelegramTurn, PROJECT, provenance, settleTurn,
} from "../helpers/owner-message-forward.ts";

/**
 * #1462, review of 9cde4c89 — the two ways a forwarded owner message could be lost or taken twice after
 * it was queued: the Telegram nonce's window ending before the CTO took it (its text is the one copy),
 * and the CTO taking it, finishing, and the daemon restarting before the acknowledgement was recorded.
 */
afterAll(cleanupTempDirs);

const DAY = 24 * 60 * 60 * 1000;
const TEXT = `${PROJECT}: rotate the deploy key tonight`;

const delivery = (cp: ReturnType<typeof forwardFixture>["cp"], messageId: string) =>
  cp.db.get<{ status: string; attempts: number }>("SELECT status, attempts FROM outbox WHERE message_id = ?", [messageId]);

const sourceRow = (cp: ReturnType<typeof forwardFixture>["cp"], nonce: string) =>
  cp.db.get<{ nonce: string }>("SELECT nonce FROM inbound_messages WHERE channel = 'telegram' AND nonce = ?", [nonce]);

describe("a forwarded message whose nonce window ended before the CTO took it", () => {
  it("is still claimable with the owner's text, and its source is pruned only once the row is settled", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const turn = await ownerTelegramTurn(fixture, 41, TEXT);
      expect(await hermes.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: turn })))
        .toMatchObject({ ok: true });
      settleTurn(fixture, turn);

      // A day and more later another update is admitted, which prunes every expired nonce.
      fixture.clock.advance(DAY + 1000);
      const next = await ownerTelegramTurn(fixture, 42, `${PROJECT}: and a second thing`);
      expect(ownerMessageRows(fixture.cp)[0]?.status).toBe("PENDING");
      expect(sourceRow(fixture.cp, "update:41")).toBeDefined();

      const { claimed, complete } = holderClaim(fixture.cp, CTO);
      expect(claimed, JSON.stringify(claimed)).toMatchObject({ text: TEXT, principal: "owner", sourceNonce: "update:41" });
      expect(delivery(fixture.cp, claimed!.messageId)).toMatchObject({ status: "SENT" });
      // Still handed over, not yet completed: the window may be long gone but the text is not.
      fixture.clock.advance(DAY + 1000);
      settleTurn(fixture, next);
      await ownerTelegramTurn(fixture, 43, `${PROJECT}: a third thing`);
      expect(sourceRow(fixture.cp, "update:41")).toBeDefined();

      expect(complete(claimed!.messageId).allowed).toBe(true);
      expect(delivery(fixture.cp, claimed!.messageId)).toMatchObject({ status: "ACKED" });

      // The nonce's retention ended with the message's: it expires like any other from here.
      fixture.clock.advance(DAY + 1000);
      settleTurn(fixture, fixture.cp.db.get<{ id: string }>("SELECT turn_request_id AS id FROM canonical_turns WHERE lifecycle_state = 'IN_DOUBT'")!.id);
      await ownerTelegramTurn(fixture, 44, `${PROJECT}: a fourth thing`);
      expect(sourceRow(fixture.cp, "update:41")).toBeUndefined();
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});

describe("a forwarded message handed over and not acknowledged", () => {
  it("is handed over again under its own id, marked redelivered, and its text is not dropped", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const turn = await ownerTelegramTurn(fixture, 41, TEXT);
      expect(await hermes.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: turn })))
        .toMatchObject({ ok: true });

      const first = holderClaim(fixture.cp, CTO).claimed!;
      expect(first).toMatchObject({ text: TEXT, principal: "owner" });
      expect(first).not.toHaveProperty("redelivered");

      const again = holderClaim(fixture.cp, CTO);
      expect(again.claimed, JSON.stringify(again.claimed)).toMatchObject({
        messageId: first.messageId, text: TEXT, principal: "owner", redelivered: { deliveries: 2 },
      });
      expect(again.complete(first.messageId).allowed).toBe(true);
      expect(holderClaim(fixture.cp, CTO).claimed).toBeNull();
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });

  it("after the CTO finished it and the daemon restarted before the acknowledgement was recorded, is the same input again and applies its effect once", async () => {
    const fixture = forwardFixture();
    let cp = fixture.cp;
    // The CTO's side: what it did for each message id. A real holder keys its effects the same way.
    const effects = new Map<string, number>();
    const act = (claimed: { messageId: string; redelivered?: unknown }): void => {
      if (effects.has(claimed.messageId)) return;
      effects.set(claimed.messageId, 1);
    };
    try {
      const turn = await ownerTelegramTurn(fixture, 41, TEXT);
      const hermes = await hermesForwardClient(cp);
      expect(await hermes.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: turn })))
        .toMatchObject({ ok: true });
      await hermes.close();

      // The CTO takes the message and finishes it; the daemon dies as the acknowledgement is written.
      const first = holderClaim(cp, CTO);
      act(first.claimed!);
      expect(effects.get(first.claimed!.messageId)).toBe(1);
      const store = cp.db.run.bind(cp.db);
      vi.spyOn(cp.db, "run").mockImplementation((sql, params) => {
        if (sql.includes("UPDATE outbox SET status = 'ACKED'")) throw new Error("the daemon died here");
        return store(sql, params);
      });
      expect(() => first.complete(first.claimed!.messageId)).toThrow("the daemon died here");
      vi.restoreAllMocks();
      expect(delivery(cp, first.claimed!.messageId)).toEqual({ status: "SENT", attempts: 1 });
      const before = {
        outbox: cp.db.all("SELECT message_id FROM outbox ORDER BY rowid"),
        turns: cp.db.all("SELECT turn_request_id FROM canonical_turns ORDER BY rowid"),
        inbound: cp.db.all("SELECT nonce FROM inbound_messages ORDER BY rowid"),
      };
      cp.close();

      // The daemon starts again. The message is not dropped, and it is not a new one.
      cp = fixture.open();
      const again = holderClaim(cp, CTO);
      expect(again.claimed, JSON.stringify(again.claimed)).toMatchObject({
        messageId: first.claimed!.messageId, text: TEXT, principal: "owner", redelivered: { deliveries: 2 },
      });
      expect({
        outbox: cp.db.all("SELECT message_id FROM outbox ORDER BY rowid"),
        turns: cp.db.all("SELECT turn_request_id FROM canonical_turns ORDER BY rowid"),
        inbound: cp.db.all("SELECT nonce FROM inbound_messages ORDER BY rowid"),
      }).toEqual(before);
      expect(ownerMessageRows(cp)).toHaveLength(1);

      // The holder sees the id it already acted on, acts on nothing, and acknowledges it.
      act(again.claimed!);
      expect([...effects.values()]).toEqual([1]);
      expect(again.complete(again.claimed!.messageId).allowed).toBe(true);
      expect(delivery(cp, again.claimed!.messageId)).toMatchObject({ status: "ACKED" });

      // Another restart: nothing is handed over, and the same id is not a message to anyone again.
      cp.close();
      cp = fixture.open();
      expect(holderClaim(cp, CTO).claimed).toBeNull();
      expect(ownerMessageRows(cp)).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      cp.close();
    }
  });
});
