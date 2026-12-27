import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it, vi } from "vitest";

import { REPLY_KIND_TAG } from "../../src/buzz/buzz-channel.ts";
import { appendChannelReceipt } from "../../src/buzz/buzz-channel-files.ts";
import { startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
import { BUZZ_SUBSCRIBER_CONFIG_FILENAME, LIVENESS_PROBE_PAGE_LIMIT, OWN_POST_WINDOW_SECONDS, type BuzzRelaySocketHandlers, type BuzzSubscriberScheduler } from "../../src/buzz/buzz-mention-subscriber.ts";
import { startBuzzMessageIngressListener } from "../../src/daemon/agentcpd.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1608: a CTO that answers a message directly, outside its channel's reply tool (the buzz CLI, or after the channel forgot
 * the event), closes that message's turn. The daemon sees the post on the CTO identity's own relay subscription and settles
 * the one turn its `reply` marker names, as answered by that post, when the bound CTO actor signed it in the turn's room.
 * Nothing is inferred: a root-only tag, a reply to another message, another signer or another room closes nothing.
 *
 * Driven through the daemon's own composition: its subscriber, sink and admission seam over one control plane.
 */

const ROOM = "buzz-project-room";
const SECRET = "direct-reply-secret";

type Claim = { repliedAt?: unknown; noReplyAt?: unknown; settledAt?: unknown; settlement?: unknown };
const OPEN = { repliedAt: undefined, noReplyAt: undefined, settledAt: undefined };
const open = (claim: Claim) => ({ repliedAt: claim.repliedAt, noReplyAt: claim.noReplyAt, settledAt: claim.settledAt });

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
  const actor = h.cp.sessions.bindBuzzActor(
    { sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: ctoPub },
    { isAllowedActor: () => true },
  );
  if (!actor.allowed) throw new Error("buzz actor bind failed");
  // Every mention below is signed after the binding's second.
  h.clock.advance(2_000);

  const dir = tempDir("acp-direct-reply-");
  chmodSync(dir, 0o700);
  const keyFile = join(dir, "cto.nostr.key");
  writeFileSync(keyFile, `${Buffer.from(cto).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  writeFileSync(join(dir, BUZZ_SUBSCRIBER_CONFIG_FILENAME), JSON.stringify({
    relayUrl: "wss://relay.example.invalid/buzz",
    identities: [{ privateKeyFile: keyFile, encoding: "hex", rooms: [ROOM] }],
  }));
  const policy = { allowedActors: [ownerPub], secret: SECRET };
  const ingress = await startBuzzMessageIngressListener(h.cp, dir, policy, { ownerActors: [ownerPub] });
  const deps = channelQueueDepsFor(h.cp);
  const scheduler: BuzzSubscriberScheduler = {
    setTimer: () => 0,
    clearTimer: () => undefined,
    nowSeconds: () => Math.floor(Date.parse(h.clock.nowIso()) / 1000),
  };
  const sent: string[] = [];
  let handlers: BuzzRelaySocketHandlers | null = null;
  const subscriber = startDaemonBuzzMentionSubscriber(h.cp, dir, policy, ingress, deps, {
    openSocket: (_url, socketHandlers) => {
      handlers = socketHandlers;
      return { send: (raw) => sent.push(raw), close: () => undefined };
    },
    scheduler,
  });
  const relay = (): BuzzRelaySocketHandlers => {
    if (handlers === null) throw new Error("the subscriber opened no relay socket");
    return handlers;
  };
  relay().onFrame(JSON.stringify(["AUTH", "relay-challenge"]));
  await subscriber.settled();
  relay().onFrame(JSON.stringify(["OK", (JSON.parse(sent.at(-1)!) as [string, { id: string }])[1].id, true, ""]));
  await subscriber.settled();
  const req = sent.map((raw) => JSON.parse(raw) as unknown[]).find((frame) => frame[0] === "REQ") as [string, string, ...Record<string, unknown>[]];

  /** One relay frame on the live subscription, through the daemon's own subscriber and sink. */
  const relayDelivers = async (event: object): Promise<void> => {
    relay().onFrame(JSON.stringify(["EVENT", req[1], event]));
    await subscriber.settled();
  };
  /** An owner message admitted for this CTO, its turn claimed and unresolved, and unless `show` is false shown to it (`SENT`). */
  const message = async (text: string, show = true) => {
    const event = finalizeEvent({ kind: 9, created_at: scheduler.nowSeconds(), tags: [["p", ctoPub], ["h", ROOM]], content: text }, owner);
    await relayDelivers(event);
    const queued = deps.messages(roleKey).find((one) => one.eventId === event.id);
    if (queued === undefined) throw new Error("the mention was not admitted");
    if (show) expect(deps.deliver(queued).allowed).toBe(true);
    return { event, messageId: queued.messageId };
  };
  /** The CTO restarts: a new session takes the role under a new binding generation and the same Buzz identity. */
  const rebind = () => {
    h.clock.advance(1_000);
    const next = h.cp.sessions.create({ provider: "scripted", model: "cto-next", buzzAddress: ROOM });
    h.cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "test");
    const switched = h.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId, sessionId: next.sessionId, reason: "restart", conversation: "REPLACED" });
    if (!switched.allowed) throw new Error(`rebind failed: ${switched.message}`);
    h.cp.sessions.transition(session.sessionId, SessionLifecycle.STOPPED, "replaced");
    const moved = h.cp.sessions.bindBuzzActor(
      { sessionId: next.sessionId, sessionSecret: next.sessionSecret!, buzzActorId: ctoPub },
      { isAllowedActor: () => true },
    );
    if (!moved.allowed) throw new Error(`actor rebind failed: ${moved.message}`);
    return next.sessionId;
  };
  /** A post signed by `key`, answering nothing unless its tags say so; it p-tags the owner, as a reply to them does, unless `p` says otherwise. */
  const post = (key: Uint8Array, tags: string[][], room = ROOM, p = ownerPub) =>
    finalizeEvent({ kind: 9, created_at: scheduler.nowSeconds(), tags: [["h", room], ...tags, ["p", p]], content: "answered" }, key);
  /** The channel's `emitted` receipt for a row, as it writes one once it showed the row: the daemon's watcher applies it. */
  const emitted = (messageId: string) => appendChannelReceipt(dir, projectId, { type: "emitted", messageId, emittedAt: scheduler.nowSeconds() });
  const status = (messageId: string) => h.cp.db.get<{ status: string }>("SELECT status FROM outbox WHERE message_id = ?", [messageId])?.status;
  const claimRow = (messageId: string) => h.cp.db.get<{ nonce: string; turn_claim_json: string }>(
    "SELECT nonce, turn_claim_json FROM inbound_messages WHERE json_extract(turn_claim_json, '$.turnRequestId') = ?", [messageId])!;
  const claim = (messageId: string) => JSON.parse(claimRow(messageId).turn_claim_json) as Claim;
  const settledRecords = () => h.cp.db.all<{ evidence_json: string }>(
    "SELECT evidence_json FROM audit_events WHERE kind = 'INGRESS_TURN_SETTLED' ORDER BY event_id").map((row) => JSON.parse(row.evidence_json) as Record<string, unknown>);
  const close = async () => {
    subscriber.close();
    await ingress.close();
  };
  return { h, cto, ctoPub, owner, roleKey, emitted, sessionId: session.sessionId, rebind, now: () => scheduler.nowSeconds(), filters: req.slice(2) as Record<string, unknown>[], relayDelivers, message, post, status, claimRow, claim, settledRecords, rejections: () => subscriber.counters().rejections, close };
};

describe("a CTO's direct reply closes the one turn it names", () => {
  it("asks the relay for this identity's own posts on the connection it already holds", async () => {
    const s = await start();
    try {
      expect(s.filters).toContainEqual({ kinds: [9], authors: [s.ctoPub], "#h": [ROOM], limit: LIVENESS_PROBE_PAGE_LIMIT, since: s.now() - OWN_POST_WINDOW_SECONDS });
    } finally {
      await s.close();
    }
  }, 30_000);

  it("settles the named turn answered by the reply, and ACKs its SENT row", async () => {
    const s = await start();
    try {
      const a = await s.message("A: what is the status?");
      const reply = s.post(s.cto, [["e", a.event.id, "", "reply"]]);
      await s.relayDelivers(reply);

      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claim(a.messageId)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply.id } });
      expect(s.claim(a.messageId).repliedAt).toBeUndefined();
      expect(s.claim(a.messageId).noReplyAt).toBeUndefined();
      expect(s.settledRecords()).toEqual([{ channel: "buzz", nonce: s.claimRow(a.messageId).nonce, kind: "ANSWERED_BY_REPLY", replyEventId: reply.id }]);
      expect(s.rejections()["own-post"]).toBe(1);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("closes a turn delivered to an earlier session after the CTO restarted into a new one", async () => {
    const s = await start();
    try {
      const a = await s.message("A: delivered to the first session");
      const holderOf = () => s.h.cp.db.get<{ binding_generation: number; target_session_id: string }>(
        "SELECT binding_generation, target_session_id FROM outbox WHERE message_id = ?", [a.messageId])!;
      const first = holderOf();
      expect(first.target_session_id).toBe(s.sessionId);
      const next = s.rebind();
      expect(next).not.toBe(s.sessionId);
      // The row stays with the session it was delivered to, as a canonical recovery leaves CEO peer mail on the previous
      // holder until its carry (`deferPeerMailUntilCarry`): no live holder can complete it any more.
      s.h.cp.db.run("UPDATE outbox SET binding_generation = ?, target_session_id = ? WHERE message_id = ?",
        [first.binding_generation, first.target_session_id, a.messageId]);
      expect(s.status(a.messageId)).toBe("SENT");
      expect(open(s.claim(a.messageId))).toEqual(OPEN);

      const reply = s.post(s.cto, [["e", a.event.id, "", "reply"]]);
      await s.relayDelivers(reply);
      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claim(a.messageId)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply.id } });
    } finally {
      await s.close();
    }
  }, 30_000);

  it("leaves the turn open for a reply to another message, a root-only tag, another signer, another room, a bad signature, a reply-tool post, or a message not yet delivered", async () => {
    const s = await start();
    try {
      const a = await s.message("A: implement the retry for the relay");
      const b = await s.message("B: what is the status?");
      const pending = await s.message("P: not shown yet", false);
      const stranger = generateSecretKey();
      const tampered = { ...s.post(s.cto, [["e", a.event.id, "", "reply"]]), content: "edited after signing" };
      for (const event of [
        // The CEO's A/B counterexample: answering B never closes A.
        s.post(s.cto, [["e", b.event.id, "", "reply"]]),
        s.post(s.cto, [["e", a.event.id, "", "root"]]),
        s.post(s.cto, [["e", a.event.id]]),
        s.post(stranger, [["e", a.event.id, "", "reply"]]),
        s.post(s.owner, [["e", a.event.id, "", "reply"]]),
        s.post(s.cto, [["e", a.event.id, "", "reply"]], "another-room"),
        tampered,
        // The reply tool's own post: its receipt, not this path, closes what it answers.
        s.post(s.cto, [["e", a.event.id, "", "reply"], [REPLY_KIND_TAG, "report"]]),
        s.post(s.cto, [["e", pending.event.id, "", "reply"]]),
      ]) await s.relayDelivers(event);

      expect([s.status(a.messageId), s.status(b.messageId), s.status(pending.messageId)]).toEqual(["SENT", "ACKED", "PENDING"]);
      expect(open(s.claim(a.messageId))).toEqual(OPEN);
      expect(open(s.claim(pending.messageId))).toEqual(OPEN);
      expect(s.settledRecords()).toHaveLength(1);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("leaves an already-settled turn untouched, and a re-delivered nonce never runs again", async () => {
    const s = await start();
    try {
      const a = await s.message("A: an FYI");
      const b = await s.message("B: another FYI");
      // A's turn settled some other way while its row is still SENT: the direct reply changes neither.
      const settled = new IngressGuard(s.h.cp.db, s.h.clock, s.h.cp.audit, {}).settleTurn("buzz", s.claimRow(a.messageId).nonce, {
        kind: "OPERATOR_SETTLED_UNKNOWN_TURN", classification: "INFORMATIONAL", note: "covered elsewhere",
      });
      expect(settled.allowed).toBe(true);
      const before = s.claimRow(a.messageId).turn_claim_json;
      await s.relayDelivers(s.post(s.cto, [["e", a.event.id, "", "reply"]]));
      expect(s.status(a.messageId)).toBe("SENT");
      expect(s.claimRow(a.messageId).turn_claim_json).toBe(before);

      // B is settled by its direct reply; a second reply to it, and B itself delivered again, change nothing.
      await s.relayDelivers(s.post(s.cto, [["e", b.event.id, "", "reply"]]));
      const closed = s.claimRow(b.messageId).turn_claim_json;
      const outboxRows = () => s.h.cp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox")!.n;
      const rows = outboxRows();
      s.h.clock.advance(1_000);
      await s.relayDelivers(s.post(s.cto, [["e", b.event.id, "", "reply"]]));
      await s.relayDelivers(b.event);
      expect(s.status(b.messageId)).toBe("ACKED");
      expect(s.claimRow(b.messageId).turn_claim_json).toBe(closed);
      expect(outboxRows()).toBe(rows);
      expect(s.settledRecords().map((record) => record["kind"])).toEqual(["OPERATOR_SETTLED_UNKNOWN_TURN", "ANSWERED_BY_REPLY"]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("closes the turn a self-addressed post names, and never admits that post as a mention", async () => {
    const s = await start();
    try {
      const a = await s.message("A: an FYI");
      const counts = () => s.h.cp.db.get<{ inbound: number; outbox: number }>(
        "SELECT (SELECT COUNT(*) FROM inbound_messages) AS inbound, (SELECT COUNT(*) FROM outbox) AS outbox")!;
      const before = counts();
      const reply = s.post(s.cto, [["e", a.event.id, "", "reply"]], ROOM, s.ctoPub);
      await s.relayDelivers(reply);

      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claim(a.messageId)).toMatchObject({ settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply.id } });
      expect(counts()).toEqual(before);
      expect(s.h.cp.db.get("SELECT 1 FROM inbound_messages WHERE nonce IN (?, ?)", [buzzMessageNonce(reply.id), buzzMessageNonce(reply.id, s.roleKey)])).toBeUndefined();
    } finally {
      await s.close();
    }
  }, 30_000);

  it("closes the turn once the receipt path delivers its row, when the reply came while the row was still PENDING", async () => {
    const s = await start();
    try {
      // The channel showed P, the CTO answered it directly, and the emitted receipt is applied only after.
      const p = await s.message("P: shown, its receipt not yet applied", false);
      const reply = s.post(s.cto, [["e", p.event.id, "", "reply"]]);
      await s.relayDelivers(reply);
      expect(s.status(p.messageId)).toBe("PENDING");
      expect(open(s.claim(p.messageId))).toEqual(OPEN);

      s.emitted(p.messageId);
      const deadline = Date.now() + 5_000;
      while (s.status(p.messageId) !== "ACKED" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(s.status(p.messageId)).toBe("ACKED");
      expect(s.claim(p.messageId)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply.id } });
    } finally {
      await s.close();
    }
  }, 30_000);

  it("takes no write transaction for a replayed reply with nothing left to close", async () => {
    const s = await start();
    try {
      const a = await s.message("A: a question");
      const reply = s.post(s.cto, [["e", a.event.id, "", "reply"]]);
      await s.relayDelivers(reply);
      expect(s.status(a.messageId)).toBe("ACKED");

      const transactions = vi.spyOn(s.h.cp.db, "txDecision");
      try {
        // The same reply replayed, and a reply naming an event no turn is waiting on.
        await s.relayDelivers(reply);
        await s.relayDelivers(s.post(s.cto, [["e", "ab".repeat(32), "", "reply"]]));
        expect(transactions).not.toHaveBeenCalled();
      } finally {
        transactions.mockRestore();
      }
    } finally {
      await s.close();
    }
  }, 30_000);
});
