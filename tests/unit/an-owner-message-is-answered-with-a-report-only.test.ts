import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import { BuzzChannelRelay, type ChannelReceipt, type ChannelScheduler, type ChannelState, type ReplyKind } from "../../src/buzz/buzz-channel.ts";
import { replyReceiptVerifies } from "../../src/buzz/buzz-channel-files.ts";
import { applyChannelReceipts, type ChannelQueueDeps } from "../../src/buzz/buzz-channel-queue.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { outboxDeliveryReadback } from "../../src/outbox/outbox.ts";
import type { BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";

/**
 * The owner outranks the CEO, and nothing waits on the owner: under an owner's message the reply tool takes only a
 * `report`. Under the CEO's message it still takes every kind, since the CEO is the one who answers or decides.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const ceoPub = getPublicKey(ceo);
const owner = generateSecretKey();
const ownerPub = getPublicKey(owner);
const SUB = `acp-channel-${ctoPub.slice(0, 12)}`;

const sign = (key: Uint8Array, tags: string[][], content: string, at = 1_001) => finalizeEvent({ kind: 9, created_at: at, tags, content }, key);

/** A clock that never fires on its own: a reply waits for the relay's OK the test pushes. */
const stillClock: ChannelScheduler = { setTimeout: () => 0, clearTimeout: () => undefined, nowSeconds: () => 2_000 };

const channel = async (saved?: ChannelState) => {
  let handlers!: BuzzRelaySocketHandlers;
  const sent: unknown[][] = [];
  const receipts: ChannelReceipt[] = [];
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    ceoPubkeys: () => [ceoPub],
    ownerPubkeys: [ownerPub],
    onNotification: async () => undefined,
    onReceipt: (r) => void receipts.push(r),
    openSocket: (_url, h) => {
      handlers = h;
      return {
        send: (f) => {
          const frame = JSON.parse(f) as unknown[];
          sent.push(frame);
          // A reply counts its thread's replies before it is signed; this relay holds none beyond what the test delivers.
          if (frame[0] === "REQ" && Array.isArray((frame[2] as { "#e"?: unknown })["#e"])) h.onFrame(JSON.stringify(["EOSE", frame[1]]));
        },
        close: () => undefined,
      };
    },
    scheduler: stillClock,
    ...(saved ? { store: { load: () => saved, save: () => undefined } } : {}),
  });
  const push = async (frame: unknown[]) => {
    handlers.onFrame(JSON.stringify(frame));
    await relay.settled();
  };
  relay.start();
  await push(["AUTH", "challenge"]);
  const auth = sent.find((f) => f[0] === "AUTH") as [string, { id: string }];
  await push(["OK", auth[1].id, true, ""]);
  const published = () => sent.filter((f) => f[0] === "EVENT") as [string, { id: string; tags: string[][] }][];
  /** Replies and lets the relay accept whatever was signed. */
  const answer = async (eventId: string, kind: ReplyKind) => {
    const before = published().length;
    const pending = relay.reply({ room: ROOM, eventId, kind, text: "body" });
    await relay.settled();
    await new Promise((resolve) => setImmediate(resolve));
    const signed = published().length > before ? published().at(-1) : undefined;
    if (signed !== undefined) await push(["OK", signed[1].id, true, ""]);
    return pending;
  };
  return { relay, receipts, push, published, answer };
};

describe("under an owner's message the only reply is a report", () => {
  it.each(["question", "ruling_request"] as const)("refuses %s under the owner's message, and signs and sends nothing", async (kind) => {
    const c = await channel();
    const fromOwner = sign(owner, [["h", ROOM], ["p", ctoPub]], "ship it today");
    await c.push(["EVENT", SUB, fromOwner]);
    await expect(c.answer(fromOwner.id, kind)).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/owner.*report/u) });
    expect(c.published()).toEqual([]);
    expect(c.receipts.some((r) => r.type === "replied")).toBe(false);
  });

  it("posts a report under the owner's message", async () => {
    const c = await channel();
    const fromOwner = sign(owner, [["h", ROOM]], "owner opens a topic");
    await c.push(["EVENT", SUB, fromOwner]);
    await expect(c.answer(fromOwner.id, "report")).resolves.toMatchObject({ ok: true });
    expect(c.published()[0]![1].tags).toEqual([["h", ROOM], ["e", fromOwner.id, "", "reply"], ["p", ownerPub], ["acp-kind", "report"]]);
  });

  it.each(["question", "ruling_request", "report"] as const)("posts %s under the CEO's message", async (kind) => {
    const c = await channel();
    const fromCeo = sign(ceo, [["h", ROOM], ["p", ctoPub]], "status?");
    await c.push(["EVENT", SUB, fromCeo]);
    await expect(c.answer(fromCeo.id, kind)).resolves.toMatchObject({ ok: true });
    expect(c.published()[0]![1].tags).toContainEqual(["acp-kind", kind]);
  });

  it("refuses a question under an owner's message remembered from a state the previous build saved", async () => {
    // The previous build saved only who wrote the event; that is all the rule reads, so no state needs converting.
    const ownerEventId = "ab".repeat(32);
    const c = await channel({ cursor: 1_001, failed: [], events: [[ownerEventId, 1_001, ownerPub, ROOM, ownerEventId, true]] });
    await expect(c.answer(ownerEventId, "question")).resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/owner.*report/u) });
    expect(c.published()).toEqual([]);
  });

  it.each(["conflict", "question"])(
    "still completes the owner's message with a %s reply the previous build posted before the upgrade",
    async (kind) => {
      // The previous build accepted these kinds under an owner's message. Seen again on the relay, the reply is reported
      // like every other, and the daemon completes the message it names: no ACP reader looks at acp-kind.
      const c = await channel();
      const ownerEventId = "cd".repeat(32);
      const posted = sign(cto, [["h", ROOM], ["e", ownerEventId, "", "reply"], ["p", ownerPub], ["acp-kind", kind]], "posted before the upgrade", 1_500);
      await c.push(["EVENT", SUB, posted]);
      const receipt = c.receipts.find((r): r is Extract<ChannelReceipt, { type: "replied" }> => r.type === "replied");
      expect(receipt).toMatchObject({ event: { id: posted.id }, parentEventId: ownerEventId });
      expect(replyReceiptVerifies(receipt!)).toBe(true);

      const holder = { roleKey: "PRIMARY_CTO:demo", bindingGeneration: 1, targetSessionId: "s", sessionIncarnation: "i" };
      const completed: string[] = [];
      const deps: ChannelQueueDeps = {
        messages: () => [{ messageId: "owner-row", delivery: outboxDeliveryReadback({ status: "SENT", failureClass: null }), holder, eventId: ownerEventId, room: ROOM }],
        boundActor: () => ctoPub,
        deliver: () => allow(ReasonCode.OK, undefined),
        complete: (m) => {
          completed.push(m.messageId);
          return allow(ReasonCode.OK, undefined);
        },
      };
      expect(applyChannelReceipts(deps, holder.roleKey, [receipt!]).completed).toEqual(["owner-row"]);
      expect(completed).toEqual(["owner-row"]);
    },
  );
});
