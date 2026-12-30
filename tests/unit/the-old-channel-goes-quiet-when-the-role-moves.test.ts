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
 * PRD §9.2 A.2: from the moment the role moves to a new conversation, the old conversation's channel shows it nothing but
 * one notice of the move (it checks the binding it serves, not only its start arguments), and an owner or CEO message it had
 * taken and not answered is shown to the new conversation, once, with its text.
 *
 * Driven through the daemon's own subscriber and receipts over one control plane (the setup of
 * a-message-shown-to-an-earlier-incarnation-is-shown-again), with each channel reading the daemon's rows for its conversation.
 */

const ROOM = "buzz-project-room";
const SECRET = "reshow-secret";

type Claim = { repliedAt?: unknown; noReplyAt?: unknown; settledAt?: unknown };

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
    options: { store?: ChannelStateStore; watch?: boolean; onShown?: (notification: ChannelNotification) => void; conversation?: string; historyBefore?: number; readFails?: () => boolean } = {},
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
      // A read of the daemon's database that fails is what `windowReader` makes of a database it cannot open: nothing, this time.
      backlog: () => (options.readFails?.() ? [] : windowBacklog(h.cp.db, projectId, options.conversation ?? null)),
      ...(options.historyBefore === undefined ? {} : { historyBefore: options.historyBefore }),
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


const OLD = "66666666-6666-4666-8666-666666666666";
const NEW = "77777777-7777-4777-8777-777777777777";

/** The conversation the role's current binding targets, as a canonical claim records it. */
const targetTo = (h: Awaited<ReturnType<typeof start>>["h"], projectId: string, conversation: string): void => {
  const actor = h.cp.db.get<{ actor_id: string }>(
    "SELECT actor_id FROM assignments WHERE role_key = ? AND status = 'ACTIVE' ORDER BY binding_generation DESC LIMIT 1",
    [roleKeyFor(Role.PRIMARY_CTO, { projectId })])!.actor_id;
  h.cp.db.run("INSERT OR IGNORE INTO executor_kinds (executor_kind) VALUES ('claude-cli')");
  h.cp.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
    VALUES (?, ?, 'claude-cli', ?, ?, ?)`, [`tb-${conversation}`, actor, conversation, `digest-${conversation}`, h.clock.nowIso()]);
};

describe("the old conversation's channel after the role moved", () => {
  it("shows the old conversation only the notice of the move, and the new one the message it had taken and not answered, once", async () => {
    const s = await start();
    try {
      targetTo(s.h, s.projectId, OLD);
      const a = await s.message("A: rebuild the parser");
      const old = await s.channel("launch-old", { conversation: OLD });
      expect(old.shown.map((one) => one.meta["event_id"])).toEqual([a.event.id]);
      s.apply();
      expect(s.row(a.messageId).status).toBe("SENT");

      s.transfer();
      targetTo(s.h, s.projectId, NEW);
      // A message that arrives after the move goes to the new conversation only.
      const b = await s.message("B: and the tests");
      await old.relay.drain();
      await old.relay.drain();
      expect(old.shown).toHaveLength(2);
      expect(old.shown[1]!.meta).toMatchObject({ principal: "acp", kind: "CTO_NOTICE", message_id: `handover-moved:${OLD}:${NEW}` });
      expect(old.shown[1]!.content).toContain("has moved to a new conversation (" + NEW + ")");
      expect(old.shown[1]!.content).toContain("when something of yours ends, end the turn without doing anything about it");
      expect(old.shown.some((one) => one.meta["event_id"] === b.event.id)).toBe(false);

      const fresh = await s.channel("launch-new", { conversation: NEW, historyBefore: Math.floor(Date.parse(s.h.clock.nowIso()) / 1000) - 1 });
      await fresh.relay.drain();
      expect(fresh.shown.map((one) => one.meta["event_id"])).toEqual([a.event.id, b.event.id]);
      expect(fresh.shown[0]!.content.split("\n").at(-1)).toBe("A: rebuild the parser");
      expect(fresh.shown[0]!.meta).toMatchObject({ redelivered: "true" });
      s.apply();
      await fresh.relay.drain();
      await old.relay.drain();
      expect(fresh.shown).toHaveLength(2);
      expect(old.shown).toHaveLength(2);
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe("two channel servers of one project during a switch", () => {
  const SWITCH_ROW = `INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, '/t.jsonl', ?)`;

  it.each([
    ["the old one starts first, the move recorded", "old", true],
    ["the new one starts first, the move recorded", "new", true],
    ["the old one starts first, the daemon killed at the move before it recorded it", "old", false],
    ["the new one starts first, the daemon killed at the move before it recorded it", "new", false],
  ])("%s: each message is shown by exactly one of them, once, and none stays behind", async (_name, first, recorded) => {
    const s = await start();
    try {
      targetTo(s.h, s.projectId, OLD);
      // Every third read of each channel fails, as a database that cannot be opened for one read does.
      const failing = () => { let reads = 0; return () => ++reads % 3 === 0; };
      const open = async (who: "old" | "new") => s.channel(`launch-${who}`, { conversation: who === "old" ? OLD : NEW, readFails: failing(),
        ...(who === "new" ? { historyBefore: Math.floor(Date.parse(s.h.clock.nowIso()) / 1000) - 1 } : {}) });
      const a = await s.message("A: queued before the switch");
      // The switch begins (its record is written before the new conversation is started), then both channels start, in either order.
      s.h.cp.db.run(SWITCH_ROW, [OLD, s.projectId, NEW, s.h.clock.nowIso()]);
      const channels = first === "old" ? { old: await open("old"), new: await open("new") } : { new: await open("new"), old: await open("old") };
      const drainAll = async () => { for (let n = 0; n < 4; n++) { await channels.old.relay.drain(); await channels.new.relay.drain(); s.apply(); } };
      /** The old conversation closes what it was shown, as a CTO answers before it is replaced. */
      const closeShown = () => {
        for (const one of channels.old.shown) {
          if (one.meta["event_id"]) channels.old.relay.acknowledge({ room: ROOM, eventId: one.meta["event_id"] });
        }
        s.apply();
      };
      await drainAll();
      // During the switch the old one keeps the role and alone shows; the new one is shown nothing.
      const b = await s.message("B: queued during the switch");
      await drainAll();
      closeShown();
      // The move: the new conversation's claim takes the role.
      s.transfer();
      targetTo(s.h, s.projectId, NEW);
      if (recorded) s.h.cp.db.run("UPDATE cto_handovers SET moved_at = ? WHERE conversation = ?", [s.h.clock.nowIso(), OLD]);
      const c = await s.message("C: queued after the move");
      await drainAll();
      const shownBy = (channel: typeof channels.old) => channel.shown.map((one) => one.meta["event_id"]).filter(Boolean);
      expect(shownBy(channels.old)).toEqual([a.event.id, b.event.id]);
      expect(shownBy(channels.new)).toEqual([c.event.id]);
      expect(channels.old.shown.filter((one) => one.meta["kind"] === "CTO_NOTICE")).toHaveLength(1);
      // None stays behind: nothing of the three is still waiting to be shown.
      for (const one of [a, b, c]) expect(["ACKED", "SENT"]).toContain(s.row(one.messageId).status);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("while it cannot be told which side holds the role, neither shows, and the message is shown once when it can", async () => {
    const s = await start();
    try {
      targetTo(s.h, s.projectId, OLD);
      s.h.cp.db.run(SWITCH_ROW, [OLD, s.projectId, NEW, s.h.clock.nowIso()]);
      const oldChannel = await s.channel("launch-old", { conversation: OLD });
      const newChannel = await s.channel("launch-new", { conversation: NEW });
      // The role moved to a session whose conversation the binding does not name (no target recorded): neither can tell.
      s.transfer();
      const d = await s.message("D: queued while it cannot be told");
      await oldChannel.relay.drain();
      await newChannel.relay.drain();
      expect([...oldChannel.shown, ...newChannel.shown].filter((one) => one.meta["event_id"] === d.event.id)).toEqual([]);
      expect(s.row(d.messageId).status).toBe("PENDING");
      // Once the binding names the new conversation, it alone shows it.
      targetTo(s.h, s.projectId, NEW);
      await oldChannel.relay.drain();
      await newChannel.relay.drain();
      expect(newChannel.shown.filter((one) => one.meta["event_id"] === d.event.id)).toHaveLength(1);
      expect(oldChannel.shown.filter((one) => one.meta["event_id"] === d.event.id)).toHaveLength(0);
    } finally {
      await s.close();
    }
  }, 30_000);
});
