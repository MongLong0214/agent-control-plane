import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  channelCarryOf,
  type ChannelCarry,
  type ChannelNotification,
  type ChannelReceipt,
  type WindowRow,
} from "../../src/buzz/buzz-channel.ts";

/**
 * When a deploy moves `current`, the session's channel is handed from one worker to another inside the same session. What the
 * first one showed but never saves (a new session must be shown it again) goes with it, so the session is not shown it a
 * second time while the daemon has not settled the row yet.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();
const ceo = generateSecretKey();

const worker = (carry?: ChannelCarry) => {
  const shown: ChannelNotification[] = [];
  const receipts: ChannelReceipt[] = [];
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    backlog: () => rows,
    ...(carry === undefined ? {} : { carry }),
    onNotification: async (n) => void shown.push(n),
    onReceipt: (r) => void receipts.push(r),
    openSocket: () => ({ send: () => undefined, close: () => undefined }),
  });
  return { relay, shown, receipts };
};

const queued = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", ROOM], ["p", getPublicKey(cto)]], content: "queued for the CTO" }, ceo);
/** The daemon has not settled either row yet: both are still PENDING when the next worker drains. */
const rows: readonly WindowRow[] = [
  { messageId: "msg_buzz_1", kind: "PEER_MESSAGE", principal: "ceo", runId: null, event: queued },
  { messageId: "msg_in_band_1", kind: "RESUME_REVIEW", principal: "acp", runId: "run_1", payload: { step: "review" } },
];

describe("a channel handing its session to the next worker", () => {
  it("stops, and hands over what it showed, and the next worker shows none of it again but still receipts it", async () => {
    const first = worker();
    await first.relay.drain();
    expect(first.shown.map((n) => n.meta["message_id"])).toEqual(["msg_buzz_1", "msg_in_band_1"]);

    const carry = await first.relay.handover();
    expect(first.relay.status()).toMatchObject({ connected: false, authenticated: false });
    expect(carry).toEqual({ notified: ["msg_buzz_1", queued.id], work: ["msg_in_band_1"] });

    const next = worker(channelCarryOf(JSON.parse(JSON.stringify(carry))) ?? undefined);
    await next.relay.drain();
    expect(next.shown).toEqual([]);
    expect(next.receipts.map((r) => r.type === "emitted" && "messageId" in r && r.messageId)).toEqual(["msg_buzz_1", "msg_in_band_1"]);
    next.relay.close();
  });

  it("is a new session's first worker when nothing was handed over: it shows what is waiting", async () => {
    const fresh = worker();
    await fresh.relay.drain();
    expect(fresh.shown).toHaveLength(2);
    fresh.relay.close();
  });

  it("does not show a Buzz message again when all it is given is what the front saw handed to the client, as after a worker died", async () => {
    // The worker that showed these never handed anything over: only the front's record is left. It names an in-band row too,
    // as a channel before #1441 named one in a notice that did not show it, so that row is shown.
    const next = worker(channelCarryOf({ shown: [queued.id, "msg_in_band_1"] }) ?? undefined);
    await next.relay.drain();
    expect(next.shown.map((n) => n.meta["message_id"])).toEqual(["msg_in_band_1"]);
    // Not shown again, but taken in all the same: a reply to it is refused only because no relay accepted this channel.
    expect(await next.relay.reply({ room: ROOM, eventId: queued.id, kind: "report", text: "seen" }))
      .toEqual({ ok: false, reason: "the relay connection is not up" });
    next.relay.close();
  });

  it("reads a handover from another generation by what it can use, and nothing from what is not one", () => {
    expect(channelCarryOf({ decided: ["a", 7], announced: ["b"], notified: ["c"], later: true })).toEqual({ notified: ["c"], work: [] });
    expect(channelCarryOf({ notified: ["e"], work: ["msg_1"], shown: ["f"] })).toEqual({ notified: ["e", "f"], work: ["msg_1"] });
    expect(channelCarryOf(null)).toBeNull();
    expect(channelCarryOf("decided")).toBeNull();
  });
});
