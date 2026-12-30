import { afterAll, describe, expect, it } from "vitest";

import { BUZZ_CLI_INVOCATIONS, BuzzAdapter, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Destination exactly-once — a timeout must not be retried (#451).
 *
 * `classifyTransportFailure` grouped `timed out` with `econn`, `enotfound` and `unavailable` and
 * marked the whole group retryable. Those others are different in kind: they fail *before*
 * anything leaves, so a retry sends the message for the first time. A timeout does not say that.
 * The frame may already be at the far end and the actor already processing it — `send` returning
 * late says nothing about whether it arrived.
 *
 * Retrying there puts the same envelope into the destination twice, which is the gap #451 names:
 * admission uniqueness proves the message was accepted once and says nothing about what happened
 * at the other end.
 *
 * It is also the fold #448 is about — an unknown reported as a definite answer. "It timed out"
 * was being recorded as "it did not happen".
 *
 * The observable is the outbox row: a retryable failure returns to PENDING and will be claimed
 * again; a non-retryable one is REJECTED and stays put. This asserts the row, not the classifier,
 * because a test of the classifier's return value would pass with the delivery loop ignoring it.
 */
const transportThatFails = (error: Error): BuzzTransport => ({
  openChannel: async () => "chan",
  send: async () => {
    throw error;
  },
  available: async () => true,
});

const enqueueOne = (core: ReturnType<typeof makeCore>, seeded: { runId: string; sessionId: string; roleKey: string }) => {
  // Both columns: the address is the room and `buzz_actor_id` is who in it this session is.
  // Since #760 a delivery needs the second as well, or it is refused before the transport is
  // reached — which would make these classifier cases pass without ever calling it.
  core.db.run(
    `UPDATE sessions SET buzz_address = 'chan', buzz_actor_id = 'actor:target' WHERE session_id = ?`,
    [seeded.sessionId],
  );
  const queued = core.outbox.enqueue({
    idempotencyKey: `idem-${Math.abs(seeded.runId.length)}-${core.clock.nowIso()}`,
    roleKey: seeded.roleKey,
    bindingGeneration: 1,
    targetSessionId: seeded.sessionId,
    // No run: a CEO notice that names one (the read-back cases turn this row into one) is the removed run system's and
    // is withdrawn unsent.
    runId: null,
    kind: MessageKind.CTO_NOTICE,
    payload: { hello: "world" },
  });
  expect(queued.allowed).toBe(true);
  return queued.allowed ? queued.value.messageId : "";
};

const statusOf = (core: ReturnType<typeof makeCore>, messageId: string) =>
  core.db.get<{ status: string; failure_class: string | null }>(
    `SELECT status, failure_class FROM outbox WHERE message_id = ?`,
    [messageId],
  );

describe("a delivery timeout is unknown, not a failure to deliver (#451)", () => {
  it("does not return a timed-out message to the queue", async () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    const messageId = enqueueOne(core, seeded);

    const adapter = new BuzzAdapter(
      core.db, core.clock, core.audit, core.sessions, core.bindings, core.outbox,
      transportThatFails(new Error("send timed out after 10000ms")),
    );
    await adapter.deliverPending();

    const row = statusOf(core, messageId);
    // ACP-R1-01: an actionable instruction is never ended by a failed attempt, and an unknown outcome
    // is not put back in the queue either: it is SENT, awaiting its ACK.
    expect(
      row?.status,
      "a timed-out send went back to PENDING, so the same envelope will be delivered twice",
    ).toBe("SENT");
    expect(row?.failure_class).toBe("unknown_observed");
    expect(core.outbox.claimDeliverable()).toHaveLength(0);
    // Buzz has no same-id dedupe or receipt lookup, so it is never re-sent to the same receiver on a
    // timer (CEO decision 9b15c462): retained and flagged, awaiting its ACK or a new receiver.
    core.clock.advance(24 * 60 * 60_000);
    expect(core.outbox.claimDeliverable()).toHaveLength(0);
    expect(statusOf(core, messageId)).toEqual({ status: "SENT", failure_class: "unknown_observed" });
  });

  it("still retries a failure that happened before anything was sent", async () => {
    // The converse, and the reason this cannot simply mark every transport error final: a
    // refused connection never delivered anything, so declining to retry it would drop messages
    // that were never sent. The distinction is the point of the change, not the caution.
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    const messageId = enqueueOne(core, seeded);

    const adapter = new BuzzAdapter(
      core.db, core.clock, core.audit, core.sessions, core.bindings, core.outbox,
      transportThatFails(new Error("connect ECONNREFUSED 127.0.0.1:9")),
    );
    await adapter.deliverPending();

    const row = statusOf(core, messageId);
    expect(row?.status).toBe("PENDING");
    expect(row?.failure_class).toBe("transient");
  });
});

/**
 * A CEO notice whose send timed out is held PENDING + `unknown_observed`, its destination UNKNOWN, and nothing else
 * settles it. The delivery pass reads the recorded room back and settles it on ACP's own post of exactly this message;
 * anything less leaves it held, and nothing is ever sent on this path.
 */
describe("a timed-out CEO notice is settled by reading the relay back", () => {
  const SIGNER = "a".repeat(64);
  const ROOM = "chan";
  const RECIPIENT = "actor:target";

  const holdTimedOut = (core: ReturnType<typeof makeCore>, messageId: string, kind = "CEO_NOTIFICATION") => {
    core.db.run(`UPDATE outbox SET kind = ?, status = 'PENDING', failure_class = 'unknown_observed', attempts = 1 WHERE message_id = ?`,
      [kind, messageId]);
    core.db.run(`INSERT INTO outbox_sent_destinations (message_id, room, recipient, outcome, sent_at) VALUES (?, ?, ?, 'UNKNOWN', ?)`,
      [messageId, ROOM, RECIPIENT, core.clock.nowIso()]);
    return core.db.get<{ payload_digest: string }>(`SELECT payload_digest FROM outbox WHERE message_id = ?`, [messageId])!.payload_digest;
  };

  const post = (messageId: string, payloadDigest: string, over: Partial<{ pubkey: string; room: string; recipient: string }> = {}) => ({
    id: "event-1", pubkey: over.pubkey ?? SIGNER, created_at: 1, kind: 9,
    tags: [["h", over.room ?? ROOM], ["p", over.recipient ?? RECIPIENT]],
    content: `[fixture] notice.\n<acp-envelope roleKey="CEO" bindingGeneration="1" targetSessionId="s" runId="" messageId="${messageId}" payloadDigest="${payloadDigest}" expiresAt="x">\nCEO_NOTIFICATION\n{}\n</acp-envelope>`,
  });

  type Window = { since: number; before: number } | undefined;
  const reader = (read: () => Promise<unknown>) => {
    const calls = { sends: 0, reads: [] as Array<{ channel: string; window: Window }> };
    const transport: BuzzTransport = {
      openChannel: async () => ROOM,
      send: async () => { calls.sends += 1; return {} as never; },
      available: async () => true,
      signer: () => SIGNER,
      readBack: async (channel, _limit, window) => { calls.reads.push({ channel, window }); return await read() as never; },
    };
    return { transport, calls };
  };

  const setup = () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    const messageId = enqueueOne(core, seeded);
    return { core, messageId };
  };

  const adapterFor = (core: ReturnType<typeof makeCore>, transport: BuzzTransport) =>
    new BuzzAdapter(core.db, core.clock, core.audit, core.sessions, core.bindings, core.outbox, transport);

  const settleAudit = (core: ReturnType<typeof makeCore>) =>
    core.db.all<{ evidence_json: string }>(`SELECT evidence_json FROM audit_events WHERE kind = 'CEO_NOTIFICATION_ACCEPTED'`);

  it("settles on its own post: ACKED, the destination ACCEPTED, nothing sent, the audit naming the event", async () => {
    const { core, messageId } = setup();
    const digest = holdTimedOut(core, messageId);
    const { transport, calls } = reader(async () => [post("msg-other", digest), post(messageId, digest)]);
    await adapterFor(core, transport).deliverPending();

    expect(calls.sends).toBe(0);
    expect(calls.reads).toHaveLength(1);
    expect(calls.reads[0]!.channel).toBe(ROOM);
    expect(statusOf(core, messageId)).toEqual({ status: "ACKED", failure_class: null });
    expect(core.db.get(`SELECT outcome FROM outbox_sent_destinations WHERE message_id = ?`, [messageId])).toEqual({ outcome: "ACCEPTED" });
    const audits = settleAudit(core).map((a) => JSON.parse(a.evidence_json));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ messageId, settledBy: "RELAY_READBACK", eventId: "event-1", room: ROOM, recipient: RECIPIENT });
    expect(audits[0].observed).toMatch(/relay holds/);
    expect(audits[0].observed).toMatch(/does not record that the CEO read it/);
  });

  const held: Array<[string, (messageId: string, digest: string) => Promise<unknown>]> = [
    ["wrong author", async (m, d) => [post(m, d, { pubkey: "b".repeat(64) })]],
    ["wrong recipient", async (m, d) => [post(m, d, { recipient: "actor:someone-else" })]],
    ["wrong room", async (m, d) => [post(m, d, { room: "other-room" })]],
    ["wrong messageId", async (_m, d) => [post("msg-other", d)]],
    ["wrong payloadDigest", async (m) => [post(m, "sha256:other")]],
    ["empty list", async () => []],
    ["malformed output", async () => ({ not: "a list" })],
    ["read failure", async () => { throw new Error("buzz messages get failed: unreadable room"); }],
    ["timeout", async () => { throw new Error("Command failed: buzz messages get timed out"); }],
  ];
  for (const [name, read] of held) {
    it(`leaves the row held on ${name}`, async () => {
      const { core, messageId } = setup();
      const digest = holdTimedOut(core, messageId);
      const { transport, calls } = reader(() => read(messageId, digest));
      await adapterFor(core, transport).deliverPending();
      expect(calls.reads).toHaveLength(1);
      expect(calls.sends).toBe(0);
      expect(statusOf(core, messageId)).toEqual({ status: "PENDING", failure_class: "unknown_observed" });
      expect(core.db.get(`SELECT outcome FROM outbox_sent_destinations WHERE message_id = ?`, [messageId])).toEqual({ outcome: "UNKNOWN" });
      expect(settleAudit(core)).toHaveLength(0);
    });
  }

  it("does not read back or settle another kind, and reads nothing when no row is held", async () => {
    const other = setup();
    const digest = holdTimedOut(other.core, other.messageId, "CTO_NOTICE");
    const first = reader(async () => [post(other.messageId, digest)]);
    await adapterFor(other.core, first.transport).deliverPending();
    expect(first.calls.reads).toHaveLength(0);
    expect(statusOf(other.core, other.messageId)).toEqual({ status: "PENDING", failure_class: "unknown_observed" });

    const none = setup();
    none.core.db.run(`UPDATE outbox SET status = 'ACKED' WHERE message_id = ?`, [none.messageId]);
    const second = reader(async () => []);
    await adapterFor(none.core, second.transport).deliverPending();
    expect(second.calls.reads).toHaveLength(0);
  });

  it("asks only for the minutes around the send, so a notice held for a day is not lost behind newer posts", async () => {
    const { core, messageId } = setup();
    const digest = holdTimedOut(core, messageId);
    const sentAt = Math.floor(Date.parse(core.clock.nowIso()) / 1000);
    core.clock.advance(24 * 60 * 60_000);
    const { transport, calls } = reader(async () => [post(messageId, digest)]);
    await adapterFor(core, transport).deliverPending();
    expect(calls.reads).toEqual([{ channel: ROOM, window: { since: sentAt - 120, before: sentAt + 120 } }]);
    expect(BUZZ_CLI_INVOCATIONS.messagesGet(ROOM, 50, calls.reads[0]!.window)).toEqual(
      ["messages", "get", "--channel", ROOM, "--limit", "50", "--since", String(sentAt - 120), "--before", String(sentAt + 120)]);
    expect(statusOf(core, messageId)?.status).toBe("ACKED");
  });

  it("reads a held row at most once a minute", async () => {
    const { core, messageId } = setup();
    holdTimedOut(core, messageId);
    const { transport, calls } = reader(async () => []);
    const adapter = adapterFor(core, transport);
    await adapter.deliverPending();
    core.clock.advance(30_000);
    await adapter.deliverPending();
    expect(calls.reads).toHaveLength(1);
    core.clock.advance(31_000);
    await adapter.deliverPending();
    expect(calls.reads).toHaveLength(2);
  });
});
