import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import type { ChannelReceipt } from "../../src/buzz/buzz-channel.ts";
import { applyChannelReceipts, watchChannelReceipts, type ChannelQueueDeps, type ChannelQueueMessage } from "../../src/buzz/buzz-channel-queue.ts";
import { channelReceiptPath } from "../../src/buzz/buzz-channel-files.ts";
import { allow, type Decision } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { outboxDeliveryReadback } from "../../src/outbox/outbox.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { startBuzzMessageIngressListener } from "../../src/daemon/agentcpd.ts";
import type { CtoProcessReader } from "../../src/cto/one-cto-per-project.ts";
import { BUZZ_CHANNEL_MISSED_AFTER_MS, BUZZ_CHANNEL_PENDING_AFTER_MS } from "../../src/doctor/doctor.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { buzzMessageSigningRequest } from "../../src/ingress/buzz-message.ts";
import { ingressSignature } from "../../src/ingress/ingress-guard.ts";
import { RoleConversationPort } from "../../src/mcp/role-conversation.ts";
import type { McpPeerAuthenticator } from "../../src/mcp/shared.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A CTO session's Buzz channel moves the durable queue: delivered when the channel wrote the message
 * into the session, completed when the CTO's own signed reply, in the right room and under the right
 * event, was posted. The queue stays the record, and the doctor names what no channel delivered.
 *
 * The first block drives the pure rules with a fake queue; the second drives the production ledger
 * over a real admitted message, so a change that stops the claim from taking exactly one message, or
 * stops a reply signed by someone else from completing it, fails against the real rows.
 */

const ROOM = "buzz-ceo-room";
const E1 = "e1".repeat(32);
const E9 = "e9".repeat(32);
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const SECRET = "channel-queue-secret";
const OWNER = "npub-owner";

const signedReply = (key: Uint8Array, tags: string[][], content = "done") =>
  finalizeEvent({ kind: 9, created_at: 1_700_000_000, tags, content }, key);

const emitted = (eventId: string, room = ROOM): ChannelReceipt => ({ type: "emitted", eventId, room, senderPubkey: OWNER, emittedAt: 1 });
const replied = (event: ReturnType<typeof signedReply>, parentEventId: string, room = ROOM, ack: "ACCEPTED" | "DUPLICATE" = "ACCEPTED"): ChannelReceipt => ({
  type: "replied", event, room, parentEventId, ack, repliedAt: 2,
});

describe("the rules for what a receipt may move", () => {
  const holder = { roleKey: "PRIMARY_CTO:p", bindingGeneration: 1, targetSessionId: "s", sessionIncarnation: "i" };
  const fake = () => {
    const state = { status: "PENDING" as "PENDING" | "SENT" | "ACKED" };
    const calls: string[] = [];
    const message = (): ChannelQueueMessage[] =>
      state.status === "ACKED" ? [] : [{ messageId: "m1", delivery: outboxDeliveryReadback({ status: state.status, failureClass: null }), holder, eventId: E1, room: ROOM }];
    const ok: Decision<void> = allow(ReasonCode.OK, undefined);
    const deps: ChannelQueueDeps = {
      messages: message,
      boundActor: () => ctoPub,
      settleInBand: () => allow(ReasonCode.OK, false),
      deliver: () => {
        calls.push("deliver");
        state.status = "SENT";
        return ok;
      },
      complete: () => {
        calls.push("complete");
        state.status = "ACKED";
        return ok;
      },
    };
    return { deps, calls, state };
  };

  it("delivers on emission, once, and does not complete on emission alone", () => {
    const f = fake();
    expect(applyChannelReceipts(f.deps, holder.roleKey, [emitted(E1)]).delivered).toEqual(["m1"]);
    applyChannelReceipts(f.deps, holder.roleKey, [emitted(E1), emitted(E1)]);
    expect(f.calls).toEqual(["deliver"]);
    expect(f.state.status).toBe("SENT");
  });

  it("completes only on the bound CTO's own signed reply in the message's room under the message's event, signed after the channel showed it", () => {
    const good = signedReply(cto, [["h", ROOM], ["e", E1, "", "reply"], ["p", OWNER]]);
    const f = fake();
    expect(applyChannelReceipts(f.deps, holder.roleKey, [emitted(E1), replied(good, E1)]).completed).toEqual(["m1"]);
    expect(f.calls).toEqual(["deliver", "complete"]);

    const refused: [string, ChannelReceipt[]][] = [
      ["signed by the CEO's key", [emitted(E1), replied(signedReply(ceo, [["h", ROOM], ["e", E1, "", "reply"]]), E1)]],
      ["another room", [emitted(E1), replied(signedReply(cto, [["h", "elsewhere"], ["e", E1, "", "reply"]]), E1)]],
      ["another parent", [emitted(E1), replied(signedReply(cto, [["h", ROOM], ["e", E9, "", "reply"]]), E1)]],
      ["no parent tag", [emitted(E1), replied(signedReply(cto, [["h", ROOM]]), E1)]],
      // A lone `root` marker is a top-level post by the relay's marker resolution, the one the channel threads by: no reply.
      ["a lone root marker", [emitted(E1), replied(signedReply(cto, [["h", ROOM], ["e", E1, "", "root"], ["p", OWNER]]), E1)]],
      ["two rooms", [emitted(E1), replied(signedReply(cto, [["h", ROOM], ["h", "elsewhere"], ["e", E1, "", "reply"]]), E1)]],
      ["tampered after signing", [emitted(E1), replied({ ...good, content: "something else" }, E1)]],
      ["a receipt naming another room", [emitted(E1), replied(good, E1, "elsewhere")]],
    ];
    for (const [name, receipts] of refused) {
      const g = fake();
      const out = applyChannelReceipts(g.deps, holder.roleKey, receipts);
      expect(out.completed, name).toEqual([]);
      expect(g.calls.filter((call) => call === "complete"), name).toEqual([]);
    }
  });

  it("completes the message a reply names by its exact id, even when the channel showed it after the reply was signed, or never", () => {
    const good = signedReply(cto, [["h", ROOM], ["e", E1, "", "reply"], ["p", OWNER]]);
    // Shown 80 s after the reply was signed (the CTO read it another way): naming its id is the proof it was answered.
    const shownAfter: ChannelReceipt = { type: "emitted", eventId: E1, room: ROOM, senderPubkey: OWNER, emittedAt: good.created_at + 80 };
    for (const receipts of [[shownAfter, replied(good, E1)], [replied(good, E1)]]) {
      const f = fake();
      expect(applyChannelReceipts(f.deps, holder.roleKey, receipts).completed).toEqual(["m1"]);
      expect(f.calls).toEqual(["deliver", "complete"]);
    }
  });

  it("reads a message's delivery through the shared interpretation: one whose outcome is unknown is neither delivered nor completed", () => {
    const f = fake();
    const held: ChannelQueueDeps = {
      ...f.deps,
      messages: () => [{ messageId: "m1", delivery: outboxDeliveryReadback({ status: "PENDING", failureClass: "unknown_observed" }), holder, eventId: E1, room: ROOM }],
    };
    const own = signedReply(cto, [["h", ROOM], ["e", E1, "", "reply"], ["p", OWNER]]);
    const out = applyChannelReceipts(held, holder.roleKey, [emitted(E1), replied(own, E1)]);
    expect(out).toMatchObject({ delivered: [], completed: [], ignored: 2 });
    expect(f.calls).toEqual([]);
  });

  it("changes nothing for an event that is no queued message, or a room that is not the message's", () => {
    const f = fake();
    const out = applyChannelReceipts(f.deps, holder.roleKey, [emitted("evt-unknown"), emitted(E1, "elsewhere")]);
    expect(out).toEqual({ delivered: [], completed: [], ignored: 2, invalid: 0 });
    expect(f.calls).toEqual([]);
  });
});

describe("a reply completes exactly the message it answers, settled per message", () => {
  const holder = { roleKey: "PRIMARY_CTO:p", bindingGeneration: 1, targetSessionId: "s", sessionIncarnation: "i" };
  it("leaves a reply that names a message not admitted yet unsettled, and completes that message once it is", () => {
    const rows = new Map<string, { eventId: string; status: "PENDING" | "SENT" }>([["mA", { eventId: E1, status: "SENT" }]]);
    const completed: string[] = [];
    const deps: ChannelQueueDeps = {
      messages: () => [...rows].map(([messageId, row]) => ({ messageId, delivery: outboxDeliveryReadback({ status: row.status, failureClass: null }), holder, eventId: row.eventId, room: ROOM })),
      boundActor: () => ctoPub,
      settleInBand: () => allow(ReasonCode.OK, false),
      deliver: (m) => { rows.get(m.messageId)!.status = "SENT"; return allow(ReasonCode.OK, undefined); },
      complete: (m) => { rows.delete(m.messageId); completed.push(m.messageId); return allow(ReasonCode.OK, undefined); },
    };
    const toB = signedReply(cto, [["h", ROOM], ["e", E1, "", "root"], ["e", E9, "", "reply"], ["p", OWNER]]);
    const receipts = [emitted(E1), emitted(E9), replied(toB, E9)];
    const settled = new Set<string>();
    expect(applyChannelReceipts(deps, holder.roleKey, receipts, settled).completed).toEqual([]);
    rows.set("mB", { eventId: E9, status: "PENDING" });
    expect(applyChannelReceipts(deps, holder.roleKey, receipts, settled).completed).toEqual(["mB"]);
    expect(completed).toEqual(["mB"]);
  });
});

describe("a malformed receipt is skipped and does not stop the batch", () => {
  const holder = { roleKey: "PRIMARY_CTO:p", bindingGeneration: 1, targetSessionId: "s", sessionIncarnation: "i" };
  const queue = () => {
    const state = { status: "PENDING" as "PENDING" | "SENT" };
    const deps: ChannelQueueDeps = {
      messages: () => [{ messageId: "m1", delivery: outboxDeliveryReadback({ status: state.status, failureClass: null }), holder, eventId: "evt-1", room: ROOM }],
      boundActor: () => ctoPub,
      settleInBand: () => allow(ReasonCode.OK, false),
      deliver: () => {
        state.status = "SENT";
        return allow(ReasonCode.OK, undefined);
      },
      complete: () => allow(ReasonCode.OK, undefined),
    };
    return deps;
  };

  it("counts what is not a receipt, and applies the receipts after it", () => {
    const broken = [
      { type: "replied", event: {}, room: ROOM, parentEventId: "evt-1", ack: "ACCEPTED", repliedAt: 1 },
      { type: "replied", room: ROOM, parentEventId: "evt-1", ack: "ACCEPTED", repliedAt: 1 },
      { type: "emitted", eventId: 7, room: ROOM, senderPubkey: OWNER, emittedAt: 1 },
      null,
      "text",
    ];
    const out = applyChannelReceipts(queue(), holder.roleKey, [...broken, emitted("evt-1")]);
    expect(out).toMatchObject({ delivered: ["m1"], invalid: 5 });
  });

  it("does not let a receipt whose handling throws take the rest with it", () => {
    const deps = queue();
    let first = true;
    const original = deps.messages;
    deps.messages = (role) => {
      if (first) {
        first = false;
        throw new Error("a row the queue cannot read");
      }
      return original(role);
    };
    const out = applyChannelReceipts(deps, holder.roleKey, [emitted("evt-1"), emitted("evt-1")]);
    expect(out).toMatchObject({ delivered: ["m1"], invalid: 1 });
  });

  it("reports a skipped line once, not on every replay of the file", () => {
    const stateDir = tempDir("acp-channel-skip-");
    mkdirSync(join(stateDir, "buzz-channel"), { recursive: true });
    appendFileSync(channelReceiptPath(stateDir, "p"), `${JSON.stringify({ type: "replied", event: {} })}\n${JSON.stringify(emitted("evt-1"))}\n`);
    const skipped: string[] = [];
    const watcher = watchChannelReceipts(stateDir, () => holder.roleKey, queue(), () => undefined, (project, line) => skipped.push(`${project}:${line}`));
    try {
      watcher.apply();
      watcher.apply();
      expect(skipped).toEqual(["p:1"]);
    } finally {
      watcher.close();
    }
  });
});

describe("over a real admitted message", () => {
  const envelope = (eventId: string, text: string) => {
    const message = { actor: OWNER, conversation: ROOM, eventId, addressedTo: "CTO", mention: ctoPub, text };
    return { ...message, signature: ingressSignature(SECRET, buzzMessageSigningRequest(message)) };
  };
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
      tempDir("acp-channel-queue-"),
      { allowedActors: [OWNER], secret: SECRET },
      { ownerActors: [OWNER], roleConversation },
    );
    const status = (id: string) => harness.cp.db.get<{ status: string }>("SELECT status FROM outbox WHERE message_id = ?", [id])?.status;
    const rows = () => harness.cp.db.all<{ message_id: string; status: string }>("SELECT message_id, status FROM outbox ORDER BY created_at, rowid", []);
    return { harness, roleKey, listener, status, rows, session };
  };

  it("delivers exactly the emitted message, leaves its neighbour pending, and completes only on the CTO's reply", async () => {
    const s = await setup();
    try {
      const [EA, EB] = ["a", "b"].map((c) => c.repeat(64)) as [string, string];
      for (const id of [EA, EB]) {
        expect(JSON.parse((await exchange(s.listener.socketPath, envelope(id, `message ${id.slice(0, 1)}`))).trim())).toMatchObject({ ok: true });
      }
      const [first, second] = s.rows();
      expect([first!.status, second!.status]).toEqual(["PENDING", "PENDING"]);

      const deps = channelQueueDepsFor(s.harness.cp);
      // The channel showed the SECOND message first: only it moves, not the oldest.
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(EB)]).delivered).toEqual([second!.message_id]);
      expect([s.status(first!.message_id), s.status(second!.message_id)]).toEqual(["PENDING", "SENT"]);

      // A reply signed by anyone but the session's bound Buzz actor completes nothing.
      const forged = replied(signedReply(ceo, [["h", ROOM], ["e", EB, "", "reply"]]), EB);
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(EB), forged]).completed).toEqual([]);
      expect(s.status(second!.message_id)).toBe("SENT");

      const own = replied(signedReply(cto, [["h", ROOM], ["e", EB, "", "reply"], ["p", OWNER]]), EB);
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(EB), own]).completed).toEqual([second!.message_id]);
      expect([s.status(first!.message_id), s.status(second!.message_id)]).toEqual(["PENDING", "ACKED"]);

      // Applying everything again is a no-op: the file is replayed whole every time.
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(EB), own])).toMatchObject({ delivered: [], completed: [] });
    } finally {
      await s.listener.close();
    }
  }, 30_000);

  it("a CTO's thread reply completes only the message it answers, never an earlier one in the thread, and still completes it when it is admitted late", async () => {
    const s = await setup();
    try {
      const [A, B] = ["a", "b"].map((c) => c.repeat(64)) as [string, string];
      const retain = (id: string, tags: string[][]) =>
        s.harness.cp.db.run("INSERT OR IGNORE INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [id, JSON.stringify({ id, tags, created_at: 1_699_999_000 })]);
      expect(JSON.parse((await exchange(s.listener.socketPath, envelope(A, "message a"))).trim())).toMatchObject({ ok: true });
      retain(A, [["h", ROOM]]);
      const deps = channelQueueDepsFor(s.harness.cp);
      // What `buzz messages send --reply-to <B>` posts in A's thread: the root and the parent, no acp-kind. B is not admitted yet.
      const cli = signedReply(cto, [["h", ROOM], ["e", A, "", "root"], ["e", B, "", "reply"], ["p", OWNER]]);
      const receipts = [emitted(A), emitted(B), replied(cli, B)];
      const settled = new Set<string>();
      expect(applyChannelReceipts(deps, s.roleKey, receipts, settled).completed).toEqual([]);
      expect(s.rows().map((row) => row.status)).toEqual(["SENT"]);
      // B is admitted after the receipts were first read: the reply was not settled without it, so it completes B now.
      expect(JSON.parse((await exchange(s.listener.socketPath, envelope(B, "message b"))).trim())).toMatchObject({ ok: true });
      retain(B, [["h", ROOM], ["e", A, "", "root"], ["e", A, "", "reply"]]);
      expect(applyChannelReceipts(deps, s.roleKey, receipts, settled).completed).toHaveLength(1);
      expect(s.rows().map((row) => row.status)).toEqual(["SENT", "ACKED"]);
    } finally {
      await s.listener.close();
    }
  }, 30_000);

  it("#1441: a delivery receipt marks the row SENT, and the CTO's threaded reply from any client settles it with its turn", async () => {
    const s = await setup();
    try {
      const E = "c".repeat(64);
      expect(JSON.parse((await exchange(s.listener.socketPath, envelope(E, "message c"))).trim())).toMatchObject({ ok: true });
      const [row] = s.rows();
      const turn = () => JSON.parse(s.harness.cp.db.get<{ turn_claim_json: string }>(
        "SELECT turn_claim_json FROM inbound_messages WHERE json_extract(turn_claim_json, '$.turnRequestId') = ?", [row!.message_id])!.turn_claim_json) as { noReplyAt?: unknown };
      const deps = channelQueueDepsFor(s.harness.cp);
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(E)]).delivered).toEqual([row!.message_id]);
      expect(s.harness.cp.db.get<{ status: string; sent_at: string | null }>("SELECT status, sent_at FROM outbox WHERE message_id = ?", [row!.message_id])).toEqual({ status: "SENT", sent_at: expect.any(String) });
      expect(turn().noReplyAt).toBeUndefined();
      // What `buzz messages send --reply-to` posts, seen by the channel on the relay: no reply tool involved.
      const cli = replied(signedReply(cto, [["h", ROOM], ["e", E, "", "reply"], ["p", OWNER]]), E);
      expect(applyChannelReceipts(deps, s.roleKey, [emitted(E), cli]).completed).toEqual([row!.message_id]);
      expect(s.status(row!.message_id)).toBe("ACKED");
      expect(turn().noReplyAt).toEqual(expect.any(String));
    } finally {
      await s.listener.close();
    }
  }, 30_000);

  it("applies a receipt appended to the state directory without being asked", async () => {
    const s = await setup();
    const stateDir = tempDir("acp-channel-state-");
    mkdirSync(join(stateDir, "buzz-channel"), { recursive: true });
    const watcher = watchChannelReceipts(stateDir, () => s.roleKey, channelQueueDepsFor(s.harness.cp));
    try {
      await exchange(s.listener.socketPath, envelope("evt-w", "watched"));
      const [row] = s.rows();
      expect(row!.status).toBe("PENDING");
      appendFileSync(channelReceiptPath(stateDir, "p"), `${JSON.stringify(emitted("evt-w"))}\n`);
      const deadline = Date.now() + 5_000;
      while (s.status(row!.message_id) !== "SENT" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(s.status(row!.message_id)).toBe("SENT");
    } finally {
      watcher.close();
      await s.listener.close();
    }
  }, 30_000);

  it("names, as an ERROR, messages a CTO with no live channel process has left PENDING or SENT for more than 10 minutes", async () => {
    const s = await setup();
    const projectId = s.roleKey.split(":")[1]!;
    const CLAUDE = ["claude", "--resume", "11111111-1111-4111-8111-111111111111", "--dangerously-load-development-channels", "server:acp-buzz-channel"];
    const server = (project: string) => ["/rt/bin/node", "/rt/dist/cli/buzz-channel.js", "--project-id", project, "--room", ROOM];
    /** One claude process in the project's checkout, and the children it has (a pid and argv each, parented on 91_001 unless said). */
    const processes = (argv: string[], children: { pid: number; ppid?: number; argv: string[] }[] = []): CtoProcessReader => {
      const uid = process.getuid?.() ?? 0;
      const rows = [
        { pid: process.pid, ppid: 1, uid, startedAt: "s", command: "node vitest" },
        { pid: 91_001, ppid: 1, uid, startedAt: "s", command: argv.join(" ") },
        ...children.map((child) => ({ pid: child.pid, ppid: child.ppid ?? 91_001, uid, startedAt: "s", command: child.argv.join(" ") })),
      ];
      return {
        table: async () => rows,
        argv: (pid) => (pid === 91_001 ? argv : children.find((child) => child.pid === pid)?.argv ?? ["node", "vitest"]),
        cwds: async (pids) => new Map(pids.includes(91_001) ? [[91_001, realpathSync(s.harness.repoPath)]] : []),
        tmuxPanes: async () => new Map(),
        alive: (pid) => rows.some((row) => row.pid === pid),
        startToken: () => null,
      };
    };
    const missed = async () => (await s.harness.cp.doctor.run("system")).findings.filter((f) => f.code === "BUZZ_CHANNEL_MESSAGES_PENDING" && f.severity === "ERROR");
    try {
      for (const id of ["evt-m1", "evt-m2"]) await exchange(s.listener.socketPath, envelope(id, `message ${id}`));
      applyChannelReceipts(channelQueueDepsFor(s.harness.cp), s.roleKey, [emitted("evt-m1")]);
      // The role's conversation, as a claim records it: only it (or the bound pid) makes a process this CTO's, not the folder.
      const actor = s.harness.cp.db.get<{ actor_id: string }>("SELECT actor_id FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [s.roleKey])!.actor_id;
      s.harness.cp.db.run("INSERT OR IGNORE INTO executor_kinds (executor_kind) VALUES ('claude-cli')");
      s.harness.cp.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
        VALUES ('tb-cto', ?, 'claude-cli', '11111111-1111-4111-8111-111111111111', 'digest-cto', ?)`, [actor, s.harness.clock.nowIso()]);
      s.harness.cp.doctor.useCtoProcessReader(processes(["claude", "--resume", "11111111-1111-4111-8111-111111111111"]));
      expect(await missed()).toEqual([]);
      s.harness.clock.advance(BUZZ_CHANNEL_MISSED_AFTER_MS + 1_000);
      const [finding] = await missed();
      expect(finding).toMatchObject({
        blocking: false,
        observedEvidence: { condition: "NO_LIVE_CHANNEL_PROCESS", roleKey: s.roleKey, count: 2, pending: 1, sent: 1 },
        recommendedAction: expect.stringContaining("messages for this CTO are being missed"),
      });
      // An argv that names the channel is not a running channel server, nor is another project's server, nor one under another parent.
      s.harness.cp.doctor.useCtoProcessReader(processes(CLAUDE));
      expect(await missed()).toHaveLength(1);
      s.harness.cp.doctor.useCtoProcessReader(processes(CLAUDE, [{ pid: 91_002, argv: server("another-project") }, { pid: 91_003, ppid: 1, argv: server(projectId) }]));
      expect(await missed()).toHaveLength(1);
      // The CTO's own live buzz-channel server child, for this project: it is not missing them.
      s.harness.cp.doctor.useCtoProcessReader(processes(CLAUDE, [{ pid: 91_002, argv: server(projectId) }]));
      expect(await missed()).toEqual([]);
    } finally {
      await s.listener.close();
    }
  }, 30_000);

  it("names a message no channel delivered, and does not name one that was", async () => {
    const s = await setup();
    try {
      await exchange(s.listener.socketPath, envelope("evt-d", "waiting"));
      const quiet = await s.harness.cp.doctor.run("system");
      expect(quiet.findings.find((f) => f.code === "BUZZ_CHANNEL_MESSAGES_PENDING")).toBeUndefined();

      s.harness.clock.advance(BUZZ_CHANNEL_PENDING_AFTER_MS + 1_000);
      const report = await s.harness.cp.doctor.run("system");
      const finding = report.findings.find((f) => f.code === "BUZZ_CHANNEL_MESSAGES_PENDING");
      expect(finding).toMatchObject({ severity: "WARN", blocking: false, observedEvidence: { count: 1, roleKeys: [s.roleKey] } });

      applyChannelReceipts(channelQueueDepsFor(s.harness.cp), s.roleKey, [emitted("evt-d")]);
      const after = await s.harness.cp.doctor.run("system");
      expect(after.findings.find((f) => f.code === "BUZZ_CHANNEL_MESSAGES_PENDING")).toBeUndefined();
    } finally {
      await s.listener.close();
    }
  }, 30_000);
});

describe("a flow-engine step its CTO never read", () => {
  it("is named, as a warning, once it has waited ten minutes PENDING with no attempt, and not before", async () => {
    const h = makeHarness();
    try {
      h.cp.projects.register({ projectId: "demo", name: "Demo" });
      const { sessionId } = h.cp.sessions.create({ provider: "claude", model: "claude-cli" });
      expect(h.cp.sessions.transition(sessionId, SessionLifecycle.READY).allowed).toBe(true);
      expect(h.cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "demo", sessionId }).allowed).toBe(true);
      expect(h.cp.work.add({ projectId: "demo", title: "Repair login", request: "Fix login" }).allowed).toBe(true);
      h.cp.stepDelivery.deliverOpenSteps();
      const step = h.cp.db.get<{ message_id: string }>("SELECT message_id FROM outbox WHERE kind = 'WORK_STEP' AND status = 'PENDING'")!;
      const unseen = async () => (await h.cp.doctor.run("system")).findings.find((f) => f.code === "IN_BAND_MESSAGES_UNSEEN");

      h.clock.advance(9 * 60_000);
      expect(await unseen()).toBeUndefined();
      h.clock.advance(2 * 60_000);
      const finding = await unseen();
      expect(finding).toMatchObject({ severity: "WARN", blocking: false, observedEvidence: { count: 1, roleKeys: [roleKeyFor(Role.PRIMARY_CTO, { projectId: "demo" })] } });
      expect(JSON.stringify(finding)).toContain(step.message_id);
    } finally {
      h.cp.close();
    }
  });
});
