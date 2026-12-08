/**
 * Property: a CTO's Buzz channel shows each message for it to the session at most once, across relay repeats and replays,
 * dropped connections, restarts from its saved state, failed writes and the daemon queue's late settling, and, while the
 * CEO stays the CEO, loses none of them. A CEO message held while the CEO's runtime was lost is never shown once another
 * CEO identity has been bound since it was held (A, B, A), and nothing from outside the room or from an unknown key is shown.
 *
 * Bugs this property covers:
 * - 8117dd43 the queued backlog is read on every poll and reconnect, not once per process
 * - 105013a9 a relay replay never delivers an event the hold owns or already decided (#1555)
 * - 90e509f6 a delivery and a hold's release are saved before any relay event moves the cursor
 */
import { generateSecretKey, getPublicKey, finalizeEvent } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";

import { BuzzChannelRelay, IN_BAND_POLL_MS, type ChannelReceipt, type ChannelState } from "../../src/buzz/buzz-channel.ts";
import { FakeBuzzRelay, fakeScheduler, type RelayEvent } from "./fake-buzz-relay.ts";
import { forAll, type Random } from "./random.ts";

const ROOM = "11111111-1111-4111-8111-111111111111";
const OTHER_ROOM = "22222222-2222-4222-8222-222222222222";
const START = 2_000_000;

const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceoA = generateSecretKey();
const ceoB = generateSecretKey();
const owner = generateSecretKey();
const stranger = generateSecretKey();

/** The daemon's CEO record as the channel reads it (`BuzzChannelOptions.ceoRecord`). */
interface CeoRecord {
  identity: string | null;
  standing: "active" | "runtime-lost" | "decision";
  generation: number;
  sameIdentitySince: number;
}

describe("a CTO channel shows each message for it once", () => {
  it("never twice, none lost while the CEO stays, and none from a CEO identity replaced since it was held", async () => {
    await forAll(16, async (rng: Random) => {
      const scheduler = fakeScheduler(START);
      const relay = new FakeBuzzRelay(rng);
      // The A, B, A case (#1555) needs a held event replayed after the CEO identity changed twice. The churn share, the
      // churn-heavy weights and the replays that lean on held events below are what reach it within these seeds; lower any
      // of them and re-check by reverting 105013a9.
      const churn = rng.bool(0.7);
      const ceo: CeoRecord = { identity: getPublicKey(ceoA), standing: "active", generation: 1, sameIdentitySince: 1 };
      const boundAt = new Map<number, string | null>([[1, ceo.identity]]);
      let saved: ChannelState | null = null;
      const store = { load: () => saved, save: (state: ChannelState) => void (saved = state) };
      const shown: { id: string; ceo: CeoRecord }[] = [];
      const heldAt = new Map<string, number>();
      const failOnce = new Set<string>();
      // The daemon's queue: rows it admitted for this role, settled some time after the channel's receipt names them.
      const queue = new Map<string, RelayEvent>();
      const receipted = new Set<string>();
      const emitted = new Map<string, number>();
      const deliverable = new Set<string>();
      const foreign = new Set<string>();

      const open = (): BuzzChannelRelay => {
        const channel = new BuzzChannelRelay({
          relayUrl: "wss://relay.example.test",
          projectId: "demo",
          secretKey: cto,
          rooms: [ROOM],
          ceoRecord: () => ({ ...ceo }),
          ownerPubkeys: [getPublicKey(owner)],
          onNotification: async (notification) => {
            const id = notification.meta["event_id"] ?? "";
            if (failOnce.delete(id)) throw new Error("transport closed");
            shown.push({ id, ceo: { ...ceo } });
          },
          onReceipt: (receipt: ChannelReceipt) => {
            if (receipt.type === "emitted") {
              receipted.add(receipt.eventId);
              emitted.set(receipt.eventId, (emitted.get(receipt.eventId) ?? 0) + 1);
            }
            return true;
          },
          onDiagnostic: (line) => {
            const held = /^holding (?:queued )?event ([0-9a-f]{64})/.exec(line);
            if (held && !heldAt.has(held[1]!)) heldAt.set(held[1]!, ceo.generation);
          },
          backlog: () => [...queue.values()].map((event) => ({ eventId: event.id, event })),
          openSocket: relay.openSocket,
          scheduler,
          store,
        });
        channel.start();
        channel.startInBandNotices();
        return channel;
      };
      const sign = (key: Uint8Array, room: string, mention: boolean, text: string, age = rng.int(0, 3)): RelayEvent =>
        finalizeEvent({
          kind: 9,
          created_at: scheduler.nowSeconds() - age,
          tags: [["h", room], ...(mention ? [["p", ctoPub]] : [])],
          content: text,
        }, key) as RelayEvent;
      /**
       * Mail the relay took long ago, older than a fresh channel's first look back, that the daemon queues now: the channel
       * can meet it only through the daemon's queue.
       */
      const queueOld = (key: Uint8Array, text: string): void => {
        const event = sign(key, ROOM, true, text, rng.int(400, 5_000));
        deliverable.add(event.id);
        queue.set(event.id, event);
        relay.publish(event, false);
      };
      // Mail the daemon queued while no channel ran.
      for (let i = 0; i < (rng.bool(0.7) ? rng.int(1, 3) : 0); i += 1) queueOld(rng.pick([ceoA, owner]), `queued before start ${i}`);

      let channel = open();
      const settle = async (): Promise<void> => {
        for (let i = 0; i < 4; i += 1) {
          await channel.settled();
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      await settle();

      const weights = churn
        ? { publish: 5, repeat: 5, drop: 1, restart: 1, advance: 4, settle: 1, churn: 5 }
        : { publish: 7, repeat: 3, drop: 2, restart: 2, advance: 2, settle: 2, churn: 0 };
      const ops = Object.entries(weights).flatMap(([name, weight]) => Array<string>(weight).fill(name));
      const ceoKey = (): Uint8Array => {
        const current = ceo.identity === getPublicKey(ceoB) ? ceoB : ceoA;
        return churn && rng.bool(0.2) ? (current === ceoA ? ceoB : ceoA) : current;
      };

      for (let step = 0; step < (churn ? 40 : 28); step += 1) {
        const op = rng.pick(ops);
        if (op === "publish") {
          // A new message: for this CTO from the CEO or the owner, or one it must never show.
          const kind = rng.pick(["ceo", "ceo", "owner", "stranger", "other-room", "old"] as const);
          if (kind === "old") {
            queueOld(rng.pick([ceoKey(), owner]), `queued old ${step}`);
            continue;
          }
          const key = kind === "ceo" ? ceoKey() : kind === "owner" ? owner : kind === "stranger" ? stranger : ceoA;
          const event = sign(key, kind === "other-room" ? OTHER_ROOM : ROOM, kind !== "owner" || rng.bool(), `${kind} ${step}`);
          if (kind === "stranger" || kind === "other-room") foreign.add(event.id);
          else deliverable.add(event.id);
          if (kind !== "stranger" && kind !== "other-room" && rng.bool(0.5)) queue.set(event.id, event);
          if (rng.bool(0.3)) failOnce.add(event.id);
          if (kind === "other-room") relay.inject(event);
          else relay.publish(event);
        } else if (op === "repeat" && relay.stored.length > 0) {
          // A relay repeats recent events, and the generator leans on the ones a hold has decided.
          const held = relay.stored.filter((event) => heldAt.has(event.id));
          relay.repeat(rng.pick(held.length > 0 && rng.bool() ? held : relay.stored.slice(-6)));
        } else if (op === "drop") {
          relay.drop();
          scheduler.advance(rng.int(1_000, 40_000));
        } else if (op === "restart") {
          channel.close();
          await settle();
          channel = open();
        } else if (op === "advance") {
          scheduler.advance(rng.pick([1_000, IN_BAND_POLL_MS, 46_000, 61_000]));
        } else if (op === "settle") {
          // The daemon settles the rows the channel has receipted.
          for (const id of receipted) queue.delete(id);
        } else if (op === "churn") {
          // The CEO's runtime is lost, comes back as the same identity, or another identity is bound.
          const move = rng.pick(["lose", "lose", "same", "other", "other"] as const);
          if (move === "lose") ceo.standing = "runtime-lost";
          else {
            const identity = move === "same" ? ceo.identity : getPublicKey(ceo.identity === getPublicKey(ceoA) ? ceoB : ceoA);
            ceo.generation += 1;
            if (identity !== ceo.identity) ceo.sameIdentitySince = ceo.generation;
            ceo.identity = identity;
            ceo.standing = "active";
            boundAt.set(ceo.generation, identity);
          }
        }
        await settle();
      }

      // The end: the CEO's last binding stays, nothing fails, one more reconnect and one more queue poll.
      failOnce.clear();
      if (ceo.standing === "runtime-lost") {
        ceo.standing = "active";
        ceo.generation += 1;
        boundAt.set(ceo.generation, ceo.identity);
      }
      await settle();
      relay.drop();
      scheduler.advance(31_000);
      await settle();
      scheduler.advance(IN_BAND_POLL_MS);
      await settle();
      channel.close();

      const counts = new Map<string, number>();
      for (const { id } of shown) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const [id, count] of counts) expect(count, `event ${id} shown ${count} times`).toBe(1);
      for (const id of foreign) expect(counts.has(id), `foreign event ${id} shown`).toBe(false);
      // The daemon's queue moves on the channel's receipts: one for each message shown, none for one that was not.
      expect(emitted).toEqual(counts);

      for (const { id, ceo: at } of shown) {
        const event = relay.stored.find((known) => known.id === id)!;
        if (event.pubkey === getPublicKey(owner)) continue;
        // A CEO message is shown only while its signer is the CEO, standing active.
        expect(at.identity, `event ${id} shown while its signer was not the CEO`).toBe(event.pubkey);
        expect(at.standing).toBe("active");
        const held = heldAt.get(id);
        if (held !== undefined) {
          for (const [generation, identity] of boundAt) {
            if (generation > held && generation <= at.generation) {
              expect(identity, `held event ${id} shown after another CEO identity was bound`).toBe(event.pubkey);
            }
          }
        }
      }

      // None lost: every owner message, and with one CEO identity throughout, every CEO message too.
      for (const id of deliverable) {
        const event = relay.stored.find((known) => known.id === id)!;
        if (event.pubkey === getPublicKey(owner) || !churn) expect(counts.get(id), `event ${id} (${event.content}) never shown`).toBe(1);
      }
    });
  });
});
