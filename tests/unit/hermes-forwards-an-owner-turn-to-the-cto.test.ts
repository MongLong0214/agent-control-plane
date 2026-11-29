import { afterAll, describe, expect, it, vi } from "vitest";

import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  CTO, forwardFixture, hermesForwardClient, holderClaim, OTHER_PROJECT, ownerMessageRows, ownerTelegramTurn, PROJECT, provenance,
} from "../helpers/owner-message-forward.ts";
import { CHAT_ID, OWNER_ID } from "../helpers/telegram-external.ts";

/**
 * #1462 — Hermes forwards the owner's admitted Telegram message to the project's CTO as an owner
 * message: a pointer at the very `inbound_messages` row of the call's own in-doubt owner turn,
 * never text the CEO wrote.
 */
afterAll(cleanupTempDirs);

const admittedPayload = (fixture: ReturnType<typeof forwardFixture>, nonce: string): unknown =>
  JSON.parse(fixture.cp.db.get<{ payload_json: string }>(
    "SELECT payload_json FROM inbound_messages WHERE channel = 'telegram' AND nonce = ?", [nonce])!.payload_json) as unknown;

describe("owner_message_forward", () => {
  it("queues one OWNER_MESSAGE for the project's PRIMARY_CTO pointing at the owner's admitted update, and rings it", async () => {
    const fixture = forwardFixture();
    const rung = vi.fn();
    const hermes = await hermesForwardClient(fixture.cp, { onOwnerMessage: rung });
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 41, `${PROJECT}: tell the CTO to ship the release notes`);
      const answer = await hermes.call({ idempotencyKey: "forward-41", projectId: PROJECT }, provenance({ turn_request_id: turnRequestId }));
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });

      const rows = ownerMessageRows(fixture.cp);
      const cto = fixture.cp.bindings.active(CTO)!;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "OWNER_MESSAGE", role_key: CTO, binding_generation: cto.bindingGeneration, target_session_id: cto.sessionId,
        run_id: null, status: "PENDING",
      });
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({
        sourceChannel: "telegram", sourceNonce: "update:41", sourcePayloadDigest: digestOf(admittedPayload(fixture, "update:41")),
      });
      expect(JSON.stringify(answer)).toContain(rows[0]!.message_id);
      expect(rung.mock.calls).toEqual([[CTO, [rows[0]!.message_id]]]);

      // The CTO takes exactly what the owner sent, as the owner's.
      const { claimed } = holderClaim(fixture.cp, CTO);
      expect(claimed).toMatchObject({
        messageId: rows[0]!.message_id, text: `${PROJECT}: tell the CTO to ship the release notes`, principal: "owner",
        sourceNonce: "update:41", provenance: { channel: "telegram", room: null, eventId: null },
      });
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });

  it("replays the same key, answers a new key with the same row, and refuses another project's CTO", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const meta = provenance({ turn_request_id: await ownerTelegramTurn(fixture, 42, `${PROJECT}: one instruction, once`) });
      const first = await hermes.call({ idempotencyKey: "forward-42", projectId: PROJECT }, meta);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
      const [row] = ownerMessageRows(fixture.cp);

      expect(await hermes.call({ idempotencyKey: "forward-42", projectId: PROJECT }, meta)).toEqual(first);
      const again = await hermes.call({ idempotencyKey: "forward-42-again", projectId: PROJECT }, meta);
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
      expect(JSON.stringify(again)).toContain(row!.message_id);
      // The owner named one project: the same key for another project's CTO is no forward at all.
      expect(await hermes.call({ idempotencyKey: "forward-42", projectId: OTHER_PROJECT }, meta))
        .toMatchObject({ ok: false, reasonCode: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE });

      expect(ownerMessageRows(fixture.cp).map((r) => r.message_id)).toEqual([row!.message_id]);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });

  it("forwards a Telegram message an earlier build admitted, under the digest of the payload it stored", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      // Before #1041 an admitted Telegram payload carried only the text and the message id, and that
      // stored payload is the one a turn claimed then still names.
      const guard = new IngressGuard(fixture.cp.db, fixture.cp.clock, fixture.cp.audit, {
        telegram: { allowedActors: [String(OWNER_ID)], allowedConversations: [String(CHAT_ID)] },
      });
      const payload = { text: `${PROJECT}: admitted by the build before`, messageId: 161 };
      expect(guard.admit({ channel: "telegram", actor: String(OWNER_ID), conversation: String(CHAT_ID), nonce: "update:61", payload }).allowed)
        .toBe(true);
      const claimed = fixture.cp.conversation.claim({
        targetActorId: fixture.ceoActorId!, prompt: payload.text,
        sources: [{ channel: "telegram", nonce: "update:61", attempt: 1, payload }],
      });
      expect(claimed, JSON.stringify(claimed)).toMatchObject({ allowed: true });
      const turnRequestId = fixture.cp.db.get<{ id: string }>("SELECT turn_request_id AS id FROM canonical_turns")!.id;

      const answer = await hermes.call({ idempotencyKey: "forward-61", projectId: PROJECT }, provenance({ turn_request_id: turnRequestId }));
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      expect(JSON.parse(ownerMessageRows(fixture.cp)[0]!.payload_json)).toEqual({
        sourceChannel: "telegram", sourceNonce: "update:61", sourcePayloadDigest: digestOf(payload),
      });
      expect(holderClaim(fixture.cp, CTO).claimed).toMatchObject({ text: `${PROJECT}: admitted by the build before`, principal: "owner" });
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});
