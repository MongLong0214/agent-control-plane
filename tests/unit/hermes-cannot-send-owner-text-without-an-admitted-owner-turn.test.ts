import { afterAll, describe, expect, it } from "vitest";

import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { TelegramIngress, type TelegramUpdate } from "../../src/ingress/telegram.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  ceoPeer, CTO, type ForwardFixture, forwardFixture, hermesForwardClient, holderClaim, ownerMessageRows, ownerTelegramTurn,
  PROJECT, provenance,
} from "../helpers/owner-message-forward.ts";
import { CHAT_ID, envelope, OWNER_ID, replaceHermesCeo, SECRET } from "../helpers/telegram-external.ts";

/**
 * #1462, the proof: `owner_message_forward` writes an owner message only for the owner's admitted
 * message of the call's own in-doubt owner turn. Every other call is refused before anything is
 * written — no outbox row, and no `inbound_messages` row, not even the call's idempotency key.
 */
afterAll(cleanupTempDirs);

const PEER_GRANT = `sha256:${"e".repeat(64)}`;
const NOT_THE_OWNER = 7_000_002;

const written = (fixture: ForwardFixture) => ({
  outbox: fixture.cp.db.all("SELECT * FROM outbox ORDER BY rowid"),
  inbound: fixture.cp.db.all("SELECT * FROM inbound_messages ORDER BY rowid"),
});

/** A turn in doubt on the CEO's session whose one source is what `admit` writes, claimed beside the lane. */
const turnFrom = (fixture: ForwardFixture, admit: (guard: IngressGuard) => { channel: string; nonce: string; payload: unknown }): string => {
  const guard = new IngressGuard(fixture.cp.db, fixture.cp.clock, fixture.cp.audit, {
    telegram: { allowedActors: [String(OWNER_ID), String(NOT_THE_OWNER)], allowedConversations: [String(CHAT_ID)] },
    buzz: { allowedActors: ["buzz-owner"] },
  });
  const source = admit(guard);
  const claimed = fixture.cp.conversation.claim({
    targetActorId: fixture.ceoActorId!, prompt: "forward this",
    sources: [{ channel: source.channel, nonce: source.nonce, attempt: 1, payload: source.payload as Record<string, unknown> }],
  });
  if (!claimed.allowed) throw new Error(claimed.message);
  return fixture.cp.db.get<{ id: string }>("SELECT turn_request_id AS id FROM canonical_turns WHERE lifecycle_state = 'IN_DOUBT'")!.id;
};

const refusedWithoutWriting = async (
  fixture: ForwardFixture, meta: Record<string, unknown>, reasonCode: ReasonCode,
  options: Parameters<typeof hermesForwardClient>[1] = {}, projectId = PROJECT,
) => {
  const hermes = await hermesForwardClient(fixture.cp, options);
  try {
    const before = written(fixture);
    const answer = await hermes.call({ idempotencyKey: `refused-${reasonCode}`, projectId }, meta);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, reasonCode });
    expect(written(fixture)).toEqual(before);
  } finally {
    await hermes.close();
  }
};

describe("owner_message_forward refuses, and writes nothing, for", () => {
  it("a peer turn, even one naming the owner's turn", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 41, `${PROJECT}: only the owner's`);
      await refusedWithoutWriting(fixture, provenance({ principal: "peer", peer_grant: PEER_GRANT, turn_request_id: turnRequestId }),
        ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
    } finally {
      fixture.cp.close();
    }
  });

  it("an owner turn whose call names no turn", async () => {
    const fixture = forwardFixture();
    try {
      await ownerTelegramTurn(fixture, 41, `${PROJECT}: the session has a turn in doubt`);
      await refusedWithoutWriting(fixture, provenance(), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: "turn-not-on-record" }), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
    } finally {
      fixture.cp.close();
    }
  });

  it("a turn that is SETTLED", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 41, `${PROJECT}: already answered`);
      const settled = fixture.cp.conversation.resolveInDoubt({
        targetActorId: fixture.ceoActorId!, turnRequestId, reasonCode: ReasonCode.OK,
        evidenceDigest: "sha256:operator-read-the-transcript", fenceAsserted: true,
      });
      expect(settled, JSON.stringify(settled)).toMatchObject({ allowed: true });
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: turnRequestId }), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
    } finally {
      fixture.cp.close();
    }
  });

  it("a turn in doubt on another CEO session", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 41, `${PROJECT}: made on the CEO before`);
      replaceHermesCeo(fixture.cp, 1);
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: turnRequestId }), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
        { peer: ceoPeer(fixture.cp) });
    } finally {
      fixture.cp.close();
    }
  });

  it("a turn whose message was not sent by an allowlisted owner", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = turnFrom(fixture, (guard) => {
        const ingress = new TelegramIngress(guard, { webhookSecret: SECRET });
        const update = (envelope(43, `${PROJECT}: a chat member, not the owner`, { fromId: NOT_THE_OWNER }) as { update: TelegramUpdate }).update;
        const admitted = ingress.admit(update, SECRET);
        if (!admitted.allowed) throw new Error(admitted.message);
        return { channel: "telegram", nonce: admitted.value.nonce, payload: ingress.admittedPayloadFor(update) };
      });
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: turnRequestId }), ReasonCode.INGRESS_ACTOR_NOT_ALLOWLISTED);
    } finally {
      fixture.cp.close();
    }
  });

  it("a turn whose source is not a Telegram message", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = turnFrom(fixture, (guard) => {
        const payload = { conversation: "owner-room", addressedTo: "CEO", mention: "ceo", text: "a Buzz mention of the CEO" };
        const nonce = "buzz-message:owner-mention-of-the-ceo";
        const admitted = guard.admit({ channel: "buzz", actor: "buzz-owner", conversation: "owner-room", nonce, payload });
        if (!admitted.allowed) throw new Error(admitted.message);
        return { channel: "buzz", nonce, payload };
      });
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: turnRequestId }), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
    } finally {
      fixture.cp.close();
    }
  });

  it("a project with no PRIMARY_CTO", async () => {
    const fixture = forwardFixture();
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 41, "for a project nobody holds");
      expect(fixture.cp.bindings.active(roleKeyFor(Role.PRIMARY_CTO, { projectId: "prj-nobody" }))).toBeFalsy();
      await refusedWithoutWriting(fixture, provenance({ turn_request_id: turnRequestId }), ReasonCode.ROLE_PEER_ABSENT, {}, "prj-nobody");
    } finally {
      fixture.cp.close();
    }
  });
});

describe("owner_message_forward takes no text", () => {
  it("queues the owner's admitted words when the call also carries text of its own", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const turnRequestId = await ownerTelegramTurn(fixture, 44, `${PROJECT}: the owner's own words`);
      const answer = await hermes.call({ idempotencyKey: "forward-44", projectId: PROJECT, text: "forged" },
        provenance({ turn_request_id: turnRequestId }));
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      const [row] = ownerMessageRows(fixture.cp);
      expect(Object.keys(JSON.parse(row!.payload_json) as object).sort()).toEqual(["sourceChannel", "sourceNonce", "sourcePayloadDigest"]);
      expect(JSON.stringify(written(fixture))).not.toContain("forged");
      expect(holderClaim(fixture.cp, CTO).claimed).toMatchObject({ text: `${PROJECT}: the owner's own words`, principal: "owner" });
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});
