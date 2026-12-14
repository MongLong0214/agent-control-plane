import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzChannelRelay, nativeChannelScheduler, type ChannelNotification, type ChannelState, type ChannelStateStore, type SignedEvent } from "../../src/buzz/buzz-channel.ts";
import { windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { appendChannelReceipt, channelReceiptPath, emittedIds, readChannelReceipts } from "../../src/buzz/buzz-channel-files.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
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
  const h = makeHarness({ ownerIdentities: [{ channel: "buzz", actor: ownerPub }] });
  const { projectId } = await registerFixtureProject(h);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: ROOM });
  h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  if (!h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId }).allowed) throw new Error("bind failed");
  if (!h.cp.sessions.bindBuzzActor({ sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: ctoPub }, { isAllowedActor: () => true }).allowed) {
    throw new Error("buzz actor bind failed");
  }
  h.clock.advance(2_000);

  const dir = tempDir("acp-reshow-");
  chmodSync(dir, 0o700);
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

  /** One launch of the CTO's channel, reading the daemon's rows and writing the receipts the daemon applies. */
  const channel = async (launchId: string, store: ChannelStateStore = memoryStore()) => {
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
      onNotification: async (notification) => {
        shown.push(notification);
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
    await instance.drain();
    return { relay: instance, shown, store };
  };
  /** The daemon applies every receipt the channels have written. */
  const apply = () => applyChannelReceipts(deps, roleKey, readChannelReceipts(channelReceiptPath(dir, projectId)).receipts);

  /** A canonical entitlement transfer: a new incarnation takes the role, and the role's SENT mail is carried to it by id. */
  const transfer = () => {
    h.clock.advance(1_000);
    const next = h.cp.sessions.create({ provider: "scripted", model: "cto-next", buzzAddress: ROOM });
    h.cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "test");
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
    subscriber.close();
    await ingress.close();
  };
  return { h, projectId, sessionId: session.sessionId, message, relayDelivers, channel, apply, transfer, row, claims, claim, counts, close };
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
      const nonce = s.claims(settled.messageId)[0]!.nonce;
      expect(new IngressGuard(s.h.cp.db, s.h.clock, s.h.cp.audit, {}).settleTurn("buzz", nonce, {
        kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "INFORMATIONAL", note: "covered elsewhere",
      }).allowed).toBe(true);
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
      const three = await s.channel("launch-three", two.store);
      const four = await s.channel("launch-two", two.store);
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
});
