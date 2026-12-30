import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { BuzzAdapter, BuzzCliTransport, InMemoryBuzzTransport, type BuzzCliMessage, type BuzzSendReceipt, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { enqueueCeoNotice } from "../../src/ceo/ceo-incident-notices.ts";
import { watchdogStallFindings } from "../../src/doctor/watchdog.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeCore, seedRun } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A notice to the CEO arrives once: never held for ever by a state the update or a change of CEO left behind, and never
 * posted a second time on a read of the room that proves nothing, or after the relay stored it.
 */

const setup = (recipient = "ceo-key") => {
  const h = makeHarness();
  const session = bindCeo(h);
  h.cp.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = ? WHERE session_id = ?`, [recipient, session]);
  return h;
};

const notice = (h: Harness, key = "one"): string => {
  const queued = enqueueCeoNotice(h.cp.outbox, h.cp.bindings.active(roleKeyFor(Role.CEO))!, { idempotencyKey: key, runId: null,
    payload: { notification: "CRITICAL_SYSTEM_FAILURE", key } });
  if (!queued.allowed) throw new Error(queued.message);
  return queued.value.messageId;
};

const statusOf = (h: Harness, id: string): string | undefined =>
  h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [id])?.status;

describe("a CEO notice is not held for ever", () => {
  // What the send checks removed by #1647 left on a row: attempts, no retry, and a class nothing re-arms on a steady route.
  const OLD_HOLDS = [
    ["repairable", "BUZZ_SIGNER_NOT_REGISTERED"],
    ["repairable", "BUZZ_SIGNER_MEMBERSHIP_UNVERIFIED"],
    ["repairable", "BUZZ_LOCAL_SEND_POLICY_REFUSED"],
    ["repairable", "BUZZ_SEND_POLICY_BINDING_UNVERIFIED"],
    ["contract", null],
  ] as const;

  for (const [failureClass, reasonCode] of OLD_HOLDS) {
    it(`held before the update (${reasonCode ?? failureClass}), it is sent on the next pass`, async () => {
      const h = setup();
      try {
        const id = notice(h);
        h.cp.db.run(`UPDATE outbox SET attempts = 1, failure_class = ?, retry_eligible = 0, next_attempt_at = NULL, reason_code = ?
          WHERE message_id = ?`, [failureClass, reasonCode, id]);
        expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([id]);
        expect(h.buzz.sent).toHaveLength(1);
        expect(statusOf(h, id)).toBe("ACKED");
      } finally { h.cp.close(); }
    });
  }

  it("refused for the former CEO, it goes to the new one", async () => {
    const h = setup();
    try {
      const id = notice(h);
      const send = h.buzz.send.bind(h.buzz);
      h.buzz.send = async () => {
        throw new Error('buzz send failed: {"error":"mention_policy","message":"signer not registered for channel"}');
      };
      expect((await h.buzzAdapter.deliverPending()).failed).toEqual([id]);
      h.buzz.send = send;
      expect(h.cp.bindings.revoke(roleKeyFor(Role.CEO), "handover").allowed).toBe(true);
      h.cp.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = 'next-ceo-key' WHERE session_id = ?`, [bindCeo(h)]);
      h.clock.advance(60 * 60_000);
      expect((await h.buzzAdapter.deliverPending()).delivered).toEqual([id]);
      expect(h.buzz.sent.map((one) => one.recipients)).toEqual([["next-ceo-key"]]);
    } finally { h.cp.close(); }
  });
});

describe("a CEO notice whose send timed out is not sent again on a read that proves nothing", () => {
  /** A relay that takes every post and never answers the send; what it shows on a read is the test's. */
  const timingOut = (h: Harness, posts: BuzzCliMessage[], signer: string, read: () => unknown): BuzzTransport => ({
    available: async () => true,
    openChannel: async () => "ceo-room",
    signer: () => signer,
    send: async (room: string, content: string): Promise<BuzzSendReceipt> => {
      posts.push({ id: String(posts.length + 1).padStart(64, "0"), kind: 9, pubkey: signer, content,
        created_at: Math.floor(Date.parse(h.clock.nowIso()) / 1000), tags: [["h", room], ["p", "ceo-key"]] });
      throw new Error("buzz send timed out after 60000ms");
    },
    readBack: async () => read() as BuzzCliMessage[],
  });
  const adapterOver = (h: Harness, transport: BuzzTransport): BuzzAdapter =>
    new BuzzAdapter(h.cp.db, h.cp.clock, h.cp.audit, h.cp.sessions, h.cp.bindings, h.cp.outbox, transport);

  it("a read with an entry that is not a post", async () => {
    const h = setup();
    try {
      const id = notice(h);
      const posts: BuzzCliMessage[] = [];
      await adapterOver(h, timingOut(h, posts, "a".repeat(64), () => [])).deliverPending();
      h.clock.advance(3 * 60_000);
      const restarted = adapterOver(h, timingOut(h, posts, "a".repeat(64), () => [null]));
      await restarted.deliverPending();
      await restarted.deliverPending();
      expect(posts).toHaveLength(1);
      expect(statusOf(h, id)).toBe("PENDING");
    } finally { h.cp.close(); }
  });

  it("a restart with another signing key: the post of the former key settles it", async () => {
    const h = setup();
    try {
      const id = notice(h);
      const posts: BuzzCliMessage[] = [];
      await adapterOver(h, timingOut(h, posts, "a".repeat(64), () => [])).deliverPending();
      h.clock.advance(3 * 60_000);
      const restarted = adapterOver(h, timingOut(h, posts, "b".repeat(64), () => posts));
      await restarted.deliverPending();
      await restarted.deliverPending();
      expect(posts).toHaveLength(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });

  it("a restart with another signing key whose read shows nothing: it waits, never sends again", async () => {
    const h = setup();
    try {
      const id = notice(h);
      const posts: BuzzCliMessage[] = [];
      await adapterOver(h, timingOut(h, posts, "a".repeat(64), () => [])).deliverPending();
      h.clock.advance(3 * 60_000);
      const restarted = adapterOver(h, timingOut(h, posts, "b".repeat(64), () => []));
      await restarted.deliverPending();
      await restarted.deliverPending();
      expect(posts).toHaveLength(1);
      expect(statusOf(h, id)).toBe("PENDING");
    } finally { h.cp.close(); }
  });
});

describe("a CEO notice the relay stored without resolving its recipient", () => {
  it("counts as sent: posted once, and what is wrong with the recipient is said once", async () => {
    const h = setup();
    try {
      const id = notice(h);
      // The real CLI transport over a fake `buzz`: the relay stores the post and resolves no mention.
      const binary = join(h.root, "buzz");
      writeFileSync(binary, [
        "#!/bin/sh",
        'if [ "$2" = send ]; then',
        "  cat >/dev/null",
        '  echo stored >> "$0.log"',
        `  echo '{"event_id":"event-1","mention_pubkeys":[]}'`,
        "else",
        "  echo '[]'",
        "fi",
        "",
      ].join("\n"));
      chmodSync(binary, 0o700);
      const adapter = new BuzzAdapter(h.cp.db, h.cp.clock, h.cp.audit, h.cp.sessions, h.cp.bindings, h.cp.outbox, new BuzzCliTransport(binary));
      await adapter.deliverPending();
      h.clock.advance(60 * 60_000);
      await adapter.deliverPending();
      expect(existsSync(`${binary}.log`) ? readFileSync(`${binary}.log`, "utf8").trim().split("\n") : []).toEqual(["stored"]);
      expect(statusOf(h, id)).toBe("ACKED");
      const said = h.cp.audit.byKind("BUZZ_MENTION_NOT_RESOLVED");
      expect(said).toHaveLength(1);
      expect(said[0]!.evidence).toMatchObject({ messageId: id, unresolved: ["ceo-key"], eventId: "event-1" });
    } finally { h.cp.close(); }
  });
});

describe("an instruction to a CTO the relay stored without resolving its recipient", () => {
  it("is not counted as sent: the CTO was never told, so it stays pending and the watchdog reports it", async () => {
    const { db, clock, audit, sessions, bindings, outbox } = makeCore();
    try {
      const run = seedRun({ db, clock, repoPath: process.cwd() });
      db.run(`UPDATE sessions SET buzz_address = 'room', buzz_actor_id = 'cto-key' WHERE session_id = ?`, [run.sessionId]);
      const queued = outbox.enqueue({ idempotencyKey: "dispatch", roleKey: run.roleKey, bindingGeneration: run.generation,
        targetSessionId: run.sessionId, runId: run.runId, kind: MessageKind.RUN_DISPATCH, payload: { runId: run.runId } });
      if (!queued.allowed) throw new Error(queued.message);
      const relay = new InMemoryBuzzTransport();
      relay.setUnresolvable(["cto-key"]);
      await new BuzzAdapter(db, clock, audit, sessions, bindings, outbox, relay).deliverPending();
      expect(db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [queued.value.messageId])?.status).toBe("PENDING");
      clock.advance(11 * 60_000);
      expect(watchdogStallFindings(db, clock.nowIso(), "system", null).map((finding) => finding.scope))
        .toContain(`outbox:${queued.value.messageId}`);
    } finally { db.close(); }
  });
});
