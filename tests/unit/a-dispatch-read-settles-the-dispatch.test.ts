import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { AgentOwnedWaits } from "../../src/ceo/agent-owned-waits.ts";
import { digestOf, sha256 } from "../../src/core/digest.ts";
import { allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { DEFAULT_DEADLINES } from "../../src/doctor/watchdog.ts";
import { ArtifactKind, ExecutionMode, Role, RunState, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { createCtoMcpPort, createCtoServer } from "../../src/mcp/cto-server.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { IN_BAND_REWAKE_MS } from "../../src/outbox/outbox.ts";
import { SELF_CLAIM_EXECUTOR_KIND, SELF_CLAIM_PROTOCOL } from "../../src/registry/canonical-self-claim.ts";
import { planRecoveryTriggerKind } from "../../src/runtime/provisioned-session-runtime.ts";
import { withBootstrapRuntime } from "../helpers/bootstrap-cto-fixture.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { callCtoTool as callCto } from "../helpers/cto-tool.ts";
import { bindCeo, makeHarness, registerFixtureProject, type Harness } from "../helpers/harness.ts";
import { TestProductionAdapter } from "../helpers/production-adapter.ts";
import { scriptBootstrapOwner } from "../helpers/scripted-bootstrap-owner.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

/**
 * #1440 — delivery is the acknowledgement. `role_dispatch_pending` settles the in-band rows it
 * returns (`Outbox.takeInBandFor`), so no CTO is asked to acknowledge mail the daemon already handed
 * over. A lost turn after the read is covered by run state, not by the outbox: bootstrap plan recovery
 * for a BOOTSTRAP_CTO, and the watchdog's run-progress route for every run.
 */

const CONVERSATION = "55555555-5555-4555-8555-555555555555";

const outboxStatus = (h: Harness, messageId: string): string | undefined =>
  h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [messageId])?.status;

const ackedInBand = (h: Harness): string[] =>
  h.cp.audit.byKind("OUTBOX_ACKED_IN_BAND").map((row) => (row.evidence as { messageId: string }).messageId);

const listed = (result: Record<string, unknown>): Array<{ messageId: string; kind: string }> =>
  (result["value"] as { messages: Array<{ messageId: string; kind: string }> }).messages;

/** A run dispatched to a PRIMARY_CTO bound the way the canonical self-claim binds one, so its rows are in band. */
const dispatchedToCanonical = async () => {
  const h = makeHarness();
  const { projectId, repositoryId } = await registerFixtureProject(h);
  h.cp.providers.register(new TestProductionAdapter(h.clock, "claude"));
  const token = readProcessStartToken(process.pid);
  if (token === null) throw new Error("this platform cannot read the test process's own start token");
  const session = h.cp.sessions.create({ provider: "claude", model: "claude-cli", osPid: process.pid, osStartedAt: token });
  expect(h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "canonical self-claim").allowed).toBe(true);
  const claimed = { executorKind: SELF_CLAIM_EXECUTOR_KIND, targetLocator: CONVERSATION, targetLocatorDigest: sha256(CONVERSATION) };
  const bound = h.cp.bindings.bind({
    role: Role.PRIMARY_CTO,
    projectId,
    sessionId: session.sessionId,
    mode: "PREFERRED",
    authenticatedTarget: {
      claimed,
      protocolVersion: SELF_CLAIM_PROTOCOL,
      attestationDigest: digestOf({ fixture: "dispatch-read-settles", sessionId: session.sessionId }),
      verify: () => claimed,
    },
  });
  if (!bound.allowed) throw new Error(bound.message);
  h.cp.outbox.attachInBandWake(async () => allow(ReasonCode.OK, undefined));
  const run = h.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: { goal: "a dispatched run", why: "its read is its receipt", scope: [], nonGoals: [], acceptance: ["tests pass"],
      priority: "NORMAL", humanGate: [], references: [] },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!run.allowed) throw new Error(run.message);
  const dispatched = await h.cp.runs.dispatch(run.value.runId);
  if (!dispatched.allowed) throw new Error(`dispatch refused: ${dispatched.reasonCode} ${dispatched.message}`);
  const dispatch = h.cp.db.get<{ message_id: string }>(
    `SELECT message_id FROM outbox WHERE run_id = ? AND kind = 'RUN_DISPATCH'`,
    [run.value.runId],
  );
  if (!dispatch) throw new Error("the dispatch enqueued no RUN_DISPATCH row");
  return {
    h,
    projectId,
    runId: run.value.runId,
    roleKey: roleKeyFor(Role.PRIMARY_CTO, { projectId }),
    generation: bound.value.bindingGeneration,
    peer: { sessionId: session.sessionId, incarnation: h.cp.sessions.require(session.sessionId).incarnation },
    messageId: dispatch.message_id,
  };
};

describe("#1440 — role_dispatch_pending settles what it returns", () => {
  it("(a) returns a RUN_DISPATCH once: the read moves it PENDING -> ACKED with OUTBOX_ACKED_IN_BAND, and a second read returns nothing", async () => {
    const f = await dispatchedToCanonical();
    try {
      expect(outboxStatus(f.h, f.messageId)).toBe("PENDING");
      const first = await callCto(f.h, f.peer, "role_dispatch_pending");
      expect(first).toMatchObject({ ok: true });
      expect(listed(first).map((m) => [m.messageId, m.kind])).toEqual([[f.messageId, MessageKind.RUN_DISPATCH]]);
      expect(outboxStatus(f.h, f.messageId)).toBe("ACKED");
      expect(ackedInBand(f.h)).toEqual([f.messageId]);
      expect(f.h.cp.audit.byKind("OUTBOX_ACKED_IN_BAND")[0]).toMatchObject({
        runId: f.runId, sessionId: f.peer.sessionId, roleKey: f.roleKey,
        evidence: { messageId: f.messageId, kind: MessageKind.RUN_DISPATCH, bindingGeneration: f.generation },
      });

      expect(listed(await callCto(f.h, f.peer, "role_dispatch_pending"))).toEqual([]);
      expect(ackedInBand(f.h)).toEqual([f.messageId]);
    } finally {
      f.h.cp.close();
    }
  });

  it("(b) a read by another incarnation, another session, or for a generation the session does not hold returns nothing and writes nothing", async () => {
    const f = await dispatchedToCanonical();
    try {
      expect(f.h.cp.outbox.takeInBandFor(f.peer.sessionId, "a-replaced-incarnation")).toEqual([]);
      const other = f.h.cp.sessions.create({ provider: "claude", model: "claude-cli" });
      expect(f.h.cp.sessions.transition(other.sessionId, SessionLifecycle.READY, "another runtime").allowed).toBe(true);
      const otherPeer = { sessionId: other.sessionId, incarnation: f.h.cp.sessions.require(other.sessionId).incarnation };
      expect(listed(await callCto(f.h, otherPeer, "role_dispatch_pending"))).toEqual([]);
      expect(await callCto(f.h, { sessionId: f.peer.sessionId, incarnation: "a-replaced-incarnation" }, "role_dispatch_pending"))
        .toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_PEER_UNAUTHENTICATED });

      // Addressed to a generation this session does not hold: a stale read.
      f.h.cp.db.run(`UPDATE outbox SET binding_generation = ? WHERE message_id = ?`, [f.generation + 1, f.messageId]);
      expect(f.h.cp.outbox.takeInBandFor(f.peer.sessionId, f.peer.incarnation)).toEqual([]);
      f.h.cp.db.run(`UPDATE outbox SET binding_generation = ? WHERE message_id = ?`, [f.generation, f.messageId]);

      expect(outboxStatus(f.h, f.messageId)).toBe("PENDING");
      expect(ackedInBand(f.h)).toEqual([]);
      expect(f.h.cp.audit.byKind("OUTBOX_ACK_REJECTED")).toEqual([]);
    } finally {
      f.h.cp.close();
    }
  });

  it("(c) a HANDOFF_PACKAGE is returned and stays PENDING: it is settled only by handoff_ack", async () => {
    const f = await dispatchedToCanonical();
    try {
      const handoff = f.h.cp.outbox.enqueue({
        idempotencyKey: "handoff:dispatch-read-settles",
        roleKey: f.roleKey,
        bindingGeneration: f.generation,
        targetSessionId: f.peer.sessionId,
        runId: null,
        kind: MessageKind.HANDOFF_PACKAGE,
        payload: { handoffId: "handoff-1" },
      });
      if (!handoff.allowed) throw new Error(handoff.message);
      const handoffId = handoff.value.messageId;

      const first = listed(await callCto(f.h, f.peer, "role_dispatch_pending"));
      expect(first.map((m) => m.kind).sort()).toEqual([MessageKind.HANDOFF_PACKAGE, MessageKind.RUN_DISPATCH]);
      expect(outboxStatus(f.h, f.messageId)).toBe("ACKED");
      expect(outboxStatus(f.h, handoffId)).toBe("PENDING");
      expect(ackedInBand(f.h)).toEqual([f.messageId]);
      // Still the CTO's to accept: listed again, and still not settled by the read.
      expect(listed(await callCto(f.h, f.peer, "role_dispatch_pending")).map((m) => m.messageId)).toEqual([handoffId]);
      expect(outboxStatus(f.h, handoffId)).toBe("PENDING");
    } finally {
      f.h.cp.close();
    }
  });

  it("(d) pendingInBandFor and pendingWorkSignatureFor only read", async () => {
    const f = await dispatchedToCanonical();
    try {
      const holder = {
        roleKey: f.roleKey, bindingGeneration: f.generation, targetSessionId: f.peer.sessionId, sessionIncarnation: f.peer.incarnation,
      };
      for (let pass = 0; pass < 2; pass++) {
        expect(f.h.cp.outbox.pendingInBandFor(f.peer.sessionId, f.peer.incarnation).map((m) => m.messageId)).toEqual([f.messageId]);
        expect(f.h.cp.outbox.pendingWorkSignatureFor(holder)).toBe(f.messageId);
        expect(f.h.cp.outbox.hasWorkForHolder(holder)).toBe(true);
      }
      expect(outboxStatus(f.h, f.messageId)).toBe("PENDING");
      expect(ackedInBand(f.h)).toEqual([]);
    } finally {
      f.h.cp.close();
    }
  });

  it("(e2) lost turn, PRIMARY_CTO: the read settled it and nothing followed; past runProgressMs the watchdog routes RUN_STALLED to the CEO", async () => {
    const f = await dispatchedToCanonical();
    try {
      bindCeo(f.h);
      const waits = new AgentOwnedWaits({
        db: f.h.cp.db, clock: f.h.cp.clock, audit: f.h.cp.audit, runs: f.h.cp.runs, bindings: f.h.cp.bindings,
        outbox: f.h.cp.outbox, artifacts: f.h.cp.artifacts, gate: f.h.cp.ceo,
      });
      // The turn read its dispatch and was lost before it did anything.
      expect(listed(await callCto(f.h, f.peer, "role_dispatch_pending")).map((m) => m.messageId)).toEqual([f.messageId]);
      expect(outboxStatus(f.h, f.messageId)).toBe("ACKED");

      // Past the outbox deadline the settled dispatch is no outbox stall; the run is not overdue yet.
      f.h.clock.advance(DEFAULT_DEADLINES.outboxPendingMs + 60_000);
      const early = (await f.h.cp.watchdog.tick()).stalls;
      expect(early.filter((stall) => stall.kind === "outbox" || stall.runId === f.runId)).toEqual([]);

      f.h.clock.advance(DEFAULT_DEADLINES.runProgressMs);
      const stalls = (await f.h.cp.watchdog.tick()).stalls.filter((stall) => stall.kind === "run" && stall.runId === f.runId);
      expect(stalls).toHaveLength(1);
      waits.routeWatchdogStalls(stalls);
      const notices = f.h.cp.outbox.listByRun(f.runId).filter((m) => m.kind === MessageKind.CEO_NOTIFICATION);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.payload).toMatchObject({ correlation: `ceo-incident:RUN_STALLED:${f.runId}` });
      expect(f.h.cp.runs.require(f.runId).state).toBe(RunState.ACTIVE);
    } finally {
      f.h.cp.close();
    }
  });

  it("(g) the CTO server lists neither run_ack nor role_dispatch_ack", async () => {
    const h = makeHarness();
    try {
      const server = createCtoServer(createCtoMcpPort(h.cp), () =>
        allow(ReasonCode.OK, { actor: "cto:s", sessionId: "s", sessionIncarnation: "i" }));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "acp-dispatch-read-tools", version: "1" });
      await client.connect(clientTransport);
      try {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names).toContain("role_dispatch_pending");
        expect(names).toContain("handoff_ack");
        expect(names).not.toContain("run_ack");
        expect(names).not.toContain("role_dispatch_ack");
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      h.cp.close();
    }
  });
});

describe("#1440 (i) — a DRAIN_REQUEST has no run whose state would re-drive it, so the read of a draining CTO does not settle it", () => {
  it("a lost response is re-presented by the next read and the in-band re-wake, and only the replacement retires it", async () => {
    const f = await dispatchedToCanonical();
    try {
      const wake = vi.fn(async () => allow(ReasonCode.OK, undefined));
      f.h.cp.outbox.attachInBandWake(wake);
      const drain = f.h.cp.outbox.enqueue({
        idempotencyKey: `drain:${f.projectId}:${f.generation}`, roleKey: f.roleKey, bindingGeneration: f.generation,
        targetSessionId: f.peer.sessionId, runId: null, kind: MessageKind.DRAIN_REQUEST, payload: { projectId: f.projectId, reason: "replacement" },
      });
      if (!drain.allowed) throw new Error(drain.message);
      const drainId = drain.value.messageId;
      // As `CtoLifecycle.requestReplacement` leaves it: the session drains, and only its handoff_submit ends that.
      expect(f.h.cp.sessions.transition(f.peer.sessionId, SessionLifecycle.DRAINING, "replacement requested").allowed).toBe(true);

      // The read that hands it over; its response is lost. The row is still the outbox's to present.
      expect(listed(await callCto(f.h, f.peer, "role_dispatch_pending")).map((m) => m.messageId)).toContain(drainId);
      expect(outboxStatus(f.h, drainId)).toBe("PENDING");
      expect(ackedInBand(f.h)).not.toContain(drainId);
      expect(listed(await callCto(f.h, f.peer, "role_dispatch_pending")).map((m) => m.messageId)).toEqual([drainId]);
      wake.mockClear();
      f.h.clock.advance(IN_BAND_REWAKE_MS);
      await f.h.cp.outbox.wakeInBandPending();
      expect(wake).toHaveBeenCalledWith(f.roleKey, expect.arrayContaining([drainId]));

      // The replacement it asked for retires it.
      const successor = f.h.cp.sessions.create({ provider: "claude", model: "claude-cli", buzzAddress: "successor-room" });
      expect(f.h.cp.sessions.transition(successor.sessionId, SessionLifecycle.READY, "launched").allowed).toBe(true);
      f.h.cp.db.run("UPDATE sessions SET buzz_actor_id = ? WHERE session_id = ?", ["actor:successor", successor.sessionId]);
      expect(f.h.cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: f.projectId, sessionId: successor.sessionId,
        conversation: "REPLACED", reason: "replacement", takeover: true }).allowed).toBe(true);
      expect(outboxStatus(f.h, drainId)).toBe("REJECTED");
    } finally {
      f.h.cp.close();
    }
  });
});

describe("#1440 (e1) — lost turn, BOOTSTRAP_CTO: plan recovery wakes the owner of a dispatch it read", () => {
  it("no recovery while the dispatch is unread; the read settles it, no PLAN follows, and bootstrap_plan_recovery wakes the session", async () => {
    await withBootstrapRuntime(async (f) => {
      const owner = scriptBootstrapOwner(f, { onDispatch: "ack-only", onRecovery: "ignore", onResult: "ignore" });
      const reads = f.claude.onWorkTurn;
      // The first turn makes no tool call at all: its dispatch is still unread.
      f.claude.onWorkTurn = async () => {};
      const { runId, ownerSessionId } = await f.dispatchBootstrap();
      await f.awaitFinishedTurns(ownerSessionId, 1);
      await vi.waitFor(() => expect(f.harness.cp.sessionRuntime.turnInProgress(ownerSessionId)).toBe(false));
      const dispatch = f.harness.cp.db.get<{ message_id: string; status: string }>(
        `SELECT message_id, status FROM outbox WHERE run_id = ? AND kind = 'RUN_DISPATCH'`,
        [runId],
      )!;
      expect(dispatch.status).toBe("PENDING");
      // An unread dispatch is the in-band re-wake's, not plan recovery's.
      expect(f.daemon.wakeBootstrapPlanRecovery()).toEqual({ woken: [] });

      // The re-wake's turn reads it, which settles it, and then does nothing.
      f.claude.onWorkTurn = reads;
      f.harness.clock.advance(IN_BAND_REWAKE_MS);
      await f.harness.cp.outbox.wakeInBandPending();
      await vi.waitFor(() => expect(f.finishedTurns(ownerSessionId)).toBe(2));
      await vi.waitFor(() => expect(f.harness.cp.sessionRuntime.turnInProgress(ownerSessionId)).toBe(false));
      expect(f.harness.cp.outbox.get(dispatch.message_id)?.status).toBe("ACKED");
      expect(f.harness.cp.artifacts.latest(runId, ArtifactKind.PLAN)).toBeNull();

      expect(f.daemon.wakeBootstrapPlanRecovery()).toMatchObject({ woken: [{ runId, messageId: dispatch.message_id }] });
      await vi.waitFor(() => expect(f.finishedTurns(ownerSessionId)).toBe(3));
      expect(owner.prompts.at(-1)).toContain(`The control plane woke you for: ${planRecoveryTriggerKind(runId)}.`);
    });
  });
});
