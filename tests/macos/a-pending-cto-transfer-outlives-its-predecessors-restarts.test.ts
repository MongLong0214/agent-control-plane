import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";

import { afterAll, afterEach, expect, it } from "vitest";

import { type Decision, allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { canonicalCtoOperator } from "../../src/daemon/agentcpd.ts";
import { DEAD_BINDING_SWEEP_ACTOR, recoverDeadCanonicalBinding } from "../../src/daemon/dead-binding-recovery.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import {
  CanonicalSelfClaim,
  hostSessionRegistryAbsent,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
} from "../../src/registry/canonical-self-claim.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, bootstrapCtoProvider, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * #1596 — x-brain's transfer to a new conversation was recorded at generation 3, after the liveness sweep had released
 * it. The old conversation then claimed generation 4, its process was stopped by the relaunch, and the sweep released
 * generation 4 too. Every claim the new conversation made was refused TRANSFER_UNCLAIMED (BINDING_GENERATION_STALE),
 * so the role had no holder. Generations the transfer's own predecessor took since leave it claimable; the real
 * control plane, sweep release, operator method and self-claim, with only the claim's view of the host stated.
 */

const OLD = "77777777-7777-4777-8777-777777777777";
const NEW = "88888888-8888-4888-8888-888888888888";
const CWD = "/work/canonical-cto";
const ROOM = "99999999-9999-4999-8999-999999999999";
const ACTOR = "buzz:canonical-cto";
const PEER_PROTOCOL = "mcp/2025-06-18";
const PEER_IDENTITY = "claude-code-mcp-client";

/** A CTO's process chain: its relay, a shell, and claude launched with the Buzz channel on `selector <conversation>`. */
const claudeChain = (claude: { pid: number; startedAt: string }, selector: string[]): ProcessSnapshot[] => [
  { pid: 100, ppid: 50, argv: ["/usr/bin/node", "/opt/acp/mcp-server.js"], command: "/usr/bin/node /opt/acp/mcp-server.js", cwd: CWD, cwdProbeFailure: null, startedAt: "t1" },
  { pid: 50, ppid: claude.pid, argv: ["/bin/zsh", "-c", "relay"], command: "/bin/zsh -c relay", cwd: CWD, cwdProbeFailure: null, startedAt: "t2" },
  {
    pid: claude.pid, ppid: 1, argv: ["/opt/claude/claude", CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`, ...selector],
    command: `/opt/claude/claude ${CHANNEL_DEV_FLAG} server:${BUZZ_CHANNEL_SERVER} ${selector.join(" ")}`,
    cwd: CWD, cwdProbeFailure: null, startedAt: claude.startedAt,
  },
];

it("a pending transfer is claimed after its predecessor conversation took and lost later generations", async () => {
  const harness = makeHarness();
  const { projectId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const { cp } = harness;
  bindCeo(harness);
  bootstrapCtoProvider(cp, harness.clock);
  const registry = new CanonicalSessionRegistry(cp.db);
  registry.grant({ sessionUuid: OLD, projectId, buzzActorId: ACTOR, buzzAddress: ROOM }, null);

  const claimAs = (conversation: string, chain: ProcessSnapshot[], expectedBindingGeneration: number): Promise<Decision<CanonicalSelfClaimReceipt>> =>
    new CanonicalSelfClaim(
      cp.db, harness.clock, cp.audit, cp.sessions, cp.bindings,
      { isAllowedActor: () => true },
      async (): Promise<Decision<string>> => allow(ReasonCode.OK, ROOM),
      {
        canonicalSessions: registry.effectiveFor([], conversation),
        canonicalBuzzChannelId: ROOM,
        expectedPeerProtocolVersion: PEER_PROTOCOL,
        expectedPeerIdentity: PEER_IDENTITY,
      },
      {
        processInspector: { snapshot: (pid) => chain.find((entry) => entry.pid === pid) ?? null },
        imageInspector: { resolve: () => ({ imagePath: "/fake/claude", version: "0.0.0-test", sha256: `sha256:${"0".repeat(64)}` }) },
        transcriptReader: { locate: (uuid) => ({ path: `/fake/transcripts/${uuid}.jsonl`, sizeBytes: 42 }) },
        hostSessionRegistryReader: { read: (pid) => hostSessionRegistryAbsent(`/fake/sessions/${pid}.json is absent`) },
        processSignal: (pid) => {
          if (!chain.some((entry) => entry.pid === pid)) throw Object.assign(new Error(`no such process: ${pid}`), { code: "ESRCH" });
        },
        ctoProcessReader: {
          table: async () => [{ pid: process.pid, ppid: 1, uid: 501, startedAt: "Thu Jan  1 00:00:00 2027", command: "node vitest" }],
          argv: () => null, cwds: async () => new Map(), tmuxPanes: async () => new Map(), alive: () => false, startToken: () => null,
        },
        requireBuzzChannel: true,
      },
    ).claim({
      callerPid: 100, claimedSessionUuid: conversation, projectId, expectedBindingGeneration,
      peerProtocolVersion: PEER_PROTOCOL, peerIdentity: PEER_IDENTITY, buzzPurpose: "continuity:PRIMARY_CTO",
    });
  /** The old conversation in a real process, so the sweep can prove it gone once it is killed. */
  const runOld = async (generation: number): Promise<ChildProcess> => {
    const live = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
    stragglers.push(live);
    await once(live, "spawn");
    const start = readProcessStartToken(live.pid!);
    if (start === null) throw new Error("the stand-in process has no readable start token");
    const claimed = await claimAs(OLD, claudeChain({ pid: live.pid!, startedAt: start }, ["--resume", OLD]), generation);
    if (!claimed.allowed) throw new Error(`the old conversation's claim at ${generation} was refused: ${JSON.stringify(claimed)}`);
    return live;
  };
  /** The process exits, the sweep settles its session and releases the binding, as Daemon.settleDeadSessions does. */
  const dieAndSweep = async (live: ChildProcess, generation: number): Promise<void> => {
    live.kill("SIGKILL");
    await once(live, "exit");
    const held = cp.bindings.active(roleKey)!;
    expect(held.bindingGeneration).toBe(generation);
    expect(cp.sessions.transition(held.boundSessionId, SessionLifecycle.ERROR, "session process is dead").allowed).toBe(true);
    const released = recoverDeadCanonicalBinding(DEAD_BINDING_SWEEP_ACTOR, {
      projectId, role: Role.PRIMARY_CTO, sessionId: held.boundSessionId, sessionIncarnation: held.boundSessionIncarnation, expectedBindingGeneration: generation,
    }, { db: cp.db, audit: cp.audit, sessions: cp.sessions, bindings: cp.bindings });
    expect(released.allowed, JSON.stringify(released)).toBe(true);
  };

  // relaunch --fresh records the transfer at generation 1, and the old conversation's process is stopped and swept.
  await dieAndSweep(await runOld(1), 1);
  const transferred = canonicalCtoOperator(cp, null)("transfer", { projectId, fromSessionUuid: OLD, toSessionUuid: NEW }, "cli:owner");
  expect(transferred.allowed, JSON.stringify(transferred)).toBe(true);
  expect(registry.pendingTransferTo(NEW)).toMatchObject({ expectedBindingGeneration: 1 });

  // Before the new conversation claims, the old one comes back at generation 2 and is stopped and swept again.
  await dieAndSweep(await runOld(2), 2);
  expect(cp.bindings.active(roleKey)).toBeNull();

  // The new conversation claims the next generation through the transfer, which is consumed there.
  const claimed = await claimAs(NEW, claudeChain({ pid: 4242, startedAt: "Fri Jan  1 02:00:00 2027" }, ["--session-id", NEW, "handoff"]), 3);
  expect(claimed.allowed, JSON.stringify(claimed)).toBe(true);
  if (!claimed.allowed) return;
  expect(claimed.value.binding.bindingGeneration).toBe(3);
  expect(registry.pendingTransferTo(NEW)).toBeNull();
  expect(registry.holder(projectId)?.sessionUuid).toBe(NEW);
  expect(cp.db.get<{ claimed_binding_generation: number }>(
    `SELECT claimed_binding_generation FROM canonical_entitlement_transfers WHERE to_session_uuid = ?`, [NEW])?.claimed_binding_generation).toBe(3);
});
