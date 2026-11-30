import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { CONTINUITY_RUNTIME_LOST_REVOCATION_REASON } from "../../src/continuity/continuity-kernel.ts";
import { type Decision, allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { executeCanonicalSelfClaimOperator } from "../../src/daemon/canonical-self-claim-operator.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import type { HandoffPackage } from "../../src/cto/cto-lifecycle.ts";
import {
  type CanonicalAdoptableSession,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
  hostSessionRegistryAbsent,
} from "../../src/registry/canonical-self-claim.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { noOtherCtoProcesses } from "../helpers/cto-process-table.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bootstrapCtoProvider, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

/**
 * #1532 — while a canonical CTO switchover is pending, its old holder keeps the binding until the named
 * conversation's claim moves it. The old holder is DRAINING for that whole window, and the daemon's continuity
 * pass read a holder that is not READY as a lost runtime and revoked it, leaving the role with no binding.
 *
 * Real: SQLite, the self-claim, the switchover and the daemon's continuity pass. Fixtures: the process table,
 * image scan and transcript lookup.
 */

afterAll(cleanupTempDirs);
const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

const OLD = "58cac5c6-0000-4000-8000-0000000000c1";
const NEW = "36276d16-0000-4000-8000-0000000000c2";
const CWD = "/work/pending-rotation";
const ROOM = "cccccccc-0000-4000-8000-00000000000c";
const PEER_PROTOCOL = "mcp/2025-06-18";
const PEER_UID = 501;
const OWNER = "isaac-cli";
const HANDOFF: HandoffPackage = {
  projectStatus: "green; nothing in flight", activeManifestDigest: null, recentDecisions: [], openBlockers: [],
  queuedWork: [], repositoryFacts: [], knownRisks: [], recommendedNextAction: "claim the role and continue",
};

/** The claude process of conversation `uuid`, as process `pid`. */
const claudeOf = (uuid: string, pid: number, startedAt: string): ProcessSnapshot[] => [
  { pid: 100, ppid: 50, argv: ["/usr/bin/node", "/opt/acp/agentctl.js"], command: "/usr/bin/node /opt/acp/agentctl.js", cwd: CWD, cwdProbeFailure: null, startedAt: "t1" },
  { pid: 50, ppid: pid, argv: ["/bin/zsh", "-c", "relay"], command: "/bin/zsh -c relay", cwd: CWD, cwdProbeFailure: null, startedAt: "t2" },
  { pid, ppid: 1, argv: ["/opt/claude/claude", "--session-id", uuid], command: `/opt/claude/claude --session-id ${uuid}`, cwd: CWD, cwdProbeFailure: null, startedAt },
];

const world = async () => {
  const harness = makeHarness({ ownerIdentities: [{ channel: "cli", actor: OWNER }] });
  const { db } = harness.cp;
  const { projectId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  bootstrapCtoProvider(harness.cp, harness.clock);
  const configured: CanonicalAdoptableSession[] = [{ sessionUuid: OLD, projectId, buzzActorId: "f".repeat(64), buzzAddress: ROOM }];
  const registry = new CanonicalSessionRegistry(db);
  for (const entry of registry.effective(configured)) registry.grant({ ...entry, buzzAddress: entry.buzzAddress! }, null);

  // Each conversation's claude process is a live stand-in.
  const standIn = async () => {
    const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
    stragglers.push(child);
    await once(child, "spawn");
    return { pid: child.pid!, start: readProcessStartToken(child.pid!)! };
  };
  const oldProcess = await standIn();
  const newProcess = await standIn();

  const claimAs = (uuid: string, generation: number, process: { pid: number; start: string }): Promise<Decision<CanonicalSelfClaimReceipt>> => {
    const chain = claudeOf(uuid, process.pid, process.start);
    return executeCanonicalSelfClaimOperator({ peerPid: 100, uid: PEER_UID }, { claimedSessionUuid: uuid, projectId, expectedBindingGeneration: generation }, {
      db, clock: harness.clock, audit: harness.cp.audit, sessions: harness.cp.sessions, bindings: harness.cp.bindings,
      buzzActorAuthenticator: { isAllowedActor: () => true },
      resolveBuzzAddress: async (_purpose, channel): Promise<Decision<string>> => allow(ReasonCode.OK, channel),
      config: {
        canonicalSessions: configured, canonicalBuzzChannelId: ROOM, expectedPeerProtocolVersion: PEER_PROTOCOL,
        expectedPeerIdentity: `uid:${PEER_UID}`, peerProtocolVersion: PEER_PROTOCOL, buzzPurpose: "continuity:PRIMARY_CTO",
      },
      claimDeps: {
        ctoProcessReader: noOtherCtoProcesses,
        processInspector: { snapshot: (p) => chain.find((entry) => entry.pid === p) ?? null },
        imageInspector: { resolve: () => ({ imagePath: "/fake/claude", version: "0.0.0-test", sha256: `sha256:${"0".repeat(64)}` }) },
        transcriptReader: { locate: (u) => ({ path: `/fake/transcripts/${u}.jsonl`, sizeBytes: 42 }) },
        hostSessionRegistryReader: { read: (p) => hostSessionRegistryAbsent(`/fake/sessions/${p}.json is absent`) },
        processSignal: (p) => {
          if (!chain.some((entry) => entry.pid === p)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
      },
    });
  };

  const first = await claimAs(OLD, 1, oldProcess);
  if (!first.allowed) throw new Error(`the old conversation's claim failed: ${JSON.stringify(first)}`);
  const prepared = harness.cp.cto.prepareCanonicalSwitchover({ projectId, toSessionUuid: NEW, expectedGeneration: 1, handoff: HANDOFF }, OWNER);
  if (!prepared.allowed) throw new Error(`the switchover was not prepared: ${JSON.stringify(prepared)}`);

  harness.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  const daemon = new Daemon(harness.cp, { stateDir: join(harness.root, "daemon") });
  const up = await daemon.start({ bootstrapDoor: async () => ({ close: async () => undefined }) });
  if (!up.allowed) throw new Error(`the daemon did not start: ${JSON.stringify(up)}`);

  const assignments = () => db.all<{ binding_generation: number; status: string; session_id: string }>(
    `SELECT binding_generation, status, session_id FROM assignments WHERE role_key = ? ORDER BY binding_generation`, [roleKey]);
  const revocations = () => db.all(`SELECT event_id FROM audit_events WHERE kind = 'BINDING_REVOKED' AND role_key = ?`, [roleKey]);
  return { harness, db, roleKey, daemon, claimAs, newProcess, oldSessionId: first.value.sessionId, assignments, revocations };
};

describe("#1532: a continuity pass leaves a pending canonical switchover's old holder bound", () => {
  it("keeps the DRAINING old holder's binding until the named conversation claims, which then moves it", async () => {
    const w = await world();
    try {
      expect(w.harness.cp.sessions.require(w.oldSessionId).lifecycle).toBe(SessionLifecycle.DRAINING);

      await w.daemon.reconcileContinuity("test: a pass while the switchover is pending");

      expect(w.revocations()).toEqual([]);
      expect(w.assignments()).toEqual([{ binding_generation: 1, status: "ACTIVE", session_id: w.oldSessionId }]);
      expect(w.harness.cp.sessions.require(w.oldSessionId).lifecycle).toBe(SessionLifecycle.DRAINING);

      const incoming = await w.claimAs(NEW, 2, w.newProcess);
      expect(incoming.allowed, JSON.stringify(incoming)).toBe(true);
      if (!incoming.allowed) return;
      expect(w.harness.cp.bindings.active(w.roleKey)).toMatchObject({ sessionId: incoming.value.sessionId, bindingGeneration: 2 });
    } finally {
      await w.daemon.stop();
    }
  });

  it("a database whose earlier build already revoked the old holder still completes the switchover on the claim", async () => {
    const w = await world();
    try {
      // What the earlier build's pass stored: generation 1 revoked as a lost runtime while the switchover was pending.
      const stored = w.harness.cp.bindings.revoke(w.roleKey, CONTINUITY_RUNTIME_LOST_REVOCATION_REASON, {
        allowBlockedRuns: true, evidence: { failoverRefusal: ReasonCode.ROLE_RUNTIME_SUBSTITUTION_REFUSED },
      });
      expect(stored.allowed, JSON.stringify(stored)).toBe(true);

      await w.daemon.reconcileContinuity("test: the first pass after the upgrade");

      expect(w.assignments()).toEqual([{ binding_generation: 1, status: "REVOKED", session_id: w.oldSessionId }]);
      const incoming = await w.claimAs(NEW, 2, w.newProcess);
      expect(incoming.allowed, JSON.stringify(incoming)).toBe(true);
      if (!incoming.allowed) return;
      expect(w.harness.cp.bindings.active(w.roleKey)).toMatchObject({ sessionId: incoming.value.sessionId, bindingGeneration: 2 });
    } finally {
      await w.daemon.stop();
    }
  });
});
