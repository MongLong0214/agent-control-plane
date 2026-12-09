import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzChannelRelay, type ChannelNotification } from "../../src/buzz/buzz-channel.ts";
import { windowReader } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { CONVERSATION, CTO, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * #1441 — one classifier. The daemon decided who a Buzz message is from when it admitted it, and wrote that down as the row's
 * kind: an owner's message is an OWNER_MESSAGE, the CEO's a PEER_MESSAGE. The channel frames each by that kind alone. It no
 * longer reads the owner list or looks the CEO up, so the same words by the same key differ only in `principal`, and editing
 * the owner list after admission changes nothing the window is shown.
 */
describe("the channel frames a message by the daemon's principal", () => {
  it("shows the same text admitted as an owner message and as a CEO message as owner and ceo, whatever the owner list says", async () => {
    const { h } = canonicalCtoFixture();
    const stateDir = dirname(h.cp.config.databasePath);
    const binding = h.cp.bindings.active(CTO)!;
    const signer = generateSecretKey();
    const at = Math.ceil(Date.parse(h.cp.clock.nowIso()) / 1000) + 10;
    const admit = (kind: MessageKind, createdAt: number): string => {
      const event = finalizeEvent({ kind: 9, created_at: createdAt, tags: [["h", CONVERSATION]], content: "merge the release branch" }, signer);
      h.cp.db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [event.id, JSON.stringify(event)]);
      const enqueued = h.cp.outbox.enqueue({
        idempotencyKey: `${kind}:${event.id}`, roleKey: CTO, bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
        runId: null, kind, payload: { sourceChannel: "buzz", sourceNonce: buzzMessageNonce(event.id, CTO), sourcePayloadDigest: "sha256:digest" },
      });
      if (!enqueued.allowed) throw new Error(enqueued.message);
      return enqueued.value.messageId;
    };
    const asOwner = admit(MessageKind.OWNER_MESSAGE, at);
    const asCeo = admit(MessageKind.PEER_MESSAGE, at + 1);

    const shownBy = async (): Promise<ChannelNotification[]> => {
      const shown: ChannelNotification[] = [];
      const channel = new BuzzChannelRelay({
        relayUrl: "wss://relay.example.test",
        projectId: PROJECT,
        secretKey: generateSecretKey(),
        rooms: [CONVERSATION],
        backlog: windowReader(stateDir, PROJECT),
        onNotification: async (n) => void shown.push(n),
        openSocket: () => ({ send: () => undefined, close: () => undefined }),
      });
      await channel.drain();
      channel.close();
      return shown;
    };
    const framing = (shown: ChannelNotification[]) => shown.map((n) => [n.meta["message_id"], n.meta["principal"], n.content]);
    const expected = [[asOwner, "owner", "merge the release branch"], [asCeo, "ceo", "merge the release branch"]];

    const before = await shownBy();
    expect(framing(before)).toEqual(expected);
    // Nothing but the principal and the row's own identifiers tell the two apart.
    const [owner, ceo] = before.map(({ meta }) => Object.keys(meta).sort());
    expect(owner).toEqual(ceo);
    expect(owner).not.toContain("sender_role");
    expect(owner).not.toContain("trust");

    // The signer is declared an owner, then the declaration is emptied: the framing follows the rows, not the file.
    writeFileSync(join(stateDir, "owner-identities"), `buzz:${getPublicKey(signer)}\n`);
    expect(framing(await shownBy())).toEqual(expected);
    writeFileSync(join(stateDir, "owner-identities"), "");
    expect(framing(await shownBy())).toEqual(expected);
    h.cp.close();
  });
});
