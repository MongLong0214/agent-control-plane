import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { CONVERSATION, CTO, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * #1441 — a window keeps the channel code it started with until it respawns, and a channel before #1441 names the Buzz
 * message it showed by its event and room. The daemon still applies that receipt, beside the new one that names the row.
 */
describe("a receipt from the channel before #1441", () => {
  it("still settles its row, as the new receipt naming the row does", () => {
    const { h } = canonicalCtoFixture();
    const binding = h.cp.bindings.active(CTO)!;
    const ceo = generateSecretKey();
    const admit = (content: string): { eventId: string; messageId: string } => {
      const event = finalizeEvent({ kind: 9, created_at: 1_800_000_000, tags: [["h", CONVERSATION]], content }, ceo);
      const nonce = buzzMessageNonce(event.id, CTO);
      h.cp.db.run(`INSERT INTO inbound_messages (channel, nonce, actor, received_at, payload_json) VALUES ('buzz', ?, ?, ?, ?)`,
        [nonce, getPublicKey(ceo), h.cp.clock.nowIso(), JSON.stringify({ conversation: CONVERSATION, text: content })]);
      const enqueued = h.cp.outbox.enqueue({
        idempotencyKey: `peer:${event.id}`, roleKey: CTO, bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
        runId: null, kind: MessageKind.PEER_MESSAGE, payload: { sourceChannel: "buzz", sourceNonce: nonce, sourcePayloadDigest: "sha256:digest" },
      });
      if (!enqueued.allowed) throw new Error(enqueued.message);
      return { eventId: event.id, messageId: enqueued.value.messageId };
    };
    const old = admit("shown by the old channel");
    const current = admit("shown by the new channel");
    const status = (messageId: string) => h.cp.outbox.get(messageId)?.status;

    const applied = applyChannelReceipts(channelQueueDepsFor(h.cp), CTO, [
      { type: "emitted", eventId: old.eventId, room: CONVERSATION, senderPubkey: getPublicKey(ceo), emittedAt: 1, launchId: "launch-old" },
      { type: "emitted", messageId: current.messageId, emittedAt: 2, launchId: "launch-new" },
    ]);
    expect(applied).toMatchObject({ delivered: [old.messageId, current.messageId], invalid: 0 });
    expect([status(old.messageId), status(current.messageId)]).toEqual(["SENT", "SENT"]);
    h.cp.close();
  });
});
