import { afterAll, describe, expect, it } from "vitest";

import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { createBuzzMessageIngress } from "../../src/daemon/agentcpd.ts";
import { roleKeyFor, Role } from "../../src/domain/types.ts";
import { buzzMessageSigningRequest, deliverBuzzMessage } from "../../src/ingress/buzz-message.ts";
import { ingressSignature } from "../../src/ingress/ingress-guard.ts";
import { CeoConversationPort } from "../../src/mcp/ceo-conversation.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  CHANNEL_ROOM, channelCto, driveCto, type ForwardFixture, forwardFixture, hermesForwardClient, holderClaim, ownerMessageRows,
  ownerTelegramTurn, provenance, settleTurn,
} from "../helpers/owner-message-forward.ts";
import { TelegramExternalUpdateLane } from "../../src/ingress/telegram-external.ts";
import { envelope } from "../helpers/telegram-external.ts";

/**
 * #1462 (R2, R3) — what makes two deliveries one instruction. An owner instruction is one original
 * message, and the row that carries it to a CTO is keyed by that original: the owner's Telegram message
 * (its update), or the owner's Buzz event. The same original reaching the CTO again, by another MCP key,
 * another CEO turn or a second delivery, answers the row it already has. Words are not an identity: the
 * owner saying the same thing twice, in two messages, is two instructions and two rows, whichever route
 * each took. No route in this build carries one Telegram original into a Buzz event, so a Buzz row and a
 * Telegram row are never one instruction here, however alike their text.
 */
afterAll(cleanupTempDirs);

const BUZZ_SECRET = "one-instruction-buzz-secret";
const PROJECT_ID = "prj-one-instruction";
const TEXT = `${PROJECT_ID}: freeze the release branch`;

/** A driven CTO that also holds the Buzz address a mention reaches it by: both routes lead to it. */
const reachableByBothRoutes = (fixture: ForwardFixture): string => {
  const roleKey = channelCto(fixture, PROJECT_ID, "cto-buzz-key");
  expect(roleKey).toBe(roleKeyFor(Role.PRIMARY_CTO, { projectId: PROJECT_ID }));
  driveCto(fixture.cp, roleKey);
  return roleKey;
};

const buzzMention = async (fixture: ForwardFixture, eventId: string, text: string) => {
  const seam = createBuzzMessageIngress(fixture.cp, { allowedActors: ["buzz-owner"], secret: BUZZ_SECRET }, {
    ownerActors: ["buzz-owner"], ceoConversation: new CeoConversationPort(),
  });
  seam.port.wakeRole = async () => allow(ReasonCode.OK, undefined);
  const mention = { actor: "buzz-owner", conversation: CHANNEL_ROOM, eventId, addressedTo: "CTO",
    mention: "cto-buzz-key", text, createdAt: Math.floor(fixture.clock.now().getTime() / 1000) };
  return deliverBuzzMessage(seam.ingress, seam.port, { ...mention, signature: ingressSignature(BUZZ_SECRET, buzzMessageSigningRequest(mention)) });
};

const forward = (hermes: Awaited<ReturnType<typeof hermesForwardClient>>, key: string, turnRequestId: string) =>
  hermes.call({ idempotencyKey: key, projectId: PROJECT_ID }, provenance({ turn_request_id: turnRequestId }));

describe("one owner instruction, however many routes and turns carry it", () => {
  it("keeps two separate owner messages with the same words as two rows, whichever route each took", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const roleKey = reachableByBothRoutes(fixture);
      fixture.clock.advance(1000);

      // The owner mentions the CTO in Buzz.
      const delivered = await buzzMention(fixture, "owner-mention-1", TEXT);
      expect(delivered, JSON.stringify(delivered)).toMatchObject({ allowed: true });

      // The owner then says the same words in Telegram, and again in a second Telegram message.
      fixture.clock.advance(1000);
      const first = await ownerTelegramTurn(fixture, 45, TEXT);
      expect(await forward(hermes, "forward-45", first)).toMatchObject({ ok: true });
      settleTurn(fixture, first);
      fixture.clock.advance(1000);
      const second = await ownerTelegramTurn(fixture, 46, TEXT);
      expect(await forward(hermes, "forward-46", second)).toMatchObject({ ok: true });

      const rows = ownerMessageRows(fixture.cp);
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map((row) => row.message_id)).size).toBe(3);
      expect(rows.map((row) => JSON.parse(row.payload_json) as Record<string, unknown>))
        .toMatchObject([{ sourceChannel: "buzz" }, { sourceChannel: "telegram", sourceNonce: "update:45" },
          { sourceChannel: "telegram", sourceNonce: "update:46" }]);
      expect(new Set(rows.map((row) => `${row.kind}|${row.role_key}|${row.binding_generation}|${row.target_session_id}|${row.run_id}`)))
        .toEqual(new Set([`OWNER_MESSAGE|${roleKey}|${fixture.cp.bindings.active(roleKey)!.bindingGeneration}|${fixture.cp.bindings.active(roleKey)!.sessionId}|null`]));

      const handed: unknown[] = [];
      for (let taken = 0; taken < 3; taken += 1) {
        const { claimed, complete } = holderClaim(fixture.cp, roleKey);
        handed.push({ messageId: claimed?.messageId, text: claimed?.text, principal: claimed?.principal, channel: claimed?.provenance.channel });
        expect(complete(claimed!.messageId).allowed).toBe(true);
      }
      expect(handed).toEqual(rows.map((row, at) => ({
        messageId: row.message_id, text: TEXT, principal: "owner", channel: at === 0 ? "buzz" : "telegram",
      })));
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });

  it("answers one original with one row: a second key, a retry turn answering the same update, and a second Buzz delivery", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      reachableByBothRoutes(fixture);
      fixture.clock.advance(1000);

      const first = await ownerTelegramTurn(fixture, 47, TEXT);
      expect(await forward(hermes, "forward-47", first)).toMatchObject({ ok: true });
      expect(await forward(hermes, "forward-47-again", first)).toMatchObject({ ok: true });
      settleTurn(fixture, first);
      const payload = JSON.parse(fixture.cp.db.get<{ payload_json: string }>(
        "SELECT payload_json FROM inbound_messages WHERE channel = 'telegram' AND nonce = 'update:47'")!.payload_json) as Record<string, unknown>;
      const retried = fixture.cp.conversation.claim({
        targetActorId: fixture.ceoActorId!, prompt: TEXT, sources: [{ channel: "telegram", nonce: "update:47", attempt: 2, payload }],
      });
      expect(retried, JSON.stringify(retried)).toMatchObject({ allowed: true });
      const retry = fixture.cp.db.get<{ id: string }>("SELECT turn_request_id AS id FROM canonical_turns WHERE lifecycle_state = 'IN_DOUBT'")!.id;
      expect(retry).not.toBe(first);
      expect(await forward(hermes, "forward-47-retry", retry)).toMatchObject({ ok: true });
      expect(ownerMessageRows(fixture.cp)).toHaveLength(1);

      // The same Telegram update arriving at the lane again admits and claims nothing.
      await new TelegramExternalUpdateLane(fixture.cp, fixture.laneConfig).handle(envelope(47, TEXT), () => undefined);
      expect(ownerMessageRows(fixture.cp)).toHaveLength(1);

      // The same Buzz event delivered twice is one row of its own, beside the Telegram one.
      fixture.clock.advance(1000);
      expect(await buzzMention(fixture, "owner-mention-2", TEXT)).toMatchObject({ allowed: true });
      await buzzMention(fixture, "owner-mention-2", TEXT);
      const rows = ownerMessageRows(fixture.cp);
      expect(rows.map((row) => (JSON.parse(row.payload_json) as { sourceChannel: string }).sourceChannel)).toEqual(["telegram", "buzz"]);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});
