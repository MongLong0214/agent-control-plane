import { afterAll, describe, expect, it } from "vitest";

import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { createBuzzMessageIngress } from "../../src/daemon/agentcpd.ts";
import { Role, roleKeyFor, SessionLifecycle } from "../../src/domain/types.ts";
import { buzzMessageSigningRequest, deliverBuzzMessage } from "../../src/ingress/buzz-message.ts";
import { ingressSignature } from "../../src/ingress/ingress-guard.ts";
import { CeoConversationPort } from "../../src/mcp/ceo-conversation.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  type ForwardFixture, forwardFixture, hermesForwardClient, holderClaim, ownerMessageRows, ownerTelegramTurn, provenance,
} from "../helpers/owner-message-forward.ts";

/**
 * #1462 (R2, R3) — one owner instruction reaches the CTO as the same row whichever route carried
 * it: a Buzz mention of the CTO, or the owner's Telegram message the CEO forwards. The rows differ
 * only in the pointer at the admitted message, and the CTO is handed both as the owner's.
 */
afterAll(cleanupTempDirs);

const ROOM = "owner-cto-room";
const BUZZ_SECRET = "one-instruction-buzz-secret";
const TEXT = "freeze the release branch";

/** A PRIMARY_CTO whose session holds a Buzz identity in the owner's room, bound the way a channel CTO is. */
const channelCto = (fixture: ForwardFixture, projectId: string, buzzActor: string): string => {
  const { cp } = fixture;
  cp.projects.register({ projectId, name: projectId });
  const session = cp.sessions.create({ provider: "scripted", model: "test", buzzAddress: ROOM });
  expect(cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
  expect(cp.sessions.bindBuzzActor({ sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: buzzActor },
    { isAllowedActor: () => true }).allowed).toBe(true);
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId, sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  return bound.value.roleKey;
};

describe("one owner instruction, two routes", () => {
  it("yields rows equal but for the pointer, both handed to the CTO as the owner's with the same text", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const projectId = "prj-one-instruction";
      const roleKey = channelCto(fixture, projectId, "cto-buzz-key");
      expect(roleKey).toBe(roleKeyFor(Role.PRIMARY_CTO, { projectId }));
      fixture.clock.advance(1000);

      // Buzz: the owner mentions the CTO in its room.
      const seam = createBuzzMessageIngress(fixture.cp, { allowedActors: ["buzz-owner"], secret: BUZZ_SECRET }, {
        ownerActors: ["buzz-owner"], ceoConversation: new CeoConversationPort(),
      });
      seam.port.wakeRole = async () => allow(ReasonCode.OK, undefined);
      const mention = { actor: "buzz-owner", conversation: ROOM, eventId: "owner-mention-1", addressedTo: "CTO",
        mention: "cto-buzz-key", text: TEXT, createdAt: Math.floor(fixture.clock.now().getTime() / 1000) };
      const delivered = await deliverBuzzMessage(seam.ingress, seam.port,
        { ...mention, signature: ingressSignature(BUZZ_SECRET, buzzMessageSigningRequest(mention)) });
      expect(delivered, JSON.stringify(delivered)).toMatchObject({ allowed: true });

      // Hermes: the owner says the same in Telegram, and the CEO forwards it.
      fixture.clock.advance(1000);
      const turnRequestId = await ownerTelegramTurn(fixture, 45, TEXT);
      const forwarded = await hermes.call({ idempotencyKey: "forward-45", projectId }, provenance({ turn_request_id: turnRequestId }));
      expect(forwarded, JSON.stringify(forwarded)).toMatchObject({ ok: true });

      const [buzz, telegram] = ownerMessageRows(fixture.cp);
      const shape = ({ kind, role_key, binding_generation, target_session_id, run_id }: NonNullable<typeof buzz>) =>
        ({ kind, role_key, binding_generation, target_session_id, run_id });
      expect(shape(telegram!)).toEqual(shape(buzz!));
      expect(shape(buzz!)).toMatchObject({ kind: "OWNER_MESSAGE", role_key: roleKey, run_id: null });
      expect(JSON.parse(buzz!.payload_json)).toMatchObject({ sourceChannel: "buzz" });
      expect(JSON.parse(telegram!.payload_json)).toMatchObject({ sourceChannel: "telegram", sourceNonce: "update:45" });

      const handed: unknown[] = [];
      for (let taken = 0; taken < 2; taken += 1) {
        const { claimed, complete } = holderClaim(fixture.cp, roleKey);
        handed.push({ messageId: claimed?.messageId, text: claimed?.text, principal: claimed?.principal, channel: claimed?.provenance.channel });
        expect(complete(claimed!.messageId).allowed).toBe(true);
      }
      expect(handed).toEqual([
        { messageId: buzz!.message_id, text: TEXT, principal: "owner", channel: "buzz" },
        { messageId: telegram!.message_id, text: TEXT, principal: "owner", channel: "telegram" },
      ]);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});
