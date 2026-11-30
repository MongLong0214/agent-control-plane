import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chmodSync } from "node:fs";
import { finalizeEvent } from "nostr-tools/pure";
import { afterAll, expect, it, vi } from "vitest";

import { BuzzChannelRelay, type ChannelNotification, type ChannelReceipt } from "../../src/buzz/buzz-channel.ts";
import { queuedBuzzBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { readCeoRecord } from "../../src/session/ceo-buzz-identity.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { channelQueueDepsFor, createBuzzMessageIngress, createDaemonBuzzBindChallenges, startDaemonBuzzMentionSubscriber } from "../../src/daemon/agentcpd.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { CeoConversationPort } from "../../src/mcp/ceo-conversation.ts";
import { RoleConversationPort } from "../../src/mcp/role-conversation.ts";
import { adoptedFixture } from "../helpers/adopted-ceo.ts";
import { channelKey, steppedClock, storingRelay, writeSubscriberConfig } from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The owner outranks the CEO without anything in code ranking one row over the other: a CEO instruction and the owner's
 * contradicting reply, both queued while the CTO's window was away, reach the window together and in the order they were
 * written, so the owner's answer is read beside the message it answers. Nothing is rejected or superseded, and nothing
 * is sent to the CEO to arbitrate.
 */

const ROOM = "ceo-owner-room";
const PROJECT = "ceo-owner";

/** Lets the channel and the in-memory relay trade frames until both are idle. */
const quiet = async (channel: BuzzChannelRelay): Promise<void> => {
  for (let round = 0; round < 20; round += 1) {
    await channel.settled();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

it("drains the CEO's instruction and the owner's contradicting reply in creation order, rejects neither, and sends nothing to the CEO", async () => {
  const f = adoptedFixture();
  const { cp } = f.h;
  const dir = tempDir("acp-ceo-owner-");
  chmodSync(dir, 0o700);
  const ceo = channelKey(dir, "ceo.key");
  const cto = channelKey(dir, "cto.key");
  const owner = channelKey(dir, "owner.key");
  cp.db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [PROJECT, PROJECT, cp.clock.nowIso()]);
  const session = cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: ROOM });
  expect(cp.sessions.transition(session.sessionId, SessionLifecycle.READY).allowed).toBe(true);
  expect(cp.sessions.bindBuzzActor({ sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: cto.pubkey }, { isAllowedActor: () => true }).allowed).toBe(true);
  expect(cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId: session.sessionId }).allowed).toBe(true);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: PROJECT });
  const conversation = new RoleConversationPort(Role.PRIMARY_CTO, { currentCandidates: () => [cp.bindings.active(roleKey)!], active: (key) => cp.bindings.active(key) });
  const server = new McpServer({ name: "ceo-owner", version: "1" });
  vi.spyOn(server.server, "getClientVersion").mockReturnValue({ name: "claude-code", version: "2.1.323" });
  conversation.attach(server, () => allow(ReasonCode.OK, { actor: session.sessionId, sessionId: session.sessionId, sessionIncarnation: session.incarnation }));
  const policy = { secret: "ceo-owner-secret", allowedActors: [ceo.pubkey, owner.pubkey] };
  const challenges = createDaemonBuzzBindChallenges(cp, policy);
  const seam = createBuzzMessageIngress(cp, policy, { ceoConversation: new CeoConversationPort(), ownerActors: [owner.pubkey], roleConversation: conversation });
  writeSubscriberConfig(dir, [{ keyFile: cto.keyFile, rooms: [ROOM] }]);
  const relay = storingRelay();
  const subscriber = startDaemonBuzzMentionSubscriber(cp, dir, policy, { seam }, { bindChallenges: challenges, openSocket: relay.factory, scheduler: steppedClock().scheduler });
  let channel: BuzzChannelRelay | null = null;
  try {
    await relay.drain(subscriber);
    const admission = await f.admit();
    if (!admission.allowed) throw new Error(admission.message);
    const challenge = challenges.mint(admission.value.runtime, ceo.pubkey);
    if (!challenge.allowed) throw new Error(challenge.message);
    const at = Math.floor(cp.clock.now().getTime() / 1000);

    // The window is away: no channel runs while both are admitted.
    const instruction = finalizeEvent({ kind: 9, created_at: at, tags: [["p", cto.pubkey], ["h", ROOM]], content: `${challenge.value.challenge}\n@cto hold the release` }, ceo.secretKey);
    relay.publish(instruction);
    await relay.drain(subscriber);
    const overrule = finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ["e", instruction.id, "", "reply"], ["p", cto.pubkey]], content: "@cto ship the release today" }, owner.secretKey);
    relay.publish(overrule);
    await relay.drain(subscriber);
    const rows = () => cp.db.all<{ message_id: string; kind: string; status: string }>(
      "SELECT message_id, kind, status FROM outbox WHERE role_key = ? AND kind IN ('PEER_MESSAGE','OWNER_MESSAGE') ORDER BY created_at, rowid", [roleKey]);
    expect(rows().map((r) => [r.kind, r.status])).toEqual([["PEER_MESSAGE", "PENDING"], ["OWNER_MESSAGE", "PENDING"]]);

    // The window comes back: its channel drains the queue, then reads the relay.
    const notifications: ChannelNotification[] = [];
    const receipts: ChannelReceipt[] = [];
    channel = new BuzzChannelRelay({
      relayUrl: "wss://relay.example.test",
      projectId: PROJECT,
      secretKey: cto.secretKey,
      rooms: [ROOM],
      ceoRecord: () => readCeoRecord(cp.db),
      ownerPubkeys: [owner.pubkey],
      backlog: () => queuedBuzzBacklog(cp.db, PROJECT),
      onNotification: async (n) => void notifications.push(n),
      onReceipt: (r) => void receipts.push(r),
      openSocket: relay.factory,
      scheduler: { setTimeout: () => 0, clearTimeout: () => undefined, nowSeconds: () => at + 60 },
    });
    channel.start();
    await quiet(channel);

    expect(notifications.map((n) => [n.meta["sender_role"], n.meta["event_id"], n.meta["reply_to_event_id"]])).toEqual([
      ["ceo", instruction.id, ""],
      ["owner", overrule.id, instruction.id],
    ]);

    // The daemon applies what the channel wrote: both are delivered, neither is rejected, and the owner's stays open.
    applyChannelReceipts(channelQueueDepsFor(cp), roleKey, receipts);
    expect(rows().map((r) => [r.kind, r.status])).toEqual([["PEER_MESSAGE", "SENT"], ["OWNER_MESSAGE", "SENT"]]);
    expect(cp.db.all("SELECT message_id FROM outbox WHERE status = 'REJECTED'")).toEqual([]);
    // Nothing went to the CEO: no row for its role, and the channel published nothing.
    expect(cp.db.all("SELECT kind FROM outbox WHERE role_key = ?", [roleKeyFor(Role.CEO)])).toEqual([]);
    expect(relay.published).toEqual([]);
  } finally {
    channel?.close();
    subscriber.close();
    await server.close();
    cp.close();
  }
});
