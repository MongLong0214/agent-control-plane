import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { ACPBootstrapActivationResult } from "../../src/bootstrap/activation.ts";
import { dispatch, type OperatorClient } from "../../src/cli/agentctl.ts";
import { allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { configuredCanonicalSessions } from "../../src/daemon/agentcpd.ts";
import { Daemon, OPERATOR_METHOD, type AuthenticatedOperatorPeer } from "../../src/daemon/daemon.ts";
import { ArtifactKind, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { CanonicalSelfClaim, hostSessionRegistryAbsent } from "../../src/registry/canonical-self-claim.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import type { HostObservation, HostOperation, HostProjectProvisioner } from "../../src/runtime/host-project-provisioner.ts";
import { reviewBootstrapPlan } from "../helpers/bootstrap-plan.ts";
import { callCtoTool } from "../helpers/cto-tool.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GenesisGitHub, genesisPlanFixture } from "../helpers/genesis-github.ts";
import { bindCeo, bootstrapCtoProvider, decideThroughHermes, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * The operator's path for a brand-new project whose CTO is a Claude conversation already running:
 * `agentctl project register <name> --no-repository <projectId>`, the conversation's entry in
 * ACP_CANONICAL_SESSIONS_JSON, its canonical self-claim, then a PROJECT_BOOTSTRAP created with
 * `adoptCanonicalCto` through plan, CONFIRM, genesis and activation. No resident is launched.
 */

const contract = { goal: "bootstrap", why: "new project on an existing conversation", scope: [], nonGoals: [], acceptance: ["developable"], priority: "NORMAL" as const, humanGate: [], references: [] };
const PEER: AuthenticatedOperatorPeer = { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" };

/** A host that records every call; the adoption path must never reach it. */
class RecordingHost implements HostProjectProvisioner {
  readonly calls: HostOperation[] = [];
  async invoke(operation: HostOperation): Promise<HostObservation> {
    this.calls.push(operation);
    throw new Error("an adopting bootstrap reached the resident host provisioner");
  }
}

/** `agentctl project <args>` against the daemon's operator door, with what it printed. */
const agentctlProject = async (daemon: Daemon, args: string[]): Promise<{ exit: number; printed: Record<string, unknown> }> => {
  const client: OperatorClient = {
    request: (method, params = {}, idempotencyKey) =>
      daemon.handleOperatorRequest({ requestId: randomUUID(), method, params, ...(idempotencyKey ? { idempotencyKey } : {}) }, PEER),
  };
  const printed: unknown[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { printed.push(JSON.parse(String(chunk))); return true; });
  try {
    const exit = await dispatch(client, "project", args, false);
    return { exit, printed: printed.at(-1) as Record<string, unknown> };
  } finally {
    write.mockRestore();
  }
};

let hermesKeys = 0;
const hermesTool = async (h: Harness, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
  const server = createHermesServer(createHermesMcpPort(h.cp), () =>
    allow(ReasonCode.OK, { actor: ceo.sessionId, sessionId: ceo.sessionId, sessionIncarnation: ceo.sessionIncarnation }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "new-project-ceo-door", version: "1" });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: { idempotencyKey: `new-project-${++hermesKeys}`, ...args } });
    return (result.structuredContent ?? {}) as Record<string, unknown>;
  } finally {
    await client.close();
  }
};

describe("a new project bootstrapped on the conversation already running as its CTO", () => {
  it("registers with --no-repository, is entitled and claimed, and its adopting bootstrap completes with no resident", async () => {
    const root = realpathSync(tempDir("new-project-adoption-"));
    const workRoot = join(root, "factory");
    mkdirSync(join(root, "home"));
    const port = new GenesisGitHub(root);
    const host = new RecordingHost();
    const h = makeHarness({ repoFactory: { workRoot, githubPort: port }, residentProvisioner: { home: join(root, "home"), port: host } });
    h.cp.residentProjects.attachSubscriber(async () => true);
    h.cp.bootstrapProducer.attachWriterLock(() => true);
    bootstrapCtoProvider(h.cp, h.clock);
    const f = genesisPlanFixture();
    const projectId = f.manifest.projectId;
    // The harness's doctor has findings no part of this path is about; it reads HEALTHY throughout.
    const doctor = h.cp.doctor.run.bind(h.cp.doctor);
    vi.spyOn(h.cp.doctor, "run").mockImplementation(async (...args) => ({ ...await doctor(...args), status: "HEALTHY", findings: [] }));

    // 1. Register the project alone, through the operator's command.
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-new-project-daemon-") });
    const started = await daemon.start();
    if (!started.allowed) throw new Error(`${started.reasonCode}: ${started.message}`);
    try {
      // Without the flag a checkout is still required, and the flag never takes one.
      expect(await daemon.handleOperatorRequest({ requestId: "no-path", method: OPERATOR_METHOD.PROJECT_REGISTER, params: { name: projectId, projectId } }, PEER))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.INVALID_ARGUMENT, evidence: { parameter: "checkoutPath" } });
      expect(await daemon.handleOperatorRequest({ requestId: "both", method: OPERATOR_METHOD.PROJECT_REGISTER,
        params: { name: projectId, projectId, withoutRepository: true, checkoutPath: root } }, PEER))
        .toMatchObject({ allowed: false, reasonCode: ReasonCode.INVALID_ARGUMENT, evidence: { parameter: "checkoutPath" } });
      expect(h.cp.projects.get(projectId)).toBeNull();

      const registered = await agentctlProject(daemon, ["register", projectId, "--no-repository", projectId]);
      expect(registered.exit, JSON.stringify(registered.printed)).toBe(0);
      expect(registered.printed).toMatchObject({ project: { projectId, activeManifestDigest: null }, repository: null });
    } finally {
      await daemon.stop();
    }
    expect(h.cp.repositories.byProject(projectId)).toEqual([]);

    // 2. The entitlement, as the restarted daemon reads ACP_CANONICAL_SESSIONS_JSON: parsed, its project
    // registered, granted.
    const sessionUuid = randomUUID();
    const roomId = randomUUID();
    const buzzActorId = "e".repeat(64);
    const entries = configuredCanonicalSessions(JSON.stringify([{ sessionUuid, projectId, buzzActorId, buzzAddress: roomId }]));
    const registry = new CanonicalSessionRegistry(h.cp.db);
    const effective = registry.effective(entries);
    expect(effective.every((entry) => h.cp.projects.get(entry.projectId) !== null)).toBe(true);
    for (const entry of effective) registry.grant({ ...entry, buzzAddress: entry.buzzAddress ?? roomId }, null);

    // 3. The running conversation claims its PRIMARY_CTO.
    const pid = process.pid;
    const callerPid = 900_101;
    const cwd = realpathSync(tempDir("new-project-cto-cwd-"));
    const startedAt = readProcessStartToken(pid)!;
    const claim = new CanonicalSelfClaim(
      h.cp.db, h.clock, h.cp.audit, h.cp.sessions, h.cp.bindings,
      { isAllowedActor: () => true },
      async () => ({ allowed: true, reasonCode: "OK", evidence: {}, value: roomId }),
      { canonicalSessions: effective, canonicalBuzzChannelId: roomId, expectedPeerProtocolVersion: "test", expectedPeerIdentity: "test" },
      {
        processInspector: {
          snapshot: (asked) => asked === callerPid
            ? { pid: asked, ppid: pid, argv: ["node", "mcp"], command: "node mcp", cwd, cwdProbeFailure: null, startedAt: "peer" }
            : asked === pid
              ? { pid: asked, ppid: 1, argv: ["/test/claude", "--session-id", sessionUuid], command: "claude", cwd, cwdProbeFailure: null, startedAt }
              : null,
        },
        imageInspector: { resolve: () => null },
        transcriptReader: { locate: () => ({ path: "/test/transcript", sizeBytes: 10 }) },
        hostSessionRegistryReader: { read: () => hostSessionRegistryAbsent("test") },
        processSignal: () => {},
      },
    );
    const claimed = await claim.claim({
      callerPid, claimedSessionUuid: sessionUuid, projectId, expectedBindingGeneration: 1,
      peerProtocolVersion: "test", peerIdentity: "test", buzzPurpose: "test",
    });
    if (!claimed.allowed) throw new Error(`canonical claim refused: ${claimed.reasonCode} ${claimed.message}`);
    const sessionId = claimed.value.sessionId;
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
    const claimedBinding = h.cp.bindings.active(roleKey)!;

    const ensure = vi.spyOn(h.cp.residentProjects, "ensure");
    const spawn = vi.spyOn(h.cp.cto, "spawnBootstrapCto");

    // 4. The CEO's run_create with the adoption, then dispatch, plan, CONFIRM, genesis and activation.
    const ceoSessionId = bindCeo(h);
    const created = await hermesTool(h, "run_create", {
      kind: "PROJECT_BOOTSTRAP", executionMode: "STANDARD", contract,
      adoptCanonicalCto: { projectId, sessionId, bindingGeneration: 1 },
    });
    expect(created, JSON.stringify(created)).toMatchObject({ ok: true, value: { projectId: null, kind: "PROJECT_BOOTSTRAP" } });
    const runId = (created["value"] as { runId: string }).runId;
    const dispatched = await hermesTool(h, "run_dispatch", { runId });
    expect(dispatched, JSON.stringify(dispatched)).toMatchObject({ ok: true, value: { ownerRoleKey: roleKey, ownerSessionId: sessionId, ownerBindingGeneration: 1 } });

    const reviewed = await reviewBootstrapPlan(h, runId, { ...f.artifact.content, githubOperations: undefined, requestDigest: h.cp.runs.require(runId).contractDigest });
    const first = await decideThroughHermes(h, { runId, candidateSnapshotDigest: reviewed.snapshotDigest, ceoSessionId, rationale: "create and connect" });
    expect(first.evidence["incomplete"], JSON.stringify(first)).toEqual(["handoffAck"]);
    const pending = h.cp.db.get<{ handoff_id: string }>(`SELECT handoff_id FROM handoffs WHERE project_id = ? AND status = 'PENDING' AND to_session_id = ?`, [projectId, sessionId])!;
    const session = h.cp.sessions.require(sessionId);
    const listed = await callCtoTool(h, { sessionId, incarnation: session.incarnation }, "role_dispatch_pending");
    const received = (listed["value"] as { messages: Array<{ messageId: string; kind: string; payloadDigest: string; bindingGeneration: number; payload: { handoffId?: string } }> })
      .messages.find((message) => message.kind === "HANDOFF_PACKAGE" && message.payload.handoffId === pending.handoff_id)!;
    const acked = await callCtoTool(h, { sessionId, incarnation: session.incarnation }, "handoff_ack", {
      idempotencyKey: "new-project-ack", handoffId: pending.handoff_id, messageId: received.messageId,
      payloadDigest: received.payloadDigest, bindingGeneration: received.bindingGeneration,
    });
    expect(acked, JSON.stringify(acked)).toMatchObject({ ok: true });
    const confirmed = await decideThroughHermes(h, { runId, candidateSnapshotDigest: reviewed.snapshotDigest, ceoSessionId, rationale: "create and connect" });
    expect(confirmed.allowed, JSON.stringify(confirmed)).toBe(true);
    expect(h.cp.runs.require(runId).state).toBe(RunState.COMPLETED);

    // The PRIMARY_CTO is the adopted conversation: same binding, same session, same conversation uuid.
    const binding = h.cp.bindings.active(roleKey)!;
    expect({ assignmentId: binding.assignmentId, sessionId: binding.sessionId, generation: binding.bindingGeneration })
      .toEqual({ assignmentId: claimedBinding.assignmentId, sessionId, generation: 1 });
    expect(h.cp.db.get(`SELECT tb.target_locator AS conversation FROM assignments a JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
      WHERE a.assignment_id = ?`, [binding.assignmentId])).toEqual({ conversation: sessionUuid });
    const result = h.cp.artifacts.latest<ACPBootstrapActivationResult>(runId, ArtifactKind.BOOTSTRAP_ACTIVATION_RESULT)!.content;
    expect(result.primaryCtoBinding).toMatchObject({ sessionId, bindingGeneration: 1, promotedFromBootstrap: false });
    expect(result.canonicalCtoAdoption).toMatchObject({ sessionId, conversationUuid: sessionUuid });

    // No resident provisioning intent and no ensure-resident launch.
    expect(result.provisioning).toBeUndefined();
    expect(h.cp.db.get(`SELECT COUNT(*) AS n FROM resident_project_provisioning`)).toEqual({ n: 0 });
    expect(ensure).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(host.calls).toEqual([]);

    // The one repository bound to the project is the bootstrap's.
    expect(h.cp.repositories.byProject(projectId).map((repository) => repository.identity)).toEqual([f.outputs.target.repositoryIdentity]);
    expect(port.writes.filter((write) => write.method === "createRepository")).toHaveLength(1);
  });
});
