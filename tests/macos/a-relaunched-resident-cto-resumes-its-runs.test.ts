import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";

import { afterAll, afterEach, expect, it } from "vitest";

import { type Decision, allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import {
  CanonicalSelfClaim,
  hostSessionRegistryAbsent,
  type CanonicalSelfClaimReceipt,
  type ProcessSnapshot,
} from "../../src/registry/canonical-self-claim.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, bootstrapCtoProvider, makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/** The first CTO process's stand-in: live while it holds the role, killed before the relaunch. */
const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * #1447 — a resident CTO whose claude process died is relaunched as `claude --resume <its conversation>`
 * (by the fleet watcher; ACP has no relauncher of its own). The relaunched process's relay self-claims
 * the role: the same conversation, a new process. The claim releases the dead generation, and the
 * instruction queued before the crash carries on under the relaunched CTO. Everything is the real control
 * plane and the real self-claim; only the claim's view of the process table, the image, the transcript and
 * the Buzz room are stated by the test, and the first claude is a real process.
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

it("a relaunched resident CTO reclaims its conversation, and what was queued for it before the crash is handed to it", async () => {
  const harness = makeHarness();
  const { projectId } = await registerFixtureProject(harness);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const { cp } = harness;
  bindCeo(harness);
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

  // The resident CTO as first launched: a real process.
  const live = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  stragglers.push(live);
  await once(live, "spawn");
  const liveStart = readProcessStartToken(live.pid!);
  if (liveStart === null) throw new Error("the stand-in process has no readable start token");
  const first = await claimAs(claudeChain({ pid: live.pid!, startedAt: liveStart }), 1);
  if (!first.allowed) throw new Error(`the first claim was refused: ${JSON.stringify(first)}`);
  const predecessor = first.value.sessionId;

  // Work queued for it and not yet read.
  const queued = cp.outbox.enqueue({
    idempotencyKey: "before-the-crash", roleKey, bindingGeneration: 1, targetSessionId: predecessor,
    runId: null, kind: MessageKind.CTO_NOTICE, payload: { notice: "before-the-crash", text: "read me" },
  });
  if (!queued.allowed) throw new Error(queued.message);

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

  // What was queued before the crash is the relaunched CTO's, still to be read.
  expect(cp.outbox.get(queued.value.messageId)).toMatchObject({ status: "PENDING", bindingGeneration: 2, targetSessionId: successor });
});
