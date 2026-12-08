import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";

import { afterAll, afterEach, expect, it } from "vitest";

import { type Decision, allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ExecutionMode, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import {
  CanonicalSelfClaim,
  hostSessionRegistryAbsent,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
} from "../../src/registry/canonical-self-claim.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";
import { callCtoToolAsOwner } from "../helpers/bootstrap-plan.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, bindWorker, bootstrapCtoProvider, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/** The first CTO process's stand-in: live while its run is dispatched, killed before the relaunch. */
const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * #1447 — a resident CTO whose claude process died is relaunched as `claude --resume <its conversation>`
 * (by the fleet watcher; ACP has no relauncher of its own). The relaunched process's relay self-claims
 * the role: the same conversation, a new process. The claim releases the dead generation and moves its
 * live runs to the new one, so the instruction queued before the crash and the run it names carry on
 * under the relaunched CTO. Everything is the real control plane, the real self-claim and the real run
 * path; only the claim's view of the process table, the image, the transcript and the Buzz room are
 * stated by the test, and the first claude is a real process because dispatch pins a canonical CTO's
 * run only to a running one.
 */

const CONVERSATION = "66666666-6666-4666-8666-666666666666";
const CWD = "/work/resident-cto";
const ROOM = "buzz-resident-room";
const PEER_PROTOCOL = "mcp/2025-06-18";
const PEER_IDENTITY = "claude-code-mcp-client";

/** The CTO's process chain as launched: claude with its Buzz channel resuming the conversation, then its relay. */
const claudeChain = (claude: { pid: number; startedAt: string }): ProcessSnapshot[] => [
  {
    pid: 100, ppid: 50, argv: ["/usr/bin/node", "/opt/acp/mcp-server.js"],
    command: "/usr/bin/node /opt/acp/mcp-server.js", cwd: CWD, cwdProbeFailure: null, startedAt: "t1",
  },
  {
    pid: 50, ppid: claude.pid, argv: ["/bin/zsh", "-c", "relay"], command: "/bin/zsh -c relay", cwd: CWD,
    cwdProbeFailure: null, startedAt: "t2",
  },
  {
    pid: claude.pid, ppid: 1,
    argv: ["/opt/claude/claude", CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`, "--resume", CONVERSATION],
    command: `/opt/claude/claude ${CHANNEL_DEV_FLAG} server:${BUZZ_CHANNEL_SERVER} --resume ${CONVERSATION}`,
    cwd: CWD, cwdProbeFailure: null, startedAt: claude.startedAt,
  },
];

const contract = {
  goal: "make app() return 2",
  why: "downstream callers expect 2",
  scope: ["src/app.js"],
  nonGoals: [],
  acceptance: ["verify.js exits 0"],
  priority: "NORMAL" as const,
  humanGate: [],
  references: [],
};

it("a relaunched resident CTO reclaims its conversation, and the run in flight before the crash is handed to it and moves on", async () => {
  const harness = makeHarness();
  const { projectId, repositoryId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const { cp } = harness;
  bindCeo(harness);
  // The canonical CTO's provider is `claude`; dispatch asks its capacity before it pins the owner.
  bootstrapCtoProvider(cp, harness.clock);

  const claimAs = (chain: ProcessSnapshot[], expectedBindingGeneration: number): Promise<Decision<CanonicalSelfClaimReceipt>> =>
    new CanonicalSelfClaim(
      cp.db, harness.clock, cp.audit, cp.sessions, cp.bindings,
      { isAllowedActor: () => true },
      async (): Promise<Decision<string>> => allow(ReasonCode.OK, ROOM),
      {
        canonicalSessions: [{ sessionUuid: CONVERSATION, projectId, buzzActorId: "buzz:resident-cto" }],
        canonicalBuzzChannelId: ROOM,
        expectedPeerProtocolVersion: PEER_PROTOCOL,
        expectedPeerIdentity: PEER_IDENTITY,
      },
      {
        processInspector: { snapshot: (pid) => chain.find((entry) => entry.pid === pid) ?? null },
        imageInspector: {
          resolve: () => ({ imagePath: "/fake/claude", version: "0.0.0-test", sha256: `sha256:${"0".repeat(64)}` }),
        },
        transcriptReader: { locate: (uuid) => ({ path: `/fake/transcripts/${uuid}.jsonl`, sizeBytes: 42 }) },
        hostSessionRegistryReader: { read: (pid) => hostSessionRegistryAbsent(`/fake/sessions/${pid}.json is absent`) },
        // A pid in the chain answers; any other is gone.
        processSignal: (pid) => {
          if (!chain.some((entry) => entry.pid === pid)) throw Object.assign(new Error(`no such process: ${pid}`), { code: "ESRCH" });
        },
        // The host's table holds this test process and no other claude: no second CTO of the project runs.
        ctoProcessReader: {
          table: async () => [{ pid: process.pid, ppid: 1, uid: 501, startedAt: "Thu Jan  1 00:00:00 2027", command: "node vitest" }],
          argv: () => null, cwds: async () => new Map(), tmuxPanes: async () => new Map(), alive: () => false, startToken: () => null,
        },
        requireBuzzChannel: true,
      },
    ).claim({
      callerPid: 100,
      claimedSessionUuid: CONVERSATION,
      projectId,
      expectedBindingGeneration,
      peerProtocolVersion: PEER_PROTOCOL,
      peerIdentity: PEER_IDENTITY,
      buzzPurpose: "continuity:PRIMARY_CTO",
    });

  // The resident CTO as first launched: a real process, so dispatch finds it running.
  const live = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  stragglers.push(live);
  await once(live, "spawn");
  const liveStart = readProcessStartToken(live.pid!);
  if (liveStart === null) throw new Error("the stand-in process has no readable start token");
  const first = await claimAs(claudeChain({ pid: live.pid!, startedAt: liveStart }), 1);
  if (!first.allowed) throw new Error(`the first claim was refused: ${JSON.stringify(first)}`);
  const predecessor = first.value.sessionId;

  // Work in progress: a dispatched run with its PLAN's tasks, and its dispatch not yet read by the CTO.
  const created = cp.runs.create({
    projectId, executionMode: ExecutionMode.STANDARD, contract,
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
  expect(dispatched.value).toMatchObject({ ownerSessionId: predecessor, ownerBindingGeneration: 1 });
  const tasks = cp.tasks.submit(runId, [{ key: "impl", title: "change app()", category: "implementation" }]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const stateBefore = cp.runs.require(runId).state;
  expect(stateBefore).toBe(RunState.ACTIVE);

  // The claude process dies; nothing revokes its binding. The fleet watcher relaunches it on the same conversation.
  live.kill("SIGKILL");
  await once(live, "exit");
  const relaunched = await claimAs(claudeChain({ pid: 4242, startedAt: "Fri Jan  1 02:00:00 2027" }), 2);

  // The relaunched process holds the role again, at the next generation, on the same conversation's actor.
  expect(relaunched.allowed, JSON.stringify(relaunched)).toBe(true);
  if (!relaunched.allowed) return;
  const successor = relaunched.value.sessionId;
  expect(relaunched.value.binding.bindingGeneration).toBe(2);
  const assignments = cp.db.all<{ binding_generation: number; status: string; actor_id: string }>(
    `SELECT binding_generation, status, actor_id FROM assignments WHERE role_key = ? ORDER BY binding_generation`, [roleKey],
  );
  expect(assignments.map(({ binding_generation, status }) => ({ binding_generation, status }))).toEqual([
    { binding_generation: 1, status: "REVOKED" },
    { binding_generation: 2, status: "ACTIVE" },
  ]);
  expect(assignments[1]!.actor_id).toBe(assignments[0]!.actor_id);

  // The run in flight is now the relaunched CTO's, in the state it was left in.
  const run = cp.runs.require(runId);
  expect(run).toMatchObject({ ownerSessionId: successor, ownerBindingGeneration: 2, state: stateBefore });

  // It picks up the dispatch queued before the crash.
  const pending = await callCtoToolAsOwner(harness, runId, "role_dispatch_pending", {});
  expect(pending.isError, pending.text).toBe(false);
  const messages = (pending.body["value"] as { messages: Array<{ kind: string; runId: string | null }> }).messages;
  expect(messages).toEqual([expect.objectContaining({ kind: "RUN_DISPATCH", runId })]);

  // And the run moves on under it: its task's worker starts and finishes under generation 2.
  const impl = cp.tasks.ready(runId)[0]!;
  const started = cp.tasks.startExecution({
    runId, taskId: impl.taskId, ownerBindingGeneration: 2, workerSessionId: bindWorker(harness, impl.taskId),
    provider: "scripted", model: "scripted-worker", repositoryId,
  });
  expect(started.allowed, JSON.stringify(started)).toBe(true);
  if (!started.allowed) return;
  expect(cp.tasks.finishExecution(started.value.executionId, { status: "SUCCEEDED", resultDigest: `sha256:${"a".repeat(64)}` }).allowed)
    .toBe(true);
  expect(cp.tasks.executions(runId).map((row) => row.status)).toEqual(["SUCCEEDED"]);
});
