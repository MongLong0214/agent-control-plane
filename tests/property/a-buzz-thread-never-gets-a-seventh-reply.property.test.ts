/**
 * Property: the CTO channel posts a reply into a thread exactly when the relay holds fewer than 6 replies in it, counted the
 * way the relay counts them, whatever the channel itself happened to hear, however the relay echoes its own replies, and
 * however replies race; every reply it posts names the thread's real root, so the relay files it in that thread; and a new
 * thread it starts instead is top-level and names the thread it continues.
 *
 * Bugs this property covers:
 * - 1a0a2756 a thread is counted from the relay, and each reply once (an echo before its OK was counted twice)
 * - 9b013f97 a reply to a reply names the thread's root, so the relay accepts it in a nested thread (#1465; ba0ddbf9)
 * - 667ce35e an event with only a root marker is the root of its own thread
 * - the same reply sent twice in one second is one event: both calls share its one publish, and it is counted once
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";

import { BuzzChannelRelay, MAX_THREAD_REPLIES, THREAD_CONTINUES_TAG, type ReplyOutcome, type WindowRow } from "../../src/buzz/buzz-channel.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { FakeBuzzRelay, fakeScheduler, type RelayEvent } from "./fake-buzz-relay.ts";
import { forAll, type Random } from "./random.ts";

const ROOM = "11111111-1111-4111-8111-111111111111";
const START = 3_000_000;

const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const owner = generateSecretKey();

/** The relay's own marker rule (buzz-core `ThreadMarkers::resolve`), written here independently of the channel's. */
const relayRootOf = (event: RelayEvent): string => {
  let root: string | null = null;
  let reply: string | null = null;
  for (const tag of event.tags) {
    if (tag.length < 4 || tag[0] !== "e" || !/^[0-9a-f]{64}$/.test(tag[1] ?? "")) continue;
    if (tag[3] === "root") root = tag[1]!;
    else if (tag[3] === "reply") reply = tag[1]!;
  }
  return reply === null ? event.id : (root ?? reply);
};

const repliesOnRelay = (relay: FakeBuzzRelay, root: string): number =>
  relay.stored.filter((event) => event.id !== root && event.tags.some((t) => t[0] === "h" && t[1] === ROOM) && relayRootOf(event) === root).length;

describe("a Buzz thread never gets a seventh reply from the CTO channel", () => {
  it("posts exactly while the relay's thread holds fewer than 6, under the real root, and starts a new thread past it", async () => {
    await forAll(12, async (rng: Random) => {
      const scheduler = fakeScheduler(START);
      const relay = new FakeBuzzRelay(rng);
      const now = (): number => scheduler.nowSeconds();
      const sign = (key: Uint8Array, tags: string[][], text: string, at: number): RelayEvent =>
        finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ...tags], content: text }, key) as RelayEvent;

      // What the daemon routes to the window: a mention of this CTO by the CEO or the owner. The channel meets nothing else
      // of the thread; the relay holds all of it.
      const rows: WindowRow[] = [];
      const route = (event: RelayEvent): void => {
        relay.publish(event);
        if (event.pubkey === ctoPub || !event.tags.some((tag) => tag[0] === "p" && tag[1] === ctoPub)) return;
        const owned = event.pubkey === getPublicKey(owner);
        rows.push({ messageId: `msg_${event.id.slice(0, 12)}`, kind: owned ? "OWNER_MESSAGE" : "PEER_MESSAGE", principal: owned ? "owner" : "ceo", runId: null, event });
      };
      const rootAt = now() - rng.pick([20, 200, 900, 3_000]);
      const root = sign(ceo, [["p", ctoPub]], "the root", rootAt);
      route(root);
      const known: RelayEvent[] = [];
      for (let i = 0; i < rng.int(0, 8); i += 1) {
        const parent = known.length > 0 && rng.bool(0.4) ? rng.pick(known) : root;
        const shape = rng.int(0, 9);
        // Mostly real replies; now and then a post the relay reads as top-level (a lone root marker, an unmarked e tag).
        const tags = shape === 0 ? [["e", root.id, "", "root"]]
          : shape === 1 ? [["e", root.id]]
          : parent === root ? [["e", root.id, "", "reply"]] : [["e", root.id, "", "root"], ["e", parent.id, "", "reply"]];
        const event = sign(rng.pick([ceo, owner, cto]), [...tags, ...(rng.bool(0.5) ? [["p", ctoPub]] : [])], `earlier ${i}`, rootAt + i + 1);
        route(event);
        if (relayRootOf(event) === root.id) known.push(event);
      }

      const shown = new Set<string>();
      const channel = new BuzzChannelRelay({
        relayUrl: "wss://relay.example.test",
        projectId: "demo",
        secretKey: cto,
        rooms: [ROOM],
        onNotification: async (notification) => void shown.add(notification.meta["event_id"] ?? ""),
        backlog: () => rows,
        openSocket: relay.openSocket,
        scheduler,
      });
      channel.start();
      const settle = async (): Promise<void> => {
        void channel.drain();
        for (let i = 0; i < 4; i += 1) {
          await channel.settled();
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      await settle();

      /** What the channel may answer: the root and every reply in its thread it showed the session. */
      const targets = (): RelayEvent[] =>
        relay.stored.filter((event) => shown.has(event.id) && (event.id === root.id || relayRootOf(event) === root.id));

      const checkPosted = (outcome: ReplyOutcome, target: RelayEvent, newThread: boolean): void => {
        if (!outcome.ok) return;
        const posted = relay.accepted.find((event) => event.id === outcome.eventId)!;
        expect(posted, "the reply the channel reported is on the relay").toBeDefined();
        if (newThread) {
          expect(posted.tags.filter((tag) => tag[0] === "e"), "a new thread names no parent").toEqual([]);
          expect(posted.tags).toContainEqual([THREAD_CONTINUES_TAG, root.id, target.id]);
        } else {
          expect(relayRootOf(posted), "the relay files the reply under the thread's real root").toBe(root.id);
          expect(posted.tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1]).toBe(target.id);
        }
      };

      for (let step = 0; step < 14; step += 1) {
        const op = rng.int(0, 9);
        if (op < 2) {
          // Someone else adds to the thread, live.
          const parent = rng.pick(targets());
          const tags = parent.id === root.id ? [["e", root.id, "", "reply"]] : [["e", root.id, "", "root"], ["e", parent.id, "", "reply"]];
          route(sign(rng.pick([ceo, owner]), [...tags, ["p", ctoPub]], `live ${step}`, now()));
          await settle();
        } else if (op < 4) {
          // Two replies race into the same thread. Now and then it is the same reply twice: signed in the same second, the
          // two are one event, posted once, and both calls get that one event's answer.
          const before = repliesOnRelay(relay, root.id);
          const same = rng.bool(0.4);
          const a = rng.pick(targets());
          const b = same ? a : rng.pick(targets());
          const answered: (ReplyOutcome | null)[] = [null, null];
          const racing = [a, b].map((target, i) =>
            channel.reply({ room: ROOM, eventId: target.id, kind: "report", text: same ? `race ${step}` : `race ${step}.${i}` })
              .then((outcome) => (answered[i] = outcome)));
          await settle();
          // The fake clock has not moved, so a call still unanswered here is one left to wait out the publish timeout.
          expect(answered.map((outcome) => outcome !== null), `both racing replies are answered (same: ${same})`).toEqual([true, true]);
          const outcomes = await Promise.all(racing);
          if (same) {
            expect(outcomes.map((outcome) => outcome.ok), `the same reply twice at ${before}`).toEqual(
              [before < MAX_THREAD_REPLIES, before < MAX_THREAD_REPLIES]);
            if (outcomes[0]!.ok && outcomes[1]!.ok) expect(outcomes[1]!.eventId).toBe(outcomes[0]!.eventId);
            expect(repliesOnRelay(relay, root.id), "the same reply twice is one reply on the relay").toBe(
              before + (before < MAX_THREAD_REPLIES ? 1 : 0));
          } else {
            const posted = outcomes.filter((outcome) => outcome.ok).length;
            expect(posted, `two racing replies at ${before}`).toBe(Math.min(2, Math.max(0, MAX_THREAD_REPLIES - before)));
          }
          checkPosted(outcomes[0]!, a, false);
          checkPosted(outcomes[1]!, b, false);
        } else {
          const target = rng.pick(targets());
          const before = repliesOnRelay(relay, root.id);
          const newThread = before >= MAX_THREAD_REPLIES && rng.bool(0.5);
          const outcome = await channel.reply({ room: ROOM, eventId: target.id, kind: "report", text: `reply ${step}`, newThread });
          await settle();
          if (newThread) expect(outcome.ok, "a new thread is always open").toBe(true);
          else {
            expect(outcome.ok, `a reply with ${before} replies on the relay: ${JSON.stringify(outcome)}`).toBe(before < MAX_THREAD_REPLIES);
            if (!outcome.ok) expect(outcome.reasonCode, outcome.reason).toBe(ReasonCode.BUZZ_THREAD_REPLY_CAP_REACHED);
          }
          checkPosted(outcome, target, newThread);
        }
        scheduler.advance(rng.int(0, 3) * 1_000);
      }
      channel.close();
    });
  });
});
