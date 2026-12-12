import { afterAll, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  STALE_ROWS_EXPIRED,
  classifyStaleRows,
  expireStaleRows,
  staleRowCount,
  type BuzzEvent,
  type StaleRow,
} from "../../src/outbox/expire-stale.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * `agentcpd-state expire-stale` (#1441, #1442, #1445): the rows the old routes left behind are expired one by one,
 * each for a reason the CEO ruled is enough, and every other row stays where it is.
 */
const ROOM = "c37e88d0-8576-48aa-a69c-9cbd54d47be2";
const ceoKey = generateSecretKey();
const ctoKey = generateSecretKey();

const event = (key: Uint8Array, at: number, tags: string[][], content = "text"): BuzzEvent =>
  finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ...tags], content }, key) as BuzzEvent;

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
  const ownerMail = (status: "PENDING" | "SENT", createdAt: string, source: BuzzEvent, roleKey?: string): string => {
    core.db.run(`INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)`, [source.id, JSON.stringify(source)]);
    return insert({ kind: "PEER_MESSAGE", status, createdAt, ...(roleKey ? { roleKey } : {}),
      payload: { sourceChannel: "buzz", sourceNonce: `buzz-message:${source.id}:${"0".repeat(64)}` } });
  };
  return { core, insert, ownerMail };
};

const byId = (rows: StaleRow[], id: string): StaleRow | undefined => rows.find((row) => row.messageId === id);

describe("agentcpd-state expire-stale", () => {
  it("expires owner mail queued before December, and nothing queued since", () => {
    const { core, ownerMail } = setup();
    const old = ownerMail("PENDING", "2026-11-30T23:09:03.450Z", event(ceoKey, 1_796_000_000, []));
    const recent = ownerMail("PENDING", "2026-12-08T04:42:31.738Z", event(ceoKey, 1_796_700_000, []));
    const rows = classifyStaleRows(core.db, { events: [], superseded: new Map() });
    expect(byId(rows, old)).toMatchObject({ batch: "QUEUED_OWNER_MAIL", verdict: "EXPIRE" });
    expect(byId(rows, recent)).toBeUndefined();
  });

  it("expires handed-over mail, in any project, only with a CTO reply to that exact event or a named superseding event", () => {
    const { core, ownerMail } = setup();
    const root = event(ceoKey, 1_795_000_000, []);
    const replied = event(ceoKey, 1_795_000_100, [["e", root.id, "", "root"]]);
    const inThread = event(ceoKey, 1_795_000_200, [["e", root.id, "", "root"]]);
    const unanswered = event(ceoKey, 1_795_000_300, []);
    const forgedFor = event(ceoKey, 1_795_000_400, []);
    const supersededSource = event(ceoKey, 1_795_000_500, []);
    const ids = {
      replied: ownerMail("SENT", "2026-11-21T08:56:39.577Z", replied),
      inThread: ownerMail("SENT", "2026-11-21T09:00:00.000Z", inThread),
      unanswered: ownerMail("SENT", "2026-11-22T01:00:57.947Z", unanswered),
      forged: ownerMail("SENT", "2026-11-22T02:00:00.000Z", forgedFor),
      superseded: ownerMail("SENT", "2026-11-22T03:00:00.000Z", supersededSource),
      // Another project's handed-over mail is classified by the same rule.
      elsewhere: ownerMail("SENT", "2026-11-22T04:00:00.000Z", event(ceoKey, 1_795_000_600, []), "PRIMARY_CTO:other"),
    };
    const reply = event(ctoKey, 1_795_000_150, [["e", root.id, "", "root"], ["e", replied.id, "", "reply"]]);
    const threadAnswer = event(ctoKey, 1_795_000_250, [["e", root.id, "", "root"], ["e", root.id, "", "reply"]]);
    // A copy whose fields were changed after it was signed is not evidence.
    const forged = { ...event(ctoKey, 1_795_000_450, [["e", forgedFor.id, "", "reply"]]), pubkey: getPublicKey(ctoKey) };
    forged.content = "edited";
    const decision = event(ceoKey, 1_795_000_550, []);
    const rows = classifyStaleRows(core.db, {
      events: [reply, threadAnswer, forged, decision],
      superseded: new Map([[ids.superseded, decision.id]]),
    });
    expect(byId(rows, ids.replied)).toMatchObject({ verdict: "EXPIRE", reason: "ANSWERED_BY_REPLY", proof: { answeredBy: reply.id } });
    // A reply in the same thread to another event is not proof this one was received (CEO 2026-12-08).
    expect(byId(rows, ids.inThread)).toMatchObject({ verdict: "KEEP", reason: "NO_PROOF_OF_RECEIPT" });
    expect(byId(rows, ids.unanswered)).toMatchObject({ verdict: "KEEP", reason: "NO_PROOF_OF_RECEIPT" });
    expect(byId(rows, ids.forged)).toMatchObject({ verdict: "KEEP", reason: "NO_PROOF_OF_RECEIPT" });
    expect(byId(rows, ids.superseded)).toMatchObject({ verdict: "EXPIRE", reason: "SUPERSEDED", proof: { supersededBy: decision.id } });
    expect(byId(rows, ids.elsewhere)).toMatchObject({ verdict: "KEEP", reason: "NO_PROOF_OF_RECEIPT" });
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
    const rows = classifyStaleRows(core.db, { events: [], superseded: new Map() });
    expect(byId(rows, delivered)).toMatchObject({ batch: "CEO_NOTICE", verdict: "EXPIRE", reason: "SAME_CONTENT_DELIVERED" });
    expect(byId(rows, undelivered)).toMatchObject({ verdict: "KEEP", reason: "UNDELIVERED" });
    expect(byId(rows, resolved)).toMatchObject({ verdict: "EXPIRE", reason: "INCIDENT_RESOLVED", proof: { resolvedBy: "RUN_GONE" } });
    expect(byId(rows, late)).toBeUndefined();
  });

  it("expires a CEO notice about a CTO whose project is retired, and keeps an undelivered one about an ended run", () => {
    const { core, insert } = setup();
    const { runId: liveRunId, projectId } = core.db.get<{ runId: string; projectId: string }>(
      `SELECT run_id AS runId, project_id AS projectId FROM runs LIMIT 1`)!;
    // An ended run, as a copy of the live one: a run only reaches CANCELLED through the daemon's transition authority.
    const runId = "run_ended000000000000000000";
    const columns = core.db.all<{ name: string }>(`PRAGMA table_info(runs)`).map((c) => c.name);
    core.db.run(`INSERT INTO runs (${columns.join(", ")}) SELECT ${columns.map((c) =>
      c === "run_id" ? "?" : c === "state" ? "'CANCELLED'" : c).join(", ")} FROM runs WHERE run_id = ?`, [runId, liveRunId]);
    const failure = { notification: "CRITICAL_SYSTEM_FAILURE", failureReasonCode: "MERGE_CLAIM_INVALID" };
    const forRun = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T23:31:19.239Z",
      roleKey: "CEO", runId, payload: { ...failure, runId } });
    const forLiveRun = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T23:31:20.000Z",
      roleKey: "CEO", runId: liveRunId, payload: { ...failure, runId: liveRunId } });
    const stale = { notification: "CRITICAL_SYSTEM_FAILURE", code: "BUZZ_MENTION_SUBSCRIBER_STALE", roleKey: `PRIMARY_CTO:${projectId}` };
    const forProject = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-14T21:37:46.752Z",
      roleKey: "CEO", payload: stale });
    // A live run's notice stays, and so does the project's while it is not retired.
    let rows = classifyStaleRows(core.db, { events: [], superseded: new Map() });
    expect(byId(rows, forLiveRun)).toMatchObject({ verdict: "KEEP" });
    expect(byId(rows, forProject)).toMatchObject({ verdict: "KEEP" });
    core.db.run(`UPDATE projects SET retired_at = '2026-11-20T00:14:16.703Z' WHERE project_id = ?`, [projectId]);
    rows = classifyStaleRows(core.db, { events: [], superseded: new Map() });
    // An undelivered failure notice is kept even after its run ended (CEO 2026-12-12).
    expect(byId(rows, forRun)).toMatchObject({ verdict: "KEEP", reason: "UNDELIVERED" });
    expect(byId(rows, forProject)).toMatchObject({ verdict: "EXPIRE", reason: "TARGET_PROJECT_RETIRED" });
  });

  it("moves only EXPIRE rows to EXPIRED, from the status they were read in, with one audit record per batch", () => {
    const { core, insert, ownerMail } = setup();
    const queued = ownerMail("PENDING", "2026-11-30T23:09:03.450Z", event(ceoKey, 1_796_000_000, []));
    const source = event(ceoKey, 1_795_000_000, []);
    const sent = ownerMail("SENT", "2026-11-21T08:56:39.577Z", source);
    const kept = ownerMail("SENT", "2026-11-22T08:56:39.577Z", event(ceoKey, 1_795_100_000, []));
    const notice = insert({ kind: "CEO_NOTIFICATION", status: "PENDING", createdAt: "2026-11-15T03:02:55.600Z",
      roleKey: "CEO", generation: 26, payload: { notification: "CRITICAL_SYSTEM_FAILURE", code: "X" } });
    const answer = event(ctoKey, 1_795_000_100, [["e", source.id, "", "reply"]]);
    // A SENT message awaiting its reply is not a leftover a daemon start reports.
    expect(staleRowCount(core.db)).toBe(2);
    const rows = classifyStaleRows(core.db, { events: [answer], superseded: new Map() });
    // A row that moved after it was classified is left alone.
    core.db.run(`UPDATE outbox SET status = 'ACKED' WHERE message_id = ?`, [queued]);
    const expired = core.db.tx(() => expireStaleRows(core.db, core.audit, rows));
    expect(expired.map((row) => row.messageId)).toEqual([sent]);
    const status = (id: string) => core.db.get<{ status: string; reason_code: string | null }>(
      `SELECT status, reason_code FROM outbox WHERE message_id = ?`, [id]);
    expect(status(queued)?.status).toBe("ACKED");
    expect(status(sent)).toEqual({ status: "EXPIRED", reason_code: "OUTBOX_EXPIRED" });
    expect(status(kept)?.status).toBe("SENT");
    expect(status(notice)?.status).toBe("PENDING");
    const records = core.db.all<{ evidence_json: string }>(`SELECT evidence_json FROM audit_events WHERE kind = ?`, [STALE_ROWS_EXPIRED]);
    expect(records.map((record) => JSON.parse(record.evidence_json))).toEqual([expect.objectContaining({
      batch: "SENT_OWNER_MAIL", kept: 1,
      expired: [expect.objectContaining({ messageId: sent, fromStatus: "SENT", reason: "ANSWERED_BY_REPLY", answeredBy: answer.id })],
    })]);
  });
});
