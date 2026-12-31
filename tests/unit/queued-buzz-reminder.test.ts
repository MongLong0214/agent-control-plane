import { rmSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import { stillRedelivered, windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { generateSecretKey } from "nostr-tools/pure";
import { BuzzChannelRelay, nativeChannelScheduler, shownToIncarnation } from "../../src/buzz/buzz-channel.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { currentHolder } from "../../src/flow/step-delivery.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, MINUTE, value } from "../helpers/flow-world.ts";

const home = await vi.hoisted(async () => {
  const { createPrivateDirectory } = await import("../helpers/live-state-root.ts");
  return process.env["HOME"] = createPrivateDirectory(process.cwd() + "/.home-" + crypto.randomUUID());
});
afterAll(() => rmSync(home, { recursive: true, force: true }));
afterAll(cleanupTempDirs);

it.each(["idle", "reply", "running", "handover", "restart"])("shows only the reminder still owed after %s", async (change) => {
  const w = await flowWorld();
  const roleKey = "PRIMARY_CTO:p1";
  const bindChannel = () => w.db.run(`INSERT INTO actor_target_bindings
    (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
    SELECT assignment_id, actor_id, 'claude-cli', assignment_id, assignment_id, created_at
    FROM assignments WHERE role_key = ? AND status = 'ACTIVE'`, [roleKey]);
  bindChannel();
  const event = { id: "a".repeat(64), created_at: w.clock.now().getTime() / 1000, content: "check the release",
    kind: 9, tags: [["h", "room"]], pubkey: "owner", sig: "s" };
  w.db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [event.id, JSON.stringify(event)]);
  const nonce = buzzMessageNonce(event.id, roleKey);
  const guard = new IngressGuard(w.db, w.clock, w.core.audit, { buzz: { allowedActors: ["owner"] } });
  value(guard.admit({ channel: "buzz", actor: "owner", conversation: "room", nonce,
    payload: { type: "BUZZ_MESSAGE", sourceEventId: event.id, conversation: "room" } }));
  const holder = currentHolder(w.db, roleKey)!;
  const { messageId } = value(w.core.outbox.enqueue({
    idempotencyKey: nonce, roleKey, bindingGeneration: holder.generation, targetSessionId: holder.sessionId,
    runId: null, kind: MessageKind.OWNER_MESSAGE,
    payload: { sourceChannel: "buzz", sourceNonce: nonce, sourcePayloadDigest: "sha256:p" },
  }));
  value(guard.claimTurn("buzz", nonce, { turnRequestId: messageId, sessionDigest: "s", promptDigest: "p", bindingDigest: "b" }));
  w.db.run("UPDATE outbox SET status='SENT', sent_at=? WHERE message_id=?", [w.clock.nowIso(), messageId]);
  const emitted = new Set([shownToIncarnation(messageId, w.core.sessions.get(holder.sessionId)!.incarnation)]);
  w.activity.set(roleKey, "idle");
  w.clock.advance(11 * MINUTE);
  if (change === "restart") {
    const { sessionId } = w.core.sessions.create({ provider: "claude", model: "claude-test" });
    value(w.core.sessions.transition(sessionId, SessionLifecycle.READY, "restart"));
    value(w.core.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId, conversation: "SURVIVED", reason: "restart" }));
  } else {
    w.stall.pass();
    if (change === "reply") value(guard.resolveTurn("buzz", nonce));
    if (change === "running") w.activity.set(roleKey, "running");
    if (change === "handover") {
      w.replace(Role.PRIMARY_CTO, "p1");
      bindChannel();
    }
  }
  w.delivery.deliverOpenSteps();
  w.stall.pass();
  const seen = new Set<string>();
  const asks: string[] = [];
  const relay = new BuzzChannelRelay({
    projectId: "p1", rooms: ["room"], relayUrl: "wss://relay.invalid", secretKey: generateSecretKey(),
    emitted: () => emitted,
    backlog: () => windowBacklog(w.db, "p1"), redeliverable: id => stillRedelivered(w.db, id),
    scheduler: { ...nativeChannelScheduler, nowSeconds: () => w.clock.now().getTime() / 1000, setTimeout: fn => queueMicrotask(fn) },
    transcriptCount: id => Number(seen.has(id)),
    onNotification: async ({ meta, content }) => {
      seen.add(meta.message_id!);
      if (meta.kind !== "CHANNEL_CHECK") asks.push(content);
    },
  });
  await relay.drain();
  relay.close();
  expect(asks, asks.join("\n")).toHaveLength(change === "idle" || change === "restart" ? 1 : 0);
});
