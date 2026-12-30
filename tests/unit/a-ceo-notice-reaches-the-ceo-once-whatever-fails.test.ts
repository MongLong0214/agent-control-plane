import { afterAll, describe, expect, it } from "vitest";

import { BuzzAdapter, type BuzzCliMessage, type BuzzSendReceipt, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { deliverIncident, enqueueCeoNotice, IncidentClass, type Incident } from "../../src/ceo/ceo-incident-notices.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import type { HostProjectProvisioner } from "../../src/runtime/host-project-provisioner.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * How a CEO notice reaches the CEO: sent to the CEO's room and judged by the relay's answer to that one send. Of 372 notices
 * on record, 189 were rejected and 63 expired, most never attempted: a send policy check, a recorded membership failure
 * that held every later notice, a delivery timer that backed off on one failure, and a send of unknown outcome nothing ever
 * settled. Each case below is one of those.
 */

const CEO_ROOM = "ceo-room";
const CEO_KEY = "ceo-key";
const SIGNER = "a".repeat(64);
const SIGNER_REFUSAL = 'buzz send failed: {"error":"mention_policy","message":"signer not registered for channel"}';

/** A relay with one room: what it holds is what the CEO can read. */
class FakeRelay implements BuzzTransport {
  readonly posts: BuzzCliMessage[] = [];
  down = false;
  /** Message ids the relay refuses outright. */
  readonly poison = new Set<string>();
  /** Refuse every send with this error. */
  refuseWith: string | null = null;
  /** The relay takes the post, and the daemon dies before it hears back. */
  crashAfterAccept = false;
  /** The send times out; with `lands`, the relay took it anyway. */
  timeout: { lands: boolean } | null = null;
  #next = 0;
  constructor(private readonly now: () => number) {}

  async openChannel(): Promise<string> {
    return CEO_ROOM;
  }
  async available(): Promise<boolean> {
    return !this.down;
  }
  signer(): string {
    return SIGNER;
  }
  async send(channel: string, content: string, recipients: readonly string[]): Promise<BuzzSendReceipt> {
    if (this.down) throw new Error("connect ECONNREFUSED 127.0.0.1:443");
    if (this.refuseWith) throw new Error(this.refuseWith);
    const id = /messageId="([^"]+)"/.exec(content)?.[1] ?? "";
    if (this.poison.has(id)) throw new Error('buzz send failed: {"error":"invalid_content","message":"refused"}');
    const post: BuzzCliMessage = {
      id: `event-${(this.#next += 1)}`, pubkey: SIGNER, created_at: this.now(), kind: 9,
      tags: [["h", channel], ...recipients.map((recipient) => ["p", recipient])], content,
    };
    if (this.timeout) {
      if (this.timeout.lands) this.posts.push(post);
      throw new Error("buzz send timed out after 60000ms");
    }
    this.posts.push(post);
    if (this.crashAfterAccept) return new Promise<BuzzSendReceipt>(() => undefined);
    return { eventId: post.id, mentionPubkeys: [...recipients] };
  }
  async readBack(channel: string, limit: number, window?: { since: number; before: number }): Promise<BuzzCliMessage[]> {
    return this.posts
      .filter((post) => post.tags.some((tag) => tag[0] === "h" && tag[1] === channel))
      .filter((post) => window === undefined || (post.created_at >= window.since && post.created_at <= window.before))
      .slice(-limit);
  }
  /** How many posts carry this message. */
  copies(messageId: string): number {
    return this.posts.filter((post) => post.content.includes(`messageId="${messageId}"`)).length;
  }
}

const setup = () => {
  const h = makeHarness();
  const ceoSession = bindCeo(h);
  h.cp.db.run(`UPDATE sessions SET buzz_address = ?, buzz_actor_id = ? WHERE session_id = ?`, [CEO_ROOM, CEO_KEY, ceoSession]);
  const relay = new FakeRelay(() => Math.floor(Date.parse(h.clock.nowIso()) / 1000));
  const host = { calls: 0, invoke: async () => { host.calls += 1; return {}; } };
  const adapter = (): BuzzAdapter => new BuzzAdapter(h.cp.db, h.cp.clock, h.cp.audit, h.cp.sessions, h.cp.bindings, h.cp.outbox, relay,
    host as unknown as HostProjectProvisioner);
  return { h, relay, host, adapter };
};

const notice = (h: Harness, n: number): string => {
  const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
  const queued = enqueueCeoNotice(h.cp.outbox, ceo, { idempotencyKey: `test-notice-${n}`, runId: null,
    payload: { notification: "CRITICAL_SYSTEM_FAILURE", n } });
  if (!queued.allowed) throw new Error(queued.message);
  return queued.value.messageId;
};

const statusOf = (h: Harness, messageId: string): string | undefined =>
  h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [messageId])?.status;

describe("a CEO notice is judged by the relay's answer to its own send", () => {
  it("is sent with no send policy and no membership read first", async () => {
    const { h, relay, adapter } = setup();
    try {
      const id = notice(h, 1);
      const { delivered } = await adapter().deliverPending();
      expect(delivered).toEqual([id]);
      expect(relay.copies(id)).toBe(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });

  it("is not held by an earlier recorded membership failure", async () => {
    const { h, relay, adapter } = setup();
    try {
      // What used to hold every later notice: one failed membership step on record.
      h.cp.audit.record({ kind: "CEO_BUZZ_SIGNER_ENSURE", evidence: { state: "FAILED" } });
      const id = notice(h, 1);
      await adapter().deliverPending();
      expect(relay.copies(id)).toBe(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });

  it("refused for a missing membership, pauses alone and goes once the relay takes it", async () => {
    const { h, relay, host, adapter } = setup();
    try {
      const sender = adapter();
      relay.refuseWith = SIGNER_REFUSAL;
      const refused = notice(h, 1);
      await sender.deliverPending();
      expect(relay.copies(refused)).toBe(0);
      // The host adds the signer only to a CEO route it can name (an attested Hermes target); this fixture has none, and the
      // notice is not held for it.
      expect(host.calls).toBe(0);
      const row = h.cp.db.get<{ status: string; retry_eligible: number; next_attempt_at: string | null }>(
        `SELECT status, retry_eligible, next_attempt_at FROM outbox WHERE message_id = ?`, [refused]);
      expect(row).toMatchObject({ status: "PENDING", retry_eligible: 1 });
      expect(row?.next_attempt_at).not.toBeNull();

      relay.refuseWith = null;
      const later = notice(h, 2);
      await sender.deliverPending();
      expect(relay.copies(later)).toBe(1);
      h.clock.advance(60_000);
      await sender.deliverPending();
      expect(relay.copies(refused)).toBe(1);
      expect([statusOf(h, refused), statusOf(h, later)]).toEqual(["ACKED", "ACKED"]);
    } finally { h.cp.close(); }
  });

  it("a poison notice between ten others holds back none of them", async () => {
    const { h, relay, adapter } = setup();
    try {
      const ids = Array.from({ length: 11 }, (_, n) => notice(h, n));
      relay.poison.add(ids[5]!);
      const { delivered } = await adapter().deliverPending();
      expect(delivered).toHaveLength(10);
      for (const id of ids) expect(relay.copies(id)).toBe(id === ids[5] ? 0 : 1);
      expect(statusOf(h, ids[5]!)).toBe("PENDING");
    } finally { h.cp.close(); }
  });

  it("a relay down for an hour with ten notices waiting: all arrive when it is back, each once", async () => {
    const { h, relay, adapter } = setup();
    try {
      const sender = adapter();
      relay.down = true;
      const ids = Array.from({ length: 10 }, (_, n) => notice(h, n));
      for (let minute = 0; minute < 60; minute += 1) {
        await sender.deliverPending();
        h.clock.advance(60_000);
      }
      expect(relay.posts).toHaveLength(0);
      relay.down = false;
      for (let minute = 0; minute < 40 && ids.some((id) => statusOf(h, id) !== "ACKED"); minute += 1) {
        await sender.deliverPending();
        h.clock.advance(60_000);
      }
      for (const id of ids) {
        expect(relay.copies(id)).toBe(1);
        expect(statusOf(h, id)).toBe("ACKED");
      }
    } finally { h.cp.close(); }
  });
});

describe("a CEO notice whose send has no answer", () => {
  it("the daemon killed between the relay's acceptance and the record: after a restart the notice is in the room once", async () => {
    const { h, relay, adapter } = setup();
    try {
      const id = notice(h, 1);
      relay.crashAfterAccept = true;
      void adapter().deliverPending(); // this process dies here
      await new Promise((resolve) => setImmediate(resolve));
      expect(relay.copies(id)).toBe(1);
      relay.crashAfterAccept = false;

      // The next process, minutes later: the claim is stale, the send has no outcome, and the room is read back.
      h.clock.advance(6 * 60_000);
      const restarted = adapter();
      await restarted.deliverPending();
      h.clock.advance(3 * 60_000);
      await restarted.deliverPending();
      expect(relay.copies(id)).toBe(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });

  it("a timed-out send that never landed is sent again once a clean read of the room shows it absent", async () => {
    const { h, relay, adapter } = setup();
    try {
      const sender = adapter();
      const id = notice(h, 1);
      relay.timeout = { lands: false };
      await sender.deliverPending();
      relay.timeout = null;
      expect(statusOf(h, id)).toBe("PENDING");
      // Within the read window nothing is decided.
      await sender.deliverPending();
      expect(relay.copies(id)).toBe(0);
      h.clock.advance(3 * 60_000);
      await sender.deliverPending(); // the clean read: absent, so it is queued again
      await sender.deliverPending(); // and sent
      expect(relay.copies(id)).toBe(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });

  it("a timed-out send that landed is delivered and never sent twice", async () => {
    const { h, relay, adapter } = setup();
    try {
      const sender = adapter();
      const id = notice(h, 1);
      relay.timeout = { lands: true };
      await sender.deliverPending();
      relay.timeout = null;
      h.clock.advance(3 * 60_000);
      await sender.deliverPending();
      await sender.deliverPending();
      expect(relay.copies(id)).toBe(1);
      expect(statusOf(h, id)).toBe("ACKED");
    } finally { h.cp.close(); }
  });
});

describe("a notice that expired undelivered, while its incident is open", () => {
  const incident: Incident = {
    cls: IncidentClass.RESOURCE_STALLED, subject: "test-resource", runId: null, episode: "since-1",
    payload: { stall: "session", resource: "test-resource", since: "2026-08-12T00:00:00.000Z" },
  };

  it("is sent again once, under its own key, and never a second time", () => {
    const { h } = setup();
    try {
      const ports = { db: h.cp.db, audit: h.cp.audit, outbox: h.cp.outbox, bindings: h.cp.bindings };
      const first = deliverIncident(ports, incident);
      expect(first.allowed && first.value.created).toBe(true);
      // What CEO notices did before they stopped expiring.
      h.cp.db.run(`UPDATE outbox SET status = 'EXPIRED', reason_code = 'OUTBOX_EXPIRED' WHERE kind = 'CEO_NOTIFICATION'`);
      const again = deliverIncident(ports, incident);
      expect(again.allowed && again.value.created).toBe(true);
      const rows = () => h.cp.db.all<{ idempotency_key: string; status: string }>(
        `SELECT idempotency_key, status FROM outbox WHERE kind = 'CEO_NOTIFICATION' ORDER BY rowid`);
      expect(rows().map((row) => row.status)).toEqual(["EXPIRED", "PENDING"]);
      expect(rows()[1]!.idempotency_key.endsWith("|again")).toBe(true);
      deliverIncident(ports, incident);
      h.cp.db.run(`UPDATE outbox SET status = 'EXPIRED' WHERE kind = 'CEO_NOTIFICATION'`);
      deliverIncident(ports, incident);
      expect(rows()).toHaveLength(2);
    } finally { h.cp.close(); }
  });
});
