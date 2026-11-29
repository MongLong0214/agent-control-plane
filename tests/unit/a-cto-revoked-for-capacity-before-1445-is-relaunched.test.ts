import { join } from "node:path";

import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

import { openCtoState } from "../../src/cli/cto-command.ts";
import { CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON } from "../../src/continuity/continuity-kernel.ts";
import { type Decision, allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { executeCanonicalSelfClaimOperator } from "../../src/daemon/canonical-self-claim-operator.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { SCHEMA_VERSION } from "../../src/db/migrations.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import {
  type CanonicalAdoptableSession,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
  hostSessionRegistryAbsent,
} from "../../src/registry/canonical-self-claim.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1445 — a canonical CTO the code before #1445 revoked for capacity, read on a v61 database after it.
 *
 * Nothing restores it any more, and its window is still running with a relay of the earlier build: the
 * deploy's daemon restart ends that relay (the reattach door finds no ACTIVE binding), and Claude Code
 * does not start another. The way back is a new claude of the same conversation, whose relay claims the
 * next generation. `agentctl cto relaunch` starts it only once it can stop the running one, and it may
 * stop only a recorded pid with its recorded start: so the operator state names the conversation's newest
 * binding's runtime for a canonical CTO that has no ACTIVE one.
 */

const CTO = "04a1b7e9-0000-4000-8000-0000000014a5";
const CWD = "/work/revoked-for-capacity";
const ROOM = "6dcb2a67-0000-4000-8000-0000000014a5";
const PEER_PROTOCOL = "mcp/2025-06-18";
const PEER_UID = 501;
// Above macOS's PID_MAX: no host process answers on them.
const RUNNING = 4_100_501;
const RELAUNCHED = 4_100_502;

/** The relay (pid 100) under a shell (50) under the claude process `pid` of conversation `uuid`. */
const claudeOf = (uuid: string, pid: number): ProcessSnapshot[] => [
  { pid: 100, ppid: 50, argv: ["/usr/bin/node", "/opt/acp/agentctl.js", "attach"], command: "node agentctl.js attach", cwd: CWD, cwdProbeFailure: null, startedAt: "t1" },
  { pid: 50, ppid: pid, argv: ["/bin/zsh", "-c", "relay"], command: "/bin/zsh -c relay", cwd: CWD, cwdProbeFailure: null, startedAt: "t2" },
  { pid, ppid: 1, argv: ["/opt/claude/claude", "--resume", uuid], command: `/opt/claude/claude --resume ${uuid}`, cwd: CWD, cwdProbeFailure: null, startedAt: `start-${pid}` },
];

const world = async () => {
  const harness = makeHarness();
  const { projectId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const { db } = harness.cp;
  const configured: CanonicalAdoptableSession[] = [{ sessionUuid: CTO, projectId, buzzActorId: "buzz:revoked-cto", buzzAddress: ROOM }];
  const registry = new CanonicalSessionRegistry(db);
  for (const entry of registry.effective(configured)) registry.grant({ ...entry, buzzAddress: entry.buzzAddress ?? ROOM }, null);
  const alive = new Map<number, ProcessSnapshot>();
  const claimAs = (pid: number, generation: number): Promise<Decision<CanonicalSelfClaimReceipt>> => {
    const chain = claudeOf(CTO, pid);
    alive.set(pid, chain[2]!);
    const snapshot = (p: number) => chain.find((entry) => entry.pid === p) ?? alive.get(p) ?? null;
    return executeCanonicalSelfClaimOperator({ peerPid: 100, uid: PEER_UID }, { claimedSessionUuid: CTO, projectId, expectedBindingGeneration: generation }, {
      db, clock: harness.clock, audit: harness.cp.audit, sessions: harness.cp.sessions, bindings: harness.cp.bindings,
      buzzActorAuthenticator: { isAllowedActor: () => true },
      resolveBuzzAddress: async (): Promise<Decision<string>> => allow(ReasonCode.OK, ROOM),
      config: {
        canonicalSessions: configured, canonicalBuzzChannelId: ROOM, expectedPeerProtocolVersion: PEER_PROTOCOL,
        expectedPeerIdentity: `uid:${PEER_UID}`, peerProtocolVersion: PEER_PROTOCOL, buzzPurpose: "continuity:PRIMARY_CTO",
      },
      claimDeps: {
        processInspector: { snapshot },
        imageInspector: { resolve: () => ({ imagePath: "/fake/claude", version: "0.0.0-test", sha256: `sha256:${"0".repeat(64)}` }) },
        transcriptReader: { locate: (u) => ({ path: `/fake/transcripts/${u}.jsonl`, sizeBytes: 42 }) },
        hostSessionRegistryReader: { read: (p) => hostSessionRegistryAbsent(`/fake/sessions/${p}.json is absent`) },
        processSignal: (p) => {
          if (snapshot(p) === null) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
      },
    });
  };

  // Generation 1 is claimed by the running window, and the code before #1445 revoked it for capacity.
  const first = await claimAs(RUNNING, 1);
  if (!first.allowed) throw new Error(JSON.stringify(first));
  const revoked = harness.cp.bindings.revoke(roleKey, CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON);
  if (!revoked.allowed) throw new Error(JSON.stringify(revoked));
  const databasePath = join(harness.root, "state.sqlite");
  return { harness, roleKey, projectId, claimAs, alive, first: first.value, databasePath };
};

describe("#1445: a canonical CTO revoked for capacity before #1445 comes back by a relaunch of its own conversation", () => {
  it("is on a v61 database, and no reconcile pass restores it", async () => {
    const w = await world();
    const onDisk = new Database(w.databasePath, { readonly: true, fileMustExist: true });
    try {
      expect(onDisk.pragma("user_version", { simple: true })).toBe(61);
    } finally {
      onDisk.close();
    }
    expect(SCHEMA_VERSION).toBe(61);
    const report = await new Daemon(w.harness.cp, { stateDir: join(w.harness.root, "daemon") }).reconcileContinuity("after the deploy");
    expect(report?.restored).toEqual([]);
    expect(w.harness.cp.bindings.active(w.roleKey)).toBeNull();
  });

  it("names its newest binding's runtime to the operator, so a relaunch may stop that claude by its recorded pid and start", async () => {
    const w = await world();
    const session = w.harness.cp.sessions.require(w.first.sessionId);
    const record = (await openCtoState(w.databasePath)).project(w.projectId);
    expect(record).toMatchObject({ kind: "canonical", conversation: CTO, generation: null, session: null });
    expect(record?.lastSession).toEqual({ pid: RUNNING, startedAt: session.osProcessStartedAt, workdir: session.workdir });
  });

  it("the relaunched claude of the same conversation claims the next generation", async () => {
    const w = await world();
    // What the relaunch did: the running claude was stopped by its recorded pid, and a new one resumed it.
    w.alive.delete(RUNNING);
    const claimed = await w.claimAs(RELAUNCHED, 2);
    expect(claimed.allowed, JSON.stringify(claimed)).toBe(true);
    if (!claimed.allowed) return;
    expect(w.harness.cp.bindings.active(w.roleKey)).toMatchObject({ sessionId: claimed.value.sessionId, bindingGeneration: 2 });
    expect(w.harness.cp.sessions.require(claimed.value.sessionId).osPid).toBe(RELAUNCHED);
  });

  it("with no target locator on the revoked row: the operator state names no runtime, so a relaunch stops nothing and is refused while its claude runs; once stopped, its relaunch claims", async () => {
    const harness = makeHarness();
    const { projectId } = await registerFixtureProject(harness);
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
    const registry = new CanonicalSessionRegistry(harness.cp.db);
    const configured: CanonicalAdoptableSession[] = [{ sessionUuid: CTO, projectId, buzzActorId: "buzz:revoked-cto", buzzAddress: ROOM }];
    for (const entry of registry.effective(configured)) registry.grant({ ...entry, buzzAddress: entry.buzzAddress ?? ROOM }, null);
    // A PRIMARY_CTO bound with no self-claim target, revoked for capacity by the code before #1445; its claude still runs.
    const session = harness.cp.sessions.create({ provider: "claude", model: "claude-cli", osPid: RUNNING, osStartedAt: `start-${RUNNING}` });
    expect(harness.cp.sessions.transition(session.sessionId, SessionLifecycle.READY).allowed).toBe(true);
    expect(harness.cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId, sessionId: session.sessionId }).allowed).toBe(true);
    expect(harness.cp.bindings.revoke(roleKey, CONTINUITY_CAPACITY_EXHAUSTED_REVOCATION_REASON).allowed).toBe(true);
    expect(harness.cp.db.get(`SELECT COUNT(*) AS n FROM actor_target_bindings`)).toEqual({ n: 0 });

    // No runtime is named, so the stop has nothing to signal; the one-CTO check refuses the running claude by pid
    // ("P1 510: an unbound holder started with --resume=<uuid> refuses the launch" in agentctl-cto-lifecycle.test.ts).
    const record = (await openCtoState(join(harness.root, "state.sqlite"))).project(projectId);
    expect(record).toMatchObject({ kind: "canonical", conversation: CTO, generation: null, session: null, lastSession: null });

    // Once that process is stopped by its pid, the relaunched claude of the entitled conversation claims the next generation.
    const chain = claudeOf(CTO, RELAUNCHED);
    const claimed = await executeCanonicalSelfClaimOperator({ peerPid: 100, uid: PEER_UID }, { claimedSessionUuid: CTO, projectId, expectedBindingGeneration: 2 }, {
      db: harness.cp.db, clock: harness.clock, audit: harness.cp.audit, sessions: harness.cp.sessions, bindings: harness.cp.bindings,
      buzzActorAuthenticator: { isAllowedActor: () => true },
      resolveBuzzAddress: async (): Promise<Decision<string>> => allow(ReasonCode.OK, ROOM),
      config: {
        canonicalSessions: configured, canonicalBuzzChannelId: ROOM, expectedPeerProtocolVersion: PEER_PROTOCOL,
        expectedPeerIdentity: `uid:${PEER_UID}`, peerProtocolVersion: PEER_PROTOCOL, buzzPurpose: "continuity:PRIMARY_CTO",
      },
      claimDeps: {
        processInspector: { snapshot: (p) => chain.find((entry) => entry.pid === p) ?? null },
        imageInspector: { resolve: () => ({ imagePath: "/fake/claude", version: "0.0.0-test", sha256: `sha256:${"0".repeat(64)}` }) },
        transcriptReader: { locate: (u) => ({ path: `/fake/transcripts/${u}.jsonl`, sizeBytes: 42 }) },
        hostSessionRegistryReader: { read: (p) => hostSessionRegistryAbsent(`/fake/sessions/${p}.json is absent`) },
        processSignal: (p) => {
          if (!chain.some((entry) => entry.pid === p)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
      },
    });
    expect(claimed.allowed, JSON.stringify(claimed)).toBe(true);
    expect(harness.cp.bindings.active(roleKey)).toMatchObject({ bindingGeneration: 2 });
  });
});
