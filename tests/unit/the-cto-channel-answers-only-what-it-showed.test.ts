import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";

import { BuzzChannelRelay, MAX_REPLY_CHARACTERS, MAX_THREAD_REPLIES, type ChannelReceipt } from "../../src/buzz/buzz-channel.ts";
import type { BuzzRelaySocketFactory } from "../../src/buzz/buzz-mention-subscriber.ts";
import { FakeBuzzRelay, fakeScheduler } from "../property/fake-buzz-relay.ts";
import { random } from "../property/random.ts";

/**
 * The CTO's channel answers only what it has shown the session, counts every reply of a thread the relay showed it, and
 * signs nothing longer than Buzz takes.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";

const channelOver = (openSocket?: (relay: FakeBuzzRelay) => BuzzRelaySocketFactory) => {
  const secretKey = generateSecretKey();
  const root = finalizeEvent({ kind: 9, created_at: 1000, tags: [["h", ROOM], ["p", getPublicKey(secretKey)]], content: "Status?" },
    generateSecretKey());
  const relay = new FakeBuzzRelay(random(1));
  const receipts: ChannelReceipt[] = [];
  const channel = new BuzzChannelRelay({
    projectId: "demo", relayUrl: "wss://relay.test", secretKey, rooms: [ROOM],
    backlog: () => [{ messageId: "msg_pending", kind: "PEER_MESSAGE", principal: "ceo", runId: null, event: root }],
    onNotification: async () => undefined,
    onReceipt: (receipt) => void receipts.push(receipt),
    scheduler: fakeScheduler(1001),
    openSocket: openSocket ? openSocket(relay) : relay.openSocket,
  });
  const started = async () => {
    channel.start();
    await new Promise((resolve) => setImmediate(resolve));
    await channel.settled();
  };
  return { secretKey, root, relay, channel, receipts, started };
};

describe("a message the CTO was not shown", () => {
  it("cannot be answered, acknowledged or named as also answered, until it is shown", async () => {
    const { root, channel, receipts, started } = channelOver();
    try {
      await started();
      expect(channel.status().delivered).toBe(0);
      expect(await channel.reply({ room: ROOM, eventId: root.id, kind: "report", text: "done" })).toMatchObject({ ok: false });
      expect(channel.acknowledge({ room: ROOM, eventId: root.id })).toMatchObject({ ok: false });
      expect(receipts).toEqual([]);

      await channel.drain();
      expect(channel.status().delivered).toBe(1);
      expect(await channel.reply({ room: ROOM, eventId: root.id, kind: "report", text: "done" })).toMatchObject({ ok: true });
    } finally { channel.close(); }
  });
});

describe("a thread the relay showed only part of before it broke off", () => {
  it("counts the replies it did show: a seventh starts a new thread", async () => {
    // The relay shows every stored reply and then closes the question instead of ending it.
    const { secretKey, root, relay, channel, started } = channelOver((fake) => (url, handlers) => fake.openSocket(url, {
      ...handlers,
      onFrame: (raw) => {
        const [op, id] = JSON.parse(String(raw)) as [string, string];
        handlers.onFrame(op === "EOSE" && id.includes("-at-") ? JSON.stringify(["CLOSED", id, "error: interrupted"]) : raw);
      },
    }));
    try {
      await started();
      await channel.drain();
      for (let n = 0; n < MAX_THREAD_REPLIES; n += 1) {
        relay.publish(finalizeEvent({ kind: 9, created_at: 1000, tags: [["h", ROOM], ["e", root.id, "", "reply"]], content: String(n) }, secretKey));
      }
      const seventh = await channel.reply({ room: ROOM, eventId: root.id, kind: "report", text: "seventh" });
      expect(seventh).toMatchObject({ ok: true, newThread: true });
    } finally { channel.close(); }
  });
});

describe("a reply ACP adds its own line to", () => {
  it("is never signed longer than Buzz takes", async () => {
    const { root, relay, channel, started } = channelOver();
    try {
      await started();
      await channel.drain();
      for (let n = 0; n < MAX_THREAD_REPLIES; n += 1) {
        expect(await channel.reply({ room: ROOM, eventId: root.id, kind: "report", text: String(n) })).toMatchObject({ ok: true });
      }
      const seventh = await channel.reply({ room: ROOM, eventId: root.id, kind: "report", text: "x".repeat(MAX_REPLY_CHARACTERS) });
      expect(seventh).toMatchObject({ ok: false });
      expect(relay.accepted.every((event) => event.content.length <= MAX_REPLY_CHARACTERS)).toBe(true);
      expect(relay.accepted).toHaveLength(MAX_THREAD_REPLIES);
    } finally { channel.close(); }
  });
});
