import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it } from "vitest";

import { AgentOwnedWaits } from "../../src/ceo/agent-owned-waits.ts";
import { escalationRequestDigestOf } from "../../src/ceo/production-gate.ts";
import { allow } from "../../src/core/errors.ts";
import { digestOf, sha256 } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { DEFAULT_DEADLINES, type WatchdogTick } from "../../src/doctor/watchdog.ts";
import { Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import { HERMES_PROVENANCE_META_KEY } from "../../src/mcp/hermes-provenance.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * The CEO answers a CTO escalation with `waitUntil` when the run is waiting on purpose (a measurement scheduled for a
 * later day). Until that instant the run's own stall alarm is paused; after it, a run with no progress is a stall
 * again, told once to the CEO that already had the notice from before the wait, and again to the next CEO. Progress
 * during the wait ends it, and every other stall of the run is reported as before.
 */
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const DEADLINE = DEFAULT_DEADLINES.runProgressMs;
/** The same instant written at +09:00. */
const kst = (ms: number): string => new Date(ms + 9 * HOUR).toISOString().replace("Z", "+09:00");

function fixture(options: { claim?: boolean } = {}) {
  const h = makeHarness();
  const run = seedRun({ db: h.cp.db, clock: h.clock, repoPath: h.repoPath, claim: options.claim ?? false });
  h.cp.db.run(`UPDATE runs SET dispatched_at = ? WHERE run_id = ?`, [h.clock.nowIso(), run.runId]);
  h.cp.audit.record({ kind: "DISPATCHED", runId: run.runId, evidence: { fixture: true } });
  let ceo = bindCeo(h);
  const waits = new AgentOwnedWaits({
    db: h.cp.db, clock: h.clock, audit: h.cp.audit, runs: h.cp.runs, bindings: h.cp.bindings,
    outbox: h.cp.outbox, artifacts: h.cp.artifacts, gate: h.cp.ceo,
  });
  const now = (): number => Date.parse(h.clock.nowIso());
  const route = async (): Promise<WatchdogTick> => {
    const tick = await h.cp.watchdog.tick();
    waits.routeWatchdogStalls(tick.stalls);
    return tick;
  };
  const stallsOf = (tick: WatchdogTick, kind: string) => tick.stalls.filter((stall) => stall.kind === kind);
  const notices = () => h.cp.db.all<{ binding_generation: number; payload_json: string }>(
    `SELECT binding_generation, payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION'
       AND json_extract(payload_json, '$.incidentClass') = 'RUN_STALLED' ORDER BY rowid`,
  ).map((row) => {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    return { generation: row.binding_generation, episode: payload["episode"], stall: payload["stall"], redelivery: payload["redelivery"] === true };
  });
  const escalate = (): number => {
    const opened = h.cp.ceo.openEscalation({ runId: run.runId, question: "wait for the 12-31 measurement?", options: ["wait", "go"],
      ctoRecommendation: "wait", whyItMatters: "the measurement is scheduled", blocksCriticalPath: false,
      openedBySessionId: run.sessionId, openedAt: h.clock.nowIso() });
    if (!opened.allowed) throw new Error(opened.message);
    return opened.value.escalationId!;
  };
  const resolve = (escalationId: number, target: { idempotencyKey?: string; waitUntil?: string } = {}, resolution = "wait for it") =>
    h.cp.ceo.resolveEscalation(run.runId, resolution, ceo, { escalationId, ...target });
  /** The CEO notices the current holder has had are acknowledged, and the role goes to a new generation. */
  const nextCeo = (): number => {
    h.cp.db.run(`UPDATE outbox SET status = 'ACKED' WHERE kind = 'CEO_NOTIFICATION'`);
    const revoked = h.cp.bindings.revoke(roleKeyFor(Role.CEO), "next CEO generation");
    if (!revoked.allowed) throw new Error(revoked.message);
    ceo = bindCeo(h);
    return h.cp.bindings.active(roleKeyFor(Role.CEO))!.bindingGeneration;
  };
  const writes = () => ({
    audit: h.cp.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_events`)!.n,
    outbox: h.cp.db.all(`SELECT * FROM outbox ORDER BY rowid`),
    state: h.cp.runs.get(run.runId)!.state,
  });
  return { h, run, waits, now, route, stallsOf, notices, escalate, resolve, nextCeo, writes, ceo: () => ceo };
}

describe("a stated wait holds the run's stall alarm until it ends", () => {
  it("no run stall during the wait; after it, one notice to the CEO that had the one before, and one to the next CEO", async () => {
    const f = fixture();
    try {
      f.h.clock.advance(DEADLINE + HOUR);
      const before = await f.route();
      expect(f.stallsOf(before, "run")).toHaveLength(1);
      expect(f.notices()).toEqual([expect.objectContaining({ generation: 1, stall: "run" })]);

      const end = f.now() + 3 * 24 * HOUR;
      const id = f.escalate();
      const resolved = f.resolve(id, { idempotencyKey: "wait-1", waitUntil: kst(end) });
      expect(resolved.allowed, resolved.allowed ? "" : resolved.message).toBe(true);
      const endIso = new Date(end).toISOString();
      const decision = f.h.cp.db.get<{ evidence_json: string }>(
        `SELECT evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION'`, [f.run.runId]);
      expect(JSON.parse(decision!.evidence_json)).toMatchObject({ escalationId: id, nonBlocking: true, waitUntil: endIso });
      const reply = f.h.cp.db.get<{ payload_json: string }>(
        `SELECT payload_json FROM outbox WHERE run_id = ? AND kind = 'ESCALATION_REPLY'`, [f.run.runId]);
      expect(JSON.parse(reply!.payload_json)).toEqual({ runId: f.run.runId, escalationId: id, resolution: "wait for it", waitUntil: endIso });

      // Through the wait and the deadline after it, nothing about the run itself.
      for (const at of [f.now() + HOUR, f.now() + 24 * HOUR, end, end + DEADLINE - MINUTE]) {
        f.h.clock.set(at);
        expect(f.stallsOf(await f.route(), "run")).toEqual([]);
      }
      expect(f.notices()).toHaveLength(1);

      // Past it with no progress: a stall again, its episode the wait's end, told to the same CEO generation once.
      f.h.clock.set(end + DEADLINE + MINUTE);
      const after = await f.route();
      expect(f.stallsOf(after, "run")).toEqual([expect.objectContaining({ since: endIso, incidentEpisode: endIso })]);
      expect(f.notices()).toEqual([
        expect.objectContaining({ generation: 1 }),
        { generation: 1, episode: endIso, stall: "run", redelivery: false },
      ]);
      await f.route();
      expect(f.notices()).toHaveLength(2);

      // The next CEO generation is told once more.
      expect(f.nextCeo()).toBe(2);
      await f.route();
      await f.route();
      expect(f.notices().slice(2)).toEqual([{ generation: 2, episode: endIso, stall: "run", redelivery: true }]);
    } finally { f.h.cp.close(); }
  });

  it("a new CEO generation during the wait is told nothing about the run", async () => {
    const f = fixture();
    try {
      f.h.clock.advance(DEADLINE + HOUR);
      await f.route();
      expect(f.notices()).toHaveLength(1);
      const end = f.now() + 3 * 24 * HOUR;
      expect(f.resolve(f.escalate(), { waitUntil: kst(end) }).allowed).toBe(true);
      expect(f.nextCeo()).toBe(2);
      for (const at of [f.now() + MINUTE, f.now() + 24 * HOUR, end + DEADLINE - MINUTE]) {
        f.h.clock.set(at);
        expect(f.stallsOf(await f.route(), "run")).toEqual([]);
      }
      expect(f.notices()).toEqual([expect.objectContaining({ generation: 1 })]);
    } finally { f.h.cp.close(); }
  });

  it("progress during the wait ends it: the run's normal deadline runs from that progress", async () => {
    const f = fixture();
    try {
      expect(f.resolve(f.escalate(), { waitUntil: kst(f.now() + 3 * 24 * HOUR) }).allowed).toBe(true);
      f.h.clock.advance(HOUR);
      f.h.cp.audit.record({ kind: "DISPATCHED", runId: f.run.runId, evidence: { fixture: true } });
      const progressed = f.h.clock.nowIso();

      f.h.clock.advance(DEADLINE - MINUTE);
      expect(f.stallsOf(await f.route(), "run")).toEqual([]);
      f.h.clock.advance(2 * MINUTE);
      const stalled = f.stallsOf(await f.route(), "run");
      expect(stalled).toEqual([expect.objectContaining({ since: progressed })]);
      expect(stalled[0]).not.toHaveProperty("incidentEpisode");
      expect(f.notices()).toEqual([{ generation: 1, episode: progressed, stall: "run", redelivery: false }]);
    } finally { f.h.cp.close(); }
  });

  it("another stall of the same run is still reported during the wait", async () => {
    const f = fixture({ claim: true });
    try {
      expect(f.resolve(f.escalate(), { waitUntil: kst(f.now() + 3 * 24 * HOUR) }).allowed).toBe(true);
      f.h.clock.advance(HOUR + 30 * MINUTE);
      const tick = await f.route();
      expect(f.stallsOf(tick, "run")).toEqual([]);
      expect(f.stallsOf(tick, "claim")).toHaveLength(1);
      expect(f.notices()).toEqual([expect.objectContaining({ generation: 1, stall: "claim" })]);
    } finally { f.h.cp.close(); }
  });
});

describe("escalation_resolve's waitUntil", () => {
  it("is refused, with nothing written, unless it is an instant with a zone offset later than now", () => {
    const f = fixture();
    try {
      const id = f.escalate();
      const before = f.writes();
      const year = new Date(f.now()).getUTCFullYear() + 1;
      for (const waitUntil of [
        `${year}-12-31`, `${year}-12-31T00:00:00`, "next week", `${year}-02-30T00:00:00Z`, `${year}-12-31T24:00:00Z`,
        kst(f.now() - MINUTE), f.h.clock.nowIso(),
      ]) {
        expect(f.resolve(id, { idempotencyKey: `bad:${waitUntil}`, waitUntil }), waitUntil)
          .toMatchObject({ allowed: false, reasonCode: ReasonCode.INVALID_ARGUMENT });
        expect(f.writes()).toEqual(before);
      }
      expect(f.resolve(id, { waitUntil: `${year}-12-31T00:00:00+09:00` }).allowed).toBe(true);
    } finally { f.h.cp.close(); }
  });

  it("is part of the request: the same key replays as recorded, after the wait too, and names no other wait", () => {
    const f = fixture();
    try {
      const waitUntil = kst(f.now() + 24 * HOUR);
      const waited = f.escalate();
      const first = f.resolve(waited, { idempotencyKey: "k-wait", waitUntil });
      expect(first.allowed).toBe(true);
      expect(f.resolve(waited, { idempotencyKey: "k-wait", waitUntil })).toEqual(first);
      f.h.clock.advance(2 * 24 * HOUR);
      expect(f.resolve(waited, { idempotencyKey: "k-wait", waitUntil })).toEqual(first);
      expect(f.resolve(waited, { idempotencyKey: "k-wait", waitUntil: kst(f.now() + 24 * HOUR) }))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT });
      expect(f.resolve(waited, { idempotencyKey: "k-wait" })).toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT });

      // A request with no wait keeps the digest it always had.
      const plain = f.escalate();
      const answered = f.resolve(plain, { idempotencyKey: "k-plain" }, "go");
      expect(answered.allowed).toBe(true);
      expect(f.resolve(plain, { idempotencyKey: "k-plain" }, "go")).toEqual(answered);
      expect(f.resolve(plain, { idempotencyKey: "k-plain", waitUntil: kst(f.now() + HOUR) }, "go"))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT });
      const digest = sha256(JSON.stringify(["acp.escalation-resolve.request.v1", f.run.runId, plain, "go"]));
      expect(escalationRequestDigestOf(f.run.runId, plain, "go")).toBe(digest);
      const recorded = f.h.cp.db.get<{ evidence_json: string }>(
        `SELECT evidence_json FROM audit_events WHERE kind = 'CEO_DECISION' AND json_extract(evidence_json, '$.escalationId') = ?`, [plain]);
      expect(JSON.parse(recorded!.evidence_json)).toMatchObject({ requestDigest: digest });
      expect(JSON.parse(recorded!.evidence_json)).not.toHaveProperty("waitUntil");
      expect(f.writes().state).toBe(RunState.ACTIVE);
    } finally { f.h.cp.close(); }
  });

  it("travels through the MCP door, and the same key with another wait is refused there", async () => {
    const f = fixture();
    try {
      const id = f.escalate();
      const waitUntil = kst(f.now() + 24 * HOUR);
      const args = { runId: f.run.runId, escalationId: id, resolution: "wait for it", waitUntil, idempotencyKey: "mcp-wait" };
      const first = await hermes(f.h, f.ceo(), "escalation_resolve", args);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
      const decision = f.h.cp.db.get<{ evidence_json: string }>(
        `SELECT evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION'`, [f.run.runId]);
      expect(JSON.parse(decision!.evidence_json)).toMatchObject({
        waitUntil: new Date(Date.parse(waitUntil)).toISOString(),
        requestDigest: escalationRequestDigestOf(f.run.runId, id, "wait for it", waitUntil),
      });
      expect(await hermes(f.h, f.ceo(), "escalation_resolve", args)).toMatchObject({ ok: true });
      expect(await hermes(f.h, f.ceo(), "escalation_resolve", { ...args, waitUntil: kst(f.now() + 48 * HOUR) }))
        .toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
      const { waitUntil: _waitUntil, ...without } = args;
      expect(await hermes(f.h, f.ceo(), "escalation_resolve", without)).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
      expect(f.h.cp.db.all(`SELECT 1 FROM audit_events WHERE kind = 'CEO_DECISION'`)).toHaveLength(1);
    } finally { f.h.cp.close(); }
  });
});

async function hermes(h: Harness, sessionId: string, name: string, args: Record<string, unknown>) {
  const lineage = digestOf("stated wait lineage");
  const server = createHermesServer(createHermesMcpPort(h.cp), () => allow(ReasonCode.OK, {
    actor: sessionId, sessionId, sessionIncarnation: h.cp.sessions.require(sessionId).incarnation,
  }), { provenance: { liveHermesSessionId: "stated-wait", lineageRootDigest: lineage } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "stated-wait", version: "1" });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: args, _meta: {
      [HERMES_PROVENANCE_META_KEY]: { principal: "owner", session_id: "stated-wait", lineage_root_digest: lineage, cron: false, delegation_depth: 0 },
    } });
    return result.structuredContent as Record<string, unknown>;
  } finally { await client.close(); await server.close(); }
}
