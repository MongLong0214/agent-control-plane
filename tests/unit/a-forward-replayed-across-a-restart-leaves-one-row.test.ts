import { afterAll, describe, expect, it, vi } from "vitest";

import type { ControlPlane } from "../../src/app/control-plane.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { TelegramExternalUpdateLane } from "../../src/ingress/telegram-external.ts";
import { callCtoTool } from "../helpers/cto-tool.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import type { Harness } from "../helpers/harness.ts";
import {
  CTO, forwardFixture, hermesForwardClient, holderClaim, ownerMessageRows, ownerTelegramTurn, PROJECT, provenance,
} from "../helpers/owner-message-forward.ts";
import { envelope } from "../helpers/telegram-external.ts";

/**
 * #1462 — one owner message forwarded to one CTO is one outbox row, whatever happens between the
 * forward and its answer: the daemon dies after the forward committed and before its MCP answer was
 * stored, comes back on the same database, and the same message then arrives again by every door
 * there is — the same MCP key, a new MCP key, Telegram redelivering the update, and a retry turn
 * that answers the same update after the first was settled.
 */
afterAll(cleanupTempDirs);

const TEXT = `${PROJECT}: rotate the deploy key tonight`;

/** What `role_dispatch_pending` answers the role's current holder. */
const dispatchPending = async (cp: ControlPlane): Promise<Record<string, unknown>> => {
  const cto = cp.bindings.active(CTO)!;
  const answer = await callCtoTool({ cp } as Harness, { sessionId: cto.sessionId, incarnation: cto.sessionIncarnation }, "role_dispatch_pending");
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, value: { messages: [] } });
  return answer["value"] as Record<string, unknown>;
};

const delivery = (cp: ControlPlane, messageId: string) =>
  cp.db.get<{ status: string; attempts: number; sent_at: string | null; acked_at: string | null }>(
    "SELECT status, attempts, sent_at, acked_at FROM outbox WHERE message_id = ?", [messageId]);

describe("a forward replayed across a daemon restart", () => {
  it("leaves one OWNER_MESSAGE for the source and the CTO, and the CTO is handed it once", async () => {
    const fixture = forwardFixture();
    let cp = fixture.cp;
    try {
      const first = await ownerTelegramTurn(fixture, 41, TEXT);

      // The forward commits; the process dies before its answer is stored under the MCP key.
      const store = cp.db.run.bind(cp.db);
      vi.spyOn(cp.db, "run").mockImplementation((sql, params) => {
        if (sql.includes("UPDATE inbound_messages SET result_json")) throw new Error("the daemon died here");
        return store(sql, params);
      });
      const dying = await hermesForwardClient(cp);
      const lost = await dying.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: first }));
      expect(lost?.["ok"]).not.toBe(true);
      vi.restoreAllMocks();
      await dying.close();
      const [row] = ownerMessageRows(cp);
      expect(ownerMessageRows(cp)).toHaveLength(1);
      cp.close();

      // The daemon starts again on the same database.
      cp = fixture.open();
      let hermes = await hermesForwardClient(cp);
      try {
        // The same key: its outcome is unknown, and it is not run a second time.
        expect(await hermes.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: first })))
          .toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_MUTATION_OUTCOME_UNKNOWN });
        // A new key answers the row already there.
        const again = await hermes.call({ idempotencyKey: "forward-41-after-restart", projectId: PROJECT },
          provenance({ turn_request_id: first }));
        expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
        expect(JSON.stringify(again)).toContain(row!.message_id);

        // Telegram delivers the same update again: no second admission, no second turn.
        const turns = cp.db.all("SELECT turn_request_id FROM canonical_turns");
        const admitted = cp.db.all("SELECT nonce FROM inbound_messages WHERE channel = 'telegram'");
        await new TelegramExternalUpdateLane(cp, fixture.laneConfig).handle(envelope(41, TEXT), () => undefined);
        expect(cp.db.all("SELECT turn_request_id FROM canonical_turns")).toEqual(turns);
        expect(cp.db.all("SELECT nonce FROM inbound_messages WHERE channel = 'telegram'")).toEqual(admitted);

        // The first turn is settled as aborted and a retry turn answers the same update: the source,
        // not the turn, keys the row, so forwarding from the retry answers the same row too.
        expect(cp.conversation.resolveInDoubt({
          targetActorId: fixture.ceoActorId!, turnRequestId: first, reasonCode: ReasonCode.OK,
          evidenceDigest: "sha256:the-daemon-died-mid-turn", fenceAsserted: true,
        })).toMatchObject({ allowed: true });
        const payload = JSON.parse(cp.db.get<{ payload_json: string }>(
          "SELECT payload_json FROM inbound_messages WHERE channel = 'telegram' AND nonce = 'update:41'")!.payload_json) as Record<string, unknown>;
        const retried = cp.conversation.claim({
          targetActorId: fixture.ceoActorId!, prompt: TEXT, sources: [{ channel: "telegram", nonce: "update:41", attempt: 2, payload }],
        });
        expect(retried, JSON.stringify(retried)).toMatchObject({ allowed: true });
        const retry = cp.db.get<{ id: string }>("SELECT turn_request_id AS id FROM canonical_turns WHERE lifecycle_state = 'IN_DOUBT'")!.id;
        expect(retry).not.toBe(first);
        const fromRetry = await hermes.call({ idempotencyKey: "forward-41-retry", projectId: PROJECT }, provenance({ turn_request_id: retry }));
        expect(fromRetry, JSON.stringify(fromRetry)).toMatchObject({ ok: true });
        expect(JSON.stringify(fromRetry)).toContain(row!.message_id);

        expect(ownerMessageRows(cp).map((r) => r.message_id)).toEqual([row!.message_id]);
        const { claimed, complete } = holderClaim(cp, CTO);
        expect(claimed).toMatchObject({ messageId: row!.message_id, text: TEXT, principal: "owner" });

        // Handed over (SENT): the same source forwarded again leaves the row as it is.
        const sent = delivery(cp, row!.message_id);
        expect(sent).toMatchObject({ status: "SENT", attempts: 1, acked_at: null });
        expect(await hermes.call({ idempotencyKey: "forward-41-while-sent", projectId: PROJECT }, provenance({ turn_request_id: retry })))
          .toMatchObject({ ok: true });
        expect(delivery(cp, row!.message_id)).toEqual(sent);
        expect(await dispatchPending(cp)).toMatchObject({ buzzMessages: { roleKeys: [CTO] } });

        // Acknowledged (ACKED), then the daemon restarts, then the same source is forwarded again: the row
        // stays ACKED with its one hand-over, the holder is handed nothing, and nothing is pending for it.
        expect(complete(row!.message_id).allowed).toBe(true);
        const acked = delivery(cp, row!.message_id);
        expect(acked).toMatchObject({ status: "ACKED", attempts: 1 });
        await hermes.close();
        cp.close();
        cp = fixture.open();
        hermes = await hermesForwardClient(cp);
        const afterDelivery = await hermes.call({ idempotencyKey: "forward-41-after-delivery", projectId: PROJECT },
          provenance({ turn_request_id: retry }));
        expect(afterDelivery, JSON.stringify(afterDelivery)).toMatchObject({ ok: true });
        expect(JSON.stringify(afterDelivery)).toContain(row!.message_id);
        expect(delivery(cp, row!.message_id)).toEqual(acked);
        expect(ownerMessageRows(cp).map((r) => r.message_id)).toEqual([row!.message_id]);
        expect(holderClaim(cp, CTO).claimed).toBeNull();
        expect(await dispatchPending(cp)).not.toHaveProperty("buzzMessages");
      } finally {
        await hermes.close();
      }
    } finally {
      vi.restoreAllMocks();
      cp.close();
    }
  });
});
