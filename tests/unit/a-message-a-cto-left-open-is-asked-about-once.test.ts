import { afterAll, describe, expect, it } from "vitest";

import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { currentHolder } from "../../src/flow/step-delivery.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { MINUTE, flowWorld, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * A CTO shown an owner's or CEO's Buzz message that neither replied nor acknowledged leaves its turn open for good, and the
 * doctor reads TURN_OUTCOME_UNKNOWN. Ten minutes after it was shown, with that CTO's turn ended, the stall pass tells that CTO
 * once which message it is and how to close it. It closes nothing itself and does not send the message again; not while the
 * turn still runs, not for a closed message, and not for a holder that is gone.
 */

const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
const ROOM = "buzz-room-p1";
const CEO_ACTOR = "npub-ceo";
const LEFT_OPEN = "buzz-left-open:";

/** A CEO's Buzz message admitted for p1's CTO, its turn claimed, shown to the CTO's session now: its id and nonce. */
const shown = (w: FlowWorld, content: string, n = 1): { messageId: string; nonce: string; eventId: string } => {
  const eventId = n.toString(16).padStart(64, "a");
  const nonce = buzzMessageNonce(eventId, CTO);
  const guard = new IngressGuard(w.db, w.clock, w.core.audit, { buzz: { allowedActors: [CEO_ACTOR] } });
  w.db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [
    eventId, JSON.stringify({ id: eventId, pubkey: CEO_ACTOR, created_at: Math.floor(w.clock.now().getTime() / 1000), kind: 9, tags: [["h", ROOM]], content, sig: "s" }),
  ]);
  const admitted = guard.admit({
    channel: "buzz", actor: CEO_ACTOR, conversation: ROOM, nonce,
    payload: { type: "BUZZ_MESSAGE", conversation: ROOM, addressedTo: CTO, mention: null, sourceEventId: eventId, sourceEventDigest: "sha256:d", recipientRoleKey: CTO },
  });
  expect(admitted.allowed).toBe(true);
  const holder = currentHolder(w.db, CTO)!;
  const queued = w.core.outbox.enqueue({
    idempotencyKey: `peer:${nonce}`, roleKey: CTO, bindingGeneration: holder.generation, targetSessionId: holder.sessionId, runId: null,
    kind: MessageKind.PEER_MESSAGE, payload: { sourceChannel: "buzz", sourceNonce: nonce, sourcePayloadDigest: "sha256:p" },
  });
  if (!queued.allowed) throw new Error(queued.message);
  const messageId = queued.value.messageId;
  expect(guard.claimTurn("buzz", nonce, { turnRequestId: messageId, sessionDigest: "s", promptDigest: "p", bindingDigest: "b" }).allowed).toBe(true);
  w.db.run("UPDATE outbox SET status = 'SENT', sent_at = ? WHERE message_id = ?", [w.clock.nowIso(), messageId]);
  return { messageId, nonce, eventId };
};

const claim = (w: FlowWorld, nonce: string) =>
  JSON.parse(w.db.get<{ turn_claim_json: string }>("SELECT turn_claim_json FROM inbound_messages WHERE channel = 'buzz' AND nonce = ?", [nonce])!.turn_claim_json) as Record<string, unknown>;

describe("a message a CTO was shown and left open", () => {
  it("is asked about once, to that CTO, ten minutes after it was shown and only once its turn ended, and stays open", async () => {
    const w = await flowWorld();
    const words = `${"배포 전에 로그를 확인해 주세요. ".repeat(12)}끝에만 있는 문장`;
    const { messageId, nonce, eventId } = shown(w, words);
    w.activity.set(CTO, "idle");
    w.clock.advance(9 * MINUTE);
    w.stall.pass();
    expect(w.rows(LEFT_OPEN)).toEqual([]);

    w.clock.advance(MINUTE);
    w.activity.set(CTO, "running");
    w.stall.pass();
    w.clock.advance(3 * 60 * MINUTE);
    w.stall.pass();
    expect(w.rows(LEFT_OPEN)).toEqual([]);

    w.activity.set(CTO, "idle");
    w.stall.pass();
    const [notice, ...more] = w.rows(LEFT_OPEN);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ kind: MessageKind.CTO_NOTICE, status: "PENDING", target_session_id: currentHolder(w.db, CTO)!.sessionId });
    const text = notice!.payload.text;
    const folded = words.replace(/\s+/gu, " ").trim();
    expect(text).toContain(folded.slice(0, 200));
    expect(text).not.toContain("끝에만 있는 문장");
    for (const part of ["CEO", ROOM, eventId, "reply", "acknowledge"]) expect(text).toContain(part);
    expect(text).toMatch(/[가-힣]/u);

    // Once, also across a restart; the message is neither closed nor sent again.
    w.clock.advance(60 * MINUTE);
    w.stall.pass();
    w.make().stall.pass();
    expect(w.rows(LEFT_OPEN)).toHaveLength(1);
    expect(claim(w, nonce)).not.toHaveProperty("settledAt");
    expect(claim(w, nonce)).not.toHaveProperty("noReplyAt");
    expect(w.db.get<{ status: string }>("SELECT status FROM outbox WHERE message_id = ?", [messageId])!.status).toBe("SENT");
    expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'PEER_MESSAGE'")!.n).toBe(1);
  });

  it("is not asked about once it is answered, nor when the holder that was shown it is gone", async () => {
    const w = await flowWorld();
    const answered = shown(w, "답해 주세요", 1);
    const left = shown(w, "이것도 봐 주세요", 2);
    new IngressGuard(w.db, w.clock, w.core.audit, { buzz: { allowedActors: [CEO_ACTOR] } }).resolveTurn("buzz", answered.nonce);
    expect(claim(w, answered.nonce)).toHaveProperty("repliedAt");
    w.clock.advance(MINUTE);
    w.replace(Role.PRIMARY_CTO, "p1");
    // The open one is the successor's now, shown before it held the role: the handover tells it, not this.
    expect(w.db.get<{ status: string; target_session_id: string }>("SELECT status, target_session_id FROM outbox WHERE message_id = ?", [left.messageId]))
      .toEqual({ status: "SENT", target_session_id: currentHolder(w.db, CTO)!.sessionId });
    w.activity.set(CTO, "idle");
    w.clock.advance(30 * MINUTE);
    w.stall.pass();
    expect(w.rows(LEFT_OPEN)).toEqual([]);
  });
});
