import { createConnection } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { ACKNOWLEDGE_TAG, ALSO_ANSWERS_TAG, BuzzChannelRelay, type ChannelReceipt, type SignedEvent, type WindowRow } from "../../src/buzz/buzz-channel.ts";
import { acknowledgeReceiptVerifies, appendChannelReceipt, channelReceiptPath, readChannelReceipts } from "../../src/buzz/buzz-channel-files.ts";
import { buildChannelMcpServer } from "../../src/buzz/buzz-channel-mcp.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import type { BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startBuzzMessageIngressListener } from "../../src/daemon/agentcpd.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { buzzMessageSigningRequest } from "../../src/ingress/buzz-message.ts";
import { ingressSignature } from "../../src/ingress/ingress-guard.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { RoleConversationPort } from "../../src/mcp/role-conversation.ts";
import type { McpPeerAuthenticator } from "../../src/mcp/shared.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1605: a CTO's Buzz turn closes only for the message the CTO names. A reply closes the message it answers and each
 * earlier one it names in `also_answers`; `acknowledge` closes one that needs no answer and posts nothing. Nothing is
 * inferred: a later reply in the same conversation leaves an earlier message it does not name open (the CEO sends A, a
 * work instruction, then B, a status question; the CTO answers only B, and A stays open).
 *
 * Driven end to end: the channel relay writes the receipts it would write, and the daemon applies them to real
 * admitted rows, so the claim the doctor reads is the one checked.
 */

const ROOM = "buzz-ceo-room";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const SECRET = "settle-turn-secret";
const OWNER = "npub-owner";

type Claim = { repliedAt?: unknown; noReplyAt?: unknown; settledAt?: unknown; settlement?: unknown };

const exchange = (socketPath: string, line: unknown): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(line)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes('"reasonCode"')) socket.end();
    });
    socket.once("error", reject);
    socket.once("close", () => resolve(received));
  });

const envelope = (eventId: string, text: string) => {
  const message = { actor: OWNER, conversation: ROOM, eventId, addressedTo: "CTO", mention: ctoPub, text };
  return { ...message, signature: ingressSignature(SECRET, buzzMessageSigningRequest(message)) };
};

const setup = async () => {
  const harness = makeHarness();
  const { projectId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const session = harness.cp.sessions.create({ provider: "scripted", model: "cto-channel" });
  harness.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  const bound = harness.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId });
  if (!bound.allowed) throw new Error("bind failed");
  const actor = harness.cp.sessions.bindBuzzActor(
    { sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: ctoPub },
    { isAllowedActor: () => true },
  );
  if (!actor.allowed) throw new Error("buzz actor bind failed");
  const incarnation = harness.cp.sessions.require(session.sessionId).incarnation;
  const roleConversation = new RoleConversationPort(Role.PRIMARY_CTO, {
    active: (key) => harness.cp.bindings.active(key),
    currentCandidates: () => harness.cp.projects.list().map((p) => harness.cp.bindings.activePrimaryCto(p.projectId)).filter((b): b is NonNullable<typeof b> => b !== null),
  });
  const peer: McpPeerAuthenticator = () => allow(ReasonCode.OK, { actor: "role-peer", sessionId: session.sessionId, sessionIncarnation: incarnation });
  roleConversation.attach(
    { server: { getClientCapabilities: () => ({ sampling: {} }), getClientVersion: () => ({ name: "claude-code", version: "2.1.323" }), createMessage: async () => ({ model: "f", role: "assistant", content: { type: "text", text: "ok" } }) } } as never,
    peer,
  );
  const listener = await startBuzzMessageIngressListener(
    harness.cp,
    tempDir("acp-settle-turn-"),
    { allowedActors: [OWNER], secret: SECRET },
    { ownerActors: [OWNER], roleConversation },
  );

  // The CTO's channel, over a relay that accepts everything it is sent.
  const rows: WindowRow[] = [];
  const sent: unknown[][] = [];
  const receipts: ChannelReceipt[] = [];
  let handlers!: BuzzRelaySocketHandlers;
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId,
    secretKey: cto,
    rooms: [ROOM],
    backlog: () => rows,
    onNotification: async () => undefined,
    onReceipt: (receipt) => {
      receipts.push(receipt);
      return true;
    },
    openSocket: (_url, h) => {
      handlers = h;
      return {
        send: (raw) => {
          const frame = JSON.parse(raw) as [string, { id?: string } | string];
          sent.push(frame);
          if (frame[0] === "AUTH" || frame[0] === "EVENT") h.onFrame(JSON.stringify(["OK", (frame[1] as { id: string }).id, true, ""]));
          if (frame[0] === "REQ") h.onFrame(JSON.stringify(["EOSE", frame[1]]));
        },
        close: () => undefined,
      };
    },
  });
  relay.start();
  handlers.onFrame(JSON.stringify(["AUTH", "challenge"]));
  await relay.settled();

  const deps = channelQueueDepsFor(harness.cp);
  /** The daemon applies every receipt the channel has written so far. */
  const apply = (extra: ChannelReceipt[] = []) => applyChannelReceipts(deps, roleKey, [...receipts, ...extra]);
  /** A CEO-room message admitted for this CTO and shown on its channel: the signed event and its outbox row. */
  const message = async (text: string, room = ROOM, show = true): Promise<{ event: SignedEvent; messageId: string; nonce: string }> => {
    const event = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", room], ["p", ctoPub]], content: text }, ceo);
    expect(JSON.parse((await exchange(listener.socketPath, envelope(event.id, text))).trim())).toMatchObject({ ok: true });
    const row = harness.cp.db.all<{ message_id: string }>("SELECT message_id FROM outbox ORDER BY created_at, rowid").at(-1)!;
    if (show) {
      rows.push({ messageId: row.message_id, kind: "OWNER_MESSAGE", principal: "owner", runId: null, event });
      await relay.drain();
    }
    const nonce = harness.cp.db.get<{ nonce: string }>(
      "SELECT nonce FROM inbound_messages WHERE json_extract(turn_claim_json, '$.turnRequestId') = ?", [row.message_id])!.nonce;
    return { event, messageId: row.message_id, nonce };
  };
  const status = (messageId: string) => harness.cp.db.get<{ status: string }>("SELECT status FROM outbox WHERE message_id = ?", [messageId])?.status;
  const claimJson = (messageId: string) => harness.cp.db.get<{ turn_claim_json: string }>(
    "SELECT turn_claim_json FROM inbound_messages WHERE json_extract(turn_claim_json, '$.turnRequestId') = ?", [messageId])?.turn_claim_json;
  const claim = (messageId: string) => JSON.parse(claimJson(messageId)!) as Claim;
  const settledRecords = () => harness.cp.db.all<{ evidence_json: string }>(
    "SELECT evidence_json FROM audit_events WHERE kind = 'INGRESS_TURN_SETTLED' ORDER BY event_id").map((row) => JSON.parse(row.evidence_json) as Record<string, unknown>);
  const published = () => sent.filter((frame) => frame[0] === "EVENT").map((frame) => frame[1] as SignedEvent);
  const unknownTurns = async () =>
    (await harness.cp.doctor.run("system")).findings.find((finding) => finding.code === "TURN_OUTCOME_UNKNOWN")?.observedEvidence["outstanding"] ?? 0;
  const close = async () => {
    relay.close();
    await listener.close();
  };
  return { harness, relay, apply, message, status, claimJson, claim, settledRecords, published, unknownTurns, exchange: (line: unknown) => exchange(listener.socketPath, line), close };
};

const open = (claim: Claim) => ({ repliedAt: claim.repliedAt, noReplyAt: claim.noReplyAt, settledAt: claim.settledAt });
const OPEN = { repliedAt: undefined, noReplyAt: undefined, settledAt: undefined };

describe("a CTO's turn closes only for the message it names", () => {
  it("answering B alone leaves A, the earlier message, open: nothing infers that B covered it", async () => {
    const s = await setup();
    try {
      const a = await s.message("A: implement the retry for the relay");
      const b = await s.message("B: what is the status?");
      expect(await s.relay.reply({ room: ROOM, eventId: b.event.id, kind: "report", text: "status: in progress" })).toMatchObject({ ok: true });
      s.apply();

      expect([s.status(a.messageId), s.status(b.messageId)]).toEqual(["SENT", "ACKED"]);
      expect(s.claim(b.messageId).noReplyAt).toEqual(expect.any(String));
      expect(open(s.claim(a.messageId))).toEqual(OPEN);
      expect(s.settledRecords()).toEqual([]);
      expect(await s.unknownTurns()).toBe(1);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("also_answers settles exactly the named earlier turns, answered by that reply, and no other", async () => {
    const s = await setup();
    try {
      const a = await s.message("A: an FYI");
      const b = await s.message("B: a work instruction");
      const c = await s.message("C: a status question");
      const elsewhere = await s.message("D: in another room", "another-room");

      // The channel refuses, before anything is signed, an also_answers entry it did not show here in this room.
      for (const [id, reason] of [
        ["ab".repeat(32), "not delivered to this CTO"],
        [elsewhere.event.id, "another room"],
      ] as const) {
        const refused = await s.relay.reply({ room: ROOM, eventId: c.event.id, kind: "report", text: "x", alsoAnswers: [id] });
        expect(refused).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
      }
      expect(s.published()).toEqual([]);

      const posted = await s.relay.reply({ room: ROOM, eventId: c.event.id, kind: "report", text: "status, and the FYI is noted", alsoAnswers: [a.event.id, a.event.id, c.event.id] });
      expect(posted).toMatchObject({ ok: true });
      const [reply] = s.published();
      expect(reply!.tags.filter((tag) => tag[0] === ALSO_ANSWERS_TAG)).toEqual([[ALSO_ANSWERS_TAG, a.event.id]]);
      // Its own post is not a message delivered to it.
      const own = await s.relay.reply({ room: ROOM, eventId: b.event.id, kind: "report", text: "x", alsoAnswers: [reply!.id] });
      expect(own).toMatchObject({ ok: false, reason: expect.stringContaining("not delivered to this CTO") });

      // A reply signed by any other key names B in vain.
      const forged = finalizeEvent({ kind: 9, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", c.event.id, "", "reply"], [ALSO_ANSWERS_TAG, b.event.id]], content: "x" }, ceo);
      s.apply([{ type: "replied", event: forged, room: ROOM, parentEventId: c.event.id, ack: "ACCEPTED", repliedAt: 1 }]);

      expect([s.status(a.messageId), s.status(b.messageId), s.status(c.messageId)]).toEqual(["ACKED", "SENT", "ACKED"]);
      expect(s.claim(a.messageId)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply!.id } });
      expect(s.claim(a.messageId).repliedAt).toBeUndefined();
      expect(s.claim(a.messageId).noReplyAt).toBeUndefined();
      expect(open(s.claim(b.messageId))).toEqual(OPEN);
      expect(s.claim(c.messageId).noReplyAt).toEqual(expect.any(String));
      expect(s.claim(c.messageId).settledAt).toBeUndefined();
      expect(s.settledRecords()).toEqual([{ channel: "buzz", nonce: a.nonce, kind: "ANSWERED_BY_REPLY", replyEventId: reply!.id }]);

      // Applying the whole file again changes nothing.
      const before = s.claimJson(a.messageId);
      s.apply();
      expect(s.claimJson(a.messageId)).toBe(before);
      expect(s.settledRecords()).toHaveLength(1);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("acknowledge closes one message as needing no answer, posts nothing, and is refused for an event not delivered here", async () => {
    const s = await setup();
    try {
      const a = await s.message("A: an FYI");
      const b = await s.message("B: another FYI");
      expect(s.relay.acknowledge({ room: ROOM, eventId: "cd".repeat(32) })).toMatchObject({ ok: false, reason: expect.stringContaining("not delivered") });
      expect(s.relay.acknowledge({ room: "another-room", eventId: a.event.id })).toMatchObject({ ok: false, reason: expect.stringContaining("not one of this CTO's rooms") });

      expect(s.relay.acknowledge({ room: ROOM, eventId: a.event.id })).toEqual({ ok: true });
      expect(s.published()).toEqual([]);
      s.apply();

      const ackEventId = (s.claim(a.messageId).settlement as { ackEventId?: string } | undefined)?.ackEventId;
      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claim(a.messageId)).toMatchObject({ settledAt: expect.any(String), settlement: { kind: "ACKNOWLEDGED", ackEventId: expect.any(String) } });
      expect(s.claim(a.messageId).repliedAt).toBeUndefined();
      expect(s.settledRecords()).toEqual([{ channel: "buzz", nonce: a.nonce, kind: "ACKNOWLEDGED", ackEventId }]);

      // An acknowledgement of B signed by another key, or whose proof names another event, closes nothing; nor does an
      // ordinary ✅ reaction the bound actor signed to B, which carries no signed `acp-ack` marker.
      const proof = (key: Uint8Array, eventId: string, marked = true) =>
        finalizeEvent({ kind: 7, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", eventId], ["p", ctoPub], ...(marked ? [[ACKNOWLEDGE_TAG, eventId]] : [])], content: "✅" }, key);
      const reaction = { type: "acknowledged", event: proof(cto, b.event.id, false), room: ROOM, eventId: b.event.id, acknowledgedAt: 1 } as const;
      expect(acknowledgeReceiptVerifies(reaction)).toBe(false);
      s.apply([
        { type: "acknowledged", event: proof(ceo, b.event.id), room: ROOM, eventId: b.event.id, acknowledgedAt: 1 },
        { type: "acknowledged", event: proof(cto, a.event.id), room: ROOM, eventId: b.event.id, acknowledgedAt: 1 },
        reaction,
      ]);
      expect(s.status(b.messageId)).toBe("SENT");
      expect(open(s.claim(b.messageId))).toEqual(OPEN);
    } finally {
      await s.close();
    }
  }, 30_000);

  it("also_answers and acknowledge wait for a message the daemon has not seen reach this CTO, and close it once it has", async () => {
    const s = await setup();
    try {
      const c = await s.message("C: a question");
      // Admitted for this CTO, never shown on its channel: no emitted receipt, its row still PENDING.
      const hidden = await s.message("H: not shown yet", ROOM, false);
      const other = await s.message("O: not shown either", ROOM, false);
      const reply = finalizeEvent({ kind: 9, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", c.event.id, "", "reply"], [ALSO_ANSWERS_TAG, hidden.event.id]], content: "answered" }, cto);
      const ack = finalizeEvent({ kind: 7, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", other.event.id], ["p", ctoPub], [ACKNOWLEDGE_TAG, other.event.id]], content: "✅" }, cto);
      const named: ChannelReceipt[] = [
        { type: "replied", event: reply, room: ROOM, parentEventId: c.event.id, ack: "ACCEPTED", repliedAt: 1 },
        { type: "acknowledged", event: ack, room: ROOM, eventId: other.event.id, acknowledgedAt: 1 },
      ];
      s.apply(named);
      expect([s.status(c.messageId), s.status(hidden.messageId), s.status(other.messageId)]).toEqual(["ACKED", "PENDING", "PENDING"]);
      expect(open(s.claim(hidden.messageId))).toEqual(OPEN);
      expect(open(s.claim(other.messageId))).toEqual(OPEN);

      // Once the channel says it showed them, the same receipts close them.
      s.apply([...named, ...[hidden, other].map((m): ChannelReceipt => ({ type: "emitted", messageId: m.messageId, emittedAt: 2 }))]);
      expect([s.status(hidden.messageId), s.status(other.messageId)]).toEqual(["ACKED", "ACKED"]);
      expect(s.claim(hidden.messageId)).toMatchObject({ settlement: { kind: "ANSWERED_BY_REPLY", replyEventId: reply.id } });
      expect(s.claim(other.messageId)).toMatchObject({ settlement: { kind: "ACKNOWLEDGED", ackEventId: ack.id } });
    } finally {
      await s.close();
    }
  }, 30_000);

  it("an acknowledgement on file signed by another key does not stand in for this CTO's own", () => {
    const stateDir = tempDir("acp-ack-receipts-");
    const target = "ab".repeat(32);
    const proof = (key: Uint8Array) =>
      finalizeEvent({ kind: 7, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", target], ["p", ctoPub], [ACKNOWLEDGE_TAG, target]], content: "✅" }, key);
    const receipt = (key: Uint8Array): ChannelReceipt => ({ type: "acknowledged", event: proof(key), room: ROOM, eventId: target, acknowledgedAt: 1 });
    appendChannelReceipt(stateDir, "p", receipt(ceo));
    appendChannelReceipt(stateDir, "p", receipt(cto));
    appendChannelReceipt(stateDir, "p", receipt(cto));
    const stored = readChannelReceipts(channelReceiptPath(stateDir, "p")).receipts;
    expect(stored.map((r) => (r as { event: SignedEvent }).event.pubkey)).toEqual([getPublicKey(ceo), ctoPub]);
    // An ordinary reaction, with no `acp-ack` marker signed into it, is not written as an acknowledgement at all.
    const plain = finalizeEvent({ kind: 7, created_at: 1_700_000_000, tags: [["h", ROOM], ["e", target], ["p", ctoPub]], content: "✅" }, cto);
    expect(() => appendChannelReceipt(stateDir, "p", { type: "acknowledged", event: plain, room: ROOM, eventId: target, acknowledgedAt: 1 })).toThrow();
  });

  it("the session reaches both through the channel's MCP tools: also_answers on reply, and acknowledge", async () => {
    const s = await setup();
    const server = buildChannelMcpServer((input) => s.relay.reply(input), undefined, (input) => s.relay.acknowledge(input));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code-stand-in", version: "0" }, { capabilities: {} });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const a = await s.message("A: an FYI");
      const b = await s.message("B: a question");
      const c = await s.message("C: another FYI");
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["reply", "acknowledge"]);
      expect((await client.callTool({ name: "reply", arguments: { room: ROOM, event_id: b.event.id, kind: "report", text: "x", also_answers: "nope" } })).isError).toBe(true);
      expect((await client.callTool({ name: "reply", arguments: { room: ROOM, event_id: b.event.id, kind: "report", text: "answered", also_answers: [a.event.id] } })).isError).toBeFalsy();
      expect((await client.callTool({ name: "acknowledge", arguments: { room: ROOM, event_id: "ef".repeat(32) } })).isError).toBe(true);
      expect((await client.callTool({ name: "acknowledge", arguments: { room: ROOM, event_id: c.event.id } })).isError).toBeFalsy();
      s.apply();
      expect([s.status(a.messageId), s.status(b.messageId), s.status(c.messageId)]).toEqual(["ACKED", "ACKED", "ACKED"]);
      expect(s.settledRecords().map((record) => record["kind"])).toEqual(["ANSWERED_BY_REPLY", "ACKNOWLEDGED"]);
    } finally {
      await client.close();
      await s.close();
    }
  }, 30_000);

  it("a re-delivery of an acknowledged message does not run its turn again, before or after its ingress row is pruned", async () => {
    const s = await setup();
    try {
      const a = await s.message("A: an FYI");
      expect(s.relay.acknowledge({ room: ROOM, eventId: a.event.id })).toEqual({ ok: true });
      s.apply();
      const settled = s.claimJson(a.messageId);
      const outboxRows = () => s.harness.cp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox")!.n;
      const count = outboxRows();

      const replay = JSON.parse((await s.exchange(envelope(a.event.id, "A: an FYI"))).trim()) as { ok?: boolean };
      expect(replay.ok).not.toBe(true);
      expect(outboxRows()).toBe(count);
      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claimJson(a.messageId)).toBe(settled);

      // A day later a fresh message prunes the settled ingress row; the recipient's settled outbox row still refuses the event.
      s.harness.clock.advance(25 * 60 * 60 * 1000);
      await s.message("Z: a fresh message");
      expect(s.claimJson(a.messageId)).toBeUndefined();
      const later = JSON.parse((await s.exchange(envelope(a.event.id, "A: an FYI"))).trim()) as { ok?: boolean; reasonCode?: string };
      expect(later.ok).not.toBe(true);
      expect(outboxRows()).toBe(count + 1);
      expect(s.status(a.messageId)).toBe("ACKED");
      expect(s.claimJson(a.messageId)).toBeUndefined();
    } finally {
      await s.close();
    }
  }, 30_000);
});
