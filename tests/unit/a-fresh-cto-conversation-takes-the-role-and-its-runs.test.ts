import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";

import { afterAll, afterEach, expect, it } from "vitest";

import { type Decision, allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { canonicalCtoOperator } from "../../src/daemon/agentcpd.ts";
import { ExecutionMode, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import {
  CanonicalSelfClaim,
  hostSessionRegistryAbsent,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
} from "../../src/registry/canonical-self-claim.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";
import { callCtoToolAsOwner } from "../helpers/bootstrap-plan.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, bindWorker, bootstrapCtoProvider, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * `agentctl cto relaunch --fresh`: a CTO whose context filled up is replaced by a new conversation. The operator's
 * canonicalCto.transfer records a pending transfer of the role from the old conversation to the new id; the old claude
 * is stopped and the new one, started with `--session-id <new>` and its Buzz channel, claims through the existing
 * self-claim. That claim takes the role at the next generation and the run in flight moves to it. The real control
 * plane, operator method, self-claim and run path; only the claim's view of the host is stated by the test.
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

const contract = {
  goal: "make app() return 2", why: "downstream callers expect 2", scope: ["src/app.js"], nonGoals: [],
  acceptance: ["verify.js exits 0"], priority: "NORMAL" as const, humanGate: [], references: [],
};

it("a fresh conversation the operator transfers the CTO role to claims it, and the run in flight moves to it", async () => {
  const harness = makeHarness();
  const { projectId, repositoryId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const { cp } = harness;
  bindCeo(harness);
  bootstrapCtoProvider(cp, harness.clock);
  const registry = new CanonicalSessionRegistry(cp.db);
  registry.grant({ sessionUuid: OLD, projectId, buzzActorId: ACTOR, buzzAddress: ROOM }, null);

  // The daemon's claim composition: the entries one claim is admitted on are the registry's, a pending transfer's new
  // conversation standing in for its predecessor on its own claim only.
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

  // The CTO as it runs before the switch: a real process, so dispatch finds its owner running.
  const live = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  stragglers.push(live);
  await once(live, "spawn");
  const liveStart = readProcessStartToken(live.pid!);
  if (liveStart === null) throw new Error("the stand-in process has no readable start token");
  const first = await claimAs(OLD, claudeChain({ pid: live.pid!, startedAt: liveStart }, ["--resume", OLD]), 1);
  if (!first.allowed) throw new Error(`the first claim was refused: ${JSON.stringify(first)}`);

  // Work in progress, its dispatch not yet read.
  const created = cp.runs.create({
    projectId, executionMode: ExecutionMode.STANDARD, contract,
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
  expect(cp.tasks.submit(runId, [{ key: "impl", title: "change app()", category: "implementation" }]).allowed).toBe(true);
  const stateBefore = cp.runs.require(runId).state;
  expect(stateBefore).toBe(RunState.ACTIVE);

  // relaunch --fresh, step transfer: the operator method records the pending transfer; the old conversation keeps the role.
  const transferred = canonicalCtoOperator(cp, null)("transfer", { projectId, fromSessionUuid: OLD, toSessionUuid: NEW }, "cli:owner");
  expect(transferred.allowed, JSON.stringify(transferred)).toBe(true);
  expect(registry.pendingTransferTo(NEW)).toMatchObject({ fromSessionUuid: OLD, toSessionUuid: NEW, expectedBindingGeneration: 1 });
  expect(cp.bindings.activePrimaryCto(projectId)?.bindingGeneration).toBe(1);

  // Steps stop and launch: the old claude exits, and the new conversation starts with --session-id and the channel.
  live.kill("SIGKILL");
  await once(live, "exit");
  const claimed = await claimAs(NEW, claudeChain({ pid: 4242, startedAt: "Fri Jan  1 02:00:00 2027" }, ["--session-id", NEW, "handoff"]), 2);

  // The new conversation holds the role at the next generation; the transfer is consumed.
  expect(claimed.allowed, JSON.stringify(claimed)).toBe(true);
  if (!claimed.allowed) return;
  const successor = claimed.value.sessionId;
  expect(claimed.value.binding.bindingGeneration).toBe(2);
  expect(cp.db.all<{ binding_generation: number; status: string; locator: string }>(
    `SELECT a.binding_generation, a.status, tb.target_locator AS locator FROM assignments a
       JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id WHERE a.role_key = ? ORDER BY a.binding_generation`, [roleKey],
  )).toEqual([
    { binding_generation: 1, status: "REVOKED", locator: OLD },
    { binding_generation: 2, status: "ACTIVE", locator: NEW },
  ]);
  expect(registry.pendingTransferTo(NEW)).toBeNull();
  expect(registry.holder(projectId)?.sessionUuid).toBe(NEW);

  // The run in flight is the new conversation's, in the state it was left in, and it reads the dispatch queued before.
  expect(cp.runs.require(runId)).toMatchObject({ ownerSessionId: successor, ownerBindingGeneration: 2, state: stateBefore });
  const pending = await callCtoToolAsOwner(harness, runId, "role_dispatch_pending", {});
  expect(pending.isError, pending.text).toBe(false);
  const messages = (pending.body["value"] as { messages: Array<{ kind: string; runId: string | null }> }).messages;
  expect(messages).toEqual([expect.objectContaining({ kind: "RUN_DISPATCH", runId })]);

  // And it moves on under generation 2.
  const impl = cp.tasks.ready(runId)[0]!;
  const started = cp.tasks.startExecution({
    runId, taskId: impl.taskId, ownerBindingGeneration: 2, workerSessionId: bindWorker(harness, impl.taskId),
    provider: "scripted", model: "scripted-worker", repositoryId,
  });
  expect(started.allowed, JSON.stringify(started)).toBe(true);
});
