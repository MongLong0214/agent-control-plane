import { join } from "node:path";

import { ControlPlane, type ControlPlaneConfig } from "../../src/app/control-plane.ts";
import { BuzzAdapter, InMemoryBuzzTransport, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import type { OwnerIdentity } from "../../src/ceo/owner-authority.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { type AuthenticatedOperatorPeer, Daemon } from "../../src/daemon/daemon.ts";
import { startOperatorSocket } from "../../src/daemon/agentcpd.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { makeRepo, tempDir } from "./fixtures.ts";

export const TEST_OWNER = { channel: "cli", actor: "test-owner" } as const;
export const TEST_OPERATOR_TOKEN = "operator-token";
export const TEST_MCP_TOKEN = "mcp-token";

export interface Harness {
  cp: ControlPlane;
  clock: ManualClock;
  repoPath: string;
  root: string;
  buzz: InMemoryBuzzTransport;
  buzzAdapter: BuzzAdapter;
}

/** A control plane over a fresh state root and a fixture checkout, with an in-memory Buzz transport. */
export const makeHarness = (
  options: {
    repoPath?: string;
    ownerIdentities?: readonly OwnerIdentity[];
    buzzTransport?: BuzzTransport;
    clock?: ManualClock;
    databaseIntegrityCheck?: ControlPlaneConfig["databaseIntegrityCheck"];
    root?: string;
    residentProvisioner?: ControlPlaneConfig["residentProvisioner"];
  } = {},
): Harness => {
  const root = options.root ?? tempDir("acp-harness-");
  const clock = options.clock ?? new ManualClock("2026-08-12T00:00:00.000Z");
  const repoPath = options.repoPath ?? makeRepo({
    "README.md": "# fixture project\n",
    "src/app.js": "module.exports = () => 1;\n",
  });
  const cp = new ControlPlane({
    databasePath: join(root, "state.sqlite"),
    secretsDir: join(root, "secrets"),
    clock,
    ownerIdentities: options.ownerIdentities ?? [TEST_OWNER],
    ...(options.databaseIntegrityCheck ? { databaseIntegrityCheck: options.databaseIntegrityCheck } : {}),
    ...(options.residentProvisioner ? { residentProvisioner: options.residentProvisioner } : {}),
  });
  const buzz = new InMemoryBuzzTransport();
  const adapter = new BuzzAdapter(
    cp.db, cp.clock, cp.audit, cp.sessions, cp.bindings, cp.outbox, options.buzzTransport ?? buzz, cp.hostProjectProvisioner,
  );
  return { cp, clock, repoPath, root, buzz, buzzAdapter: adapter };
};

/** Registers the fixture project and its checkout as its primary repository. */
export const registerFixtureProject = async (
  harness: Harness,
  projectId = "fixture-project",
  options: { identity?: string } = {},
): Promise<{ projectId: string; repositoryId: string; identity: string }> => {
  const project = harness.cp.projects.register({ projectId, name: "fixture" });
  if (!project.allowed) throw new Error(`project registration failed: ${project.message}`);
  const repository = await harness.cp.repositories.register({
    checkoutPath: harness.repoPath,
    projectId,
    repositoryRole: "primary",
    identity: options.identity ?? "github:acme/fixture",
  });
  if (!repository.allowed) throw new Error(`repository registration failed: ${repository.message}`);
  return { projectId, repositoryId: repository.value.repositoryId, identity: repository.value.identity };
};

/** Bind a CEO session so notices have somewhere to land. */
export const bindCeo = (harness: Harness): string => {
  const session = harness.cp.sessions.create({ provider: "claude", model: "fixture-ceo" });
  harness.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  const bound = harness.cp.bindings.bind({
    roleKey: roleKeyFor(Role.CEO),
    role: Role.CEO,
    sessionId: session.sessionId,
  });
  if (!bound.allowed) throw new Error(`CEO binding failed: ${bound.message}`);
  return session.sessionId;
};

export interface StartedOperator {
  harness: Harness;
  daemon: Daemon;
  socketPath: string;
  peer: AuthenticatedOperatorPeer;
  close(): Promise<void>;
}

/** Starts the same authenticated in-process operator surface used by socket integration tests. */
export const makeStartedOperator = async (options: {
  operatorToken?: string;
  operatorActor?: string;
} = {}): Promise<StartedOperator> => {
  const harness = makeHarness();
  bindCeo(harness);
  const stateDir = tempDir("acp-operator-daemon-");
  const daemon = new Daemon(harness.cp, { stateDir });
  const started = await daemon.start();
  if (!started.allowed) throw new Error(`${started.reasonCode}: ${started.message}`);
  // A started operator is a settled one: the start's deferred checks (their DOCTOR_REPORT among them) have run.
  await daemon.startupChecksSettled();
  const operatorToken = options.operatorToken ?? TEST_OPERATOR_TOKEN;
  const operatorActor = options.operatorActor ?? TEST_OWNER.actor;
  const peer: AuthenticatedOperatorPeer = {
    channel: "cli",
    peerId: `cli:${operatorActor}`,
    actor: operatorActor,
    // This value is only used for direct daemon calls; the listener supplies its live value.
    incarnation: "test-live-incarnation",
  };
  const listener = await startOperatorSocket(
    daemon,
    stateDir,
    { token: operatorToken, peerId: peer.peerId, actor: peer.actor },
    { mcpToken: TEST_MCP_TOKEN },
  );
  return {
    harness,
    daemon,
    socketPath: listener.socketPath,
    peer,
    close: async () => {
      await listener.close();
      await daemon.stop();
    },
  };
};

/**
 * Admits one message through the real ingress path, so a `TurnSource` a fixture builds names a
 * payload `claim()` can verify against `INGRESS_ADMITTED`'s own record — not one only the fixture
 * typed into `inbound_messages` by hand.
 *
 * `claim()` used to check only that a `(channel, nonce)` row existed, so a fixture's raw `INSERT`
 * and a fixture's independently-constructed `TurnSource.payload` were never the same claim a real
 * caller has to make — the fixture built exactly the counterexample the admission check exists to
 * refuse (a source whose payload nothing ties to what was admitted), and every positive test in
 * the file passed anyway because nothing compared the two. Going through `IngressGuard.admit`
 * closes that: the row and the `INGRESS_ADMITTED` audit event it writes are the one durable
 * record of what this nonce carries, and a fixture that later builds a `TurnSource` for the same
 * nonce has to supply that same payload or `claim()` refuses it, same as production.
 *
 * Idempotent by design, not by an `INSERT OR IGNORE`: a retry (`attempt > 1`) names the same
 * nonce, and re-admitting it is a no-op the same way a genuine replay is.
 */
export const admitInbound = (
  harness: Harness,
  input: {
    nonce: string;
    payload: unknown;
    channel?: "telegram" | "buzz" | "mcp" | "cli";
    actor?: string;
    conversation?: string;
  },
): void => {
  const channel = input.channel ?? "telegram";
  const already = harness.cp.db.get<{ 1: number }>(
    `SELECT 1 FROM inbound_messages WHERE channel = ? AND nonce = ?`,
    [channel, input.nonce],
  );
  if (already) return;
  const actor = input.actor ?? "owner";
  const conversation = input.conversation ?? "convo";
  const guard = new IngressGuard(harness.cp.db, harness.cp.clock, harness.cp.audit, {
    [channel]: { allowedActors: [actor], allowedConversations: [conversation] },
  });
  const admitted = guard.admit({ channel, actor, conversation, nonce: input.nonce, payload: input.payload });
  if (!admitted.allowed) {
    throw new Error(`fixture could not admit ${channel}:${input.nonce}: ${admitted.reasonCode}`);
  }
};
