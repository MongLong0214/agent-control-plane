import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzChannelRelay, nativeChannelScheduler, type ChannelNotification, type ChannelState, type ChannelStateStore, type SignedEvent } from "../../src/buzz/buzz-channel.ts";
import { stillRedelivered, windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { appendChannelReceipt, channelInboxPath, channelReceiptPath, emittedIds, readChannelReceipts, watchChannelInbox } from "../../src/buzz/buzz-channel-files.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { ringWindowOnBindingSwitch, startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
import { BUZZ_SUBSCRIBER_CONFIG_FILENAME, type BuzzRelaySocketHandlers, type BuzzSubscriberScheduler } from "../../src/buzz/buzz-mention-subscriber.ts";
import { startBuzzMessageIngressListener } from "../../src/daemon/agentcpd.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1610: an owner or CEO message SENT to a CTO whose session a transfer then replaced (a new incarnation, the row carried to
 * it with the same id) is shown again by the new incarnation's channel while its turn is open. Showing it again is not
 * running it again: the same row, nonce and turn, marked as shown before so the CTO checks what was already done, and once
 * per incarnation. The new channel then remembers it, so the reply tool, also_answers and acknowledge work on it.
 *
 * Driven through the daemon's own subscriber and receipts over one control plane, with the channel reading the daemon's rows.
 */

const ROOM = "buzz-project-room";
const SECRET = "reshow-secret";

type Claim = { repliedAt?: unknown; noReplyAt?: unknown; settledAt?: unknown };
const OPEN = { repliedAt: undefined, noReplyAt: undefined, settledAt: undefined };
const open = (claim: Claim) => ({ repliedAt: claim.repliedAt, noReplyAt: claim.noReplyAt, settledAt: claim.settledAt });

/** A channel's saved state, as its state file keeps it across a restart of the same session. */
const memoryStore = (): ChannelStateStore => {
  let saved: ChannelState | null = null;
  return { load: () => saved, save: (state) => { saved = state; } };
};

const start = async () => {
  const owner = generateSecretKey();
  const ownerPub = getPublicKey(owner);
  const cto = generateSecretKey();
  const ctoPub = getPublicKey(cto);
  // The daemon's state directory is the channel's: the window's inbox and receipts sit beside its database.
  const dir = tempDir("acp-reshow-");
  chmodSync(dir, 0o700);
  const h = makeHarness({ root: dir, ownerIdentities: [{ channel: "buzz", actor: ownerPub }] });
  ringWindowOnBindingSwitch(h.cp);
  const { projectId } = await registerFixtureProject(h);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: ROOM });
  h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  if (!h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId }).allowed) throw new Error("bind failed");
  if (!h.cp.sessions.bindBuzzActor({ sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: ctoPub }, { isAllowedActor: () => true }).allowed) {
    throw new Error("buzz actor bind failed");
  }
  h.clock.advance(2_000);

  const keyFile = join(dir, "cto.nostr.key");
  writeFileSync(keyFile, `${Buffer.from(cto).toString("hex")}\n`, { mode: 0o600 });
  writeFileSync(join(dir, BUZZ_SUBSCRIBER_CONFIG_FILENAME), JSON.stringify({
    relayUrl: "wss://relay.example.invalid/buzz",
    identities: [{ privateKeyFile: keyFile, encoding: "hex", rooms: [ROOM] }],
  }));
  const policy = { allowedActors: [ownerPub], secret: SECRET };
  const ingress = await startBuzzMessageIngressListener(h.cp, dir, policy, { ownerActors: [ownerPub] });
  const deps = channelQueueDepsFor(h.cp);
  const scheduler: BuzzSubscriberScheduler = { setTimer: () => 0, clearTimer: () => undefined, nowSeconds: () => Math.floor(Date.parse(h.clock.nowIso()) / 1000) };
  const frames: string[] = [];
  let daemonRelay: BuzzRelaySocketHandlers | null = null;
  const subscriber = startDaemonBuzzMentionSubscriber(h.cp, dir, policy, ingress, deps, {
    openSocket: (_url, handlers) => {
      daemonRelay = handlers;
      return { send: (raw) => frames.push(raw), close: () => undefined };
    },
    scheduler,
  });
  const relay = (): BuzzRelaySocketHandlers => {
    if (daemonRelay === null) throw new Error("the subscriber opened no relay socket");
    return daemonRelay;
  };
  relay().onFrame(JSON.stringify(["AUTH", "relay-challenge"]));
  await subscriber.settled();
  relay().onFrame(JSON.stringify(["OK", (JSON.parse(frames.at(-1)!) as [string, { id: string }])[1].id, true, ""]));
  await subscriber.settled();
  const req = frames.map((raw) => JSON.parse(raw) as unknown[]).find((frame) => frame[0] === "REQ") as [string, string];

  /** The relay hands the daemon `event` on its live subscription: the daemon admits it as it admits any mention. */
  const relayDelivers = async (event: SignedEvent): Promise<void> => {
    relay().onFrame(JSON.stringify(["EVENT", req[1], event]));
    await subscriber.settled();
  };
  /** An owner message admitted for this CTO, its turn claimed: PENDING until a channel shows it. */
  const message = async (text: string) => {
    const event = finalizeEvent({ kind: 9, created_at: scheduler.nowSeconds(), tags: [["p", ctoPub], ["h", ROOM]], content: text }, owner);
    await relayDelivers(event);
    const queued = deps.messages(roleKey).find((one) => one.eventId === event.id);
    if (queued === undefined) throw new Error("the mention was not admitted");
    return { event, messageId: queued.messageId };
  };

  const watches: { close(): void }[] = [];
  /**
   * One launch of the CTO's channel, reading the daemon's rows and writing the receipts the daemon applies; with `watch`, its
   * inbox rings it as the entry's does. `onShown` runs as each notification is written, before the next is.
   */
  const channel = async (
    launchId: string,
    options: { store?: ChannelStateStore; watch?: boolean; onShown?: (notification: ChannelNotification) => void } = {},
  ) => {
    const store = options.store ?? memoryStore();
    const shown: ChannelNotification[] = [];
    let handlers!: BuzzRelaySocketHandlers;
    const instance = new BuzzChannelRelay({
      relayUrl: "wss://relay.example.test",
      projectId,
      secretKey: cto,
      rooms: [ROOM],
      store,
      // On the control plane's clock, the one the events are signed by, so what it remembers is not pruned as old.
      scheduler: { ...nativeChannelScheduler, nowSeconds: scheduler.nowSeconds },
      backlog: () => windowBacklog(h.cp.db, projectId),
      emitted: () => emittedIds(dir, projectId),
      redeliverable: (messageId) => stillRedelivered(h.cp.db, messageId),
      onNotification: async (notification) => {
        shown.push(notification);
        options.onShown?.(notification);
      },
      onReceipt: (receipt) => {
        appendChannelReceipt(dir, projectId, receipt, launchId);
        return true;
      },
      openSocket: (_url, socketHandlers) => {
        handlers = socketHandlers;
        return {
          send: (raw) => {
            const frame = JSON.parse(raw) as [string, { id?: string } | string];
            if (frame[0] === "AUTH" || frame[0] === "EVENT") socketHandlers.onFrame(JSON.stringify(["OK", (frame[1] as { id: string }).id, true, ""]));
            if (frame[0] === "REQ") socketHandlers.onFrame(JSON.stringify(["EOSE", frame[1]]));
          },
          close: () => undefined,
        };
      },
    });
    instance.start();
    handlers.onFrame(JSON.stringify(["AUTH", "challenge"]));
    await instance.settled();
    if (options.watch === true) watches.push(watchChannelInbox(dir, projectId, () => void instance.drain()));
    await instance.drain();
    return { relay: instance, shown, store };
  };
  /** The daemon applies every receipt the channels have written. */
  const apply = () => applyChannelReceipts(deps, roleKey, readChannelReceipts(channelReceiptPath(dir, projectId)).receipts);

  /** The session a transfer hands the role to, started before the transfer commits. */
  const successor = () => {
    const next = h.cp.sessions.create({ provider: "scripted", model: "cto-next", buzzAddress: ROOM });
    h.cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "test");
    return next;
  };
  /** A canonical entitlement transfer: a new incarnation takes the role, and the role's SENT mail is carried to it by id. */
  const transfer = (prepared?: ReturnType<typeof successor>) => {
    if (prepared === undefined) h.clock.advance(1_000);
    const next = prepared ?? successor();
    const switched = h.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId, sessionId: next.sessionId, reason: "entitlement transfer", conversation: "REPLACED" });
    if (!switched.allowed) throw new Error(`transfer failed: ${switched.message}`);
    h.cp.sessions.transition(session.sessionId, SessionLifecycle.STOPPED, "replaced");
    if (!h.cp.sessions.bindBuzzActor({ sessionId: next.sessionId, sessionSecret: next.sessionSecret!, buzzActorId: ctoPub }, { isAllowedActor: () => true }).allowed) {
      throw new Error("actor rebind failed");
    }
    h.clock.advance(1_000);
    return next.sessionId;
  };

  const row = (messageId: string) => h.cp.db.get<{ status: string; sent_at: string; target_session_id: string }>(
    "SELECT status, sent_at, target_session_id FROM outbox WHERE message_id = ?", [messageId])!;
  const claims = (messageId: string) => h.cp.db.all<{ channel: string; nonce: string; turn_claim_json: string }>(
    "SELECT channel, nonce, turn_claim_json FROM inbound_messages WHERE json_extract(turn_claim_json, '$.turnRequestId') = ?", [messageId]);
  const claim = (messageId: string) => JSON.parse(claims(messageId)[0]!.turn_claim_json) as Claim;
  const counts = () => h.cp.db.get<{ inbound: number; outbox: number }>(
    "SELECT (SELECT COUNT(*) FROM inbound_messages) AS inbound, (SELECT COUNT(*) FROM outbox) AS outbox")!;
  const close = async () => {
    for (const watch of watches) watch.close();
    subscriber.close();
    await ingress.close();
  };
  const settle = (messageId: string) => new IngressGuard(h.cp.db, h.clock, h.cp.audit, {}).settleTurn("buzz", claims(messageId)[0]!.nonce, {
    kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "INFORMATIONAL", note: "covered elsewhere",
  });
  /** The rows the daemon rang this window's inbox for, oldest first. */
  const rung = (): string[] => {
    try {
      return readFileSync(channelInboxPath(dir, projectId), "utf8").split("\n").filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as { messageId: string }).messageId);
    } catch {
      return [];
    }
  };
  return { h, projectId, sessionId: session.sessionId, rung, message, relayDelivers, channel, apply, successor, transfer, settle, row, claims, claim, counts, close };
};

describe("a message shown to an earlier incarnation is shown again, as the same turn", () => {
  it("the CEO's counterexample: the work was done and no reply recorded; the new incarnation is shown it once, marked, and its reply closes the one turn", async () => {
    const s = await start();
    try {
      const a = await s.message("A: implement the retry for the relay");
      const work: string[] = [];
      const one = await s.channel("launch-one");
      expect(one.shown).toHaveLength(1);
      // The earlier incarnation did the work the message asked for, and was replaced before it replied.
      work.push(one.shown[0]!.meta["event_id"]!);
      s.apply();
      const sent = s.row(a.messageId);
      expect(sent.status).toBe("SENT");
      const [before] = s.claims(a.messageId);
      expect(open(s.claim(a.messageId))).toEqual(OPEN);
      const countsBefore = s.counts();

      const next = s.transfer();
      expect(s.row(a.messageId)).toMatchObject({ status: "SENT", sent_at: sent.sent_at, target_session_id: next });

      const two = await s.channel("launch-two");
      expect(two.shown).toHaveLength(1);
      const [again] = two.shown;
      expect(again!.meta).toMatchObject({ event_id: a.event.id, message_id: a.messageId, room: ROOM, redelivered: "true", first_shown_at: sent.sent_at });
      expect(again!.content.split("\n")[0]).toContain("check what was already done before acting; if it is complete, only verify the result and reply");
      expect(again!.content.split("\n").at(-1)).toBe("A: implement the retry for the relay");

      // Shown again, not run again: the same row, nonce and turn, one claim, nothing re-admitted or reset.
      s.apply();
      await two.relay.drain();
      expect(two.shown).toHaveLength(1);
      expect(s.row(a.messageId)).toMatchObject({ status: "SENT", sent_at: sent.sent_at });
      expect(s.claims(a.messageId)).toEqual([before]);
      expect(s.counts()).toEqual(countsBefore);

      // The duplicate-turn guard is unchanged: the same event from the relay again is a replay, never a second turn.
      await s.relayDelivers(a.event);
      expect(s.claims(a.messageId)).toEqual([before]);
      expect(s.counts()).toEqual(countsBefore);

      // The new channel remembers what it showed: its reply tool answers it, and that closes the one turn.
      expect(await two.relay.reply({ room: ROOM, eventId: a.event.id, kind: "report", text: "done before the transfer; verified" })).toMatchObject({ ok: true });
      s.apply();
      expect(s.row(a.messageId).status).toBe("ACKED");
      expect(s.claims(a.messageId)).toHaveLength(1);
      expect(s.claims(a.messageId)[0]!.nonce).toBe(before!.nonce);
      expect(s.claim(a.messageId).noReplyAt).toEqual(expect.any(String));
      expect(work).toEqual([a.event.id]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("does not show again a message whose turn is already settled", async () => {
    const s = await start();
    try {
      const settled = await s.message("A: an FYI, settled by the operator");
      const pendingTurn = await s.message("B: still open");
      await s.channel("launch-one");
      s.apply();
      expect(s.settle(settled.messageId).allowed).toBe(true);
      expect(s.row(settled.messageId).status).toBe("SENT");

      s.transfer();
      const two = await s.channel("launch-two");
      expect(two.shown.map((n) => n.meta["event_id"])).toEqual([pendingTurn.event.id]);
      expect(windowBacklog(s.h.cp.db, s.projectId).map((r) => r.messageId)).toEqual([pendingTurn.messageId]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("a restart of the same incarnation does not show it again, and still answers, also_answers and acknowledges it", async () => {
    const s = await start();
    try {
      const a = await s.message("A: a work instruction");
      const b = await s.message("B: a status question");
      const c = await s.message("C: an FYI");
      await s.channel("launch-one");
      s.apply();
      s.transfer();

      const two = await s.channel("launch-two");
      expect(two.shown.map((n) => [n.meta["event_id"], n.meta["redelivered"]])).toEqual([a, b, c].map((m) => [m.event.id, "true"]));
      two.relay.close();
      s.apply();

      // The same incarnation's channel restarted, by another launch and by the same one: nothing is shown again.
      const three = await s.channel("launch-three", { store: two.store });
      const four = await s.channel("launch-two", { store: two.store });
      expect([three.shown, four.shown]).toEqual([[], []]);

      expect(await three.relay.reply({ room: ROOM, eventId: b.event.id, kind: "report", text: "in progress; A is under way", alsoAnswers: [a.event.id] })).toMatchObject({ ok: true });
      expect(await three.relay.acknowledge({ room: ROOM, eventId: c.event.id })).toEqual({ ok: true });
      s.apply();
      expect([a, b, c].map((m) => s.row(m.messageId).status)).toEqual(["ACKED", "ACKED", "ACKED"]);
      expect([a, b, c].map((m) => s.claims(m.messageId).length)).toEqual([1, 1, 1]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("a successor channel that drained before the transfer committed is rung by the switch and shows the carried row", async () => {
    const s = await start();
    try {
      const a = await s.message("A: shown to the predecessor");
      await s.channel("launch-one");
      s.apply();
      // The successor's channel is up, and has drained, while the role is still the predecessor's. A watch reports a change
      // made before it started late, so what admission rang is let through first.
      const two = await s.channel("launch-two", { watch: true });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(two.shown).toEqual([]);
      const before = s.rung().length;

      s.transfer();
      await new Promise((resolve) => setImmediate(resolve));
      expect(s.rung().slice(before)).toEqual([a.messageId]);
      const deadline = Date.now() + 5_000;
      while (two.shown.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(two.shown.map((n) => [n.meta["event_id"], n.meta["redelivered"]])).toEqual([[a.event.id, "true"]]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("remembers a message shown again from when it was shown again, so one signed over a day before stays answerable", async () => {
    const s = await start();
    try {
      const a = await s.message("A: an instruction from yesterday");
      await s.channel("launch-one");
      s.apply();
      s.h.clock.advance(25 * 60 * 60 * 1_000);
      s.transfer();

      const two = await s.channel("launch-two");
      expect(two.shown).toHaveLength(1);
      expect(await two.relay.reply({ room: ROOM, eventId: a.event.id, kind: "report", text: "verified" })).toMatchObject({ ok: true });
      s.apply();
      expect(s.row(a.messageId).status).toBe("ACKED");
    } finally {
      await s.close();
    }
  }, 30_000);

  it("does not show a message whose turn was settled while the channel was showing the ones before it", async () => {
    const s = await start();
    try {
      const a = await s.message("A: open");
      const b = await s.message("B: settled while A is being shown");
      await s.channel("launch-one");
      s.apply();
      s.transfer();

      const two = await s.channel("launch-two", {
        onShown: (notification) => {
          if (notification.meta["event_id"] === a.event.id) expect(s.settle(b.messageId).allowed).toBe(true);
        },
      });
      expect(two.shown.map((n) => n.meta["event_id"])).toEqual([a.event.id]);
      await two.relay.drain();
      expect(two.shown).toHaveLength(1);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("shows a message the predecessor received after the successor's session already existed, in the same instant", async () => {
    const s = await start();
    try {
      // The successor's session is created first; the predecessor is then shown A in the same clock instant.
      const next = s.successor();
      const a = await s.message("A: received by the predecessor after its successor was created");
      await s.channel("launch-one");
      s.apply();
      expect(s.row(a.messageId).sent_at <= s.h.cp.sessions.require(next.sessionId).createdAt).toBe(true);
      s.transfer(next);

      const two = await s.channel("launch-two");
      expect(two.shown.map((n) => [n.meta["event_id"], n.meta["redelivered"]])).toEqual([[a.event.id, "true"]]);
    } finally {
      await s.close();
    }
  }, 30_000);
});
