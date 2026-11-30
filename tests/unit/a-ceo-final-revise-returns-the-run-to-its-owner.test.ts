import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { BuzzAdapter, BuzzCliTransport } from "../../src/buzz/buzz-adapter.ts";
import { AgentOwnedWaits, DEFAULT_AGENT_WAIT_DEADLINES } from "../../src/ceo/agent-owned-waits.ts";
import { digestOf, sha256 } from "../../src/core/digest.ts";
import { allow, deny } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ArtifactKind, ExecutionMode, Role, RunState, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import type { OutboxMessage } from "../../src/outbox/outbox.ts";
import { SELF_CLAIM_EXECUTOR_KIND, SELF_CLAIM_PROTOCOL, isAdoptedCanonicalRuntime } from "../../src/registry/canonical-self-claim.ts";
import { withBootstrapRuntime } from "../helpers/bootstrap-cto-fixture.ts";
import { drivenPrimary, routeInBandWakes, workTurnsOf } from "../helpers/driven-primary-cto.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { type Harness, bindCeo, driveToReviewedCandidate, makeHarness, registerFixtureProject } from "../helpers/harness.ts";
import { callMcpToolOverSocket } from "../helpers/mcp-socket.ts";
import { TestProductionAdapter } from "../helpers/production-adapter.ts";

afterAll(cleanupTempDirs);

/**
 * The CEO's FINAL_REVISE of a STANDARD_WORK candidate at review is the approval of one next step: the run's own
 * owner revises it. That step is taken in the decision itself, through the one entry point every CEO decision
 * uses (`ProductionGate.submitCeoDecision`, behind `ceo_decision_submit`), and nothing has to nudge it afterwards:
 * not a second CEO call (`run_dispatch`), not the REVISION wait's reminders. What is outside that step — another
 * candidate, a project the owner suspended, the same decision or the old dispatch nudge again — changes nothing,
 * and a cancel that commits before the revision reaches the CTO stops it: no relay post, no provider call.
 */

const HOUR = 60 * 60 * 1000;
const RATIONALE = "add a regression test for the boundary";

type Reviewed = Awaited<ReturnType<typeof driveToReviewedCandidate>>;

/** A STANDARD_WORK candidate at CEO review, its packet built, as the CEO receives it. */
const atReview = async (harness: Harness, registeredProject?: Awaited<ReturnType<typeof registerFixtureProject>>): Promise<Reviewed> => {
  const driven = await driveToReviewedCandidate(harness, registeredProject ? { registeredProject } : {});
  await harness.cp.continuity.evaluate("test");
  const packet = harness.cp.ceo.buildPacket({
    runId: driven.runId,
    candidateSnapshotDigest: driven.candidateSnapshotDigest,
    approval: {
      runId: driven.runId,
      candidateSnapshotDigest: driven.candidateSnapshotDigest,
      resultSummary: "done",
      recommendation: "ship",
      residualRisk: [],
      approvedBySessionId: driven.ownerSessionId,
      approvedByGeneration: driven.ownerBindingGeneration,
      approvedAt: harness.clock.nowIso(),
    },
  });
  if (!packet.allowed) throw new Error(`${packet.reasonCode}: ${packet.message}`);
  expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
  // The owner's room already exists; who it is in that room is what lets the delivery sweep address it. Its first
  // RUN_DISPATCH is delivered and acknowledged, as a live daemon and CTO did long before the review.
  harness.cp.db.run(`UPDATE sessions SET buzz_actor_id = 'actor:cto' WHERE session_id = ?`, [driven.ownerSessionId]);
  await harness.buzzAdapter.deliverPending();
  const incarnation = harness.cp.sessions.require(driven.ownerSessionId).incarnation;
  for (const dispatch of harness.cp.outbox.listByRun(driven.runId).filter((message) => message.kind === MessageKind.RUN_DISPATCH)) {
    expect(harness.cp.outbox.acknowledge(dispatch.messageId, driven.ownerSessionId, driven.ownerBindingGeneration, incarnation).allowed).toBe(true);
  }
  return driven;
};

const finalRevise = (harness: Harness, driven: Reviewed, candidateSnapshotDigest = driven.candidateSnapshotDigest) =>
  harness.cp.ceo.submitCeoDecision({
    runId: driven.runId,
    decision: "FINAL_REVISE",
    candidateSnapshotDigest,
    ceoSessionId: harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId,
    rationale: RATIONALE,
  });

const count = (harness: Harness, sql: string, params: unknown[]): number =>
  harness.cp.db.get<{ n: number }>(sql, params)?.n ?? 0;

const revisionRequests = (harness: Harness, runId: string): OutboxMessage[] =>
  harness.cp.outbox.listByRun(runId).filter((message) => message.kind === MessageKind.REVISION_REQUEST);

/** What the returned step writes in the database: the run's instructions, its moves back to work, and anything run for it. */
const stepRows = (harness: Harness, runId: string) => ({
  runs: count(harness, `SELECT COUNT(*) AS n FROM runs`, []),
  instructions: harness.cp.outbox.listByRun(runId)
    .filter((message) => message.kind === MessageKind.REVISION_REQUEST || message.kind === MessageKind.RUN_DISPATCH).length,
  returnedToWork: count(
    harness,
    `SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'RUN_TRANSITION' AND run_id = ? AND json_extract(evidence_json, '$.to') = 'ACTIVE'`,
    [runId],
  ),
  executions: count(harness, `SELECT COUNT(*) AS n FROM task_executions WHERE run_id = ?`, [runId]),
  claims: count(harness, `SELECT COUNT(*) AS n FROM resource_claims WHERE run_id = ?`, [runId]),
  githubWrites: count(harness, `SELECT COUNT(*) AS n FROM github_receipts WHERE run_id = ?`, [runId]),
  sessions: count(harness, `SELECT COUNT(*) AS n FROM sessions`, []),
});

/** Every row the database holds about the run, for a refusal that must write nothing at all. */
const runRows = (harness: Harness, runId: string) => ({
  ...stepRows(harness, runId),
  audit: count(harness, `SELECT COUNT(*) AS n FROM audit_events WHERE run_id = ?`, [runId]),
  outbox: count(harness, `SELECT COUNT(*) AS n FROM outbox WHERE run_id = ?`, [runId]),
});

/** The host calls (model runtime invocations) and Buzz sends this process made, from the harness's doubles. */
const hostEffects = (harness: Harness, ownerSessionId: string) => {
  const address = harness.cp.sessions.require(ownerSessionId).buzzAddress;
  return {
    hostCalls: harness.scripted.invocations.length,
    sendsToOwner: harness.buzz.sent.filter((sent) => sent.channel === address).length,
  };
};

/** The approved step itself: ACTIVE under the same owner, and one revision, carrying the CEO's reason, to that session. */
const expectReturnedToOwner = (harness: Harness, driven: Reviewed): OutboxMessage => {
  const before = stepRows(harness, driven.runId);
  const revised = finalRevise(harness, driven);
  expect(revised, JSON.stringify(revised).slice(0, 600)).toMatchObject({ allowed: true, value: { state: RunState.ACTIVE } });
  expect(harness.cp.runs.require(driven.runId)).toMatchObject({
    state: RunState.ACTIVE,
    ownerSessionId: driven.ownerSessionId,
    ownerBindingGeneration: driven.ownerBindingGeneration,
  });
  expect(stepRows(harness, driven.runId)).toEqual({ ...before, instructions: before.instructions + 1, returnedToWork: before.returnedToWork + 1 });
  const requests = revisionRequests(harness, driven.runId);
  expect(requests).toEqual([expect.objectContaining({
    status: "PENDING",
    targetSessionId: driven.ownerSessionId,
    bindingGeneration: driven.ownerBindingGeneration,
    payload: expect.objectContaining({
      runId: driven.runId,
      decision: "FINAL_REVISE",
      candidateSnapshotDigest: driven.candidateSnapshotDigest,
      rationale: RATIONALE,
    }),
  })]);
  return requests[0]!;
};

const waitsOf = (harness: Harness): AgentOwnedWaits =>
  new AgentOwnedWaits({
    db: harness.cp.db,
    clock: harness.cp.clock,
    audit: harness.cp.audit,
    runs: harness.cp.runs,
    bindings: harness.cp.bindings,
    outbox: harness.cp.outbox,
    artifacts: harness.cp.artifacts,
    gate: harness.cp.ceo,
  }, { ...DEFAULT_AGENT_WAIT_DEADLINES, revisionMs: HOUR });

describe("a CEO FINAL_REVISE at review returns the run to its own owner in the decision, and nothing outside that step runs", () => {
  it("resumes after a restart: the same run and the same owner session continue the one revision, delivered exactly once, with no reminder owed", async () => {
    const first = makeHarness();
    const driven = await atReview(first);
    const request = expectReturnedToOwner(first, driven);
    // The daemon stops before its delivery sweep ran.
    first.cp.close();

    const second = makeHarness({ root: first.root, repoPath: first.repoPath, clock: first.clock });
    expect(second.cp.runs.require(driven.runId)).toMatchObject({
      state: RunState.ACTIVE,
      ownerSessionId: driven.ownerSessionId,
      ownerBindingGeneration: driven.ownerBindingGeneration,
    });
    const rowsAfterRestart = stepRows(second, driven.runId);
    expect((await second.buzzAdapter.deliverPending()).delivered.filter((id) => id === request.messageId)).toEqual([request.messageId]);
    expect((await second.buzzAdapter.deliverPending()).delivered).not.toContain(request.messageId);
    expect(hostEffects(second, driven.ownerSessionId)).toEqual({ hostCalls: 0, sendsToOwner: 1 });
    expect(revisionRequests(second, driven.runId)).toEqual([expect.objectContaining({ messageId: request.messageId, status: "SENT" })]);
    expect(stepRows(second, driven.runId)).toEqual(rowsAfterRestart);

    // Nobody has to be reminded: the run is not waiting on the CEO, so the REVISION wait's ladder never starts.
    const waits = waitsOf(second);
    for (let step = 0; step < 3; step += 1) {
      second.clock.advance(HOUR);
      expect((await waits.sweep(() => undefined)).taken.filter((taken) => taken.runId === driven.runId)).toEqual([]);
    }
    expect(second.cp.runs.require(driven.runId).state).toBe(RunState.ACTIVE);
  });

  it("wrong scope: a FINAL_REVISE naming a candidate other than the run's current one is refused before anything is written or sent", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const rows = runRows(harness, driven.runId);
    const effects = hostEffects(harness, driven.ownerSessionId);

    const stale = finalRevise(harness, driven, `sha256:${"0".repeat(64)}`);
    expect(stale).toMatchObject({ allowed: false, reasonCode: ReasonCode.EVIDENCE_STALE });
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(runRows(harness, driven.runId)).toEqual(rows);
    await harness.buzzAdapter.deliverPending();
    expect(hostEffects(harness, driven.ownerSessionId)).toEqual(effects);

    // The decision on the candidate the CEO was shown is the approved step, and it is taken.
    expectReturnedToOwner(harness, driven);
  });

  it("withdrawn approval: once the owner suspended the project, the FINAL_REVISE is recorded and the run is neither returned to work nor anyone told", async () => {
    const control = makeHarness();
    expectReturnedToOwner(control, await atReview(control));

    const harness = makeHarness();
    const driven = await atReview(harness);
    expect(harness.cp.projects.setSuspended(driven.projectId, true, true).allowed).toBe(true);
    const rows = stepRows(harness, driven.runId);
    const effects = hostEffects(harness, driven.ownerSessionId);

    expect(finalRevise(harness, driven)).toMatchObject({ allowed: true, value: { state: RunState.REVISION_REQUIRED } });
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.REVISION_REQUIRED);
    expect(stepRows(harness, driven.runId)).toEqual(rows);
    await harness.buzzAdapter.deliverPending();
    expect(hostEffects(harness, driven.ownerSessionId)).toEqual(effects);
    // The explicit door refuses it for the same reason, so the run waits for the owner, as before.
    expect(await harness.cp.runs.dispatch(driven.runId)).toMatchObject({ allowed: false, reasonCode: ReasonCode.RUN_QUEUED_AWAITING_CTO });
    expect(stepRows(harness, driven.runId)).toEqual(rows);
  });

  it("duplicate: the same FINAL_REVISE again, and the CEO's old run_dispatch nudge, change nothing, before and after a restart", async () => {
    const first = makeHarness();
    const driven = await atReview(first);
    const request = expectReturnedToOwner(first, driven);
    const rows = runRows(first, driven.runId);
    const effects = hostEffects(first, driven.ownerSessionId);

    expect(finalRevise(first, driven)).toMatchObject({ allowed: false, reasonCode: ReasonCode.RUN_TRANSITION_ILLEGAL });
    expect(await first.cp.runs.dispatch(driven.runId)).toMatchObject({ allowed: false, reasonCode: ReasonCode.RUN_TRANSITION_ILLEGAL });
    expect(runRows(first, driven.runId)).toEqual(rows);
    expect(hostEffects(first, driven.ownerSessionId)).toEqual(effects);
    first.cp.close();

    const second = makeHarness({ root: first.root, repoPath: first.repoPath, clock: first.clock });
    expect(finalRevise(second, driven)).toMatchObject({ allowed: false, reasonCode: ReasonCode.RUN_TRANSITION_ILLEGAL });
    expect(await second.cp.runs.dispatch(driven.runId)).toMatchObject({ allowed: false, reasonCode: ReasonCode.RUN_TRANSITION_ILLEGAL });
    expect(runRows(second, driven.runId)).toEqual(rows);
    await second.buzzAdapter.deliverPending();
    await second.buzzAdapter.deliverPending();
    expect(hostEffects(second, driven.ownerSessionId)).toEqual({ hostCalls: 0, sendsToOwner: 1 });
    expect(revisionRequests(second, driven.runId)).toEqual([expect.objectContaining({ messageId: request.messageId, status: "SENT" })]);
  });
});

describe("a revision not yet sent ends with its run, and a failed CTO session never costs the CEO its decision", () => {
  /** What the cancelled run's CTO got or started: the request's posts, its turns and its task executions. */
  const ctoWork = (harness: Harness, runId: string, messageId: string) => ({
    posts: harness.buzz.sent.filter((sent) => sent.content.includes(messageId)).length,
    hostCalls: harness.scripted.invocations.length,
    executions: count(harness, `SELECT COUNT(*) AS n FROM task_executions WHERE run_id = ?`, [runId]),
  });
  const outboxRow = (harness: Harness, messageId: string) =>
    harness.cp.db.get<{ status: string; reason_code: string | null }>(`SELECT status, reason_code FROM outbox WHERE message_id = ?`, [messageId]);

  it("withdrawal while PENDING: a run cancelled before the sweep makes 0 CTO sends and starts 0 CTO work", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const request = expectReturnedToOwner(harness, driven);
    const before = ctoWork(harness, driven.runId, request.messageId);

    expect(harness.cp.runs.cancel(driven.runId, "the CEO cancels the run")).toMatchObject({ allowed: true, value: { state: RunState.CANCELLED } });
    expect(outboxRow(harness, request.messageId)).toEqual({ status: "REJECTED", reason_code: ReasonCode.RUN_ALREADY_TERMINAL });
    expect(harness.cp.outbox.pendingInBandFor(driven.ownerSessionId, harness.cp.sessions.require(driven.ownerSessionId).incarnation)).toEqual([]);
    expect((await harness.buzzAdapter.deliverPending()).delivered).not.toContain(request.messageId);
    expect(ctoWork(harness, driven.runId, request.messageId)).toEqual({ ...before, posts: 0 });
  });

  it("withdrawal after the claim: a cancel that commits between the sweep's claim and its post makes 0 CTO sends and starts 0 CTO work", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const request = expectReturnedToOwner(harness, driven);
    const before = ctoWork(harness, driven.runId, request.messageId);
    // The sweep claims its batch first and posts each row after; the cancel commits in between.
    const claim = harness.cp.outbox.claimDeliverable.bind(harness.cp.outbox);
    const claims = vi.spyOn(harness.cp.outbox, "claimDeliverable").mockImplementationOnce((limit?: number) => {
      const claimed = claim(limit);
      expect(claimed.map((message) => message.messageId)).toContain(request.messageId);
      expect(harness.cp.outbox.get(request.messageId)?.status).toBe("IN_FLIGHT");
      expect(harness.cp.runs.cancel(driven.runId, "the CEO cancels the run").allowed).toBe(true);
      return claimed;
    });

    expect((await harness.buzzAdapter.deliverPending()).delivered).not.toContain(request.messageId);
    expect(claims).toHaveBeenCalledTimes(1);
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.CANCELLED);
    expect(outboxRow(harness, request.messageId)).toEqual({ status: "REJECTED", reason_code: ReasonCode.RUN_ALREADY_TERMINAL });
    expect(ctoWork(harness, driven.runId, request.messageId)).toEqual({ ...before, posts: 0 });
  });

  it("a pinned CTO session in ERROR: the decision is recorded once at REVISION_REQUIRED, nothing is sent, and run_dispatch staffs the replacement", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: driven.projectId });
    expect(harness.cp.sessions.transition(driven.ownerSessionId, SessionLifecycle.ERROR, "provider session lost").allowed).toBe(true);
    expect(harness.cp.bindings.active(roleKey)).toMatchObject({ sessionId: driven.ownerSessionId, bindingGeneration: driven.ownerBindingGeneration });
    const rows = stepRows(harness, driven.runId);
    const effects = hostEffects(harness, driven.ownerSessionId);

    expect(finalRevise(harness, driven)).toMatchObject({ allowed: true, value: { state: RunState.REVISION_REQUIRED } });
    expect(harness.cp.audit.forRun(driven.runId).filter((entry) => entry.kind === "CEO_DECISION")).toEqual([
      expect.objectContaining({ evidence: expect.objectContaining({ decision: "FINAL_REVISE", rationale: RATIONALE }) }),
    ]);
    expect(stepRows(harness, driven.runId)).toEqual(rows);
    await harness.buzzAdapter.deliverPending();
    expect(hostEffects(harness, driven.ownerSessionId)).toEqual(effects);

    // The existing door: run_dispatch staffs a replacement CTO and pins it.
    const dispatched = await harness.cp.runs.dispatch(driven.runId);
    expect(dispatched, JSON.stringify(dispatched).slice(0, 600)).toMatchObject({ allowed: true, value: { state: RunState.ACTIVE } });
    if (!dispatched.allowed) return;
    expect(dispatched.value.ownerSessionId).not.toBe(driven.ownerSessionId);
    expect(dispatched.value.ownerBindingGeneration).toBeGreaterThan(driven.ownerBindingGeneration);
  });

  it("any other refusal of the return is the decision's: it fails loudly and rolls the decision back", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const rows = runRows(harness, driven.runId);
    const enqueue = harness.cp.outbox.enqueue.bind(harness.cp.outbox);
    vi.spyOn(harness.cp.outbox, "enqueue").mockImplementation((message) => message.kind === MessageKind.REVISION_REQUEST
      ? deny(ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH, "forced refusal", {})
      : enqueue(message));

    expect(finalRevise(harness, driven)).toMatchObject({ allowed: false, reasonCode: ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH });
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(runRows(harness, driven.runId)).toEqual(rows);
  });
});

describe("a cancel that commits first stops the revision at the relay and at the provider; a failed CTO's decision stays refused unless dispatch replaces it", () => {
  /** The decision and everything it would write are absent: refused, rolled back, the run still at review. */
  const expectRefusedAndRolledBack = (harness: Harness, driven: Reviewed, rows: ReturnType<typeof runRows>): void => {
    expect(finalRevise(harness, driven)).toMatchObject({ allowed: false, reasonCode: ReasonCode.OUTBOX_TARGET_NOT_CURRENT });
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(harness.cp.audit.forRun(driven.runId).filter((entry) => entry.kind === "CEO_DECISION")).toEqual([]);
    expect(runRows(harness, driven.runId)).toEqual(rows);
  };

  it("relay: a Buzz CLI child that has read the revision and not yet posted posts nothing once the cancel commits", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const request = expectReturnedToOwner(harness, driven);
    const dir = tempDir("acp-buzz-child-");
    const binary = join(dir, "buzz");
    const ready = join(dir, "ready");
    const proceed = join(dir, "proceed");
    const posted = join(dir, "posted");
    // A stand-in for the CLI: it reads the whole envelope, waits to be released, and only then posts.
    writeFileSync(binary, [
      `#!${process.execPath}`,
      'const { writeFileSync, existsSync } = require("node:fs");',
      'let body = ""; process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { body += chunk; });',
      'process.stdin.on("end", () => {',
      `  writeFileSync(${JSON.stringify(ready)}, body);`,
      "  const wait = setInterval(() => {",
      `    if (!existsSync(${JSON.stringify(proceed)})) return;`,
      "    clearInterval(wait);",
      `    writeFileSync(${JSON.stringify(posted)}, body);`,
      '    console.log(JSON.stringify({ accepted: true, event_id: "relay-accepted", mention_pubkeys: ["actor:cto"] }));',
      "  }, 10);",
      "});",
    ].join("\n"), { mode: 0o700 });
    const { cp } = harness;
    const adapter = new BuzzAdapter(cp.db, cp.clock, cp.audit, cp.sessions, cp.bindings, cp.outbox, new BuzzCliTransport(binary));
    const sweeping = adapter.deliverPending();
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 20_000 });
      expect(readFileSync(ready, "utf8")).toContain(request.messageId);
      expect(cp.outbox.get(request.messageId)?.status).toBe("IN_FLIGHT");
      expect(cp.runs.cancel(driven.runId, "the CEO cancels the run")).toMatchObject({ allowed: true, value: { state: RunState.CANCELLED } });
    } finally {
      writeFileSync(proceed, "");
    }
    expect((await sweeping).delivered).not.toContain(request.messageId);
    expect(existsSync(posted), "the child posted a withdrawn revision").toBe(false);
    expect(cp.outbox.get(request.messageId)?.status).toBe("REJECTED");
    expect(cp.db.get(`SELECT outcome FROM outbox_sent_destinations WHERE message_id = ? AND outcome = 'ACCEPTED'`, [request.messageId])).toBeUndefined();
  });

  it("provider: a driven CTO's wake whose run is cancelled during its credential preparation makes no provider call", async () => {
    await withBootstrapRuntime(async (fixture) => {
      const h = fixture.harness;
      h.cp.providers.registerForRole(fixture.claude, Role.PRIMARY_CTO);
      const project = await registerFixtureProject(h, "driven-revision");
      const bootstrap = await fixture.dispatchBootstrap();
      const drivenBinding = await h.cp.cto.ensureDrivenPrimaryCto(project.projectId, bootstrap.runId);
      if (!drivenBinding.allowed) throw new Error(drivenBinding.message);
      const driven = await atReview(h, project);
      expect(driven.ownerSessionId).toBe(drivenBinding.value.sessionId);
      routeInBandWakes(fixture);
      const callsBefore = workTurnsOf(fixture, driven.ownerSessionId);
      const cancelledAt: string[] = [];
      h.cp.sessionRuntime.attach({ delivery: {
        prepare: async () => {
          expect(h.cp.runs.cancel(driven.runId, "the CEO cancels the run")).toMatchObject({ allowed: true, value: { state: RunState.CANCELLED } });
          cancelledAt.push(h.cp.runs.require(driven.runId).state);
          return fixture.drivenDoor.prepare();
        },
        provision: (credential) => fixture.drivenDoor.provision(credential),
        withdraw: (externalSessionId) => fixture.drivenDoor.withdraw(externalSessionId),
      } });
      const request = expectReturnedToOwner(h, driven);
      await vi.waitFor(() => expect(h.cp.sessionRuntime.turnInProgress(driven.ownerSessionId)).toBe(false), { timeout: 20_000 });
      expect(cancelledAt).toEqual([RunState.CANCELLED]);
      expect(h.cp.outbox.get(request.messageId)?.status).toBe("REJECTED");
      expect(workTurnsOf(fixture, driven.ownerSessionId) - callsBefore, "provider calls after the cancel committed").toBe(0);
    });
  });

  it("driven CTO in ERROR: dispatch has no replacement for it, so the FINAL_REVISE stays refused and rolls back", async () => {
    await withBootstrapRuntime(async (fixture) => {
      const h = fixture.harness;
      h.cp.providers.registerForRole(fixture.claude, Role.PRIMARY_CTO);
      const project = await registerFixtureProject(h, "driven-error");
      const bootstrap = await fixture.dispatchBootstrap();
      const drivenBinding = await h.cp.cto.ensureDrivenPrimaryCto(project.projectId, bootstrap.runId);
      if (!drivenBinding.allowed) throw new Error(drivenBinding.message);
      const driven = await atReview(h, project);
      expect(driven.ownerSessionId).toBe(drivenBinding.value.sessionId);
      expect(h.cp.sessions.transition(driven.ownerSessionId, SessionLifecycle.ERROR, "provider session lost").allowed).toBe(true);
      expectRefusedAndRolledBack(h, driven, runRows(h, driven.runId));
    });
  });

  it("stale pin: once the conversation moved to a new READY session at the same generation, an ERROR on the old one keeps the refusal", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const original = harness.cp.sessions.require(driven.ownerSessionId);
    const incoming = harness.cp.sessions.create({ provider: original.provider, model: original.model });
    expect(harness.cp.sessions.transition(incoming.sessionId, SessionLifecycle.READY, "same conversation").allowed).toBe(true);
    const moved = harness.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: driven.projectId, sessionId: incoming.sessionId,
      conversation: "SURVIVED", reason: "the same conversation moved to a new runtime" });
    expect(moved).toMatchObject({ allowed: true, value: { sessionId: incoming.sessionId, bindingGeneration: driven.ownerBindingGeneration } });
    expect(harness.cp.runs.require(driven.runId).ownerSessionId).toBe(original.sessionId);
    const rows = runRows(harness, driven.runId);

    expectRefusedAndRolledBack(harness, driven, rows);
    expect(harness.cp.sessions.transition(original.sessionId, SessionLifecycle.ERROR, "outgoing runtime lost").allowed).toBe(true);
    expectRefusedAndRolledBack(harness, driven, rows);
  });
});

describe("overlapping sends, a mixed driven wake and an older-generation pin", () => {
  const CONTRACT = {
    goal: "a second run", why: "the mixed wake", scope: ["src/app.js"], nonGoals: [], acceptance: ["verify.js exits 0"],
    priority: "NORMAL" as const, humanGate: [], references: [],
  };
  /** A run of `projectId` created and dispatched to its CTO. */
  const dispatchedRun = async (harness: Harness, projectId: string) => {
    const repositoryId = harness.cp.repositories.byProject(projectId)[0]!.repositoryId;
    const created = harness.cp.runs.create({ projectId, executionMode: ExecutionMode.STANDARD, contract: CONTRACT,
      repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }] });
    if (!created.allowed) throw new Error(created.message);
    const dispatched = await harness.cp.runs.dispatch(created.value.runId);
    if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
    return dispatched.value;
  };

  it("two sends of one revision, to the replaced and to the successor's room: a cancel aborts both, and neither posts", async () => {
    const harness = makeHarness();
    const driven = await atReview(harness);
    const request = expectReturnedToOwner(harness, driven);
    const dir = tempDir("acp-buzz-overlap-");
    const binary = join(dir, "buzz");
    const release = join(dir, "release");
    const marker = (recipient: string, state: string) => join(dir, `${recipient.replace(/[^a-z]/g, "")}-${state}`);
    // A stand-in for the CLI: it reads the envelope, marks itself ready, and posts only once released.
    writeFileSync(binary, [
      `#!${process.execPath}`,
      'const { writeFileSync, existsSync } = require("node:fs");',
      'const argv = process.argv; const recipient = argv[argv.indexOf("--mention") + 1];',
      `const path = (state) => ${JSON.stringify(`${dir}/`)} + recipient.replace(/[^a-z]/g, "") + "-" + state;`,
      'process.stdin.resume();',
      'process.stdin.on("end", () => {',
      '  writeFileSync(path("ready"), "");',
      "  const wait = setInterval(() => {",
      `    if (!existsSync(${JSON.stringify(release)})) return;`,
      "    clearInterval(wait);",
      '    writeFileSync(path("posted"), "");',
      '    console.log(JSON.stringify({ accepted: true, event_id: "posted", mention_pubkeys: [recipient] }));',
      "  }, 10);",
      "});",
    ].join("\n"), { mode: 0o700 });
    const { cp } = harness;
    const adapter = new BuzzAdapter(cp.db, cp.clock, cp.audit, cp.sessions, cp.bindings, cp.outbox, new BuzzCliTransport(binary));
    const sweeps: Array<Promise<unknown>> = [];
    try {
      sweeps.push(adapter.deliverPending());
      await vi.waitFor(() => expect(existsSync(marker("actor:cto", "ready"))).toBe(true), { timeout: 20_000 });
      // The CTO is replaced while the first send is still under way; the revision goes to the successor's room.
      const owner = cp.sessions.require(driven.ownerSessionId);
      const next = cp.sessions.create({ provider: owner.provider, model: owner.model, buzzAddress: "successor-room" });
      expect(cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "the successor is ready").allowed).toBe(true);
      cp.db.run(`UPDATE sessions SET buzz_actor_id = 'actor:successor' WHERE session_id = ?`, [next.sessionId]);
      expect(cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: driven.projectId, sessionId: next.sessionId,
        conversation: "REPLACED", reason: "the CTO is replaced", takeover: true }).allowed).toBe(true);
      expect(cp.outbox.get(request.messageId)).toMatchObject({ status: "PENDING", targetSessionId: next.sessionId });
      sweeps.push(adapter.deliverPending());
      await vi.waitFor(() => expect(existsSync(marker("actor:successor", "ready"))).toBe(true), { timeout: 20_000 });

      expect(cp.runs.cancel(driven.runId, "the CEO cancels the run")).toMatchObject({ allowed: true, value: { state: RunState.CANCELLED } });
      expect(cp.outbox.get(request.messageId)?.status).toBe("REJECTED");
    } finally {
      writeFileSync(release, "");
      await Promise.allSettled(sweeps);
    }
    expect(existsSync(marker("actor:cto", "posted")), "the first child posted a withdrawn revision").toBe(false);
    expect(existsSync(marker("actor:successor", "posted")), "the second child posted a withdrawn revision").toBe(false);
  });

  it("a mixed driven wake: the live run's dispatch still runs the turn, and role_dispatch_pending does not hand over the cancelled run's", async () => {
    await withBootstrapRuntime(async (fixture) => {
      const h = fixture.harness;
      const { cp } = h;
      const { binding } = await drivenPrimary(fixture, "mixed-ended");
      // Wakes are driven by hand here, so both dispatches are queued before one turn serves them.
      cp.outbox.attachInBandWake(async () => allow(ReasonCode.OK, undefined));
      const ended = await dispatchedRun(h, "mixed-ended");
      const live = await dispatchedRun(h, "mixed-ended");
      const dispatchOf = (runId: string) => cp.outbox.listByRun(runId).find((message) => message.kind === MessageKind.RUN_DISPATCH)!.messageId;
      const endedId = dispatchOf(ended.runId);
      const liveId = dispatchOf(live.runId);
      cp.sessionRuntime.attach({ delivery: {
        prepare: async () => {
          expect(cp.runs.cancel(ended.runId, "the CEO cancels one run").allowed).toBe(true);
          return fixture.drivenDoor.prepare();
        },
        provision: (credential) => fixture.drivenDoor.provision(credential),
        withdraw: (externalSessionId) => fixture.drivenDoor.withdraw(externalSessionId),
      } });
      const handed: string[] = [];
      fixture.claude.onWorkTurn = async (_request, credential) => {
        if (credential?.sessionId !== binding.sessionId) return;
        const pending = await callMcpToolOverSocket(fixture.ctoSocket,
          { token: credential.token ?? "", sessionId: credential.sessionId, sessionSecret: credential.sessionSecret },
          "role_dispatch_pending", {});
        handed.push(...(pending["value"] as { messages: Array<{ messageId: string }> }).messages.map((message) => message.messageId));
      };
      const callsBefore = workTurnsOf(fixture, binding.sessionId);
      expect(cp.sessionRuntime.wake(binding.roleKey, [endedId, liveId].map((id) => ({ id, kind: "in-band dispatch" }))).allowed).toBe(true);
      await vi.waitFor(() => expect(cp.sessionRuntime.turnInProgress(binding.sessionId)).toBe(false), { timeout: 20_000 });
      expect(workTurnsOf(fixture, binding.sessionId) - callsBefore).toBe(1);
      expect(handed).toContain(liveId);
      expect(handed, "the cancelled run's dispatch was handed to the CTO").not.toContain(endedId);
    });
  });

  it("an older-generation pin: after a revoke and a successor at the next generation, FINAL_REVISE is refused and rolls back", async () => {
    const harness = makeHarness();
    const { cp } = harness;
    const { projectId } = await registerFixtureProject(harness);
    const ceoSessionId = bindCeo(harness);
    const run = await dispatchedRun(harness, projectId);
    expect(cp.runs.transition(run.runId, RunState.BLOCKED, "held").allowed).toBe(true);
    expect(cp.bindings.revoke(run.ownerRoleKey!, "the holder was lost", { allowBlockedRuns: true }).allowed).toBe(true);
    expect(cp.sessions.transition(run.ownerSessionId!, SessionLifecycle.ERROR, "the holder was lost").allowed).toBe(true);
    const next = cp.sessions.create({ provider: "scripted", model: "scripted-cto" });
    expect(cp.sessions.transition(next.sessionId, SessionLifecycle.READY, "the successor is ready").allowed).toBe(true);
    expect(cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId, sessionId: next.sessionId }))
      .toMatchObject({ allowed: true, value: { bindingGeneration: run.ownerBindingGeneration! + 1 } });
    // The run resumes, and reaches review, still pinned to the older generation.
    expect(cp.runs.transition(run.runId, RunState.ACTIVE, "the held run resumes").allowed).toBe(true);
    expect(cp.runs.require(run.runId)).toMatchObject({ ownerSessionId: run.ownerSessionId, ownerBindingGeneration: run.ownerBindingGeneration });
    expect(cp.runs.transition(run.runId, RunState.READY_FOR_CEO_REVIEW, "at review").allowed).toBe(true);
    const rows = runRows(harness, run.runId);
    // Stands in for the production-ready packet; the decision under test is the return, not the packet.
    const latest = cp.artifacts.latestForSnapshot.bind(cp.artifacts);
    vi.spyOn(cp.artifacts, "latestForSnapshot").mockImplementation((id, kind, digest) =>
      kind === ArtifactKind.PRODUCTION_READY_PACKET && id === run.runId
        ? { content: {} } as ReturnType<typeof cp.artifacts.latestForSnapshot>
        : latest(id, kind, digest));

    expect(cp.ceo.submitCeoDecision({ runId: run.runId, ceoSessionId, decision: "FINAL_REVISE",
      candidateSnapshotDigest: "sha256:candidate", rationale: RATIONALE }))
      .toMatchObject({ allowed: false, reasonCode: ReasonCode.OUTBOX_TARGET_NOT_CURRENT });
    expect(cp.runs.require(run.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(cp.audit.forRun(run.runId).filter((entry) => entry.kind === "CEO_DECISION")).toEqual([]);
    expect(runRows(harness, run.runId)).toEqual(rows);
  });
});

describe("an adopted canonical PRIMARY_CTO in ERROR", () => {
  it("the current holder at the run's generation, adopted canonical, in ERROR: FINAL_REVISE is refused OUTBOX_TARGET_NOT_CURRENT and nothing changes", async () => {
    const harness = makeHarness();
    const project = await registerFixtureProject(harness);
    // The PRIMARY_CTO is bound the way the canonical self-claim binds one (`a-canonical-cto-receives-its-dispatch-in-band`).
    harness.cp.providers.register(new TestProductionAdapter(harness.clock, "claude"));
    const startToken = readProcessStartToken(process.pid);
    if (startToken === null) throw new Error("this platform cannot read the test process's own start token");
    const canonical = harness.cp.sessions.create({ provider: "claude", model: "claude-cli", osPid: process.pid, osStartedAt: startToken });
    expect(harness.cp.sessions.transition(canonical.sessionId, SessionLifecycle.READY, "canonical self-claim").allowed).toBe(true);
    const conversation = "55555555-5555-4555-8555-555555555555";
    const claimed = { executorKind: SELF_CLAIM_EXECUTOR_KIND, targetLocator: conversation, targetLocatorDigest: sha256(conversation) };
    const bound = harness.cp.bindings.bind({
      role: Role.PRIMARY_CTO, projectId: project.projectId, sessionId: canonical.sessionId, mode: "PREFERRED",
      authenticatedTarget: {
        claimed, protocolVersion: SELF_CLAIM_PROTOCOL,
        attestationDigest: digestOf({ fixture: "final-revise-canonical-error", sessionId: canonical.sessionId }),
        verify: () => claimed,
      },
    });
    if (!bound.allowed) throw new Error(bound.message);
    const driven = await atReview(harness, project);
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: project.projectId });
    expect(driven).toMatchObject({ ownerSessionId: canonical.sessionId, ownerBindingGeneration: bound.value.bindingGeneration });
    expect(harness.cp.sessions.transition(canonical.sessionId, SessionLifecycle.ERROR, "the canonical CTO's process was lost").allowed).toBe(true);
    // Still the role's current holder at the run's generation, adopted canonical: the only thing wrong is the session,
    // and dispatch has no replacement for it (its own conversation re-claims the role).
    expect(harness.cp.bindings.active(roleKey)).toMatchObject({ sessionId: canonical.sessionId, bindingGeneration: driven.ownerBindingGeneration });
    expect(isAdoptedCanonicalRuntime(harness.cp.db, canonical.sessionId, bound.value.assignmentId)).toBe(true);
    expect(harness.cp.cto.replacesFailedPrimaryCto(project.projectId, canonical.sessionId, driven.ownerBindingGeneration)).toBe(false);

    /** Everything the decision could change: the run row, every table it could write, and the owner's session and binding. */
    const state = () => ({
      run: harness.cp.db.get(`SELECT * FROM runs WHERE run_id = ?`, [driven.runId]),
      tables: Object.fromEntries(["outbox", "audit_events", "run_artifacts", "tasks", "task_executions", "resource_claims",
        "github_receipts", "sessions", "assignments"].map((table) => [table, count(harness, `SELECT COUNT(*) AS n FROM ${table}`, [])])),
      session: harness.cp.db.get(`SELECT * FROM sessions WHERE session_id = ?`, [canonical.sessionId]),
      binding: harness.cp.bindings.active(roleKey),
    });
    const before = state();

    expect(finalRevise(harness, driven)).toMatchObject({ allowed: false, reasonCode: ReasonCode.OUTBOX_TARGET_NOT_CURRENT });
    expect(harness.cp.runs.require(driven.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(harness.cp.audit.forRun(driven.runId).filter((entry) => entry.kind === "CEO_DECISION")).toEqual([]);
    expect(state().tables.outbox).toBe(before.tables.outbox);
    expect(state()).toEqual(before);
  });
});
