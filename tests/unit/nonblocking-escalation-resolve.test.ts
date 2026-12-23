import { afterAll, expect, it } from "vitest";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, RunKind, RunState, SessionLifecycle } from "../../src/domain/types.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

function fixture() {
  const h = makeHarness();
  const run = seedRun({ db: h.cp.db, clock: h.clock, repoPath: h.repoPath, claim: false });
  const ceo = bindCeo(h);
  const open = (blocksCriticalPath: boolean, question: string) => {
    const opened = h.cp.ceo.openEscalation({ runId: run.runId, question, options: ["yes", "no"], ctoRecommendation: "yes",
      whyItMatters: "it matters", blocksCriticalPath, openedBySessionId: run.sessionId, openedAt: h.clock.nowIso() });
    if (!opened.allowed) throw new Error(opened.message);
    return opened.value.escalationId!;
  };
  const replies = () => h.cp.db.all<{ target_session_id: string; payload_json: string }>(
    `SELECT target_session_id, payload_json FROM outbox WHERE run_id = ? AND kind = 'ESCALATION_REPLY' ORDER BY rowid`, [run.runId],
  ).map((r) => ({ target: r.target_session_id, payload: JSON.parse(r.payload_json) as Record<string, unknown> }));
  return { h, run, ceo, open, replies };
}

it("answers a non-blocking escalation on an ACTIVE run without moving it, once (864662)", () => {
  const f = fixture();
  try {
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.ACTIVE);
    const id = f.open(false, "which library?");
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.ACTIVE);

    const resolved = f.h.cp.ceo.resolveEscalation(f.run.runId, "use the first", f.ceo, { escalationId: id, idempotencyKey: "nb-1" });
    expect(resolved.allowed, resolved.allowed ? "" : resolved.message).toBe(true);
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.ACTIVE);
    expect(f.replies()).toEqual([{ target: f.run.sessionId, payload: { runId: f.run.runId, escalationId: id, resolution: "use the first" } }]);

    const again = f.h.cp.ceo.resolveEscalation(f.run.runId, "use the second", f.ceo, { escalationId: id, idempotencyKey: "nb-2" });
    expect(again).toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT });
    expect(f.replies()).toHaveLength(1);
    expect(f.h.cp.ceo.openEscalationOf(f.run.runId)).toBeNull();
    const decision = f.h.cp.db.get<{ evidence_json: string }>(
      `SELECT evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION'`, [f.run.runId]);
    expect(JSON.parse(decision!.evidence_json)).toMatchObject({ escalation: true, escalationId: id, nonBlocking: true });
  } finally { f.h.cp.close(); }
});

it("refuses an unknown id, another run's escalation and a terminal run", () => {
  const f = fixture();
  try {
    const id = f.open(false, "q?");
    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "x", f.ceo, { escalationId: 999_999 }))
      .toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT });
    const contract = { goal: "other", why: "test", scope: [], nonGoals: [], acceptance: ["done"], priority: "NORMAL", humanGate: [], references: [] };
    const other = f.h.cp.runs.create({ kind: RunKind.PROJECT_BOOTSTRAP, executionMode: "STANDARD", contract: contract as never });
    if (!other.allowed) throw new Error(other.message);
    expect(f.h.cp.ceo.resolveEscalation(other.value.runId, "x", f.ceo, { escalationId: id }).allowed).toBe(false);
    expect(f.h.cp.runs.transition(f.run.runId, RunState.CANCELLED, "test").allowed).toBe(true);
    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "x", f.ceo, { escalationId: id }).allowed).toBe(false);
    expect(f.replies()).toHaveLength(0);
  } finally { f.h.cp.close(); }
});

it("a non-blocking answer beside a blocking escalation leaves the blocking one open and the run BLOCKED", () => {
  const f = fixture();
  try {
    const blocking = f.open(true, "blocking?");
    const side = f.open(false, "side?");
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.BLOCKED);

    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "side answer", f.ceo, { escalationId: side }).allowed).toBe(true);
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.BLOCKED);
    expect(f.h.cp.ceo.openEscalationOf(f.run.runId)).toEqual({ escalationId: blocking });

    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "main answer", f.ceo, { escalationId: blocking }).allowed).toBe(true);
    expect(f.h.cp.runs.get(f.run.runId)!.state).toBe(RunState.ACTIVE);
    expect(f.h.cp.ceo.openEscalationOf(f.run.runId)).toBeNull();
    expect(f.replies().map((r) => r.payload["escalationId"])).toEqual([side, blocking]);
  } finally { f.h.cp.close(); }
});

it("carries a non-blocking escalation's undelivered reply to the CTO's successor", () => {
  const f = fixture();
  try {
    const id = f.open(false, "carry?");
    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "carried answer", f.ceo, { escalationId: id }).allowed).toBe(true);
    const next = f.h.cp.sessions.create({ provider: "scripted", model: "test" });
    expect(f.h.cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
    const switched = f.h.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: f.run.projectId, sessionId: next.sessionId,
      reason: "holder restart", conversation: "REPLACED", takeover: true });
    expect(switched.allowed, switched.allowed ? "" : switched.message).toBe(true);
    const row = f.h.cp.db.get<{ status: string; target_session_id: string }>(
      `SELECT status, target_session_id FROM outbox WHERE run_id = ? AND kind = 'ESCALATION_REPLY'`, [f.run.runId]);
    expect(row).toEqual({ status: "PENDING", target_session_id: next.sessionId });
  } finally { f.h.cp.close(); }
});

it("an idempotent replay returns the run's real state", () => {
  const f = fixture();
  try {
    f.open(true, "blocking?");
    const side = f.open(false, "side?");
    const args = { escalationId: side, idempotencyKey: "replay-1" };
    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "a", f.ceo, args)).toMatchObject({ allowed: true, value: { state: RunState.BLOCKED } });
    expect(f.h.cp.ceo.resolveEscalation(f.run.runId, "a", f.ceo, args)).toMatchObject({ allowed: true, value: { state: RunState.BLOCKED } });
  } finally { f.h.cp.close(); }
});
