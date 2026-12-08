import { afterAll, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from "nostr-tools/pure";

import {
  STALE_ROWS_EXPIRED,
  classifyStaleRows,
  expireStaleRows,
  staleRowCount,
  type StaleRow,
} from "../../src/outbox/expire-stale.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * `agentcpd-state expire-stale` (#1441, #1442, #1445): the rows the old routes left behind are expired or settled one
 * by one, each for its own reason, and every other row stays where it is. Nothing is resent.
 */
const ROOM = "c37e88d0-8576-48aa-a69c-9cbd54d47be2";
const ceoKey = generateSecretKey();
const ctoKey = generateSecretKey();

const event = (key: Uint8Array, at: number, tags: string[][], content = "text"): Event =>
  finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ...tags], content }, key);

const setup = () => {
  const core = makeCore();
  const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
  core.db.run(`UPDATE sessions SET buzz_address = ?, buzz_actor_id = ? WHERE session_id = ?`,
    [ROOM, getPublicKey(ctoKey), seeded.sessionId]);
  let n = 0;
  const insert = (row: { kind: string; status: string; createdAt: string; roleKey?: string; generation?: number;
    payload: unknown; runId?: string | null }): string => {
    n += 1;
    const messageId = `msg_${String(n).padStart(24, "0")}`;
    core.db.run(
      `INSERT INTO outbox (message_id, idempotency_key, role_key, binding_generation, target_session_id, run_id, kind,
         payload_json, payload_digest, request_fingerprint, expires_at, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sha256:x', 'fp', '2099-01-01T00:00:00.000Z', ?, ?)`,
      [messageId, `key-${n}`, row.roleKey ?? "PRIMARY_CTO:prj_ce75bb8671a64a348507d85a", row.generation ?? 28, seeded.sessionId, row.runId ?? null,
        row.kind, JSON.stringify(row.payload), row.createdAt, row.status],
    );
    return messageId;
  };
  /** A CEO message in the room, retained as the daemon retains it, and the owner-mail row admitted from it. */
  const ownerMail = (status: "PENDING" | "SENT", createdAt: string, source: Event, roleKey?: string): string => {
    core.db.run(`INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)`, [source.id, JSON.stringify(source)]);
    return insert({ kind: "PEER_MESSAGE", status, createdAt, ...(roleKey ? { roleKey } : {}),
      payload: { sourceChannel: "buzz", sourceNonce: `buzz-message:${source.id}:${"0".repeat(64)}` } });
  };
  /** The ingress turn a channel-delivered row holds open, exactly as admission writes it. */
  const turn = (messageId: string): void => {
    core.db.run(`INSERT INTO inbound_messages (channel, nonce, actor, received_at, payload_json, turn_claim_json)
       VALUES ('buzz', ?, 'ceo', ?, '{}', ?)`, [`turn-${messageId}`, core.clock.nowIso(),
      JSON.stringify({ turnRequestId: messageId, sessionDigest: "s", promptDigest: "p", bindingDigest: "b" })]);
  };
  const turnOf = (messageId: string): { noReplyAt?: unknown } => JSON.parse(core.db.get<{ turn_claim_json: string }>(
    `SELECT turn_claim_json FROM inbound_messages WHERE nonce = ?`, [`turn-${messageId}`])!.turn_claim_json) as { noReplyAt?: unknown };
  return { core, insert, ownerMail, turn, turnOf };
};

const byId = (rows: StaleRow[], id: string): StaleRow | undefined => rows.find((row) => row.messageId === id);

describe("agentcpd-state expire-stale", () => {
  it("expires owner mail queued before December, and nothing queued since", () => {
    const { core, ownerMail } = setup();
    const old = ownerMail("PENDING", "2026-11-30T23:09:03.450Z", event(ceoKey, 1_796_000_000, []));
    const recent = ownerMail("PENDING", "2026-12-08T04:42:31.738Z", event(ceoKey, 1_796_700_000, []));
    const rows = classifyStaleRows(core.db);
    expect(byId(rows, old)).toMatchObject({ batch: "QUEUED_OWNER_MAIL", verdict: "EXPIRE" });
    expect(byId(rows, recent)).toBeUndefined();
  });

  it("settles every message a CTO's channel delivered and nobody settled, in any project, and never one still queued", () => {
    const { core, ownerMail } = setup();
    const delivered = ownerMail("SENT", "2026-11-21T08:56:39.577Z", event(ceoKey, 1_795_000_000, []));
    const elsewhere = ownerMail("SENT", "2026-12-07T12:11:05.474Z", event(ceoKey, 1_796_600_000, []), "PRIMARY_CTO:other");
    const held = ownerMail("PENDING", "2026-12-08T04:42:31.738Z", event(ceoKey, 1_796_700_000, []));
    const rows = classifyStaleRows(core.db);
    expect(byId(rows, delivered)).toMatchObject({ batch: "DELIVERED_OWNER_MAIL", verdict: "ACK", reason: "DELIVERED_BY_CHANNEL_NEVER_SETTLED" });
    expect(byId(rows, elsewhere)).toMatchObject({ batch: "DELIVERED_OWNER_MAIL", verdict: "ACK" });
    // No delivery receipt: it stays queued for the channel, and is not resent or settled here.
    expect(byId(rows, held)).toBeUndefined();
  });

  it("expires a CEO notice whose incident is resolved or whose content was delivered later, and keeps the rest", () => {
    const { core, insert } = setup();
    const stale = { notification: "CRITICAL_SYSTEM_FAILURE", code: "BUZZ_MENTION_SUBSCRIBER_STALE", roleKey: "PRIMARY_CTO:a" };
    const delivered = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T03:02:55.522Z",
      roleKey: "CEO", generation: 26, payload: { ...stale, quietSeconds: 90 } });
    insert({ kind: "CEO_NOTIFICATION", status: "ACKED", createdAt: "2026-12-07T15:26:31.819Z", roleKey: "CEO", generation: 26,
      payload: { ...stale, quietSeconds: 120 } });
    const undelivered = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T03:02:55.600Z",
      roleKey: "CEO", generation: 26, payload: { ...stale, roleKey: "PRIMARY_CTO:b" } });
    // An incident about a run that no longer exists is resolved (RUN_GONE).
    const resolved = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-17T01:48:40.894Z",
      roleKey: "CEO", generation: 26, runId: "run_gone",
      payload: { notification: "CRITICAL_SYSTEM_FAILURE", incidentClass: "RUN_STALLED",
        correlation: "ceo-incident:RUN_STALLED:run_gone", episode: "2026-11-16T23:47:45.864Z" } });
    const late = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-12-02T00:00:00.000Z",
      roleKey: "CEO", generation: 26, payload: { ...stale, roleKey: "PRIMARY_CTO:c" } });
    const rows = classifyStaleRows(core.db);
    expect(byId(rows, delivered)).toMatchObject({ batch: "CEO_NOTICE", verdict: "EXPIRE", reason: "SAME_CONTENT_DELIVERED" });
    expect(byId(rows, undelivered)).toMatchObject({ verdict: "KEEP", reason: "UNDELIVERED" });
    expect(byId(rows, resolved)).toMatchObject({ verdict: "EXPIRE", reason: "INCIDENT_RESOLVED", proof: { resolvedBy: "RUN_GONE" } });
    expect(byId(rows, late)).toBeUndefined();
  });

  it("expires EXPIRE rows and settles ACK rows with their turn, each from the status it was read in, with one audit record per batch", () => {
    const { core, insert, ownerMail, turn, turnOf } = setup();
    const queued = ownerMail("PENDING", "2026-11-30T23:09:03.450Z", event(ceoKey, 1_796_000_000, []));
    const sent = ownerMail("SENT", "2026-11-21T08:56:39.577Z", event(ceoKey, 1_795_000_000, []));
    const movedOn = ownerMail("SENT", "2026-11-22T08:56:39.577Z", event(ceoKey, 1_795_100_000, []));
    turn(sent);
    const notice = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T03:02:55.600Z",
      roleKey: "CEO", generation: 26, payload: { notification: "CRITICAL_SYSTEM_FAILURE", code: "X" } });
    // A delivered message awaiting its answer is not a leftover a daemon start reports.
    expect(staleRowCount(core.db)).toBe(2);
    const rows = classifyStaleRows(core.db);
    // Rows that moved after they were classified are left alone.
    core.db.run(`UPDATE outbox SET status = 'ACKED' WHERE message_id IN (?, ?)`, [queued, movedOn]);
    const moved = core.db.tx(() => expireStaleRows(core.db, core.audit, core.outbox, rows));
    expect(moved.map((row) => row.messageId)).toEqual([sent]);
    const status = (id: string) => core.db.get<{ status: string; reason_code: string | null }>(
      `SELECT status, reason_code FROM outbox WHERE message_id = ?`, [id]);
    expect(status(sent)).toEqual({ status: "ACKED", reason_code: null });
    expect(turnOf(sent).noReplyAt).toEqual(expect.any(String));
    expect(status(notice)?.status).toBe("PENDING");
    const records = core.db.all<{ evidence_json: string }>(`SELECT evidence_json FROM audit_events WHERE kind = ?`, [STALE_ROWS_EXPIRED]);
    expect(records.map((record) => JSON.parse(record.evidence_json))).toEqual([expect.objectContaining({
      batch: "DELIVERED_OWNER_MAIL", kept: 0,
      moved: [expect.objectContaining({ messageId: sent, fromStatus: "SENT", to: "ACK", reason: "DELIVERED_BY_CHANNEL_NEVER_SETTLED" })],
    })]);
  });
});
