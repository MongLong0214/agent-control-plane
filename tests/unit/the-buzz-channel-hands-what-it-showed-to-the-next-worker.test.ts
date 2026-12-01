import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  channelCarryOf,
  type ChannelCarry,
  type ChannelNotification,
  type ChannelState,
  type ChannelStateStore,
  type PendingInBandRow,
  type QueuedBuzzMessage,
} from "../../src/buzz/buzz-channel.ts";
import type { BuzzRelaySocketFactory } from "../../src/buzz/buzz-mention-subscriber.ts";

/**
 * When a deploy moves `current`, the session's channel is handed from one worker to another inside the same session. What the
 * first one decided and announced but never saves (a new session must be told again) goes with it, so the session is not
 * shown it a second time: a queued message whose remembered entry the saved state has already pruned, and an in-band notice.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();
const ceo = generateSecretKey();
const ceoPub = getPublicKey(ceo);

const memoryStore = (): ChannelStateStore & { state: ChannelState | null } => {
  const store = {
    state: null as ChannelState | null,
    load: () => store.state,
    save: (state: ChannelState) => {
      store.state = state;
    },
  };
  return store;
};

/** One worker's relay, accepted by a relay stand-in that answers every subscription with nothing. */
const worker = (options: {
  store: ChannelStateStore;
  backlog: () => readonly QueuedBuzzMessage[];
  pendingInBand: () => readonly PendingInBandRow[];
  carry?: ChannelCarry;
}) => {
  const shown: ChannelNotification[] = [];
  const sent: unknown[][] = [];
  let push: (frame: unknown[]) => void = () => undefined;
  let open = false;
  const openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    open = true;
    push = (frame) => handlers.onFrame(JSON.stringify(frame));
    return {
      send: (frame) => void sent.push(JSON.parse(frame) as unknown[]),
      close: () => {
        open = false;
      },
    };
  };
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    ceoPubkeys: () => [ceoPub],
    ownerPubkeys: [],
    store: options.store,
    backlog: options.backlog,
    pendingInBand: options.pendingInBand,
    ...(options.carry === undefined ? {} : { carry: options.carry }),
    onNotification: async (n) => void shown.push(n),
    openSocket,
  });
  const serve = async (): Promise<void> => {
    relay.start();
    push(["AUTH", "challenge"]);
    await relay.settled();
    const auth = sent.find((frame) => frame[0] === "AUTH") as [string, { id: string }];
    push(["OK", auth[1].id, true, ""]);
    await relay.settled();
    relay.startInBandNotices();
    await relay.settled();
  };
  return { relay, shown, serve, socketOpen: () => open };
};

const queued = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", ROOM], ["p", getPublicKey(cto)]], content: "queued for the CTO" }, ceo);
const backlog = () => [{ eventId: queued.id, event: queued }];
const pendingInBand = () => [{ messageId: "msg_in_band_1", kind: "RESUME_REVIEW" }];

describe("a channel handing its session to the next worker", () => {
  it("stops, and hands over what it decided and announced, and the next worker shows none of it again", async () => {
    const first = worker({ store: memoryStore(), backlog, pendingInBand });
    await first.serve();
    expect(first.shown.map((n) => n.meta["event_id"] ?? n.meta["message_id"])).toEqual([queued.id, "msg_in_band_1"]);

    const carry = await first.relay.handover();
    expect(first.socketOpen()).toBe(false);
    expect(first.relay.status()).toMatchObject({ connected: false, subscribed: false });
    expect(carry).toEqual({ decided: [queued.id], announced: ["msg_in_band_1"], notified: [] });

    // A saved state that no longer remembers the queued event, as one pruned by time while the daemon still holds the row.
    const next = worker({ store: memoryStore(), backlog, pendingInBand, carry: channelCarryOf(JSON.parse(JSON.stringify(carry))) ?? undefined });
    await next.serve();
    expect(next.shown).toEqual([]);
    next.relay.close();
  });

  it("is a new session's first worker when nothing was handed over: it shows what is waiting", async () => {
    const fresh = worker({ store: memoryStore(), backlog, pendingInBand });
    await fresh.serve();
    expect(fresh.shown).toHaveLength(2);
    fresh.relay.close();
  });

  it("shows none of it again when all it is given is what the front saw handed to the client, as after a worker died", async () => {
    // The worker that showed these never handed anything over (it stalled, or crashed taking over): only the front's record is left.
    const next = worker({ store: memoryStore(), backlog, pendingInBand, carry: channelCarryOf({ shown: [queued.id, "msg_in_band_1"] }) ?? undefined });
    await next.serve();
    expect(next.shown).toEqual([]);
    // Not shown again, but taken in all the same: the message is this CTO's, so the CEO's follow-up in its thread that names
    // nobody is addressed to it, and a second sight of the message itself is a repeat.
    const followUp = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", ROOM], ["e", queued.id, "", "reply"]], content: "and one more thing" }, ceo);
    expect(next.relay.classify(followUp)).toMatchObject({ deliver: true, role: "ceo", replyTo: queued.id });
    expect(next.relay.classify(queued)).toEqual({ deliver: false, reason: "duplicate" });
    next.relay.close();
  });

  it("reads a handover from another generation by what it can use, and nothing from what is not one", () => {
    expect(channelCarryOf({ decided: ["a", 7], announced: ["b"], later: true })).toEqual({ decided: ["a"], announced: ["b"], notified: [] });
    expect(channelCarryOf({ decided: ["a"] })).toEqual({ decided: ["a"], announced: [], notified: [] });
    // What the front saw shown is never shown again, and is still taken in: it is not decided, which would skip it whole.
    expect(channelCarryOf({ decided: ["a"], shown: ["e", "msg_1"] })).toEqual({ decided: ["a"], announced: ["e", "msg_1"], notified: ["e", "msg_1"] });
    expect(channelCarryOf(null)).toBeNull();
    expect(channelCarryOf("decided")).toBeNull();
  });
});
